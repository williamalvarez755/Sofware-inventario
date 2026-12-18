/**
 * Corrección del costo de compra y edición de producto (D-081).
 *
 * El caso real: un cliente cargó la existencia inicial con el precio de venta
 * en la casilla del costo, y cada venta salía con 0 % de ganancia. Estas
 * pruebas fijan lo que la corrección promete y lo que NO toca:
 *  - las ventas nuevas congelan el costo corregido; las anteriores, el suyo;
 *  - la existencia y el kardex no se mueven (no es un movimiento de cantidad);
 *  - queda en la bitácora con el antes, el después y el motivo;
 *  - quien no ve costos no puede fijarlos, y nadie toca otro negocio.
 * Requiere BD migrada + seedeada.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/app.js';
import { prismaAdmin, withTenantTx } from '../src/lib/prisma.js';
import { applyCostedEntry } from '../src/modules/inventory/movements.service.js';
import { findStockDiscrepancies } from '../src/modules/inventory/consistency.js';

const app = createApp();
const PASSWORD = process.env.SEED_DEMO_PASSWORD ?? 'Demo!2026';

let tenantA: { id: string };
let tenantB: { id: string };
let storeA: { id: string };
let storeB: { id: string };
let registerA: { id: string };
let ownerA: { id: string };
let workerA: { id: string };
let ownerToken: string;
let workerToken: string;
let unidadId: string;

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
}

/** Producto con existencia inicial cargada con el costo dado. */
async function productoConCosto(stock: number, costo: bigint, precio: bigint): Promise<string> {
  const product = await prismaAdmin.product.create({
    data: {
      id: uuidv7(),
      tenantId: tenantA.id,
      sku: `COSTO-${uuidv7().slice(-8)}`,
      name: `Costo test ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      unitId: unidadId,
      basePrice: precio,
    },
  });
  await withTenantTx(tenantA.id, (tx) =>
    applyCostedEntry(tx, tenantA.id, {
      storeId: storeA.id,
      productId: product.id,
      type: 'INITIAL',
      qty: stock,
      unitCost: costo,
      userId: ownerA.id,
    }),
  );
  return product.id;
}

function corregir(token: string, body: Record<string, unknown>) {
  return request(app)
    .post('/api/inventory/cost-corrections')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

async function vender(sessionId: string, productId: string, precio: number) {
  const res = await request(app)
    .post('/api/sales')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      storeId: storeA.id,
      cashSessionId: sessionId,
      clientOpId: randomUUID(),
      items: [{ productId, qty: 1 }],
      discount: 0,
      payments: [{ method: 'CASH', amount: precio }],
    });
  expect(res.status).toBe(201);
  expect(res.body.saleId).toBeTruthy();
  return res.body.saleId as string;
}

async function costoCongelado(saleId: string): Promise<bigint> {
  // Con saleId vacío, Prisma ignora el filtro y devuelve la línea de cualquier venta.
  expect(saleId).toBeTruthy();
  const item = await prismaAdmin.saleItem.findFirstOrThrow({ where: { saleId } });
  return item.unitCostAtSale;
}

async function cerrarTurnoAbierto() {
  const current = await request(app)
    .get(`/api/cash/sessions/current?registerId=${registerA.id}`)
    .set('Authorization', `Bearer ${ownerToken}`);
  if (current.body?.id) {
    await request(app)
      .post(`/api/cash/sessions/${current.body.id}/close`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ countedAmount: Number(current.body.expectedSoFar) });
  }
}

beforeAll(async () => {
  tenantA = await prismaAdmin.tenant.findUniqueOrThrow({ where: { slug: 'tienda-uno' } });
  tenantB = await prismaAdmin.tenant.findUniqueOrThrow({ where: { slug: 'tienda-dos' } });
  storeA = await prismaAdmin.store.findFirstOrThrow({
    where: { tenantId: tenantA.id, name: 'Central' },
  });
  storeB = await prismaAdmin.store.findFirstOrThrow({ where: { tenantId: tenantB.id } });
  registerA = await prismaAdmin.cashRegister.findFirstOrThrow({ where: { storeId: storeA.id } });
  ownerA = await prismaAdmin.user.findUniqueOrThrow({ where: { email: 'owner1@demo.local' } });
  workerA = await prismaAdmin.user.findUniqueOrThrow({ where: { email: 'worker1@demo.local' } });
  unidadId = (await prismaAdmin.unit.findFirstOrThrow({ where: { code: 'UNIDAD' } })).id;
  ownerToken = await login('owner1@demo.local');
  workerToken = await login('worker1@demo.local');
  await cerrarTurnoAbierto();
});

afterAll(async () => {
  await cerrarTurnoAbierto();
});

describe('Corrección del costo de compra', () => {
  it('la venta siguiente gana con el costo corregido; la anterior conserva el suyo', async () => {
    // El error del cliente: costo Q10.00 igual al precio de venta Q10.00.
    const productId = await productoConCosto(10, 1000n, 1000n);
    const apertura = await request(app)
      .post('/api/cash/sessions')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ cashRegisterId: registerA.id, openingAmount: 0 });
    expect(apertura.status).toBe(201);
    const sessionId = apertura.body.id as string;

    const ventaAntes = await vender(sessionId, productId, 1000);
    expect(await costoCongelado(ventaAntes)).toBe(1000n); // 0 % de ganancia

    const movimientosAntes = await prismaAdmin.inventoryMovement.count({
      where: { storeId: storeA.id, productId },
    });

    const res = await corregir(ownerToken, {
      storeId: storeA.id,
      productId,
      unitCost: 650,
      reason: 'Se cargó el precio de venta como costo',
    });
    expect(res.status).toBe(201);
    expect(res.body.previousAvgCost).toBe('1000');
    expect(res.body.avgCost).toBe('650');
    expect(res.body.stockQty).toBe('9');

    const ventaDespues = await vender(sessionId, productId, 1000);
    expect(await costoCongelado(ventaDespues)).toBe(650n); // 35 % de ganancia
    // D-006: la venta anterior NO se reescribe.
    expect(await costoCongelado(ventaAntes)).toBe(1000n);

    // No es un movimiento de cantidad: el kardex solo suma la segunda venta.
    const movimientosDespues = await prismaAdmin.inventoryMovement.count({
      where: { storeId: storeA.id, productId },
    });
    expect(movimientosDespues).toBe(movimientosAntes + 1);
    const sp = await prismaAdmin.storeProduct.findFirstOrThrow({
      where: { storeId: storeA.id, productId },
    });
    expect(sp.stockQty.toString()).toBe('8');
    expect(sp.avgCost.toString()).toBe('650');
    expect(await findStockDiscrepancies()).toEqual([]);
  });

  it('queda en la bitácora como acción crítica, con antes, después y motivo', async () => {
    const productId = await productoConCosto(4, 1250n, 1500n);
    const res = await corregir(ownerToken, {
      storeId: storeA.id,
      productId,
      unitCost: 900,
      reason: 'Factura del proveedor revisada',
    });
    expect(res.status).toBe(201);

    const log = await prismaAdmin.auditLog.findFirstOrThrow({
      where: { action: 'inventory.cost_correction', entityId: productId },
    });
    expect(log.tenantId).toBe(tenantA.id);
    expect(log.storeId).toBe(storeA.id);
    expect(log.userId).toBe(ownerA.id);
    expect(log.before).toMatchObject({ avgCost: '1250.0000', stockQty: '4' });
    expect(log.after).toMatchObject({ avgCost: '900', reason: 'Factura del proveedor revisada' });

    // Aparece en la vista de acciones críticas, que es la que mira el dueño.
    const criticas = await request(app)
      .get(`/api/reports/audit?criticalOnly=true&action=inventory.cost_correction&storeId=${storeA.id}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(criticas.status).toBe(200);
    const ids = criticas.body.rows.map((r: { entityId: string }) => r.entityId);
    expect(ids).toContain(productId);
  });

  it('las compras siguientes ponderan sobre el costo ya corregido', async () => {
    const productId = await productoConCosto(10, 1000n, 1200n);
    expect((await corregir(ownerToken, {
      storeId: storeA.id, productId, unitCost: 500, reason: 'Costo mal cargado',
    })).status).toBe(201);
    // (10 × 500 + 10 × 700) / 20 = 600
    await withTenantTx(tenantA.id, (tx) =>
      applyCostedEntry(tx, tenantA.id, {
        storeId: storeA.id, productId, type: 'PURCHASE', qty: 10, unitCost: 700n, userId: ownerA.id,
      }),
    );
    const sp = await prismaAdmin.storeProduct.findFirstOrThrow({
      where: { storeId: storeA.id, productId },
    });
    expect(sp.avgCost.toString()).toBe('600');
  });

  it('exige motivo, rechaza el mismo costo y los costos negativos', async () => {
    const productId = await productoConCosto(2, 800n, 1000n);
    const sinMotivo = await corregir(ownerToken, { storeId: storeA.id, productId, unitCost: 700, reason: ' ' });
    expect(sinMotivo.status).toBe(400);
    const igual = await corregir(ownerToken, { storeId: storeA.id, productId, unitCost: 800, reason: 'Sin cambio' });
    expect(igual.status).toBe(400);
    const negativo = await corregir(ownerToken, { storeId: storeA.id, productId, unitCost: -1, reason: 'Negativo' });
    expect(negativo.status).toBe(400);
  });

  it('el trabajador no puede corregir costos', async () => {
    const productId = await productoConCosto(2, 800n, 1000n);
    const res = await corregir(workerToken, { storeId: storeA.id, productId, unitCost: 700, reason: 'Intento' });
    expect(res.status).toBe(403);
  });

  /**
   * El caso que hace load-bearing la segunda comprobación: un dueño puede
   * delegar ajustes de inventario a un trabajador de confianza sin darle los
   * costos (A10). Quien no puede VER un costo tampoco puede FIJARLO.
   */
  it('con ajustes delegados pero sin ver costos, sigue sin poder corregirlos', async () => {
    const productId = await productoConCosto(2, 800n, 1000n);
    await prismaAdmin.storeMember.updateMany({
      where: { storeId: storeA.id, userId: workerA.id },
      data: { extraPermissions: ['inventory.adjust'] },
    });
    try {
      const delegado = await login('worker1@demo.local');
      const res = await corregir(delegado, { storeId: storeA.id, productId, unitCost: 700, reason: 'Intento' });
      expect(res.status).toBe(403);
      const sp = await prismaAdmin.storeProduct.findFirstOrThrow({ where: { storeId: storeA.id, productId } });
      expect(sp.avgCost.toString()).toBe('800');
    } finally {
      await prismaAdmin.storeMember.updateMany({
        where: { storeId: storeA.id, userId: workerA.id },
        data: { extraPermissions: [] },
      });
    }
  });

  it('no alcanza la tienda ni el producto de otro negocio', async () => {
    const productId = await productoConCosto(2, 800n, 1000n);
    const tiendaAjena = await corregir(ownerToken, { storeId: storeB.id, productId, unitCost: 700, reason: 'Ajena' });
    expect(tiendaAjena.status).toBe(404);
    expect(await prismaAdmin.storeProduct.count({ where: { storeId: storeB.id, productId } })).toBe(0);

    const productoAjeno = await prismaAdmin.product.findFirstOrThrow({ where: { tenantId: tenantB.id } });
    const res = await corregir(ownerToken, {
      storeId: storeA.id, productId: productoAjeno.id, unitCost: 700, reason: 'Ajeno',
    });
    expect(res.status).toBe(404);
  });
});

