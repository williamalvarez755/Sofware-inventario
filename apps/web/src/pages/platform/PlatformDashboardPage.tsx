import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { formatQ, toCentavos } from '@minimarket/shared';
import { ApiError, startImpersonation } from '../../api/client';
import { platformApi, platformChangePassword, platformLogout } from '../../api/platformClient';
import { BotonApariencia } from '../../components/BotonApariencia';
import { CambiarContrasena } from '../../components/CambiarContrasena';
import { Marca } from '../../components/Marca';
import {
  Badge, Button, Cell, Empty, Field, IconButton, Modal, Notice, Panel,
  Row, SectionTitle, Select, Stat, Table, cx,
} from '../../components/ui';

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED';
  suspendedReason: string | null;
  stores: number;
  users: number;
  subscription: { status: string; periodEnd: string; plan: { code: string; name: string } } | null;
}
interface Metrics {
  tenants: { total: number; active: number; suspended: number; cancelled: number };
  scale: { stores: number; users: number; products: number };
  volume: { sales30d: number; volume30d: string; salesToday: number };
  revenue: { mrr: string; payingTenants: number };
  needsAttention: { id: string; name: string; reason: string; periodEnd: string | null }[];
}
interface Plan {
  id: string;
  code: string;
  name: string;
  maxStores: number;
  maxUsers: number;
  monthlyPrice: string;
  isActive: boolean;
  _count: { subscriptions: number };
}

const STATUS_TONE = { ACTIVE: 'ok', SUSPENDED: 'danger', CANCELLED: 'neutral' } as const;
const STATUS_LABEL = { ACTIVE: 'Activo', SUSPENDED: 'Suspendido', CANCELLED: 'Cancelado' };
const ROLE_LABEL = { OWNER: 'Dueño', STORE_ADMIN: 'Encargado', WORKER: 'Cajero' } as const;

