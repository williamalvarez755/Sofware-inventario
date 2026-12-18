import type { Request } from 'express';
import { Prisma } from '@prisma/client';
import { v7 as uuidv7 } from 'uuid';
import type { AdjustmentInput, CostCorrectionInput } from '@minimarket/shared';
import { AppError } from '../../lib/errors.js';
import { withTenantTx, type TenantClient } from '../../lib/prisma.js';
import { audit } from '../audit/audit.service.js';
import { applyMovement, type MovementResult } from './movements.service.js';

const OUT_TYPES = new Set(['ADJUSTMENT_OUT', 'WASTE', 'INTERNAL_USE']);

/** Ajustes manuales: entrada/salida por conteo, merma, consumo interno. */
export async function registerAdjustment(
  tenantId: string,
  userId: string,
  input: AdjustmentInput,
  req: Request,
): Promise<MovementResult> {
  return withTenantTx(tenantId, async (tx) => {
    const product = await tx.product.findFirst({
      where: { id: input.productId, deletedAt: null },
      include: { unit: { select: { allowsDecimals: true } } },
    });
    if (!product) throw new AppError(404, 'NOT_FOUND', 'Producto no encontrado');
    if (!product.unit.allowsDecimals && !Number.isInteger(input.qty)) {
      throw new AppError(400, 'VALIDATION', 'Este producto no admite cantidades decimales');
    }

    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const allowNegative =
      typeof tenant?.settings === 'object' &&
      tenant.settings !== null &&
      (tenant.settings as Record<string, unknown>).allow_negative_stock === true;

    const signedQty = OUT_TYPES.has(input.type) ? -input.qty : input.qty;
    const result = await applyMovement(tx, tenantId, {
      storeId: input.storeId,
      productId: input.productId,
      type: input.type,
      signedQty,
      userId,
      note: input.reason,
      allowNegative,
    });

    await audit(tx, {
      tenantId,
      storeId: input.storeId,
      userId,
      action: 'inventory.adjust',
      entityType: 'product',
      entityId: input.productId,
      after: { type: input.type, qty: input.qty, reason: input.reason, balanceAfter: result.balanceAfter },
    }, req);
    return result;
  });
}

/**
 * Corrección del costo de compra (CPP) de un producto en una tienda — D-081.
 *
 * Existe para el error de carga, no para la operación normal: el costo entra
 * por la existencia inicial y por cada compra, y una compra mal registrada se
 * corrige anulándola, que revierte el CPP con exactitud. Pero la existencia
 * inicial no tiene compra que anular, y es justo ahí donde se escribe el precio
 * de venta en la casilla del costo, y cada venta sale después con 0 % de ganancia.
 *
 * Revaloriza el CPP sin tocar cantidades, así que no hay fila de kardex: el
 * kardex registra cantidades y exige qty <> 0. La huella queda en la bitácora
 * con el costo anterior, el nuevo, la existencia y el motivo.
 *
 * Las ventas ya hechas conservan el costo con que se vendieron
 * (unit_cost_at_sale, D-006): por eso la utilidad histórica no se mueve, y
 * una venta que haya quedado mal se anula y se registra de nuevo.
 */
export async function correctCost(
  tenantId: string,
  userId: string,
  input: CostCorrectionInput,
  req: Request,
) {
  return withTenantTx(tenantId, async (tx) => {
    // RLS solo deja ver las tiendas del propio negocio: un identificador de
    // otro negocio da 404 aquí, antes de crear nada que apunte a él (D-064).
    const store = await tx.store.findFirst({ where: { id: input.storeId }, select: { id: true } });
    if (!store) throw new AppError(404, 'NOT_FOUND', 'Tienda no encontrada');
    const product = await tx.product.findFirst({
      where: { id: input.productId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!product) throw new AppError(404, 'NOT_FOUND', 'Producto no encontrado');

    await tx.$executeRaw`
      INSERT INTO store_products (id, tenant_id, store_id, product_id, updated_at)
      VALUES (${uuidv7()}::uuid, ${tenantId}::uuid, ${input.storeId}::uuid, ${input.productId}::uuid, now())
      ON CONFLICT (store_id, product_id) DO NOTHING`;
    // FOR UPDATE: una compra o una venta en curso no puede recalcular el CPP
    // con el valor viejo mientras este se corrige.
    const [antes] = await tx.$queryRaw<{ avg_cost: Prisma.Decimal; stock_qty: Prisma.Decimal }[]>`
      SELECT avg_cost, stock_qty FROM store_products
       WHERE store_id = ${input.storeId}::uuid AND product_id = ${input.productId}::uuid
       FOR UPDATE`;
    if (new Prisma.Decimal(input.unitCost).equals(antes!.avg_cost)) {
      throw new AppError(400, 'VALIDATION', 'El costo nuevo es igual al actual');
    }
    await tx.$executeRaw`
      UPDATE store_products SET avg_cost = ${input.unitCost}, updated_at = now()
       WHERE store_id = ${input.storeId}::uuid AND product_id = ${input.productId}::uuid`;

    const costoAnterior = BigInt(antes!.avg_cost.toFixed(0));
    await audit(tx, {
      tenantId,
      storeId: input.storeId,
      userId,
      action: 'inventory.cost_correction',
      entityType: 'product',
      entityId: input.productId,
      before: { avgCost: antes!.avg_cost.toFixed(4), stockQty: antes!.stock_qty.toString() },
      after: { avgCost: String(input.unitCost), reason: input.reason },
    }, req);
    return {
      productId: input.productId,
      storeId: input.storeId,
      previousAvgCost: costoAnterior,
      avgCost: BigInt(input.unitCost),
      stockQty: antes!.stock_qty.toString(),
    };
  });
}

/** Kardex paginado de un producto en una tienda (más reciente primero). */
export async function getKardex(
  db: TenantClient,
  storeId: string,
  productId: string,
  page: number,
  includeCosts: boolean,
) {
  const PAGE_SIZE = 50;
  const [rows, total] = await Promise.all([
    db.inventoryMovement.findMany({
      where: { storeId, productId },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    db.inventoryMovement.count({ where: { storeId, productId } }),
  ]);
  return {
    total,
    page,
    pageSize: PAGE_SIZE,
    rows: rows.map((m) => ({
      id: m.id,
      type: m.type,
      qty: m.qty,
      balanceAfter: m.balanceAfter,
      note: m.note,
      refType: m.refType,
      createdAt: m.createdAt,
      ...(includeCosts ? { unitCost: m.unitCost } : {}),
    })),
  };
}

/** Productos en o bajo su stock mínimo (solo donde hay mínimo configurado). */
export function getLowStock(tenantId: string, storeId: string) {
  return withTenantTx(tenantId, (tx) =>
    tx.$queryRaw`
      SELECT sp.product_id AS "productId", p.name, p.sku,
             sp.stock_qty AS "stockQty", sp.min_stock AS "minStock"
      FROM store_products sp
      JOIN products p ON p.id = sp.product_id
      WHERE sp.store_id = ${storeId}::uuid
        AND sp.is_active AND p.deleted_at IS NULL
        AND sp.min_stock > 0 AND sp.stock_qty <= sp.min_stock
      ORDER BY (sp.stock_qty / NULLIF(sp.min_stock, 0)) ASC`,
  );
}