describe('Edición de producto', () => {
  it('corrige nombre, precio y categoría por nombre, con su huella en la bitácora', async () => {
    const productId = await productoConCosto(1, 500n, 1000n);
    const res = await request(app)
      .patch(`/api/products/${productId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Galletas María 200g', price: 1250, categoryName: 'Galletas corregidas' });
    expect(res.status).toBe(200);

    const p = await prismaAdmin.product.findUniqueOrThrow({
      where: { id: productId },
      include: { category: true },
    });
    expect(p.name).toBe('Galletas María 200g');
    expect(p.basePrice).toBe(1250n);
    expect(p.category?.name).toBe('Galletas corregidas');

    const update = await prismaAdmin.auditLog.findFirstOrThrow({
      where: { action: 'product.update', entityId: productId },
    });
    expect(update.after).toMatchObject({ name: 'Galletas María 200g' });
    const precio = await prismaAdmin.auditLog.findFirstOrThrow({
      where: { action: 'product.price_change', entityId: productId },
    });
    expect(precio.before).toMatchObject({ price: '1000' });
    expect(precio.after).toMatchObject({ price: '1250' });
  });

  it('desactivar lo saca de la venta sin borrar su historial', async () => {
    const productId = await productoConCosto(3, 500n, 1000n);
    const res = await request(app)
      .patch(`/api/products/${productId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ isActive: false });
    expect(res.status).toBe(200);
    expect((await prismaAdmin.product.findUniqueOrThrow({ where: { id: productId } })).isActive).toBe(false);
    expect(await prismaAdmin.inventoryMovement.count({ where: { productId } })).toBe(1);

    const apertura = await request(app)
      .post('/api/cash/sessions')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ cashRegisterId: registerA.id, openingAmount: 0 });
    const sessionId =
      apertura.status === 201
        ? (apertura.body.id as string)
        : ((await request(app)
            .get(`/api/cash/sessions/current?registerId=${registerA.id}`)
            .set('Authorization', `Bearer ${ownerToken}`)).body.id as string);
    const venta = await request(app)
      .post('/api/sales')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        storeId: storeA.id,
        cashSessionId: sessionId,
        clientOpId: randomUUID(),
        items: [{ productId, qty: 1 }],
        discount: 0,
        payments: [{ method: 'CASH', amount: 1000 }],
      });
    expect(venta.status).toBe(404);
  });
});