export function PlatformDashboardPage() {
  const navigate = useNavigate();
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [tab, setTab] = useState<'tenants' | 'plans'>('tenants');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [onboarding, setOnboarding] = useState(false);
  const [statusTarget, setStatusTarget] = useState<TenantRow | null>(null);
  const [cancelTarget, setCancelTarget] = useState<TenantRow | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<TenantRow | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [impersonateTarget, setImpersonateTarget] = useState<TenantRow | null>(null);
  const [claveTarget, setClaveTarget] = useState<ClaveTarget | null>(null);
  const [miClave, setMiClave] = useState(false);

  const load = useCallback(async () => {
    try {
      const [m, t, p] = await Promise.all([
        platformApi<Metrics>('/api/platform/metrics'),
        platformApi<TenantRow[]>('/api/platform/tenants'),
        platformApi<Plan[]>('/api/platform/plans'),
      ]);
      setMetrics(m);
      setTenants(t);
      setPlans(p);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        navigate('/plataforma/login', { replace: true });
        return;
      }
      setError('Error cargando el panel');
    }
  }, [navigate]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="min-h-screen">
      <header className="glass-chrome sticky top-0 z-30 rounded-none border-b border-[hsl(var(--border)/0.6)]">
        <div className="mx-auto flex max-w-[1400px] items-center gap-3 px-5 py-3">
          <Marca size={32} />
          <span className="font-display text-[15px] font-bold text-[hsl(var(--text-1))]">
            Minimarket GT
            <span className="ml-2 rounded-md bg-[hsl(var(--accent)/0.16)] px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-[hsl(var(--accent-strong))]">
              Plataforma
            </span>
          </span>
          <div className="ml-auto flex items-center gap-1">
            <IconButton icon="candado" label="Cambiar mi contraseña" onClick={() => setMiClave(true)} />
            <BotonApariencia />
            <IconButton
              icon="salir"
              label="Cerrar sesión"
              onClick={async () => {
                await platformLogout();
                navigate('/plataforma/login', { replace: true });
              }}
            />
          </div>
        </div>
      </header>

      <main className="surgir mx-auto max-w-[1400px] px-5 py-6">
        {error && <div className="mb-4"><Notice tone="danger" icon="alerta">{error}</Notice></div>}
        {notice && (
          <div className="mb-4">
            <Notice tone="ok" icon="cheque" onClose={() => setNotice(null)}>{notice}</Notice>
          </div>
        )}

        {metrics && (
          <>
            {/* La cifra que define el negocio SaaS va primero y sola. */}
            <Panel className="relative overflow-hidden p-6">
              <div
                className="pointer-events-none absolute -right-24 -top-28 size-72 rounded-full opacity-[0.16] blur-3xl"
                style={{ background: 'hsl(var(--accent))' }}
                aria-hidden
              />
              <div className="relative flex flex-wrap items-end justify-between gap-6">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[hsl(var(--text-3))]">
                    Ingreso mensual recurrente
                  </p>
                  <p className="cifra-hero mt-3 text-[clamp(2.75rem,7vw,4.25rem)] font-semibold text-[hsl(var(--accent-strong))]">
                    {formatQ(BigInt(metrics.revenue.mrr))}
                  </p>
                  <p className="mt-2.5 text-sm text-[hsl(var(--text-2))]">
                    {metrics.revenue.payingTenants} cliente(s) de pago ·{' '}
                    <span className="text-[hsl(var(--text-3))]">
                      {metrics.tenants.active} activos de {metrics.tenants.total}
                    </span>
                  </p>
                </div>
                <div className="rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--text-1)/0.045)] px-5 py-3.5">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[hsl(var(--text-3))]">
                    Volumen transado (30 d)
                  </p>
                  <p className="cifra-hero mt-1.5 text-[2rem] font-semibold text-[hsl(var(--text-1))]">
                    {formatQ(BigInt(metrics.volume.volume30d))}
                  </p>
                  <p className="mt-1 text-xs text-[hsl(var(--text-3))]">
                    {metrics.volume.sales30d} ventas · {metrics.volume.salesToday} hoy
                  </p>
                </div>
              </div>
            </Panel>

            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Stat
                label="Clientes activos"
                value={String(metrics.tenants.active)}
                hint={`${metrics.tenants.suspended} suspendido(s)`}
                icon="tienda"
                tone={metrics.tenants.suspended > 0 ? 'danger' : 'neutral'}
              />
              <Stat
                label="Tiendas"
                value={String(metrics.scale.stores)}
                hint={`${metrics.scale.users} usuarios activos`}
                icon="punto-venta"
              />
              <Stat
                label="Catálogo"
                value={String(metrics.scale.products)}
                hint="productos en la plataforma"
                icon="productos"
              />
            </div>

            {metrics.needsAttention.length > 0 && (
              <Panel className="mt-4 border-[hsl(var(--accent)/0.28)] bg-[hsl(var(--accent)/0.07)] p-4">
                <SectionTitle>
                  Requieren atención ({metrics.needsAttention.length})
                </SectionTitle>
                <div className="flex flex-wrap gap-2">
                  {metrics.needsAttention.map((a) => (
                    <button
                      key={a.id}
                      onClick={() => setDetailId(a.id)}
                      className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--text-1)/0.045)] px-3 py-1.5 text-xs text-[hsl(var(--text-2))] transition-colors hover:bg-[hsl(var(--text-1)/0.09)]"
                    >
                      <strong className="text-[hsl(var(--text-1))]">{a.name}</strong> — {a.reason}
                    </button>
                  ))}
                </div>
              </Panel>
            )}
          </>
        )}

        <div className="mt-5 flex items-center gap-2">
          {(['tenants', 'plans'] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              aria-pressed={tab === t}
              className={cx(
                'rounded-xl px-3.5 py-2 text-sm font-medium transition-colors',
                tab === t
                  ? 'bg-[hsl(var(--accent))] text-[hsl(var(--accent-ink))]'
                  : 'text-[hsl(var(--text-2))] hover:bg-[hsl(var(--text-1)/0.07)]',
              )}
            >
              {t === 'tenants' ? 'Clientes' : 'Planes'}
            </button>
          ))}
          {tab === 'tenants' && (
            <Button variant="primary" icon="mas" className="ml-auto" onClick={() => setOnboarding(true)}>
              Nuevo cliente
            </Button>
          )}
        </div>

        <div className="mt-3">
          {tab === 'tenants' ? (
            <Table head={['Negocio', 'Plan', 'Vence', 'Tiendas', 'Estado', '']}>
              {tenants.map((t) => (
                <Row key={t.id}>
                  <Cell>
                    <button
                      onClick={() => setDetailId(t.id)}
                      className="font-medium text-[hsl(var(--text-1))] hover:text-[hsl(var(--accent-strong))]"
                    >
                      {t.name}
                    </button>
                    <span className="block text-xs text-[hsl(var(--text-3))]">{t.slug}</span>
                  </Cell>
                  <Cell>{t.subscription?.plan.name ?? '—'}</Cell>
                  <Cell>
                    {t.subscription
                      ? new Date(t.subscription.periodEnd).toLocaleDateString('es-GT')
                      : '—'}
                  </Cell>
                  <Cell align="right" mono>{t.stores} / {t.users}u</Cell>
                  <Cell>
                    <Badge tone={STATUS_TONE[t.status]}>{STATUS_LABEL[t.status]}</Badge>
                  </Cell>
                  <Cell align="right">
                    <span className="flex justify-end gap-1">
                      <Button size="sm" variant="ghost" icon="ojo" onClick={() => setImpersonateTarget(t)}>
                        Ver como
                      </Button>
                      <Button
                        size="sm"
                        variant={t.status === 'ACTIVE' ? 'danger' : 'outline'}
                        onClick={() => setStatusTarget(t)}
                      >
                        {t.status === 'ACTIVE' ? 'Suspender' : 'Reactivar'}
                      </Button>
                      {/* Dar de baja conserva el historial y es reversible;
                          eliminar no. Por eso solo aparece el borrado cuando
                          el cliente ya está dado de baja. */}
                      {t.status !== 'CANCELLED' ? (
                        <Button size="sm" variant="ghost" onClick={() => setCancelTarget(t)}>
                          Dar de baja
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger"
                          icon="basura"
                          onClick={() => setPurgeTarget(t)}
                        >
                          Eliminar
                        </Button>
                      )}
                    </span>
                  </Cell>
                </Row>
              ))}
              {tenants.length === 0 && (
                <tr><Cell colSpan={6}><Empty icon="tienda">Sin clientes todavía</Empty></Cell></tr>
              )}
            </Table>
          ) : (
            <Table head={['Plan', 'Tiendas', 'Usuarios', 'Precio mensual', 'Contratos']}>
              {plans.map((p) => (
                <Row key={p.id}>
                  <Cell>
                    <span className="font-medium text-[hsl(var(--text-1))]">{p.name}</span>
                    <span className="block text-xs text-[hsl(var(--text-3))]">{p.code}</span>
                  </Cell>
                  <Cell align="right" mono>{p.maxStores}</Cell>
                  <Cell align="right" mono>{p.maxUsers}</Cell>
                  <Cell align="right" mono>{formatQ(BigInt(p.monthlyPrice))}</Cell>
                  <Cell align="right" mono>{p._count.subscriptions}</Cell>
                </Row>
              ))}
            </Table>
          )}
        </div>
      </main>

      {onboarding && (
        <OnboardModal
          plans={plans}
          onClose={() => setOnboarding(false)}
          onDone={(msg) => {
            setOnboarding(false);
            setNotice(msg);
            load();
          }}
        />
      )}
      {statusTarget && (
        <StatusModal
          tenant={statusTarget}
          onClose={() => setStatusTarget(null)}
          onDone={(msg) => {
            setStatusTarget(null);
            setNotice(msg);
            load();
          }}
        />
      )}
      {cancelTarget && (
        <CancelModal
          tenant={cancelTarget}
          onClose={() => setCancelTarget(null)}
          onDone={(msg) => {
            setCancelTarget(null);
            setNotice(msg);
            load();
          }}
        />
      )}
      {purgeTarget && (
        <PurgeModal
          tenant={purgeTarget}
          onClose={() => setPurgeTarget(null)}
          onDone={(msg) => {
            setPurgeTarget(null);
            setNotice(msg);
            load();
          }}
        />
      )}
      {impersonateTarget && (
        <ImpersonateModal
          tenant={impersonateTarget}
          onClose={() => setImpersonateTarget(null)}
          onError={(msg) => {
            setImpersonateTarget(null);
            setError(msg);
          }}
        />
      )}
      {detailId && (
        <TenantDetailModal
          tenantId={detailId}
          plans={plans}
          onClose={() => setDetailId(null)}
          onChanged={(msg) => {
            setNotice(msg);
            load();
          }}
          onClave={(user, tenantName) => {
            setClaveTarget({ tenantId: detailId, tenantName, user });
            setDetailId(null);
          }}
        />
      )}
      {claveTarget && (
        <ClaveUsuarioModal target={claveTarget} onClose={() => setClaveTarget(null)} />
      )}
      {miClave && (
        <Modal
          title="Cambiar mi contraseña"
          description="Cuenta de super admin"
          onClose={() => setMiClave(false)}
        >
          <CambiarContrasena
            cambiar={platformChangePassword}
            onListo={() => {
              setMiClave(false);
              setNotice('Contraseña cambiada. Se cerraron sus demás sesiones abiertas.');
            }}
          />
        </Modal>
      )}
    </div>
  );
}

