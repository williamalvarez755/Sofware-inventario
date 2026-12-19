/**
 * El super admin le pone una contraseña nueva a un usuario de un cliente
 * (D-083). Es el rescate del dueño que perdió la suya: a un cajero se la
 * reinicia el dueño, pero al dueño no había quien se la devolviera.
 *
 * Lo que se prueba es sobre todo lo que impide que sea una puerta trasera:
 * queda temporal, cierra las sesiones, exige motivo, se ve en la bitácora del
 * cliente sin la contraseña, y solo la usa el super admin.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prismaAdmin } from '../src/lib/prisma.js';

const app = createApp();
const SUPER = {
  email: process.env.SEED_SUPERADMIN_EMAIL ?? 'superadmin@minimarket.local',
  password: process.env.SEED_SUPERADMIN_PASSWORD ?? 'SuperAdmin!2026',
};
const stamp = Date.now();
const CLAVE_OLVIDADA = 'LaQueSeOlvido2026';
const MOTIVO = 'El dueño olvidó su contraseña y llamó';

let platformToken: string;

interface Cliente {
  tenantId: string;
  ownerId: string;
  username: string;
}
let cliente: Cliente;
let vecino: Cliente;

async function altaCliente(sufijo: string): Promise<Cliente> {
  const username = `rescate${sufijo}${stamp}`;
  const alta = await request(app)
    .post('/api/platform/tenants')
    .set('Authorization', `Bearer ${platformToken}`)
    .send({
      name: `Tienda Rescate ${sufijo} ${stamp}`,
      slug: `rescate-${sufijo}-${stamp}`,
      planCode: 'basico',
      ownerName: `Dueño ${sufijo}`,
      ownerUsername: username,
      ownerEmail: `${username}@demo.local`,
      ownerPassword: CLAVE_OLVIDADA,
      storeName: 'Sucursal única',
    });
  expect(alta.status).toBe(201);
  const owner = await prismaAdmin.user.findUniqueOrThrow({ where: { username } });
  return { tenantId: alta.body.tenantId, ownerId: owner.id, username };
}

function entrar(username: string, password: string) {
  return request(app).post('/api/auth/login').send({ username, password });
}

function reiniciar(c: { tenantId: string; ownerId: string }, body: object, token = platformToken) {
  return request(app)
    .post(`/api/platform/tenants/${c.tenantId}/users/${c.ownerId}/password`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

beforeAll(async () => {
  const login = await request(app).post('/api/platform/auth/login').send(SUPER);
  expect(login.status).toBe(200);
  platformToken = login.body.accessToken;
  cliente = await altaCliente('a');
  vecino = await altaCliente('b');
});

describe('El super admin cambia la contraseña de un cliente', () => {
  it('genera una temporal: la vieja deja de servir, la nueva entra y obliga a cambiarla', async () => {
    const sesionVieja = (await entrar(cliente.username, CLAVE_OLVIDADA)).body;

    const res = await reiniciar(cliente, { reason: MOTIVO });
    expect(res.status).toBe(200);
    expect(res.body.username).toBe(cliente.username);
    expect(res.body.password).toMatch(/^[a-z]{6}-\d{4}$/);
    expect(res.body.twoFactorEnabled).toBe(false);

    expect((await entrar(cliente.username, CLAVE_OLVIDADA)).status).toBe(401);
    const conNueva = await entrar(cliente.username, res.body.password);
    expect(conNueva.status).toBe(200);
    expect(conNueva.body.user.mustChangePassword).toBe(true);

    // Si alguien más había quedado dentro, sale.
    const refresco = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: sesionVieja.refreshToken });
    expect(refresco.status).toBe(401);
  });

  it('acepta una elegida por el super admin, que también queda como temporal', async () => {
    const elegida = 'ElegidaPorTelefono2026';
    const res = await reiniciar(cliente, { password: elegida, reason: MOTIVO });
    expect(res.status).toBe(200);
    expect(res.body.password).toBe(elegida);

    const login = await entrar(cliente.username, elegida);
    expect(login.status).toBe(200);
    expect(login.body.user.mustChangePassword).toBe(true);
  });

  it('exige motivo y una contraseña de al menos 8 caracteres', async () => {
    expect((await reiniciar(cliente, {})).status).toBe(400);
    expect((await reiniciar(cliente, { password: 'corta1', reason: MOTIVO })).status).toBe(400);
  });

  it('el cliente lo ve en SU bitácora, con el motivo y sin la contraseña', async () => {
    const { password } = (await reiniciar(cliente, { reason: MOTIVO })).body;
    const sesion = (await entrar(cliente.username, password)).body;

    const res = await request(app)
      .get('/api/reports/audit?criticalOnly=true&action=platform.user_password_reset')
      .set('Authorization', `Bearer ${sesion.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.rows.length).toBeGreaterThan(0);
    expect(res.body.rows[0].entityId).toBe(cliente.ownerId);
    expect(res.body.rows[0].after).toEqual({ username: cliente.username, reason: MOTIVO });

    const log = await prismaAdmin.auditLog.findFirstOrThrow({
      where: { tenantId: cliente.tenantId, action: 'platform.user_password_reset' },
      orderBy: { createdAt: 'desc' },
    });
    expect(log.platformUserId).not.toBeNull();
    expect(JSON.stringify(log)).not.toContain(password);
  });

  it('avisa si la persona tiene la verificación en dos pasos, y no se la quita', async () => {
    await prismaAdmin.userTotp.create({
      data: {
        userId: vecino.ownerId,
        tenantId: vecino.tenantId,
        secret: 'JBSWY3DPEHPK3PXP',
        enabledAt: new Date(),
      },
    });
    const res = await reiniciar(vecino, { reason: MOTIVO });
    expect(res.status).toBe(200);
    expect(res.body.twoFactorEnabled).toBe(true);

    const login = await entrar(vecino.username, res.body.password);
    expect(login.body.requiresTwoFactor).toBe(true);
    expect(login.body.accessToken).toBeUndefined();
  });
});

describe('Lo que no se puede hacer', () => {
  it('un usuario que no es de ese cliente da 404 y no se toca', async () => {
    const antes = await prismaAdmin.user.findUniqueOrThrow({ where: { id: vecino.ownerId } });
    const res = await reiniciar(
      { tenantId: cliente.tenantId, ownerId: vecino.ownerId },
      { reason: MOTIVO },
    );
    expect(res.status).toBe(404);
    const despues = await prismaAdmin.user.findUniqueOrThrow({ where: { id: vecino.ownerId } });
    expect(despues.passwordHash).toBe(antes.passwordHash);
  });

  it('ni el dueño de una tienda ni una sesión de soporte llegan a esta ruta', async () => {
    const { password } = (await reiniciar(cliente, { reason: MOTIVO })).body;
    const dueno = (await entrar(cliente.username, password)).body;
    expect((await reiniciar(vecino, { reason: MOTIVO }, dueno.accessToken)).status).toBe(403);

    const soporte = await request(app)
      .post(`/api/platform/tenants/${cliente.tenantId}/impersonate`)
      .set('Authorization', `Bearer ${platformToken}`)
      .send({ reason: 'Prueba de alcance de soporte' });
    expect(soporte.status).toBe(200);
    const res = await reiniciar(cliente, { reason: MOTIVO }, soporte.body.accessToken);
    expect(res.status).toBe(403);
  });

  it('a un usuario desactivado se le avisa en vez de dar una clave que no sirve', async () => {
    await prismaAdmin.user.update({ where: { id: vecino.ownerId }, data: { isActive: false } });
    const res = await reiniciar(vecino, { reason: MOTIVO });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('USER_INACTIVE');
  });
});

describe('La ficha del cliente', () => {
  it('trae usuario y rol de cada persona, para saber a quién se le cambia', async () => {
    const res = await request(app)
      .get(`/api/platform/tenants/${cliente.tenantId}`)
      .set('Authorization', `Bearer ${platformToken}`);
    expect(res.status).toBe(200);
    expect(res.body.users).toHaveLength(1);
    expect(res.body.users[0]).toMatchObject({ username: cliente.username, role: 'OWNER' });
    expect(res.body.users[0]).not.toHaveProperty('passwordHash');
  });
});
