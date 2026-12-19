import { Router } from 'express';
import {
  impersonateSchema,
  loginSchema,
  planSchema,
  platformPasswordResetSchema,
  subscriptionSchema,
  tenantOnboardSchema,
  tenantPurgeSchema,
  tenantStatusSchema,
  twoFactorLoginSchema,
} from '@minimarket/shared';
import { requirePlatformAuth } from '../../middleware/auth.js';
import {
  authIpLimiter,
  passwordAttemptLimiter,
  twoFactorLimiter,
} from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { completeTwoFactorLogin, loginPlatformUser } from '../auth/auth.service.js';
import { platformTwoFactorRouter } from '../auth/twofactor.router.js';
import { onboardTenant } from './onboarding.service.js';
import {
  createPlan,
  createSubscription,
  getGlobalAudit,
  getGlobalMetrics,
  getTenantDetail,
  impersonateTenant,
  listPlans,
  listTenants,
  resetTenantUserPassword,
  setTenantStatus,
  updatePlan,
} from './platform.service.js';
import { purgeTenant } from './purge.service.js';

export const platformRouter = Router();

platformRouter.post(
  '/auth/login',
  authIpLimiter,
  passwordAttemptLimiter,
  validate(loginSchema),
  async (req, res) => {
    res.json(await loginPlatformUser(req.body.identifier, req.body.password, req));
  },
);

platformRouter.post(
  '/auth/2fa/login',
  twoFactorLimiter,
  validate(twoFactorLoginSchema),
  async (req, res) => {
    res.json(await completeTwoFactorLogin(req.body.challengeToken, req.body.code, req));
  },
);

platformRouter.use('/2fa', platformTwoFactorRouter);

// Todo lo que sigue exige sesión de super admin.
platformRouter.use(requirePlatformAuth);

// ─────────────────────────── Métricas ───────────────────────────

platformRouter.get('/metrics', async (_req, res) => {
  res.json(await getGlobalMetrics());
});

// ─────────────────────────── Tenants ───────────────────────────

platformRouter.get('/tenants', async (_req, res) => {
  res.json(await listTenants());
});

platformRouter.get('/tenants/:id', async (req, res) => {
  res.json(await getTenantDetail(req.params.id as string));
});

/** Onboarding completo: tenant + dueño + tienda + caja + suscripción. */
platformRouter.post('/tenants', validate(tenantOnboardSchema), async (req, res) => {
  res.status(201).json(await onboardTenant(req.body, req.auth!.userId, req));
});

platformRouter.patch('/tenants/:id/status', validate(tenantStatusSchema), async (req, res) => {
  res.json(
    await setTenantStatus(
      req.params.id as string,
      req.body.status,
      req.body.reason,
      req.auth!.userId,
      req,
    ),
  );
});

/**
 * Eliminación DEFINITIVA de un cliente dado de baja. Irreversible: retira sus
 * ventas, su caja y su kardex de la base. La baja normal —que bloquea el
 * acceso y conserva el historial— es el PATCH de estado de arriba.
 */
platformRouter.delete('/tenants/:id', validate(tenantPurgeSchema), async (req, res) => {
  res.json(
    await purgeTenant(
      req.params.id as string,
      req.body.confirmSlug,
      req.auth!.userId,
      req,
    ),
  );
});

platformRouter.post(
  '/tenants/:id/subscriptions',
  validate(subscriptionSchema),
  async (req, res) => {
    res
      .status(201)
      .json(await createSubscription(req.params.id as string, req.body, req.auth!.userId, req));
  },
);

/** Contraseña nueva para un usuario del cliente que perdió la suya (D-083). */
platformRouter.post(
  '/tenants/:id/users/:userId/password',
  validate(platformPasswordResetSchema),
  async (req, res) => {
    res.json(
      await resetTenantUserPassword(
        req.params.id as string,
        req.params.userId as string,
        req.body,
        req.auth!.userId,
        req,
      ),
    );
  },
);

/** "Ver como tenant": token de solo lectura, 15 min, auditado (D-028). */
platformRouter.post('/tenants/:id/impersonate', validate(impersonateSchema), async (req, res) => {
  res.json(
    await impersonateTenant(req.params.id as string, req.body.reason, req.auth!.userId, req),
  );
});

// ─────────────────────────── Planes ───────────────────────────

platformRouter.get('/plans', async (_req, res) => {
  res.json(await listPlans());
});

platformRouter.post('/plans', validate(planSchema), async (req, res) => {
  res.status(201).json(await createPlan(req.body, req.auth!.userId, req));
});

platformRouter.patch('/plans/:id', validate(planSchema.partial()), async (req, res) => {
  res.json(await updatePlan(req.params.id as string, req.body, req.auth!.userId, req));
});

// ─────────────────────── Auditoría global ───────────────────────

platformRouter.get('/audit', async (req, res) => {
  res.json(
    await getGlobalAudit({
      tenantId: req.query.tenantId ? String(req.query.tenantId) : undefined,
      action: req.query.action ? String(req.query.action) : undefined,
      page: Math.max(1, Number(req.query.page ?? 1)),
    }),
  );
});