function OnboardModal({
  plans, onClose, onDone,
}: {
  plans: Plan[];
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [form, setForm] = useState({
    name: '', slug: '', planCode: plans[0]?.code ?? '', ownerName: '',
    ownerUsername: '', ownerEmail: '', ownerPhone: '', ownerPassword: '', storeName: '',
    taxRegime: 'PEQUENO_CONTRIBUYENTE', trialDays: '30',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const set = (k: keyof typeof form) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setForm((f) => ({ ...f, [k]: e.target.value }));

  /** Sugiere un identificador legible a partir del nombre (sin tildes ni ñ). */
  function slugify(name: string) {
    return name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await platformApi<{
        slug: string;
        owner: { username: string; email: string; temporaryPassword: string };
      }>('/api/platform/tenants', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          slug: form.slug || slugify(form.name),
          ownerUsername: form.ownerUsername || undefined,
          ownerPhone: form.ownerPhone || undefined,
          ownerPassword: form.ownerPassword || undefined,
          trialDays: Number(form.trialDays),
        }),
      });
      onDone(
        `Cliente creado. Entregue estas credenciales al dueño:\n` +
          `Usuario: ${res.owner.username}\nContraseña: ${res.owner.temporaryPassword}\n` +
          `(el dueño deberá cambiarla al primer ingreso — no volverá a mostrarse)`,
      );
    } catch (e2) {
      setError(e2 instanceof ApiError ? e2.message : 'Error al crear el cliente');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Nuevo cliente"
      description="Crea el negocio, su dueño, la primera tienda con caja y la suscripción."
      onClose={onClose}
      wide
    >
      <form onSubmit={submit}>
        <Field
          label="Nombre del negocio"
          required autoFocus value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          onBlur={() => setForm((f) => ({ ...f, slug: f.slug || slugify(f.name) }))}
        />
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label="Identificador" placeholder="se sugiere solo" value={form.slug} onChange={set('slug')} />
          <Select label="Plan" required value={form.planCode} onChange={set('planCode')}>
            {plans.filter((p) => p.isActive).map((p) => (
              <option key={p.id} value={p.code}>
                {p.name} — {formatQ(BigInt(p.monthlyPrice))}/mes
              </option>
            ))}
          </Select>
          <Field label="Nombre del dueño" required value={form.ownerName} onChange={set('ownerName')} />
          <Field
            label="Usuario de ingreso"
            placeholder="se deriva del correo"
            value={form.ownerUsername}
            onChange={set('ownerUsername')}
          />
          <Field label="Correo del dueño" type="email" required value={form.ownerEmail} onChange={set('ownerEmail')} />
          <Field label="Teléfono" value={form.ownerPhone} onChange={set('ownerPhone')} />
          <Field
            label="Contraseña inicial"
            placeholder="se genera una sola"
            value={form.ownerPassword}
            onChange={set('ownerPassword')}
            hint="Póngala usted si va a dictarla por teléfono. El dueño la cambia al entrar."
          />
          <Field label="Nombre de la tienda" required value={form.storeName} onChange={set('storeName')} />
          <Select label="Régimen fiscal" value={form.taxRegime} onChange={set('taxRegime')}>
            <option value="PEQUENO_CONTRIBUYENTE">Pequeño contribuyente (5%)</option>
            <option value="GENERAL">Régimen general (12%)</option>
            <option value="NINGUNO">Ninguno</option>
          </Select>
          <Field
            label="Días de prueba" type="number" min="0" max="365"
            value={form.trialDays} onChange={set('trialDays')} className="money"
          />
        </div>
        {error && <div className="mt-4"><Notice tone="danger" icon="alerta">{error}</Notice></div>}
        <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-5 w-full">
          Crear cliente
        </Button>
      </form>
    </Modal>
  );
}

/**
 * Dar de baja: el cliente dejó de contratar el servicio. Bloquea el acceso al
 * instante y conserva todo el historial. Es reversible —basta reactivarlo— y
 * es lo que corresponde hacer el 99 % de las veces.
 */
function CancelModal({
  tenant, onClose, onDone,
}: {
  tenant: TenantRow;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await platformApi(`/api/platform/tenants/${tenant.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'CANCELLED', reason }),
      });
      onDone(`"${tenant.name}" quedó dado de baja. Su historial se conserva.`);
    } catch (e2) {
      setError(e2 instanceof ApiError ? e2.message : 'Error');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Dar de baja a ${tenant.name}`}
      description="Sus usuarios dejarán de poder ingresar de inmediato. Los datos se conservan y puede reactivarlo cuando quiera."
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <Field
          label="Motivo" required minLength={3} autoFocus
          value={reason} onChange={(e) => setReason(e.target.value)}
          placeholder="ej. terminó el contrato"
          hint="Obligatorio: queda en la bitácora."
        />
        {error && <div className="mt-4"><Notice tone="danger" icon="alerta">{error}</Notice></div>}
        <Button type="submit" variant="danger" size="lg" loading={busy} className="mt-5 w-full">
          Dar de baja
        </Button>
      </form>
    </Modal>
  );
}

/**
 * Eliminación definitiva. Irreversible: retira de la base las ventas, la caja
 * y el kardex del cliente. Pide escribir el identificador porque un botón de
 * "¿está seguro?" se acepta sin leer.
 */
function PurgeModal({
  tenant, onClose, onDone,
}: {
  tenant: TenantRow;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const [confirmSlug, setConfirmSlug] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const coincide = confirmSlug.trim() === tenant.slug;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!coincide) return;
    setBusy(true);
    try {
      const res = await platformApi<{ total: number }>(
        `/api/platform/tenants/${tenant.id}`,
        { method: 'DELETE', body: JSON.stringify({ confirmSlug, reason }) },
      );
      onDone(`"${tenant.name}" fue eliminado: ${res.total} registro(s) retirados de la base.`);
    } catch (e2) {
      setError(e2 instanceof ApiError ? e2.message : 'Error al eliminar');
      setBusy(false);
    }
  }

  return (
    <Modal title={`Eliminar a ${tenant.name}`} onClose={onClose}>
      <form onSubmit={submit}>
        <Notice tone="danger" icon="alerta">
          Esto no se puede deshacer. Se borran sus ventas, su caja, su inventario y sus
          usuarios. Si solo quiere dejar de cobrarle, dar de baja ya alcanza.
        </Notice>

        <Field
          label={`Escriba "${tenant.slug}" para confirmar`}
          required
          autoFocus
          value={confirmSlug}
          onChange={(e) => setConfirmSlug(e.target.value)}
          className="mt-4"
          error={confirmSlug.length > 0 && !coincide ? 'No coincide' : undefined}
        />
        <Field
          label="Motivo"
          required
          minLength={10}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="mt-3"
          placeholder="ej. el cliente pidió que se borren sus datos"
          hint="Queda en la bitácora de plataforma, que sobrevive al borrado."
        />

        {error && <div className="mt-4"><Notice tone="danger" icon="alerta">{error}</Notice></div>}

        <Button
          type="submit"
          variant="danger"
          size="lg"
          loading={busy}
          disabled={!coincide}
          className="mt-5 w-full"
        >
          Eliminar definitivamente
        </Button>
      </form>
    </Modal>
  );
}

function StatusModal({
  tenant, onClose, onDone,
}: {
  tenant: TenantRow;
  onClose: () => void;
  onDone: (msg: string) => void;
}) {
  const suspending = tenant.status === 'ACTIVE';
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await platformApi(`/api/platform/tenants/${tenant.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: suspending ? 'SUSPENDED' : 'ACTIVE', reason }),
      });
      onDone(
        suspending
          ? `"${tenant.name}" quedó suspendido: sus usuarios no podrán ingresar.`
          : `"${tenant.name}" fue reactivado.`,
      );
    } catch (e2) {
      setError(e2 instanceof ApiError ? e2.message : 'Error');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`${suspending ? 'Suspender' : 'Reactivar'} ${tenant.name}`}
      description={
        suspending
          ? 'Sus usuarios dejarán de poder ingresar. Los datos se conservan intactos.'
          : 'Sus usuarios volverán a operar normalmente.'
      }
      onClose={onClose}
    >
      <form onSubmit={submit}>
        {tenant.suspendedReason && (
          <div className="mb-3">
            <Notice tone="neutral">Motivo actual: {tenant.suspendedReason}</Notice>
          </div>
        )}
        <Field
          label="Motivo" required minLength={3} autoFocus
          value={reason} onChange={(e) => setReason(e.target.value)}
          hint="Obligatorio: queda en la bitácora."
        />
        {error && <div className="mt-4"><Notice tone="danger" icon="alerta">{error}</Notice></div>}
        <Button
          type="submit" variant={suspending ? 'danger' : 'primary'} size="lg"
          loading={busy} className="mt-5 w-full"
        >
          {suspending ? 'Suspender servicio' : 'Reactivar servicio'}
        </Button>
      </form>
    </Modal>
  );
}

/** El motivo del acceso de soporte es obligatorio y queda auditado (D-028). */
function ImpersonateModal({
  tenant, onClose, onError,
}: {
  tenant: TenantRow;
  onClose: () => void;
  onError: (msg: string) => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await platformApi<{
        accessToken: string;
        tenant: { name: string };
        actingAs: { name: string };
      }>(`/api/platform/tenants/${tenant.id}/impersonate`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      startImpersonation({
        accessToken: res.accessToken,
        tenantName: res.tenant.name,
        actingAs: res.actingAs.name,
      });
      window.location.href = '/';
    } catch (e2) {
      onError(e2 instanceof ApiError ? e2.message : 'No se pudo iniciar la sesión de soporte');
    }
  }

  return (
    <Modal
      title={`Ver como ${tenant.name}`}
      description="Sesión de solo lectura de 15 minutos. Queda registrada en la bitácora del cliente."
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <Field
          label="Motivo del acceso" required minLength={5} autoFocus
          value={reason} onChange={(e) => setReason(e.target.value)}
          placeholder="ej. el cliente reporta que no ve sus productos"
        />
        <Button type="submit" variant="primary" size="lg" loading={busy} className="mt-5 w-full">
          Entrar en modo soporte
        </Button>
      </form>
    </Modal>
  );
}

interface TenantUser {
  id: string;
  name: string;
  username: string;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  role: keyof typeof ROLE_LABEL | null;
}

interface ClaveTarget {
  tenantId: string;
  tenantName: string;
  user: TenantUser;
}

/**
 * Contraseña nueva para alguien de un cliente, casi siempre el dueño que
 * olvidó la suya (D-083). La anterior no se puede leer —solo existe su
 * hash—, así que siempre es una nueva, y se muestra una sola vez.
 */
function ClaveUsuarioModal({ target, onClose }: { target: ClaveTarget; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hecho, setHecho] = useState<{
    username: string;
    password: string;
    twoFactorEnabled: boolean;
  } | null>(null);

  const corta = password.length > 0 && password.length < 8;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (corta) return;
    setError(null);
    setBusy(true);
    try {
      setHecho(
        await platformApi(
          `/api/platform/tenants/${target.tenantId}/users/${target.user.id}/password`,
          {
            method: 'POST',
            body: JSON.stringify({ password: password || undefined, reason: reason.trim() }),
          },
        ),
      );
    } catch (e2) {
      setError(e2 instanceof ApiError ? e2.message : 'No se pudo cambiar la contraseña');
    } finally {
      setBusy(false);
    }
  }

  if (hecho) {
    return (
      <Modal
        title="Anote esta contraseña"
        description="No se vuelve a mostrar. Al entrar con ella tendrá que cambiarla."
        onClose={onClose}
      >
        <div className="glass-soft rounded-xl p-4 text-center">
          <p className="rotulo">Usuario</p>
          <p className="money text-lg font-semibold text-[hsl(var(--text-1))]">{hecho.username}</p>
          <p className="rotulo mt-3">Contraseña temporal</p>
          <p className="money text-2xl font-bold tracking-wide text-[hsl(var(--accent-strong))]">
            {hecho.password}
          </p>
        </div>
        {hecho.twoFactorEnabled && (
          <div className="mt-3">
            <Notice tone="warn" icon="alerta">
              Tiene activada la verificación en dos pasos: además de la contraseña, le va a
              pedir el código de su teléfono.
            </Notice>
          </div>
        )}
        <Button variant="primary" className="mt-4 w-full" onClick={onClose}>
          Ya la anoté
        </Button>
      </Modal>
    );
  }

  return (
    <Modal
      title={`Cambiar la contraseña de ${target.user.name}`}
      description={`${target.tenantName} · usuario ${target.user.username}`}
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <Notice tone="neutral">
          La contraseña que tiene deja de servir y se cierran sus sesiones abiertas. Al entrar
          con la nueva, el sistema le pide cambiarla.
        </Notice>
        <Field
          label="Contraseña nueva (opcional)"
          placeholder="se genera una sola"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="mt-4"
          error={corta ? 'Debe tener al menos 8 caracteres' : undefined}
          hint={corta ? undefined : 'Déjela vacía y se genera una fácil de dictar por teléfono.'}
        />
        <Field
          label="Motivo"
          required
          minLength={5}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="mt-3"
          placeholder="ej. olvidó su contraseña y llamó"
          hint="Obligatorio: el cliente lo ve en su bitácora."
        />
        {error && <div className="mt-4"><Notice tone="danger" icon="alerta">{error}</Notice></div>}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          loading={busy}
          disabled={corta}
          className="mt-5 w-full"
        >
          Cambiar contraseña
        </Button>
      </form>
    </Modal>
  );
}

interface TenantDetail {
  id: string;
  name: string;
  slug: string;
  status: keyof typeof STATUS_LABEL;
  contactEmail: string | null;
  stores: { id: string; name: string }[];
  users: TenantUser[];
  subscriptions: {
    id: string; status: string; periodStart: string; periodEnd: string;
    amount: string; paymentNote: string | null; plan: { code: string; name: string };
  }[];
  activity: { sales30d: number; salesTotal30d: string; lastSale: string | null; products: number };
}

function TenantDetailModal({
  tenantId, plans, onClose, onChanged, onClave,
}: {
  tenantId: string;
  plans: Plan[];
  onClose: () => void;
  onChanged: (msg: string) => void;
  onClave: (user: TenantUser, tenantName: string) => void;
}) {
  const [detail, setDetail] = useState<TenantDetail | null>(null);
  const [planCode, setPlanCode] = useState('');
  const [months, setMonths] = useState('1');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const d = await platformApi<TenantDetail>(`/api/platform/tenants/${tenantId}`);
    setDetail(d);
    setPlanCode(d.subscriptions[0]?.plan.code ?? plans[0]?.code ?? '');
  }, [tenantId, plans]);

  useEffect(() => {
    load().catch(() => setError('Error cargando la ficha'));
  }, [load]);

  async function registerPayment(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await platformApi(`/api/platform/tenants/${tenantId}/subscriptions`, {
        method: 'POST',
        body: JSON.stringify({
          planCode,
          months: Number(months),
          status: 'ACTIVE',
          ...(amount ? { amount: toCentavos(amount) } : {}),
          paymentNote: note || undefined,
        }),
      });
      setAmount('');
      setNote('');
      await load();
      onChanged('Pago registrado y suscripción extendida.');
    } catch (e2) {
      setError(e2 instanceof ApiError ? e2.message : 'Error al registrar el pago');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={detail?.name ?? 'Cliente'} description={detail?.slug} onClose={onClose} wide>
      {!detail && <p className="py-8 text-center text-sm text-[hsl(var(--text-3))]">Cargando…</p>}
      {detail && (
        <>
          <div className="mb-4"><Badge tone={STATUS_TONE[detail.status]}>{STATUS_LABEL[detail.status]}</Badge></div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ['Ventas 30 d', String(detail.activity.sales30d)],
              ['Volumen 30 d', formatQ(BigInt(detail.activity.salesTotal30d))],
              ['Productos', String(detail.activity.products)],
              [
                'Última venta',
                detail.activity.lastSale
                  ? new Date(detail.activity.lastSale).toLocaleDateString('es-GT')
                  : '—',
              ],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-[hsl(var(--border)/0.85)] bg-[hsl(var(--text-1)/0.035)] p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-[hsl(var(--text-3))]">
                  {label}
                </p>
                <p className="money mt-0.5 text-sm font-semibold text-[hsl(var(--text-1))]">{value}</p>
              </div>
            ))}
          </div>

          <p className="mt-4 text-sm text-[hsl(var(--text-2))]">
            Tiendas: {detail.stores.map((s) => s.name).join(', ')}
          </p>

          <div className="mt-5">
            <SectionTitle>Usuarios</SectionTitle>
            <div className="max-h-56 overflow-y-auto">
              {detail.users.map((u) => (
                <div
                  key={u.id}
                  className="flex items-center justify-between gap-3 border-b border-[hsl(var(--border)/0.65)] py-2 text-sm last:border-0"
                >
                  <span className="min-w-0">
                    <span className="font-medium text-[hsl(var(--text-1))]">{u.name}</span>
                    <span className="text-[hsl(var(--text-3))]"> · {u.username}</span>
                    <span className="block text-xs text-[hsl(var(--text-3))]">
                      {u.role ? ROLE_LABEL[u.role] : 'Sin tienda'}
                      {!u.isActive && ' · desactivado'}
                      {u.mustChangePassword && ' · debe cambiar su contraseña'}
                      {' · '}
                      {u.lastLoginAt
                        ? `último ingreso ${new Date(u.lastLoginAt).toLocaleDateString('es-GT')}`
                        : 'nunca ha entrado'}
                    </span>
                  </span>
                  {u.isActive && (
                    <Button size="sm" icon="candado" onClick={() => onClave(u, detail.name)}>
                      Cambiar contraseña
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="mt-5">
            <SectionTitle>Historial de suscripciones</SectionTitle>
            <div className="max-h-40 overflow-y-auto">
              {detail.subscriptions.map((s) => (
                <div key={s.id} className="flex justify-between gap-3 border-b border-[hsl(var(--border)/0.65)] py-2 text-sm last:border-0">
                  <span className="text-[hsl(var(--text-2))]">
                    {s.plan.name} · {new Date(s.periodStart).toLocaleDateString('es-GT')} →{' '}
                    {new Date(s.periodEnd).toLocaleDateString('es-GT')}
                    {s.paymentNote && (
                      <span className="text-xs text-[hsl(var(--text-3))]"> · {s.paymentNote}</span>
                    )}
                  </span>
                  <span className="money shrink-0 font-medium text-[hsl(var(--text-1))]">
                    {formatQ(BigInt(s.amount))}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <form onSubmit={registerPayment} className="mt-5 rounded-xl border border-[hsl(var(--border)/0.85)] bg-[hsl(var(--text-1)/0.035)] p-4">
            <SectionTitle>Registrar pago / renovar</SectionTitle>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Select label="Plan" value={planCode} onChange={(e) => setPlanCode(e.target.value)}>
                {plans.map((p) => <option key={p.id} value={p.code}>{p.name}</option>)}
              </Select>
              <Field label="Meses" type="number" min="1" max="36" value={months} onChange={(e) => setMonths(e.target.value)} className="money" />
              <Field label="Monto (Q)" type="number" step="0.01" min="0" placeholder="auto" value={amount} onChange={(e) => setAmount(e.target.value)} className="money" />
              <Field label="Nota" value={note} onChange={(e) => setNote(e.target.value)} placeholder="transferencia…" />
            </div>
            {error && <div className="mt-3"><Notice tone="danger" icon="alerta">{error}</Notice></div>}
            <Button type="submit" variant="primary" loading={busy} className="mt-4 w-full">
              Registrar pago
            </Button>
          </form>
        </>
      )}
    </Modal>
  );
}
