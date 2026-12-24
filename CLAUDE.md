# CLAUDE.md — Documento Maestro del Proyecto

> **Producto:** SaaS multi-tenant de inventario, punto de venta (POS), caja y proveedores para mini markets en Guatemala.
> **Moneda:** Quetzal (GTQ, `Q`).
> **Estado:** **Fases 0 a 7 COMPLETADAS** — producto listo para operar en tienda real, con la interfaz "Cristal" construida sobre el logotipo definitivo. Ver §9 y el backlog en §10.
> **Última actualización:** 2026-12-24 (El super admin puede ponerle una contraseña nueva a un usuario de un cliente y cambiar la suya desde el panel (D-083). Producción corre en Supabase, «Mini Market» (D-082); el primer cliente ya puede editar un producto y corregir su costo de compra (D-081)).
>
> Este archivo es la fuente de verdad del proyecto. Toda decisión técnica relevante debe registrarse aquí (sección *Registro de decisiones*) antes o inmediatamente después de implementarse.

---

## 1. Resumen del proyecto

Plataforma SaaS que permite a múltiples negocios (mini markets, tiendas de barrio, abarroterías) operar su punto de venta y controlar su negocio:

- **Inventario** por producto y por tienda, con kardex (bitácora de movimientos) inmutable.
- **Ventas (POS)** rápidas con escaneo por código de barras (lector físico o cámara), impresión de comprobante en impresora térmica.
- **Caja**: apertura/cierre por turno, arqueo (efectivo esperado vs. real), ingresos, egresos y retiros con motivo obligatorio.
- **Proveedores y compras** con actualización automática de stock y costo.
- **Gastos** categorizados.
- **Utilidades y márgenes** calculados automáticamente (costo promedio ponderado congelado al momento de la venta).
- **Alertas de stock bajo** por producto y tienda.
- **Reportes** operativos, contables y de auditoría.

Modelo de negocio: el **Super Admin** (propietario de la plataforma) vende suscripciones por plan a **negocios (tenants)**. Cada tenant puede tener **una o varias tiendas** según su plan. Cada tienda tiene **admins** y **trabajadores**.

### Ambigüedades detectadas y cómo se resolvieron

| # | Ambigüedad | Decisión | Razón |
|---|---|---|---|
| A1 | ¿El tenant es la tienda o el negocio? | El tenant es el **negocio** (cliente que paga). Las tiendas son entidades hijas del tenant. | El requerimiento dice "un admin puede administrar más de una tienda si su plan lo autoriza" — eso exige un nivel superior a la tienda. |
| A2 | Impuestos en Guatemala | Precios de venta **con IVA incluido** (práctica universal en retail GT). El tenant configura su régimen (`GENERAL` 12 %, `PEQUENO_CONTRIBUYENTE` 5 %, `NINGUNO`) solo para **desglose informativo** en reportes. FEL (facturación electrónica SAT) queda fuera del MVP, diseñado como fase futura. | Un mini market emite comprobantes simples en el día a día; FEL requiere integración con certificador (Infile, Digifact) y es un proyecto en sí mismo. El modelo de datos ya deja campos para no bloquearlo. |
| A3 | Método de costeo | **Costo promedio ponderado (CPP)** por producto **y por tienda**, recalculado en cada compra. El costo se **congela** en cada línea de venta (`unit_cost_at_sale`) para que la utilidad histórica no cambie retroactivamente. | CPP es el estándar de retail, simple y auditable. FIFO descartado: complejidad de capas de inventario sin beneficio real para mini markets. |
| A4 | Venta sin stock suficiente | **Bloqueada por defecto**; configurable por tenant (`allow_negative_stock`) para tiendas cuyo inventario físico va adelantado al sistema. | La operación real de tienda a veces necesita vender lo que físicamente existe aunque el sistema no lo refleje; el bloqueo total genera rechazo del producto. |
| A5 | Precios por tienda | Precio base en el producto + **override opcional por tienda** (`store_products.price_override`). | Sucursales en zonas distintas pueden tener precios distintos; el caso común (un solo precio) no se complica. |
| A6 | Retiros de caja por trabajador | El trabajador puede **registrar** el retiro, pero requiere **autorización de un admin** (re-autenticación con PIN de supervisor) que queda registrada (`authorized_by`). El admin retira directo. Motivo siempre obligatorio; foto de evidencia opcional. | Cumple "registrar salidas autorizadas" sin darle al trabajador poder unilateral sobre efectivo. |
| A7 | Anulación de ventas | Nunca se borra. `status = VOIDED` + motivo obligatorio + autorización admin. Genera movimientos **compensatorios** de inventario y de caja (si la sesión sigue abierta; si ya cerró, genera un movimiento en la sesión activa con referencia cruzada). | Trazabilidad total; el arqueo de caja nunca queda inconsistente. |
| A8 | Cobro de la suscripción SaaS | V1: activación/suspensión **manual** por el Super Admin (pago por transferencia). Fase posterior: pasarela **Recurrente** (guatemalteca) o tarjeta vía procesador local. Stripe descartado: no opera con cuentas en Guatemala. | No bloquear el lanzamiento por la pasarela; la suspensión por mora es manual pero el mecanismo técnico (estado del tenant) existe desde el día 1. |
| A9 | Representación de dinero | **Enteros en centavos** (`BIGINT`) en toda la base y el backend. Formateo a `Q 1,234.56` solo en presentación. | Elimina errores de punto flotante en sumas de caja y reportes. |
| A10 | Visibilidad de costos | El rol **Trabajador no ve** costos, márgenes ni utilidades — solo precios de venta. Aplicado en API (serialización condicionada por permiso), no solo en UI. | Requisito de "consultar únicamente la información necesaria para operar". |
| A11 | Números de comprobante | Correlativo **secuencial por tienda** (`sales.number`), generado con contador transaccional (tabla `counters`), nunca reutilizado (las anuladas conservan su número). | Auditoría y conciliación exigen correlativos sin huecos inexplicables. |
| A12 | Idioma / zona horaria | Español, `America/Guatemala` (UTC-6, sin DST). Timestamps en UTC en la base; conversión en presentación. | Estándar; evita bugs de fechas en cortes de caja. |

---

## 2. Arquitectura

### 2.1 Decisión: Monolito modular con Clean Architecture

```
┌────────────────────────────────────────────────────────────┐
│                        CLIENTES                            │
│  POS (tienda)   ·   Panel Admin tienda   ·   Panel SaaS    │
│     React + Vite (SPA, rutas por rol; PWA en Fase 6)       │
└────────────────────────┬───────────────────────────────────┘
                         │ HTTPS / REST (JSON)
┌────────────────────────▼───────────────────────────────────┐
│           API — Node.js + Express (monolito modular)       │
│  ┌──────────┐ ┌──────────┐ ┌───────┐ ┌─────────┐ ┌───────┐ │
│  │ identity │ │ catalog  │ │ sales │ │  cash   │ │ purch │ │
│  ├──────────┤ ├──────────┤ ├───────┤ ├─────────┤ ├───────┤ │
│  │inventory │ │ reports  │ │ audit │ │ tenancy │ │billing│ │
│  └──────────┘ └──────────┘ └───────┘ └─────────┘ └───────┘ │
│   Cada módulo: controller → service (dominio) → repositorio│
│   Transversales: middlewares (auth, tenant, permisos),     │
│   helper de auditoría transaccional, manejador de errores  │
└──────┬──────────────────┬───────────────────┬──────────────┘
       │                  │                   │
┌──────▼──────┐    ┌──────▼──────┐    ┌───────▼───────┐
│ PostgreSQL  │    │    Redis    │    │ S3-compatible │
│ (RLS multi- │    │ cache/rate/ │    │ (evidencias,  │
│  tenant)    │    │   BullMQ    │    │ logos, export)│
└─────────────┘    └─────────────┘    └───────────────┘
```

**Por qué monolito modular y no microservicios:**

- **Volumen real:** 1,000 tiendas × 500 ventas/día ≈ 6 ventas/segundo promedio. Un solo proceso Node bien escrito sobre Postgres maneja esto con margen enorme. Los microservicios resolverían un problema que este dominio no tiene.
- **Consistencia transaccional:** una venta toca inventario, caja, correlativo y auditoría **en una sola transacción ACID**. En microservicios eso serían sagas/compensaciones — complejidad injustificada para la operación de una tienda física donde la consistencia inmediata importa.
- **Equipo pequeño:** un monolito modular se despliega, monitorea y depura con una fracción del costo operativo.
- **Salida de emergencia:** los módulos se comunican por interfaces internas (nunca imports cruzados de repositorios); si algún módulo (p. ej. reportes) llegara a necesitar escalar aparte, se extrae sin reescritura.

**Por qué es escalable:** el API es *stateless* (JWT, sesión en Redis) → escala horizontal con N réplicas tras un load balancer; Postgres escala vertical + réplicas de lectura para reportes; trabajos pesados van a colas (BullMQ) fuera del request path; tablas de alto crecimiento (movimientos, auditoría) nacen particionadas.

**Por qué es mantenible:** cada módulo tiene una responsabilidad (alta cohesión), los módulos solo se hablan por sus servicios (nunca imports cruzados de repositorios), y las reglas de negocio viven en servicios de dominio puros y testeables — no en routers ni en el ORM (Clean Architecture: dominio no depende de infraestructura). En Express esta disciplina no la impone un framework: la impone la convención documentada aquí (router → service → Prisma) y se revisa antes de crear cada archivo.

**Por qué es adecuada para SaaS multi-tenant:** el aislamiento se aplica en **dos capas independientes** (ver 2.2); agregar un tenant es un `INSERT`, no un despliegue; la suspensión de un tenant es un cambio de estado evaluado en un guard global.

**Alternativas descartadas:** microservicios (costo operativo, consistencia distribuida innecesaria); serverless/lambdas (cold starts en POS, conexiones a Postgres problemáticas, lock-in); monolito sin módulos (se degrada a lodo con el crecimiento del equipo).

### 2.2 Modelo multi-tenant

**Decisión: base de datos compartida, esquema compartido, columna `tenant_id` + Row Level Security (RLS) de PostgreSQL.**

| Estrategia | Veredicto | Razón |
|---|---|---|
| BD por tenant | ❌ | Con miles de tiendas: migraciones ×N, backups ×N, pool de conexiones ×N, costo ×N. Solo se justifica con requisitos regulatorios de aislamiento físico. |
| Esquema por tenant | ❌ | Mismos problemas a menor escala; soporte pobre en ORMs; los reportes globales del Super Admin se vuelven UNION de miles de esquemas. |
| **Esquema compartido + `tenant_id` + RLS** | ✅ | Migración única, costo marginal por tenant ≈ 0, reportes globales triviales. El riesgo (fuga entre tenants por un bug) se mitiga con defensa en dos capas. |

**Defensa en dos capas (obligatoria, no opcional):**

1. **Capa de aplicación:** todo request autenticado resuelve `tenant_id` desde el JWT (nunca desde el body/query). Un *Prisma Client Extension* inyecta el filtro `tenant_id` en cada consulta de modelos tenant-scoped. Ningún repositorio acepta `tenant_id` como parámetro del cliente.
2. **Capa de base de datos (RLS):** cada transacción ejecuta `SET LOCAL app.tenant_id = '<uuid>'`. Políticas RLS en todas las tablas tenant-scoped: `USING (tenant_id = current_setting('app.tenant_id')::uuid)`. El rol de conexión de la app **no** tiene `BYPASSRLS`. Aunque un bug de aplicación omita el filtro, la base no devuelve filas ajenas.

- El **Super Admin** opera con un rol de conexión distinto y endpoints separados (`/platform/*`); su acceso queda auditado.
- **Jerarquía:** `tenant (negocio) → stores (tiendas) → datos operativos`. `tenant_id` se **denormaliza** en todas las tablas operativas (aunque tengan `store_id`) para que RLS e índices no requieran joins.
- **Suspensión:** `tenants.status ∈ {ACTIVE, SUSPENDED, CANCELLED}` evaluado en guard global → un tenant suspendido recibe `403` con mensaje de contacto, sin tocar sus datos.

---

## 3. Roles, permisos y políticas de acceso

### 3.1 Modelo RBAC

- **Roles de plataforma:** `SUPER_ADMIN` (usuario con `tenant_id = NULL`, tabla y login separados del flujo tenant).
- **Roles de tenant:** `OWNER` (dueño del negocio, acceso a todas sus tiendas), `STORE_ADMIN` y `WORKER` (asignados **por tienda** vía `store_members`).
- Los permisos son **granulares y catalogados** (tabla `permissions`, seed fijo). Cada rol mapea a un set de permisos (`role_permissions`). V1 usa roles fijos; la estructura ya soporta roles personalizados como mejora futura sin cambiar el modelo.
- **Evaluación:** middleware `requirePermission('sales.void')` en la ruta + revalidación en el servicio de dominio para operaciones críticas (defensa en profundidad). La membresía se evalúa contra la tienda del recurso, no solo contra el tenant.

### 3.2 Matriz de permisos (resumen del seed)

| Permiso | SUPER_ADMIN | OWNER | STORE_ADMIN | WORKER |
|---|---|---|---|---|
| Gestionar tenants, planes, suscripciones | ✅ | — | — | — |
| Métricas y auditoría globales | ✅ | — | — | — |
| Crear/editar tiendas (dentro del plan) | ✅ | ✅ | — | — |
| Gestionar usuarios de tienda | — | ✅ | ✅ | — |
| CRUD productos, categorías, proveedores | — | ✅ | ✅ | — |
| Registrar compras | — | ✅ | ✅ | opcional* |
| Ajustes de inventario / merma | — | ✅ | ✅ | — |
| Registrar ventas | — | ✅ | ✅ | ✅ |
| Anular ventas | — | ✅ | ✅ | — |
| Abrir/cerrar caja | — | ✅ | ✅ | ✅ (su turno) |
| Retiros de caja | — | ✅ | ✅ | registra, requiere PIN admin |
| Registrar gastos | — | ✅ | ✅ | ✅ (con motivo) |
| Ver costos, márgenes, utilidades | — | ✅ | ✅ | ❌ |
| Reportes de tienda | — | ✅ | ✅ | solo su turno |
| Ver auditoría del tenant | — | ✅ | ✅ | ❌ |
| Configuración del tenant | — | ✅ | — | — |

\* activable por tienda si el dueño delega recepción de mercadería.

**Políticas transversales:**
- Nadie ve ni toca datos de otro tenant (RLS).
- `WORKER` jamás recibe campos de costo en respuestas del API (serialización por permiso, no ocultamiento en UI).
- Toda acción sensible (anulación, retiro, ajuste, cambio de precio, login fallido) queda en `audit_logs`.
- Re-autenticación (PIN) para: autorizar retiro, anular venta, ajuste negativo grande (umbral configurable).

---

## 4. Decisiones técnicas (stack)

> Regla: cada elección lista qué se descartó y por qué. Si una decisión cambia, se registra en §11.

| Área | Elección | Justificación | Alternativas descartadas |
|---|---|---|---|
| **Backend** | **Node.js 22 + Express 5 (TypeScript)** — decisión del dueño del proyecto (D-016) | Familiaridad del desarrollador (trabaja solo: la velocidad de quien escribe el código pesa más que cualquier virtud teórica del framework); Express 5 maneja promesas rechazadas nativamente (menos boilerplate de errores); ecosistema enorme. La estructura modular que NestJS impone por framework aquí se impone **por convención estricta**: `src/modules/<dominio>/{router,service}` + middlewares transversales; ningún módulo importa internals de otro. | **NestJS**: más andamiaje del que un solo dev necesita; su beneficio (disciplina) se conserva por convención. **Fastify**: más rápido, pero el cuello de botella es Postgres, no el framework HTTP; familiaridad prima. |
| **Frontend** | **React 19 + Vite (SPA); Tailwind + shadcn/ui; TanStack Query; React Router** — decisión del dueño del proyecto (D-016) | El POS es una app autenticada con estado vivo en el cliente (carrito, caja): una SPA es el modelo natural y Vite da el ciclo de desarrollo más rápido que existe. Deploy trivial como Static Site en Render. PWA (instalable, cámara) se añade sobre Vite en Fase 6 con `vite-plugin-pwa`. | **Next.js**: SSR/SEO no aportan nada a una app 100 % autenticada; añade complejidad de servidor al deploy. **Flutter/React Native**: complica impresión térmica y despliegue web; innecesario en v1. |
| **Base de datos** | **PostgreSQL 16** | RLS nativo (pilar del multi-tenant), ACID real para stock/caja, `JSONB` para diffs de auditoría, particionado declarativo para tablas de alto crecimiento, ecosistema de backups maduro (wal-g/pgBackRest). | **MySQL/MariaDB**: sin RLS — obligaría a confiar solo en la capa de aplicación. **MongoDB**: dominio claramente relacional con ledgers transaccionales. **SQLite**: no es multi-tenant server-grade. |
| **ORM** | **Prisma** | Tipado end-to-end, migraciones declarativas versionadas, *client extensions* para inyectar el scope de tenant en cada query. Con RLS: cada transacción abre con `SET LOCAL app.tenant_id`. SQL crudo (`$queryRaw`) para reportes agregados. | **TypeORM**: historial de bugs y mantenimiento irregular. **Drizzle**: buena opción (plan B ligero), ecosistema de migraciones menos maduro. **Knex/SQL puro**: productividad y seguridad de tipos muy inferiores para CRUD masivo. |
| **Autenticación** | **Propia: JWT access (15 min) + refresh token rotativo con detección de reuso; Argon2id; TOTP 2FA para OWNER y SUPER_ADMIN (fase 6)** | El costo por usuario activo de un IdP externo castiga el margen del SaaS (cada cajero es un usuario). El flujo es estándar y bien acotado. Refresh tokens en tabla → revocación por dispositivo y cierre de sesión remoto al despedir a un empleado. | **Auth0/Clerk**: costo por MAU + lock-in. **Keycloak**: correcto pero pesado de operar para un equipo pequeño. **Sesiones server-side puras**: válido, pero JWT corto + refresh da mejor encaje con PWA y balanceo. |
| **Permisos** | **RBAC con catálogo de permisos en BD y roles fijos (seed)** | Ver §3. Granularidad real desde v1, roles custom posibles después sin migración estructural. | **CASL/ABAC completo**: sobre-ingeniería v1. **Roles hardcoded sin catálogo**: cada permiso nuevo sería un deploy. |
| **Multi-tenancy** | **Esquema compartido + `tenant_id` + RLS (dos capas)** | Ver §2.2. | BD/esquema por tenant (ver tabla comparativa §2.2). |
| **Cache** | **Se pospone a Fase 4 (D-020).** Mientras el API corra en una sola instancia de Render: rate limiting en memoria (`express-rate-limit`) y cache en proceso con TTL. Redis (Render Key Value) entra cuando haya colas o más de una réplica. | No pagar ni operar Redis antes de necesitarlo (YAGNI). La verdad siempre es Postgres; el cache es descartable por diseño, así que introducirlo después no cambia arquitectura. | **Redis día 1**: costo y una pieza más que vigilar sin beneficio actual. |
| **Colas** | **Se pospone a Fase 4 (D-020).** Alertas de stock v1 se evalúan en la misma transacción del movimiento (es un `SELECT` barato). BullMQ + Redis entran cuando haya trabajos realmente pesados (exportaciones, agregados nocturnos, correos). | Ídem YAGNI: el diseño ya reserva el punto de corte (los servicios publican "eventos de dominio" internos que hoy se procesan inline y mañana encolan). | **RabbitMQ/Kafka**: potencia y costo operativo injustificados a cualquier escala prevista. |
| **Archivos** | **S3-compatible: Cloudflare R2 (o AWS S3)** | Evidencias de retiros/gastos (fotos), logos, exportaciones CSV/PDF. R2 sin costo de egreso. URLs prefirmadas; el binario nunca pasa por la BD. | **Archivos en disco del VPS**: se pierde con N réplicas y complica backups. **BYTEA en Postgres**: infla la BD y los backups. |
| **Impresión térmica** | **Doble vía: (1) impresión de navegador con CSS para 58/80 mm — universal, cero instalación; (2) agente local QZ Tray para ESC/POS crudo (corte automático, apertura de gaveta) en fase 6** | La vía CSS funciona el día 1 con cualquier impresora instalada en el SO. ESC/POS directo da la experiencia "de verdad" (corte, gaveta, velocidad) donde el cliente instale el agente. El diseño del comprobante es una plantilla única que ambas vías consumen. | **WebUSB**: solo Chrome, permisos frágiles por dispositivo, mantenimiento alto. **App puente propia**: reinventar QZ Tray. |
| **Escaneo de códigos** | **(1) Lector físico USB/Bluetooth en modo HID (teclado) — captura global de ráfagas con sufijo Enter; (2) cámara del dispositivo: `BarcodeDetector` API con fallback a ZXing-JS** | El lector HID no requiere ni un byte de integración de hardware: el POS escucha entrada rápida terminada en Enter. La cámara cubre al tendero que aún no compra lector. | **SDKs comerciales (Scandit)**: licencias caras. **Solo cámara**: más lenta que un lector de Q150 para operación intensiva. |
| **Despliegue** | **Render (web = Static Site, api = Web Service, autodeploy desde GitHub) + PostgreSQL gestionado en Aiven** — decisión del dueño del proyecto (D-016) | Cero operación para un solo dev: TLS, build y deploy automáticos con `git push`; Aiven da backups automáticos + PITR sin administrar nada. El API es stateless desde el día 1: escalar = subir de plan o añadir instancias en Render, sin re-arquitectura. | **VPS + Docker**: más control y menor costo marginal, pero horas de ops que un solo dev no tiene. **Kubernetes**: injustificado. **Serverless**: cold starts en POS + agotamiento de conexiones a Postgres. |
| **Observabilidad** | **Logs estructurados pino con `tenant_id`/`request_id` (visibles en Render Logs) + endpoint `/health`. Sentry (plan gratis) en Fase 6.** | Sin `tenant_id` en cada log, depurar "a mí no me imprime" con cientos de tiendas es imposible. Nivel mínimo viable para un dev solo; se amplía cuando haya clientes reales. | Stack completo de métricas (Prometheus/Grafana) día 1: sobre-ingeniería. |
| **Monorepo** | **npm workspaces (sin Turborepo): `apps/api`, `apps/web`, `packages/shared` (tipos, DTOs Zod, catálogo de permisos, utilidades de dinero)** | Tipos compartidos entre API y frontend eliminan una clase entera de bugs de contrato. npm workspaces viene con Node — cero herramientas extra que instalar o entender (D-017). | **pnpm+Turborepo**: mejor con equipo/CI grande; innecesario para un dev sin pipeline pesado. **Repos separados**: fricción de sincronización de contratos. |
| **Tooling de desarrollo** | **TypeScript estricto + `tsx watch` (dev) + `tsc` (build). Vitest SOLO para rutas críticas: aislamiento multi-tenant, auth, dinero/CPP, caja. Sin Husky, sin pre-commit hooks, sin CI pesado (D-017).** | Trabaja una sola persona: los hooks y pipelines protegen contra otros, y aquí no hay otros. El tipo estricto atrapa en el editor lo que un linter pre-commit atraparía tarde. Los tests se reservan para lo que puede costar dinero o filtrar datos — ahí sí son innegociables. | **ESLint estricto + Husky + CI completa**: fricción diaria sin beneficio proporcional en equipo de uno. Se reevalúa si el equipo crece (registrar en ADR). |

---

## 5. Modelo de datos

> DDL completo de referencia (PostgreSQL): [docs/schema.sql](docs/schema.sql). Este apartado explica el *porqué* de cada entidad; el SQL es la definición exacta de columnas, claves, índices y políticas RLS.

### 5.1 Convenciones

- PK: `id UUID` (v7 — ordenables por tiempo, no enumerables públicamente).
- Todas las tablas tenant-scoped llevan `tenant_id` (denormalizado) + política RLS.
- Dinero: `BIGINT` en centavos. Cantidades de stock: `NUMERIC(12,3)` (productos a granel: libras, litros).
- Soft delete solo en catálogos (`deleted_at`); los **ledgers jamás se borran ni actualizan** (protegido con trigger que rechaza `UPDATE/DELETE`).
- `created_at/updated_at` en UTC en todas las tablas.

### 5.2 Entidades por dominio

**Plataforma (sin RLS de tenant; solo Super Admin):**

| Tabla | Propósito y justificación |
|---|---|
| `plans` | Catálogo de planes: límites (`max_stores`, `max_users`), precio en centavos, flags de features. Separado de `tenants` para cambiar precios sin tocar clientes. |
| `tenants` | El negocio cliente. `status` (ACTIVE/SUSPENDED/CANCELLED) — pilar de la suspensión por mora. `settings JSONB` (régimen fiscal, `allow_negative_stock`, umbrales de PIN). |
| `subscriptions` | Historial de suscripciones del tenant (plan, periodo, estado, notas de pago). Histórico, no un campo en `tenants`: la trazabilidad de cobros lo exige. |
| `platform_users` | Super admins. Tabla separada de `users`: credenciales, políticas (2FA obligatorio) y superficie de ataque distintas. |

**Identidad (tenant-scoped):**

| Tabla | Propósito |
|---|---|
| `users` | Usuarios del tenant. `UNIQUE(tenant_id, email)`. PIN de supervisor (hash) opcional para autorizaciones en POS. |
| `stores` | Tiendas del tenant. Datos de comprobante (nombre comercial, dirección, teléfono, pie de ticket). |
| `store_members` | M:N usuario↔tienda con `role` (OWNER/STORE_ADMIN/WORKER). Un usuario puede tener roles distintos en tiendas distintas. |
| `roles`, `permissions`, `role_permissions` | Catálogo RBAC (seed). Permite auditar "quién puede qué" y habilita roles custom futuros. |
| `refresh_tokens` | Sesiones por dispositivo: rotación, detección de reuso, revocación al despedir personal. |

**Catálogo:**

| Tabla | Propósito |
|---|---|
| `categories` | Categorías de producto por tenant (jerarquía de 1 nivel; suficiente para mini market). |
| `units` | Unidades de medida (seed global + custom por tenant): unidad, libra, litro, docena… |
| `products` | Maestro por **tenant** (no por tienda): `sku` (`UNIQUE(tenant_id, sku)`), nombre, categoría, unidad, `base_price`, flags (`is_active`, vendible sin stock…). El stock NO vive aquí. |
| `product_barcodes` | 1:N — un producto puede tener varios códigos (presentaciones, códigos internos pesables). `UNIQUE(tenant_id, barcode)`. Búsqueda POS: índice directo aquí. |
| `store_products` | **Corazón del inventario**: `UNIQUE(store_id, product_id)`; `stock_qty` (materializado), `avg_cost` (CPP por tienda), `min_stock` (umbral de alerta), `price_override`. Separar producto (catálogo) de su existencia por tienda es lo que hace multi-tienda al sistema. |
| `suppliers` | Maestro de proveedores por tenant (NIT, contacto, condiciones). |
| `product_suppliers` | M:N producto↔proveedor: código del proveedor, último costo. Acelera la recepción de compras. |

**Inventario (ledger):**

| Tabla | Propósito |
|---|---|
| `inventory_movements` | **Kardex inmutable.** Cada cambio de stock es una fila: `type` (PURCHASE, SALE, SALE_VOID, ADJUSTMENT_IN/OUT, WASTE, INTERNAL_USE, RETURN_IN, TRANSFER_IN/OUT), `qty` con signo, `unit_cost`, `balance_after` (snapshot para kardex sin recomputar), referencia polimórfica (`ref_type`, `ref_id`) al documento origen, `user_id`, `note`. Particionada por mes. `stock_qty` en `store_products` es una **vista materializada lógica** de este ledger — el ledger es la verdad; una tarea nocturna verifica consistencia. |

**Ventas:**

| Tabla | Propósito |
|---|---|
| `sales` | Encabezado: `number` (correlativo por tienda), `cash_session_id`, usuario, `status` (COMPLETED/VOIDED), totales (subtotal, descuento, total, desglose informativo de IVA), y si VOIDED: `voided_by`, `voided_at`, `void_reason`, `void_authorized_by`. |
| `sale_items` | Líneas: producto, cantidad, `unit_price` (congelado), `unit_cost_at_sale` (congelado — la utilidad histórica no cambia si el costo cambia después), descuento de línea. |
| `sale_payments` | 1:N pagos por venta (CASH/CARD/TRANSFER) → soporta pago mixto; `amount_tendered`/cambio para efectivo. |
| `counters` | Correlativos transaccionales por tienda y tipo de documento (`SELECT … FOR UPDATE`). |

**Caja:**

| Tabla | Propósito |
|---|---|
| `cash_registers` | Cajas físicas por tienda (una tienda puede tener 2 turnos/terminales). |
| `cash_sessions` | Turno: `opening_amount`, quién abre/cierra, `expected_amount` (calculado al cierre), `counted_amount` (conteo físico, con detalle de denominaciones en JSONB), `difference` (sobrante/faltante), `status` (OPEN/CLOSED). Toda venta en efectivo y todo egreso exige sesión OPEN. |
| `cash_movements` | **Ledger inmutable de caja**: `type` (OPENING, SALE_IN, SALE_VOID_OUT, WITHDRAWAL, EXPENSE_OUT, DEPOSIT_IN, ADJUSTMENT), monto con signo, `reason` (obligatorio en egresos), `evidence_url`, `authorized_by` (PIN admin cuando aplica), referencia al documento origen. |

**Compras y gastos:**

| Tabla | Propósito |
|---|---|
| `purchases` | Encabezado de compra: proveedor, tienda, nº de factura del proveedor, fecha, total, usuario. `status` (RECEIVED/VOIDED). |
| `purchase_items` | Líneas: producto, cantidad, `unit_cost` → dispara recálculo de CPP y entrada al kardex. |
| `expense_categories` | Catálogo de tipos de gasto por tenant (seed inicial editable). |
| `expenses` | Gastos: tienda, categoría, monto, descripción obligatoria, `cash_session_id` opcional (si salió de caja genera `cash_movement` vinculado), evidencia. |

**Auditoría y sistema:**

| Tabla | Propósito |
|---|---|
| `audit_logs` | Append-only, particionada por mes: `tenant_id` (nullable — acciones de plataforma), actor (`user_id`/`platform_user_id`), `action` (catálogo: `sale.void`, `cash.withdrawal`, `product.price_change`…), entidad afectada, `before JSONB`/`after JSONB`, IP, user-agent. |
| `stock_alerts` | Estado de alertas activas por `store_product` (evita re-notificar); histórico de notificación. |
| `notifications` | Bandeja in-app por usuario (stock bajo, cierre con faltante, etc.). |

### 5.3 Relaciones y cardinalidades (resumen)

```
plans 1─N tenants 1─N subscriptions
tenants 1─N stores 1─N cash_registers 1─N cash_sessions 1─N cash_movements
tenants 1─N users N─M stores          (via store_members, con rol)
tenants 1─N products 1─N product_barcodes
products N─M suppliers                 (via product_suppliers)
products N─M stores                    (via store_products: stock, CPP, min_stock)
store_products 1─N inventory_movements (kardex por producto-tienda)
cash_sessions 1─N sales 1─N sale_items / sale_payments
suppliers 1─N purchases 1─N purchase_items
expense_categories 1─N expenses
```

### 5.4 Índices y restricciones clave (justificación)

- Índices compuestos **siempre con `tenant_id` primero** en tablas tenant-scoped (RLS los aprovecha).
- POS caliente: `product_barcodes(tenant_id, barcode)` UNIQUE — búsqueda por escaneo en O(1); `products` con índice trigram (`pg_trgm`) sobre nombre para búsqueda por teclado.
- Kardex: `inventory_movements(store_id, product_id, created_at DESC)`; ventas: `sales(store_id, created_at DESC)`, `sales(cash_session_id)`.
- Integridad de dinero/stock: `CHECK (stock_qty >= 0)` (relajable por tenant vía configuración A4), `CHECK` de montos ≥ 0 donde aplica, `qty <> 0` en movimientos.
- Anti-carrera de stock: decremento atómico `UPDATE store_products SET stock_qty = stock_qty - $1 WHERE id = $2 AND stock_qty >= $1` — si afecta 0 filas ⇒ stock insuficiente (sin lock explícito ni condición de carrera).
- Unicidad por tenant, nunca global: `(tenant_id, sku)`, `(tenant_id, barcode)`, `(tenant_id, email)`.
- FKs con `ON DELETE RESTRICT` en todo lo operativo (nada crítico se borra en cascada); catálogos con soft delete.

---

## 6. Flujos funcionales

### 6.1 Venta (POS)

1. Precondición: usuario con permiso `sales.create` y **sesión de caja OPEN** en su caja.
2. Escaneo (HID o cámara) o búsqueda por nombre → cache Redis / índice de barcode → agrega línea con precio vigente (override de tienda si existe).
3. Totales en vivo: subtotal − descuentos = total (IVA incluido; desglose informativo).
4. Cobro: uno o varios `sale_payments`; efectivo calcula cambio.
5. **Transacción única:** correlativo (`counters` FOR UPDATE) → `sales` + `sale_items` (con `unit_cost_at_sale` copiado del CPP) + `sale_payments` → decremento atómico de stock por línea → `inventory_movements` (SALE) → `cash_movements` (SALE_IN por la parte en efectivo) → `audit_logs`. Cualquier fallo revierte todo.
6. Post-commit: impresión del comprobante (CSS o ESC/POS); si falla la impresión la venta NO se revierte (reimpresión disponible).
7. Si al decrementar stock una línea afecta 0 filas y el tenant no permite negativo → rollback y error claro con el producto exacto.

**Anulación:** permiso `sales.void` (o PIN admin) + motivo → `status=VOIDED`, movimientos compensatorios de inventario (SALE_VOID) y de caja (SALE_VOID_OUT en la sesión abierta actual, con referencia cruzada si la original ya cerró). Nada se borra.

### 6.2 Caja

1. **Apertura:** usuario declara `opening_amount` contado → `cash_sessions` OPEN + `cash_movements` OPENING. Una sola sesión OPEN por caja (índice parcial único).
2. **Operación:** ventas en efectivo suman; retiros (motivo + PIN admin si es trabajador), gastos pagados de caja y depósitos generan movimientos firmados por usuario.
3. **Cierre:** sistema calcula `expected = apertura + Σ entradas − Σ salidas`; usuario cuenta físico (opcionalmente por denominaciones) → `difference` = contado − esperado; sesión CLOSED (inmutable). Diferencias fuera de umbral notifican al admin.
4. **Corte diario** = reporte agregado de las sesiones del día por tienda.

### 6.3 Compra (entrada de inventario)

1. Admin selecciona proveedor + tienda destino; agrega líneas (escaneo o búsqueda; sugiere último costo del proveedor).
2. **Transacción:** `purchases` + `purchase_items` → por línea: **CPP nuevo** = `(stock_actual × cpp_actual + qty × costo) / (stock_actual + qty)` → actualiza `store_products` (stock y `avg_cost`) → `inventory_movements` (PURCHASE) → auditoría.
3. Producto nuevo del proveedor → alta rápida inline (permiso `products.create`).
4. Anulación de compra: compensatoria, con recálculo de CPP y validación de stock disponible.

### 6.4 Ajustes, merma y consumo interno

- Tipos: ADJUSTMENT_IN/OUT (conteo físico), WASTE (merma/vencido), INTERNAL_USE (consumo propio), RETURN_IN (devolución de cliente — repone stock).
- Siempre: motivo obligatorio, permiso de admin, kardex + auditoría. Ajustes negativos grandes (umbral configurable) exigen PIN.

### 6.5 Proveedores

- CRUD (soft delete solo sin compras asociadas; con historial → inactivar).
- Ficha: historial de compras, productos suministrados, último costo, total comprado por periodo.

### 6.6 Usuarios y acceso

- OWNER/STORE_ADMIN crea usuarios y los asigna a tiendas con rol. Alta → invitación con contraseña temporal + cambio forzado.
- Baja de personal: desactivar usuario → revoca todos sus refresh tokens (efecto inmediato en todos sus dispositivos).
- Login: email+contraseña (Argon2id), rate limit por IP y por cuenta, lockout progresivo, todo intento auditado.

### 6.7 Alertas de stock

- Al confirmar cualquier movimiento que baje stock: job BullMQ evalúa `stock_qty <= min_stock` → crea/actualiza `stock_alerts` (sin duplicar) → notificación in-app (email/WhatsApp como mejora futura). La alerta se cierra sola cuando el stock se recupera.

### 6.8 Auditoría (transversal)

- Un helper de auditoría (`audit(tx, …)`) invocado explícitamente por cada servicio registra las acciones del catálogo auditable **dentro de la misma transacción** del cambio (una acción sin su log no puede committear). Explícito y no "mágico" por interceptor: en Express la llamada visible en el servicio es más fiable y más fácil de revisar (D-019).
- Los ledgers (`inventory_movements`, `cash_movements`) son auditoría de dominio por sí mismos; `audit_logs` cubre el resto (quién, qué, antes/después, desde dónde).
- Super Admin: vista global filtrable por tenant/tienda/usuario/acción/fecha.

---

## 7. Validaciones y reglas de integridad

**En base de datos (última línea de defensa):**
- RLS en toda tabla tenant-scoped; rol de app sin `BYPASSRLS`.
- Triggers que rechazan `UPDATE/DELETE` en `inventory_movements`, `cash_movements`, `audit_logs` y `sales` ya commiteadas (solo transición de status permitida vía función).
- `CHECK`s: stock ≥ 0 (según config), montos ≥ 0, `qty ≠ 0`, `difference = counted − expected`.
- Unicidad tenant-scoped e índice parcial único: una sesión OPEN por caja.
- FKs `ON DELETE RESTRICT` en datos operativos.

**En aplicación (dominio):**
- DTOs validados con Zod en el borde (`packages/shared` — mismas reglas en front y back).
- Venta exige sesión de caja OPEN del propio usuario; cierre de caja exige que no haya ventas en vuelo.
- Anulación/retiro/ajuste exigen motivo no vacío (mín. longitud) y permiso/PIN.
- Correlativos solo desde `counters` transaccional.
- Recepción de compra no acepta costos ≤ 0; venta no acepta precio < 0; descuento ≤ subtotal.
- Idempotencia en POS: `client_op_id` UUID por operación de venta — reintentos de red no duplican ventas.

**Job de consistencia (nocturno):** recomputa stock desde el kardex y lo compara con `store_products.stock_qty`; discrepancias → alerta interna (nunca auto-corrige en silencio).

---

## 8. Seguridad y escalabilidad

**Seguridad:**
- TLS en todo (lo gestiona Render, HSTS activo).
- Refresh token: **v1 en `localStorage`** con rotación + detección de reuso (revoca la familia completa al detectar un token viejo). Cookie `httpOnly` compartida no es viable en Render: `onrender.com` está en la Public Suffix List, así que Static Site y Web Service no pueden compartir cookies (D-021). Al tener dominio propio (app y api bajo el mismo sitio) se migra a cookie `httpOnly/secure/sameSite`.
- Argon2id; rate limiting (Redis) por IP+cuenta; lockout progresivo; 2FA TOTP para OWNER/SUPER_ADMIN (fase 6).
- Validación de entrada en el borde (Zod) + queries parametrizadas (Prisma) → SQLi cubierto; CSP y sanitización → XSS; CSRF no aplica en v1 (API con Bearer, sin cookies — ver D-021).
- Secretos en variables de entorno inyectadas por el orquestador (nunca en repo); rotación documentada.
- Backups: WAL continuo + snapshot diario, retención 30 días, **restore ensayado** mensualmente; cifrado at-rest.
- Cabeceras de seguridad (helmet), dependencias auditadas en CI (`pnpm audit`, Dependabot).
- Datos personales mínimos (nombre, email, teléfono) — sin datos sensibles de consumidores finales en v1.

**Escalabilidad:**
- API stateless → réplicas horizontales tras LB sin cambios de código.
- Lecturas pesadas (reportes) → réplica de lectura de Postgres cuando el volumen lo pida; agregados diarios precalculados (`daily_store_stats`) por job nocturno para dashboards instantáneos.
- Particionado mensual de `inventory_movements` y `audit_logs` (las dos tablas que crecen sin límite): el diseño lo contempla ([docs/schema.sql](docs/schema.sql)), pero se aplica vía migración SQL **cuando el volumen lo amerite** — las consultas ya filtran por fecha, así que activarlo después no rompe nada (D-020). Archivado de particiones > 24 meses a storage frío.
- Cache de catálogo POS en Redis con invalidación por evento de cambio de producto.
- Límites por plan (tiendas, usuarios) aplicados en dominio → el crecimiento comercial no degrada tenants vecinos; rate limit por tenant contra vecinos ruidosos.

---

## 9. Plan de implementación por fases

> Cada fase termina con sus criterios cumplidos y `CLAUDE.md` actualizado. No se inicia una fase con la anterior incompleta.

**Fase 0 — Fundaciones (la más crítica) — ✅ COMPLETADA 2026-07-31**

> **Qué se implementó y evidencia:** monorepo npm workspaces (`apps/api` Express 5 + TS, `apps/web` React 19 + Vite, `packages/shared` con permisos/DTOs Zod/utilidades de dinero). Dos migraciones Prisma: `init_platform_identity` (11 tablas de plataforma + identidad + auditoría) y `rls_security` (rol `app_runtime` sin BYPASSRLS, RLS + FORCE con política `tenant_isolation` en tenants/subscriptions/users/stores/store_members/audit_logs, política `admin_bypass` solo para el rol de migraciones, `audit_logs` append-only por trigger). Auth completa (login tenant y plataforma, refresh rotativo con detección de reuso que revoca la familia, logout, `/me`), RBAC por middleware + catálogo seedeado, suspensión de tenant con cache TTL 60 s e invalidación inmediata, auditoría transaccional (D-019). Seeds idempotentes (super admin, 2 planes, 2 tenants demo con owner/worker/tienda; `SEED_DEMO_TENANTS=false` en prod). **14/14 tests en verde** (suite de aislamiento en dos capas + auth/suspensión), typecheck limpio en api y web, y login end-to-end verificado en navegador contra el dashboard. Deploy documentado en [docs/deploy.md](docs/deploy.md).
> **Impacto:** las fases 1+ heredan tenancy, permisos y auditoría resueltos; los módulos nuevos solo agregan `router + service` y sus tablas con la misma política RLS (la migración deja `ALTER DEFAULT PRIVILEGES` listo para tablas futuras).

- **Objetivo:** esqueleto sobre el que todo lo demás es "solo features".
- **Componentes:** monorepo npm workspaces (`apps/api`, `apps/web`, `packages/shared`), esquema base (plataforma + identidad) con migraciones Prisma, RLS activo con **rol de runtime sin BYPASSRLS** (dos connection strings: runtime y admin/migraciones), helpers Prisma de contexto de tenant, auth completa (login, refresh rotativo con detección de reuso, revocación por dispositivo), RBAC (middleware + seed de permisos), helper de auditoría transaccional, seeds (super admin + 2 tenants demo con tiendas y usuarios), logging pino, tests de aislamiento y auth (vitest), esqueleto web con login funcional.
- **Dependencias:** ninguna. **Riesgos:** diseñar mal la tenancy aquí contamina todo — mitigación: **tests de aislamiento automatizados** (tenant A jamás lee/escribe datos de B, con y sin filtro de app, probando que RLS solo también protege).
- **Criterios de finalización:** dos tenants demo con usuarios; suite de aislamiento en verde; login/refresh/revocación probados; auditoría registrando; login end-to-end desde la web local; pasos de deploy a Render/Aiven documentados.

**Fase 1 — Catálogo e inventario — ✅ COMPLETADA 2026-07-31**

> **Qué se implementó y evidencia:** migración `catalog_inventory` (categories, units con seed global GT, products, product_barcodes, store_products, inventory_movements) con el mismo patrón RLS de Fase 0 y **kardex inmutable por trigger**. Núcleo de dominio en `movements.service.ts`: `applyMovement` (decremento atómico `UPDATE … WHERE stock_qty + qty >= 0 RETURNING` → sin carreras, `balance_after` exacto tomado del RETURNING) y `applyCostedEntry` (CPP ponderado con `FOR UPDATE`; lo reutilizará compras en Fase 3). API: CRUD de productos con categoría al vuelo y stock inicial, múltiples códigos de barras, config por tienda (mínimo/override/activo), ajustes (entrada/salida/merma/consumo, motivo obligatorio + validación de decimales por unidad + `allow_negative_stock` del tenant), kardex paginado con costos ocultos al WORKER, low-stock, **import CSV** con savepoint por fila (una fila mala no arruina el lote) y **1,000 productos en 3.1 s** (criterio < 30 s). Job de reconciliación `npm run check:stock` (reporta, nunca corrige). UI: página Productos (selector de tienda, búsqueda, alta, ajuste, kardex, import CSV). **29/29 tests** — incluye concurrencia (20 salidas paralelas sobre stock 10 → exactamente 10 éxitos, stock 0, cero discrepancias), CPP verificado, inmutabilidad del kardex a nivel BD y auditoría de cambio de precio con antes/después.
> **Fix notable:** refresh del frontend ahora es *single-flight* — dos refresh paralelos (StrictMode o requests simultáneos con 401) hacían que la detección de reuso revocara la sesión legítima.
> **Impacto:** Fase 2 (POS) consume `applyMovement` tal cual para ventas; Fase 3 (compras) consume `applyCostedEntry`; el patrón de import CSV sirve de plantilla para futuros imports.

- **Objetivo:** el tendero carga su tienda.
- **Componentes:** CRUD productos/categorías/unidades/códigos de barras, `store_products`, ajustes/merma/consumo con kardex, vista kardex por producto, importación CSV inicial de productos.
- **Dependencias:** F0. **Riesgos:** modelar mal producto-vs-tienda — ya resuelto en diseño (§5.2).
- **Criterios:** kardex refleja todo movimiento con `balance_after` correcto; job de consistencia en verde; import CSV de 1,000 productos < 30 s.

**Fase 2 — POS y caja (corazón del producto) — ✅ COMPLETADA 2026-07-31**

> **Qué se implementó y evidencia:** migración `sales_cash` (cash_registers, cash_sessions, cash_movements, counters, sales, sale_items, sale_payments) con RLS, índice único parcial "una sesión OPEN por caja", ledger de caja append-only, items/pagos inmutables y **trigger `sales_guard`**: en `sales` solo existe la transición COMPLETED→VOIDED tocando únicamente columnas de anulación — verificado a nivel BD. **Venta transaccional** (`sales.service.ts`): correlativo atómico por tienda (`INSERT … ON CONFLICT … RETURNING`), precios del servidor (override por tienda), stock vía `applyMovement` con **CPP congelado** en `unit_cost_at_sale`, pagos que deben cuadrar exactamente (mixtos soportados, cambio calculado), efectivo a caja como SALE_IN, IVA informativo por régimen (12/112 ó 5/105), **idempotencia por `client_op_id`** (reintento devuelve la venta existente, probado también en carrera de doble submit). Las ventas toman FOR SHARE sobre la sesión y el cierre FOR UPDATE → **el arqueo nunca pierde movimientos en vuelo**. **Anulación** compensatoria: repone kardex (SALE_VOID), devuelve efectivo (SALE_VOID_OUT en la sesión abierta — original o actual), exige permiso o **PIN de supervisor** (`pin.service.ts`, registra `authorizedBy`). **Caja**: apertura/cierre con arqueo (`expected = Σ movimientos`, `difference = contado − esperado`), retiros con motivo + PIN + validación de efectivo disponible, depósitos. UI: pantalla **POS** (input de escaneo compatible con lector HID, carrito, pago con cambio, comprobante), página **Caja** (turno, movimientos, retiros/depósitos, cierre con arqueo, ventas del turno con anulación y reimpresión) y **comprobante 58/80 mm** vía CSS `@media print`. **39/39 tests** — incluye 10 ventas paralelas con correlativos únicos, arqueo al centavo (esperado 0 tras anulación; faltante de Q5.00 detectado exacto) e inmutabilidad de los tres ledgers. Verificado E2E en navegador: abrir caja Q200 → escanear por código de barras → vender Q14.50 con cambio Q35.50 → comprobante No. 15 → caja esperado Q214.50 → cierre "cuadre exacto ✔".
> **Impacto:** Fase 3 reutiliza `insertCashMovement` (EXPENSE_OUT para gastos desde caja) y `applyCostedEntry` (compras → CPP); Fase 4 lee todo de ledgers ya consistentes.

- **Objetivo:** vender de verdad en mostrador.
- **Componentes:** pantalla POS (teclado + lector HID), apertura/cierre/arqueo de caja, venta transaccional completa (§6.1), pagos mixtos, anulación con compensaciones, retiros/gastos de caja con PIN, comprobante imprimible (vía CSS 58/80 mm), reimpresión, idempotencia `client_op_id`.
- **Dependencias:** F1. **Riesgos:** carreras de stock y doble cobro — mitigación: decremento atómico + idempotencia + tests de concurrencia.
- **Criterios:** venta completa < 10 s de principio a fin; arqueo cuadra al centavo en pruebas de turno completo; anulación deja inventario y caja exactamente compensados.

**Fase 3 — Compras, proveedores y gastos — ✅ COMPLETADA 2026-07-31**

> **Qué se implementó y evidencia:** migración `suppliers_purchases_expenses` (suppliers, product_suppliers, purchases, purchase_items, expense_categories, expenses) con RLS, `purchase_items` inmutables, **trigger `purchases_guard`** (solo RECEIVED→VOIDED) y gastos sin DELETE. **Recepción de compras** en una transacción: líneas + `applyCostedEntry` (recálculo de CPP) + upsert de `product_suppliers` (último costo por proveedor) + auditoría. **Anulación con reversa exacta de CPP**: nueva `applyCostedExit` en el núcleo de inventario deshace la ponderación usando el costo de la compra anulada (`cpp' = (stock×cpp − qty×costo)/(stock−qty)`), y exige stock suficiente SIEMPRE — si parte de la mercadería ya salió, la compra no puede anularse (probado). **Gastos**: justificación obligatoria, opcionalmente pagados desde la caja abierta (EXPENSE_OUT en el ledger de la sesión con validación de fondos — impacta el arqueo al centavo, probado), monto inmutable (solo categoría/descripción editables, con auditoría antes/después), trabajador puede registrar pero no editar. Nuevo permiso `expenses.categories` (OWNER/STORE_ADMIN). El módulo de compras entero exige `purchases.receive` — un WORKER no ve costos de compra (A10). UI: páginas Compras (recepción multi-línea con búsqueda de productos, anulación), Gastos (con "pagar desde caja abierta") y Proveedores (CRUD + inactivación si tiene historial). **47/47 tests** — CPP contra casos a mano ((10×500+10×700)/20=600; (20×600+30×800)/50=720), reversa de anulación exacta (600→500), compra de 50 líneas < 1 s (criterio 5 s), arqueo con gasto de caja cuadrando a Q0.00. Verificado E2E en navegador: compra de 10 Maseca a Q7.00 → stock 24→34, CPP 620→**644** centavos (mano: 21880/34), tenant B intacto.
> **Impacto:** el ciclo operativo completo (comprar → vender → cuadrar caja → gastar) está cerrado; Fase 4 solo lee de ledgers consistentes.

- **Objetivo:** ciclo completo de reposición y costo real.
- **Componentes:** CRUD proveedores, recepción de compras con recálculo CPP, `product_suppliers`, gastos con categorías y evidencia (S3), anulación de compra.
- **Dependencias:** F1 (kardex), F2 (gastos desde caja). **Riesgos:** CPP con compras retroactivas — v1 solo permite compra a fecha actual (decisión D-011).
- **Criterios:** CPP verificado contra casos calculados a mano; compra de 50 líneas < 5 s; evidencias subiendo a S3 con URLs prefirmadas.

**Fase 4 — Reportes y alertas — ✅ COMPLETADA 2026-08-01**

> **Qué se implementó y evidencia:** migración `alerts_notifications_stats` (stock_alerts con índice parcial "una alerta ACTIVE por producto-tienda", notifications, daily_store_stats) con RLS. **Módulo de reportes** (`reports.service.ts`): dashboard con KPIs y serie diaria, utilidades por producto con margen, ventas agrupables por día/usuario/categoría/producto/tienda, gastos por tipo, sesiones de caja con arqueos, inventario valorizado, stock bajo, compras por proveedor, ventas anuladas, resumen financiero por tienda y auditoría filtrable (con vista de solo acciones críticas). Todo sale de los **ledgers**, nunca de campos recalculados. **Zona horaria explícita**: el bucketing por día usa `AT TIME ZONE 'America/Guatemala'` — un corte de las 23:30 pertenece a su día local, no al siguiente día UTC. **Alertas de stock** evaluadas dentro de la transacción del movimiento (`alerts.ts`, D-020: sin colas): episodios únicos, notificación in-app a los admins solo al ABRIR el episodio (anti-spam), resolución automática al reponer. **Exportación CSV** con BOM UTF-8 (sin él Excel en Windows destroza las tildes) y escapado de comas/comillas. **Agregados diarios** recomputados de forma idempotente desde los ledgers — correrlo dos veces da el mismo resultado, no hay drift posible. UI: dashboard con stat tiles, gráfico de barras de ventas por día (una sola serie, color validado ≥3:1, tooltip por barra, tope de ancho de barra) y lista de stock bajo; página de Reportes con selector, rango de fechas y descarga CSV; campana de notificaciones en la barra. **68/68 tests** — reconciliación contra los ledgers y contra valores a mano (ventas Q220.00, costo Q145.00, utilidad Q75.00, ticket Q110.00), coherencia entre las 5 agrupaciones (todas suman igual), arqueo de caja cuadrando con el ledger, idempotencia de agregados, ciclo completo de alertas (abre→no duplica→resuelve→reabre) y rendimiento < 2 s. Verificado E2E en navegador: dashboard mostró Q1,889.50 / 52 ventas / utilidad Q839.30, **idéntico a la consulta SQL directa sobre el ledger**; resumen financiero con aritmética correcta por tienda; CSV descargado con BOM verificado byte a byte (`EF BB BF`).
> **Impacto:** cierra la promesa funcional del producto para el dueño. Fase 5 (plataforma) reutiliza el patrón de reportes para las métricas globales del Super Admin.

- **Objetivo:** el dueño ve su negocio sin estar en la tienda.
- **Componentes:** dashboard por tienda, reportes: ventas (fecha/usuario/categoría/tienda), utilidades por producto, gastos por tipo, movimientos de caja, ventas anuladas, inventario y stock bajo, compras por proveedor; exportación CSV; alertas de stock (job + notificaciones in-app); agregados `daily_store_stats`.
- **Dependencias:** F2, F3. **Riesgos:** reportes lentos — mitigación: agregados precalculados + índices dedicados + réplica de lectura si hace falta.
- **Criterios:** cualquier reporte de un mes de datos < 2 s; cifras cuadran contra los ledgers en tests de reconciliación.

**Fase 5 — Panel de plataforma (SaaS) — ✅ COMPLETADA 2026-08-01**

> **Qué se implementó y evidencia:** sin migración nueva — el modelo de Fase 0 ya lo soportaba, esta fase es la operativa. **Onboarding en una transacción** (`onboarding.service.ts`): tenant + dueño + tienda + caja + suscripción de prueba + categorías de gasto, devolviendo una **contraseña temporal legible por teléfono** (sin caracteres ambiguos: el super admin se la dicta al cliente por WhatsApp) que solo se muestra una vez y obliga a cambiarla al primer ingreso. **Planes** (CRUD con auditoría antes/después) y **suscripciones** que extienden desde el vencimiento vigente —renovar temprano no regala ni quita días— y **reactivan automáticamente** al cliente suspendido por mora al registrar el pago. **Métricas globales**: clientes por estado, MRR de suscripciones vigentes, volumen transado por los clientes (la métrica que dice si la plataforma se usa de verdad, no solo si hay altas), escala y una lista de **clientes que requieren atención** (sin suscripción, vencida, por vencer o sin ventas en 14 días). **Auditoría global** cruzando tenants, resolviendo nombres sin FKs (audit_logs es append-only y debe sobrevivir al borrado lógico de cualquier entidad). **Impersonación "ver como tenant" (D-028)**: token de 15 minutos, **solo lectura** (cualquier método distinto de GET → 403), sin refresh token, motivo obligatorio, auditada con `impersonating=true`, y funciona sobre tenants suspendidos (para eso es soporte) mientras el dueño real sigue bloqueado. UI: panel con tiles de métricas, listado de clientes, ficha con actividad real e historial de suscripciones, formulario de alta con sugerencia de identificador (maneja tildes y ñ), y **banner ámbar permanente** en la app de tienda durante la sesión de soporte. **85/85 tests**. Verificado E2E en navegador: alta de cliente devolviendo credenciales, métricas reales (MRR Q1,600.00, 98 ventas, 5 clientes), impersonación con lectura 200 / escritura 403 / panel de plataforma 403, y salida del modo soporte limpiando la sesión.
> **Impacto:** el negocio SaaS ya es operable de punta a punta. Fase 6 se concentra en hardening y experiencia de hardware en tienda.

- **Objetivo:** operar el negocio SaaS.
- **Componentes:** panel Super Admin: CRUD tenants/planes/suscripciones, suspensión/reactivación (guard global), métricas globales, auditoría global, impersonación auditada ("ver como tenant" con banner y registro).
- **Dependencias:** F0 (el modelo ya existe; esto es la UI/operativa). **Riesgos:** impersonación mal auditada — cada acción impersonada se marca en `audit_logs`.
- **Criterios:** suspender un tenant lo bloquea en < 1 min sin afectar a otros; onboarding de tenant nuevo < 5 min.

**Fase 6 — Hardening y experiencia de tienda — ✅ COMPLETADA 2026-08-01** (con un criterio abierto, ver abajo)

> **Qué se implementó y evidencia:**
> **2FA TOTP** para dueños y super admins: QR generado en el servidor (jamás se manda el secreto a un servicio externo), activación que exige probar un código real, **8 códigos de recuperación de un solo uso** hasheados con Argon2id (un tendero que pierde el teléfono no puede perder su negocio), login en dos pasos con token de desafío de 5 min que no sirve como token de acceso, tolerancia de ±30 s a relojes desfasados, y desactivación que exige contraseña **y** segundo factor. El secreto vive en `user_totp`, tabla negada por completo al rol de runtime (D-033).
> **Escáner por cámara**: `BarcodeDetector` nativo con carga diferida de ZXing como respaldo (chunk aparte: quien use lector físico no paga su peso), cámara trasera por defecto, manejo de permiso denegado y apagado garantizado de la cámara al cerrar.
> **Impresión ESC/POS** vía QZ Tray con corte parcial y apertura de gaveta, caída limpia a impresión por navegador si el agente no está. 7 pruebas sobre los bytes exactos.
> **PWA** instalable con service worker; **el API nunca se cachea** (D-032: un POS que muestra stock viejo es peor que uno que avisa "sin conexión"), indicador de conexión y **reintento automático ante cortes de red conservando el `client_op_id`** — el criterio "reintenta y no duplica ventas" queda probado.
> **Ensayo real de respaldo y restauración** ([docs/respaldos.md](docs/respaldos.md)): se respaldó y restauró la base completa; conteos y totales idénticos, y —lo que suele olvidarse— **las 28 tablas con RLS, 56 políticas, 9 triggers y los permisos del rol de runtime viajaron intactos**, con prueba funcional de aislamiento sobre la base restaurada.
> **Prueba de carga real** ([scripts/load-test.ts](apps/api/scripts/load-test.ts)): **131.9 ventas/s** con 20 cajas simultáneas y 0 fallos; en el escenario realista de una tienda (3 cajas) la latencia mediana es de **21 ms**. Cada corrida verifica además que el dinero cuadre: correlativos únicos, efectivo = ventas, stock exacto y kardex sin discrepancias. Contexto: el volumen proyectado (1,000 tiendas × 500 ventas/día) son ~6 ventas/s — hay ~20× de margen en una sola instancia.
> **Revisión de seguridad** ([docs/seguridad.md](docs/seguridad.md)) con 17 pruebas automatizadas y **5 hallazgos corregidos**, detallados abajo.
> **118 tests en el API + 11 en la web**, todos en verde.
>
> **Hallazgos corregidos durante el hardening** (el valor real de esta fase):
> 1. El límite de intentos de login era **por IP y compartido con el 2FA**: en una tienda todos los cajeros salen por una sola conexión, así que tres compañeros equivocándose en el cambio de turno dejaban al cuarto **sin poder entrar con clientes esperando**. Ahora hay cubos separados por cuenta, por conexión y por desafío (D-034).
> 2. JSON malformado → **500** en vez de 400. 3. Cuerpo demasiado grande → **500** en vez de 413. 4. Identificador inválido en la URL → **500** en cualquier endpoint (un escáner automático llenaba el monitoreo de "errores internos" falsos). Los tres corregidos con mapeo explícito de errores.
> 5. Restringir `users.totp_secret` por columna **rompía la autorización por PIN de supervisor** — el secreto se movió a su propia tabla (D-033).
>
> **Criterio abierto, con honestidad:** "corte automático verificado en al menos 2 marcas reales de impresora" **no se cumplió** — requiere hardware físico. Lo verificado son los comandos generados; la matriz de impresoras está lista para llenarse en [docs/impresion.md](docs/impresion.md). Igualmente, `npm audit` reporta un aviso alto en react-router **sin versión corregida publicada**, cuya ruta vulnerable (modo RSC) no es alcanzable en esta SPA — aceptado y documentado con fecha de revisión.

- **Objetivo:** calidad de producto comercial.
- **Componentes:** escáner por cámara (BarcodeDetector/ZXing), ESC/POS vía QZ Tray (corte, gaveta), PWA pulida (instalable, tolerancia a micro-cortes), 2FA TOTP, ensayo de restore de backups, pruebas de carga, revisión de seguridad (checklist OWASP ASVS nivel 1–2).
- **Dependencias:** F2–F5. **Criterios:** impresión con corte automático en al menos 2 marcas de impresora reales; PWA reintenta y no duplica ventas ante corte de red simulado.

**Fase 7 — Correcciones de auditoría e interfaz definitiva — ✅ COMPLETADA 2026-08-01**

> **Objetivo:** cerrar los defectos encontrados en la auditoría del código y darle al producto la cara con la que se vende.
>
> **Los cuatro hallazgos, corregidos y con prueba:**
> 1. **2FA inutilizable desde la aplicación.** El servidor respondía `requiresTwoFactor` pero la web siempre esperaba una sesión: quien activara la verificación en dos pasos **quedaba fuera de su propio negocio**. Ahora el ingreso es de dos pantallas, y el token de desafío no sirve como sesión.
> 2. **Faltaba comprobar la tienda en las mutaciones sensibles.** El permiso decía *qué* puede hacer alguien, pero no *dónde*: un encargado con permiso de caja podía retirar efectivo, anular ventas o editar gastos de **otra sucursal** conociendo el identificador. La comprobación se puso en los **servicios**, no en las rutas, para que proteja también a cualquier llamador futuro.
> 3. **Los descuentos inflaban los reportes.** Las líneas de venta no llevan el descuento (vive en el encabezado), así que sumar `line_total` reportaba el bruto. Ahora una sola fórmula reparte el descuento en proporción a cada línea: exacta a nivel de venta y justa a nivel de producto. Probado con una venta de Q200.00 con 10 % de descuento — se reporta Q180.00 en las cinco agrupaciones, en el resumen financiero y en los agregados diarios.
> 4. **El logout de plataforma no revocaba nada.** Solo borraba el navegador; si el token se había copiado, seguía sirviendo. Ahora revoca en el servidor.
>
> **Ingreso por usuario (D-036).** Un cajero de barrio no siempre tiene correo, y teclear una dirección larga en cada turno es fricción real frente al cliente. Se agregó `username` único con respaldo automático desde el correo existente; el correo se sigue aceptando para no romper integraciones.
>
> **Interfaz definitiva.** Dirección: *vidrio oscuro de precisión* — superficies casi negras translúcidas, bordes de un píxel que captan la luz, halos del acento muy diluidos y grano sutil para evitar el banding en pantallas baratas. Tipografía Bricolage Grotesque para títulos, IBM Plex Sans para la interfaz e **IBM Plex Mono tabular para todo el dinero**, que es lo que un cajero lee ocho horas al día. **Sin un solo emoji**: juego de iconos propio de trazo 1.6 px sobre rejilla de 24, que hereda el color del tema (en Windows los emojis se pintan de un color que ningún tema puede corregir). **Selector de apariencia** con dos ejes que el usuario combina: cuatro fondos oscuros (Grafito, Carbón, Pizarra, Oliva) y seis acentos encabezados por la familia anaranjada (Ámbar, Brasa, Durazno) más Jade, Acero y Arena; se guarda por equipo y se aplica antes del primer pintado. Incluye un interruptor para **apagar el efecto vidrio** en las computadoras lentas que son la norma en tienda.
>
> **Defectos de interfaz encontrados y corregidos durante la verificación en navegador:** el formulario de ingreso recargaba la página porque la primitiva de panel no reenviaba `onSubmit`; y los modales salían recortados por quedar atrapados en el contexto de apilamiento de la barra fija — ahora se renderizan en un portal.
>
> **Verificación:** 132 pruebas en el API y 11 en la web, todas en verde; compilación de producción correcta. En navegador: ingreso con usuario, cambio de tema aplicándose al instante en toda la interfaz, y venta completa de Q13.50 con Q20.00 recibidos → cambio Q6.50 y comprobante No. 128.
>
> **Segunda pasada de interfaz (mismo día, sobre comentarios del dueño).** La tipografía se cambió a **Outfit + Manrope** y el dinero dejó la monoespaciada: mantiene las cifras tabulares —que es lo que alinea las columnas— pero se lee como parte de la aplicación y no como una terminal (D-042). El icono de caja registradora se sustituyó por una **marca propia**, el toldo de una tienda de barrio, que a 32 px se reconoce de inmediato (D-043). Los iconos pasaron a **dúotono**: silueta rellena suave más el trazo encima, que es lo que los separa de un pictograma genérico (D-040). Los dos dashboards se rearmaron alrededor de **una cifra protagonista** —lo vendido y lo que quedó, con su margen; el ingreso recurrente en el panel de plataforma— con los indicadores secundarios debajo y el stock bajo mostrando una barra proporcional que revela de un vistazo qué reposición urge. Y el **ingreso quedó unificado** (D-041): desapareció el enlace de "¿administra la plataforma?" y el mismo formulario lleva al tendero a su tienda y al super admin a su panel.

**Alta de productos por código de barras — ✅ 2026-08-02**

> Pedido del dueño tras probar el producto. Hasta ahora el código de barras era un campo más del formulario de alta; el flujo real de una tienda es al revés: el tendero saca el producto de la bolsa del proveedor, lo pasa por el lector y **desde ahí** lo da de alta.
>
> Nuevo endpoint `GET /api/products/barcode/:code` de coincidencia **exacta**. No sirve reutilizar la búsqueda del catálogo: esa hace `contains` sobre el nombre, así que un código que aparece dentro de otro texto daría un falso positivo y el tendero terminaría con dos fichas del mismo producto (probado explícitamente).
>
> En la pantalla de Productos, el botón **Escanear código** abre un campo autoenfocado (el lector HID escribe ahí y termina en Enter, atendido de forma explícita para no depender del envío implícito del formulario) con respaldo de cámara. Según lo que devuelva el código:
> - **Ya registrado** → muestra producto, precio y existencia en la tienda, con acceso directo a ajustar.
> - **Código nuevo** → dos salidas. Crear el producto con el código ya prellenado, o —y esta es la que evita el problema de verdad— **asignarlo a un producto que ya existe**: quien cargó su catálogo por CSV no tiene códigos, y sin esta opción crearía una ficha duplicada por cada producto que escanee.
>
> Un código no se puede repetir y el error **dice a qué producto pertenece** ("El código 7401… ya pertenece a Maseca 1lb (MASECA-1)"): el mensaje genérico de conflicto no le sirve a alguien que tiene el producto en la mano. La lista de productos ahora muestra el código bajo el SKU.
>
> **138 pruebas en el API** (6 nuevas: coincidencia exacta, 404 como señal de alta, ausencia de falsos positivos, código duplicado con nombre del dueño, vinculación a producto existente y aislamiento entre tenants) y 11 en la web. Verificado en navegador: código conocido → Maseca 1lb Q 8.50 con 33 en existencia; código nuevo → alta prellenada → Jabón Rey 300g creado → el mismo código lo encuentra con sus 24 unidades; y un tercer código vinculado a Agua pura 500ml, que pasó a tener dos códigos.

**Cambio de contraseña — ✅ 2026-08-08**

> Hueco encontrado durante el despliegue real, y de los serios: el alta de un cliente marcaba `mustChangePassword = true` y la documentación decía "cambio forzado al primer ingreso", pero **el endpoint nunca existió**. El dato se mostraba y nada más. En la práctica, cada tendero se quedaba para siempre con la contraseña que el super admin le dictó por teléfono — una credencial que conocen dos personas.
>
> `POST /api/auth/password` sirve a cuentas de tienda y de plataforma con la misma ruta (nuevo `requireSelfAuth`, que acepta ambos tipos). Exige la **contraseña actual**: sin eso, una sesión olvidada en la computadora del mostrador bastaría para apropiarse de la cuenta. Al cambiarla se **revocan todas las sesiones** y se emite una nueva para quien hizo el cambio — es lo que la gente espera de "cambié mi contraseña", y quien haya quedado dentro sale. No consulta el estado del tenant a propósito: un negocio suspendido por mora debe poder seguir cambiando su clave.
>
> Una **sesión de soporte no puede cambiar credenciales ajenas** (403). Sería apropiarse de la cuenta, y encima quedaría registrado a nombre del dueño (D-028).
>
> En la aplicación, `mustChangePassword` corta en la puerta de **todas** las rutas, no página por página. Y hay un acceso voluntario desde la barra superior.
>
> **El super admin puede elegir la contraseña inicial** del cliente (`ownerPassword` opcional en el alta) en vez de usar la generada: a veces el cliente está al teléfono y prefiere una que recuerde. En ambos casos queda marcada como temporal.
>
> **147 pruebas en el API** (9 nuevas) y 11 en la web. Verificado en navegador: la pantalla obligatoria tapa la aplicación, el cambio renueva la sesión sin pedir volver a entrar, y el cambio voluntario desde la barra funciona.

**Baja y eliminación de clientes — ✅ 2026-08-08**

> Pedido del dueño: poder retirar a un cliente que ya no quiere el servicio. Se resolvió en **dos niveles distintos**, porque mezclarlos sería un error caro.
>
> **Dar de baja (`CANCELLED`)** — un clic con motivo. Bloquea el acceso al instante, conserva todo el historial y es reversible. Es lo correcto el 99 % de las veces: el cliente deja de pagar, deja de entrar, y si vuelve el mes siguiente sus datos están ahí. El estado ya existía en el modelo desde la Fase 0 pero **no era alcanzable desde la interfaz**.
>
> **Eliminar definitivamente** — solo aparece cuando el cliente ya está dado de baja, exige **escribir su identificador** (un botón de "¿está seguro?" se acepta sin leer; escribir `dona-mari` no) y un motivo de al menos 10 caracteres.
>
> Lo interesante es que esto choca de frente con D-007: los nueve disparadores de inmutabilidad rechazan cualquier borrado de ventas, caja, kardex y bitácora, y las llaves foráneas están en `RESTRICT`. Un `DELETE` era literalmente imposible, y eso es una virtud del sistema, no un defecto.
>
> La salida es **una puerta con llave, no un boquete** (D-046): los disparadores permiten el borrado solo si la transacción declara `app.purge_tenant` **y** el rol que ejecuta no es `app_runtime`. Las dos condiciones juntas significan que un fallo de la aplicación —o un atacante que llegue hasta el rol de ejecución— sigue sin poder borrar un solo movimiento. Hay una prueba dedicada a eso: el rol de runtime declara la variable y aun así recibe `append-only`.
>
> La bitácora de la eliminación se escribe **antes** de borrar y sin `tenant_id`, para que no se borre a sí misma: es la única huella que queda de que ese cliente existió.
>
> Una prueba compara la lista de tablas a purgar contra las que realmente tienen `tenant_id` en la base. Si mañana se agrega una tabla y nadie la suma, falla la prueba y no la purga de un cliente real. Ese chequeo ya encontró dos olvidos: `recovery_codes` y las unidades de medida propias del cliente.
>
> **155 pruebas en el API** (8 nuevas). Verificado en navegador: baja con aviso de historial conservado, el botón cambia a Eliminar, la confirmación equivocada deja el botón inhabilitado, y la eliminación retiró 28 registros dejando al tenant vecino intacto.

**Interfaz nueva: "Vidrio sobre caliza" — ✅ 2026-11-20**

> El dueño pidió rehacer la interfaz desde cero: "quita esos colores oscuros tan feos", modo oscuro menos saturado, vidrio líquido, lienzo en blanco en cuanto a color.
>
> **El diagnóstico de por qué se veía mal** fue lo que definió el rediseño, y son dos números: el fondo estaba al **4,5 % de luminosidad** —casi negro— y el acento al **91 % de saturación**. El vidrio sobre negro no es vidrio: no hay nada detrás que difuminar, así que queda una caja gris. Y un naranja al 91 % sobre casi negro es un letrero de neón, que a las ocho horas de turno cansa.
>
> **Lo que se hizo:** el suelo subió a 14 % y las superficies a 22–31 %, de modo que el vidrio por fin tiene algo que refractar; los acentos bajaron a ~45 % de saturación; y los neutros pasaron a ser **cálidos** (matiz ~34°), que leen como piedra y papel en vez de como consola.
>
> **El material** se construye con tres capas de luz: un relleno en degradado vertical, el reflejo especular del canto superior, y un **aro de 1 px pintado con degradado y recortado con máscara** —brillante arriba, apagado abajo— que es lo que separa "panel translúcido" de "vidrio". Tres niveles: `glass` (paneles), `glass-chrome` (la barra fija, más difuminada porque debajo pasa contenido en movimiento) y `glass-raised` (modales, casi opacos: encima hay que leer y decidir). Detrás, tres halos enormes que derivan despacio más un contraluz cálido fijo, sin el cual todo quedaba teñido del acento y se veía monocromo.
>
> **Modo claro de verdad (D-047).** El eje de temas cambió: antes eran cuatro fondos oscuros que se diferenciaban en la temperatura —elegir entre cuatro negros—. Ahora es claro, oscuro o el del sistema, siguiendo al equipo en vivo. Un mostrador junto a una ventana al mediodía destroza cualquier interfaz oscura, y eso es media Guatemala.
>
> Para que el modo claro funcionara hubo que arreglar algo transversal: **103 colores fijos** repartidos en 14 archivos (`bg-white/[0.04]`, `text-emerald-300`, `text-red-400`…). Un velo blanco es invisible sobre papel y un rojo claro es ilegible sobre él. Se tokenizaron todos: los velos pasan a `hsl(var(--text-1)/α)`, que aclara en oscuro y oscurece en claro con el mismo token, y los estados a `--ok` / `--warn` / `--danger`, con su par de valores por modo.
>
> **Tipografía: Fraunces + Manrope (D-048).** Fraunces es una serif variable con eje óptico, y aparece solo en títulos y en las cifras protagonistas: le da a la aplicación el aire de un rótulo de tienda bien pintado en vez de un panel genérico. Manrope se queda en la interfaz y en el dinero, con cifras tabulares — ahí la legibilidad pesa más que el carácter.
>
> **Pantalla de ingreso** rehecha a dos columnas: es lo único que ve alguien que todavía no es cliente, así que dice qué hace el producto en vez de solo pedir datos. En teléfono la columna de presentación desaparece; ahí lo único que importa es entrar rápido.
>
> **Verificado en navegador** en los dos modos: ingreso, resumen del negocio, punto de venta, catálogo y el selector de apariencia (que muestra una miniatura de cada modo en vez de solo su nombre). 11 pruebas en la web y compilación de producción correctas.

**Rediseño completo de la interfaz: "Cristal" — ✅ 2026-11-20**

> El dueño pidió reconstruir la interfaz desde cero: no un cambio de colores, sino otra distribución de los módulos, otra identidad visual y una experiencia más intuitiva para el cliente. Entregó además el **logotipo definitivo del producto** (Minimarket GT), que pasó a ser el punto de partida de todo lo demás.
>
> **El diagnóstico.** La pasada anterior fue un cambio de piel sobre la misma estructura, y la estructura era el problema: ocho módulos en una fila horizontal, todos del mismo tamaño y al mismo nivel. Quien abre el sistema por primera vez tiene que leer las ocho etiquetas y deducir solo cuál necesita; y las dos cosas que se hacen el 90 % de las veces —cobrar y cuadrar caja— competían en jerarquía con "Proveedores".
>
> **Lo que cambió de verdad, y es estructura, no estilo:**
>
> **1. Los módulos se agrupan por lo que la persona está haciendo (D-050).** Tres grupos de dos o tres elementos en vez de ocho sueltos: **Mostrador** (Vender, Caja), **Inventario** (Productos, Compras, Proveedores) y **Administración** (Gastos, Reportes). El orden es el del día de un tendero: abre y vende, repone cuando se le acaba algo, revisa al final. Cada enlace lleva una línea que dice qué resuelve en el idioma del cliente — "Vender · Cobrar al cliente", no "POS", que es una sigla que no significa nada en una tienda de barrio.
>
> **2. La navegación pasa de fila a columna fija.** Una columna permanente hace dos cosas que una fila no puede: muestra el sistema **completo** de un vistazo —el cliente entiende qué compró sin que nadie se lo explique— y deja ver en todo momento dónde está parado. Se pliega a riel de iconos y la preferencia se recuerda, porque en la pantalla de 1366 px de una tienda 180 px importan. En teléfono se convierte en cajón lateral y abajo queda una barra con los cuatro módulos que se usan con un cliente enfrente.
>
> **3. Inicio deja de ser un tablero de cifras y pasa a ser centro de operaciones.** Se lee en el orden en que a alguien le importan las cosas: *qué voy a hacer ahora* (dos accesos grandes, cobrar y caja), *cómo va el día* (una sola cifra protagonista con lo que quedó al lado), *qué necesita atención* (reposición con barra de urgencia) y *qué más hay* — el sistema entero en tarjetas con una línea cada módulo. Esa última sección es la que hace que un cliente nuevo entienda el producto sin capacitación.
>
> **4. Buscador de acciones con Ctrl/⌘+K.** Desde cualquier pantalla, tres teclas y el nombre aproximado llevan al módulo. Busca por sinónimos: quien tiene en la cabeza "cobrar" no escribe "punto de venta". La tabla de módulos ([navegacion.ts](apps/web/src/components/navegacion.ts)) es **fuente única**: la consumen la columna, la barra del teléfono, el buscador y el tablero de inicio. Agregar un módulo es agregar una fila.
>
> **La identidad sale del logotipo (D-049).** El archivo entregado trae dos tintas exactas —azul marino `#002055` y azul `#0061F3`— y fondo transparente. De ahí salen dos familias: neutros **fríos de croma bajísimo** (matiz 216°, 12–20 % de saturación), que son el 95 % de la pantalla y leen como vidrio y acero; y el acento, el azul de la marca bajado a ~68 %, que ocupa el 5 % y solo marca lo accionable. La sensación de "saturado" la da el **área**, no el color: un acento vivo en poca superficie se ve elegante; un fondo teñido en toda la pantalla, nunca. Los cuatro acentos ofrecidos (Azul Minimarket, Turquesa, Índigo, Grafito) están todos emparentados con ese azul; no hay rojo ni verde porque esos colores ya significan algo aquí (peligro, correcto) y usarlos de acento rompería la lectura de los estados.
>
> El logo **no se redibujó**: se sirven dos versiones del trazo original y el modo elige con CSS, así lo que se ve siempre es el archivo del dueño. La tinta oscura desaparecería sobre fondo oscuro, y pintarlo con un solo color habría perdido el bicolor de la marca. De paso se regeneraron el favicon y los iconos de la PWA sobre el marino de la marca.
>
> **El vidrio dejó de ser opcional (D-051).** Desapareció el interruptor para apagarlo: el material es parte de la identidad del producto. Lo único que lo atenúa es `prefers-reduced-transparency`, que es una necesidad declarada por la persona en su sistema operativo, no una preferencia de rendimiento. Cuatro niveles según lo que haya debajo y lo que haya que leer encima: `glass` (paneles), `glass-chrome` (columna y barra, más difuminadas porque debajo pasa contenido en movimiento), `glass-raised` (modales y menús, casi opacos: encima hay que leer y decidir) y `glass-soft` (pastillas dentro de otra superficie). En modo claro el material se invierte: la lámina se hace con **blanco** sobre el fondo —tiene que ser más luminosa que lo que hay detrás— y el canto lo dibuja la sombra, no el brillo.
>
> **Tipografía Inter + Inter Tight (D-052).** Se retira la serif Fraunces. Una sola familia en dos anchos: la más neutra y legible que existe para interfaz. No tiene carácter propio, y eso es exactamente lo que se le pide a la letra de un sistema que alguien mira ocho horas; el carácter lo pone el logotipo.
>
> **Defecto encontrado y corregido durante la verificación:** las clases del material declaran `position: relative` para colgar su aro de 1 px, y sin capa de cascada esa regla le ganaba a las utilidades de Tailwind — la columna pedía `sticky` y se quedaba en `relative`, así que **desaparecía al bajar por la página**. Se movieron a `@layer components` (D-053), donde cualquier utilidad manda sobre el material. En el mismo paso, `overflow-x: hidden` en el `body` se cambió por `overflow-x: clip`: el primero convierte al body en contenedor de desplazamiento y rompe `sticky` por una vía distinta.
>
> **Segunda pasada: un color por módulo (D-054).** Sobre comentarios del dueño —los iconos se veían genéricos y, al ser todos del mismo color, la columna se leía como un bloque—. Dos cambios:
>
> *Un tono propio por módulo.* Ocho glifos del mismo azul se recorren como una lista: la vista no tiene de dónde agarrarse y hay que leer las ocho etiquetas. Con un color cada uno, el icono se vuelve la referencia —"lo morado es productos"— y después de un día de uso la mano va sola. Ocho tonos de croma medio repartidos por la rueda, cada uno con su valor por modo porque el que contrasta sobre vidrio oscuro se pierde sobre papel. El color vive **solo en el glifo y en su pastilla**: el texto, los bordes y los fondos se quedan neutros, porque si el tono se derramara a la superficie la barra lateral sería un semáforo. El mismo tono lo usan la columna, la barra del teléfono, el buscador, la migaja y las tarjetas de inicio, todo desde la misma tabla.
>
> *Cuatro glifos redibujados, y uno por un error real:* **Compras era un carrito de compras** — es decir, el mismo símbolo que el logotipo del producto, repetido dentro de la aplicación como si fuera un módulo. Pasó a ser una bandeja de recepción con una flecha entrando, que además es lo que el módulo hace. **Caja** dejó el billete (se confundía con Gastos) y es ahora un cajón de efectivo con compartimentos. **Vender** dejó el monitor —que es el icono de cualquier cosa— por un comprobante con el canto dentado. **Gastos** es el billete con una flecha que sale, que es la diferencia entre el dinero que está y el que se va. Los cuatro se verificaron a 16, 19, 24 y 32 px: la primera versión de Caja (monedas sueltas) y de Compras (caja con solapas) se deshacían por debajo de 24 px y se rehicieron por eso.
>
> **Tercera pasada: profundidad del modo oscuro (D-055).** Seguía viéndose genérico, y la causa era medible: el lienzo, la barra lateral y los paneles caían dentro de siete puntos de luminosidad unos de otros. Sin escalones no hay composición — es un rectángulo gris con texto encima, que es exactamente el aspecto del tema oscuro por omisión de cualquier editor. Cuatro cambios:
>
> *Escalones reales.* El suelo bajó a 7 % y las superficies subieron a 15–24 %, con el matiz fijo en 222–226° para que los oscuros tengan color propio —tinta azul— en vez de ser grises. El lienzo además lleva un degradado vertical: se aclara hacia arriba, como una pared con la luz colgada del techo.
>
> *El cromo se hunde.* La columna y la barra superior quedan MÁS OSCURAS que el área de trabajo. Eso arma la arquitectura de la pantalla: el marco se aquieta y el contenido queda iluminado en medio. Antes los tres estaban al mismo valor y la pantalla no tenía dónde empezar a leerse.
>
> *Luz ambiental de verdad.* Cinco campos enormes y diluidos —azul de la marca arriba a la izquierda, cian a la derecha, violeta abajo, un susurro de rosa en la esquina opuesta— que el vidrio refracta con `saturate(190%)`. Son demasiado grandes para leerse como manchas; lo que se percibe es que el lienzo tiene color y cambia según dónde se mire. Nada de esto sube la saturación de ninguna superficie: la mayor de las cinco llega al 0,42 de alfa sobre un suelo al 7 %.
>
> *La luz, en líneas y no en manchas.* Se probó un "destello de esquina" —un foco radial en el vértice superior izquierdo de cada panel— y **se retiró**: sobre fondo oscuro no se leía como luz sino como un velo blanco sucio. Medido, el pico llegaba a rgb(89, 92, 107) sobre un lienzo de rgb(11, 13, 25), y en los paneles pequeños cubría media superficie. La dirección de la luz la dan ahora el reflejo del canto superior y el degradado del aro, que son líneas y no manchas. Además, **la tinta del vidrio dejó de ser blanco puro**: es un azul clarísimo (`208 55% 90%`). El blanco sobre fondo oscuro se ve como pintura; un reflejo frío se ve como luz, y esa es toda la diferencia entre un canto que brilla y una mancha lechosa.
>
> La cifra del día pasó a ser el único punto con luz propia —dos focos tras el vidrio— y las tarjetas de indicador tomaron el color de su módulo, de modo que "Gastos" en el tablero y "Gastos" en la columna son el mismo frambuesa.
>
> *Y el error que eso destapó: los paneles quedaron opacos (D-056).* Al quitar el velo blanco, los paneles perdieron lo único que los separaba del fondo y pasaron a verse como cajas planas y apagadas. La lección es que **un velo blanco es la herramienta equivocada para levantar una superficie oscura**: sube el valor y mata el croma a la vez, y el resultado tiene menos vida, no más. El vidrio esmerilado real no se cubre de blanco — dispersa la luz, y lo que hay detrás se ve **más claro conservando su color**. Eso se escribe con `backdrop-filter: brightness(1.55)`, que amplifica la luz del lienzo en vez de taparla. Medido: lienzo L 7 %, barra lateral L 9 %, panel normal L 16 %, panel protagonista L 25–28 %. El relleno blanco bajó al mínimo (0,07 → 0,02) y los focos propios del panel protagonista se redujeron a la mitad, porque con el fondo ya amplificado se duplicaban y lo convertían en una placa azul.
>
> *El velo blanco que quedaba era un defecto, no un acabado (D-057).* El dueño insistía en ver "una sombra blanca" en el modo oscuro y mandó una captura: la pantalla entera cubierta de un velo lechoso. La causa estaba en la animación de entrada, no en el material. `Page` envuelve el contenido en `.surgir`, y el tablero volvía a envolver cada una de sus seis secciones en otra `.surgir`: **las opacidades se multiplican** (0,3 × 0,3 = 0,09), así que la pantalla pasaba cerca de medio segundo a media tinta — y contenido a media tinta sobre un lienzo oscuro no se ve "entrando", se ve cubierto de blanco. Se dejó una sola capa de animación, y el fotograma de opacidad ahora termina al 38 % del recorrido: el resto es solo desplazamiento, así que la pieza nunca es un fantasma translúcido. Verificado capturando el instante de la carga, que es donde aparecía.
>
> De paso se midió el grano del lienzo, sospechoso principal: aporta ±1 de 255. No era. Y la gradación vertical del lienzo bajó de cinco puntos de luminosidad a tres, porque la mitad superior se leía como una banda clara.
>
> **Compatibilidad: no se tocó una sola regla de negocio.** La envoltura `Page` conserva su firma (`title`, `subtitle`, `actions`, `wide`), así que las nueve pantallas entraron al armazón nuevo sin cambios en su lógica; el POS, que montaba la barra a mano, se migró a la misma envoltura. Ningún módulo, validación ni endpoint cambió.
>
> **Verificación en navegador, en los dos modos:** ingreso, inicio, punto de venta, caja, productos, compras, proveedores, gastos, reportes y panel de plataforma. **Venta completa de extremo a extremo** con la interfaz nueva: apertura de caja con Q200.00 → búsqueda y carrito → cobro de Q5.00 con Q20.00 recibidos → cambio Q15.00 → comprobante No. 284 → caja con efectivo esperado Q205.00 y el movimiento en el ledger → el reporte de utilidades por producto mostrando la línea con 40 % de margen. Barra inferior y cajón verificados a 375 px; buscador verificado buscando "cobrar" y encontrando Vender. 11 pruebas en la web y compilación de producción correctas.

**Informe de usabilidad y revisión de seguridad — ✅ 2026-11-25**

> Dos informes del dueño tras probar el sistema completo el 23/11 ([usabilidad](docs/Informe_usabilidad_Minimarket_GT.pdf), [funciones](docs/Funciones_para_destacar_Minimarket_GT.pdf)). Se corrigieron los **nueve errores** de la tabla y se hizo una revisión de seguridad propia.
>
> **Lo que el informe daba por faltante y ya existía.** Dos de las tres funciones marcadas como Alta —editar/desactivar productos y existencia mínima— **ya estaban en el API** (`PATCH /api/products/:id` y `PATCH /api/products/:id/stores/:storeId`, con `min_stock` en la base desde la Fase 1). Lo que falta es la pantalla. Eso las baja de "función nueva" a trabajo de interfaz, y conviene decirlo antes de estimar.
>
> **Seguridad — tres hallazgos propios, el primero explotable desde fuera (D-058).**
> 1. *Crítico:* `proxy-addr` vulnerable a suplantación de IP. Con `trust proxy: 1` y los tres cubos de límite de login llevados por `req.ip` (D-034), una IPv4 mapeada en IPv6 permitía falsificar el origen y **anular la defensa contra fuerza bruta**. Corregido con express 5.3.0.
> 2. *Alto:* denegación de servicio por cuerpo comprimido en `body-parser`. Se cerró en código —se rechaza `Content-Encoding`, que ningún cliente de este sistema usa— porque el `override` de npm no prende con workspaces y deja el árbol inválido, lo que rompería el build. De paso se tapó un defecto propio: un cuerpo gzip devolvía **500**, no 400.
> 3. *Alto:* el seed de demos **fallaba abierto** (`SEED_DEMO_TENANTS !== 'false'`). La contraseña demo está en el archivo de seed y el repositorio es público: olvidar la variable dejaba una cuenta conocida en producción. Ahora es opt-in y se ignora con `NODE_ENV=production`.
>
> Y uno que coincide con el informe y es el más grave de todos: **el RBAC completo está construido y es inalcanzable**. `users.manage` existe en el catálogo de permisos y **ningún endpoint lo consume**; el único lugar donde nace un usuario de tienda es el alta que hace el super admin. El dueño no puede crear un cajero, así que le presta su cuenta — y quien está en el mostrador tiene OWNER: anula ventas, retira efectivo, ve márgenes. Peor: la bitácora atribuye todo al dueño, así que el rastro de auditoría deja de servir para lo único que importa. Sin hallazgos en SQL (ninguna interpolación en SQL crudo), cabeceras, CORS ni secretos versionados.
>
> **Los nueve errores, por causa real:**
>
> *Escaneos perdidos (Alta).* De cuatro códigos seguidos entraba uno y el cajero cobraba de menos. Un solo `await` con dos efectos: el campo se limpiaba DESPUÉS de la respuesta —y se llevaba el código que el lector ya había tecleado— y nada ordenaba los envíos. Ahora hay una cola que procesa de uno en uno y el campo se limpia al RECIBIR (D-059).
>
> *Carrito que se borraba (Alta).* Vivía en un `useState`; cambiar de pantalla o recargar lo perdía con el cliente enfrente. Se guarda por tienda y caja con vigencia de 12 horas. Se eligió `localStorage` sobre un contexto de React porque el contexto no sobrevive a recargar, y en una tienda eso pasa (D-059).
>
> *"Vacío" mientras carga (Alta).* Ni Caja ni Productos distinguían "todavía no sé" de "no hay", así que el primer render ya afirmaba que no había nada. No es cosmético: el cajero que lee "no hay turno abierto" abre un segundo turno (D-060).
>
> *El primer Enter no hacía nada (Media).* La lista de tiendas carga asíncrona, así que la pantalla armaba `?storeId=` y el API devolvía 400. Un parámetro vacío no es un identificador inválido: es uno que todavía no llegó (D-061). En Compras, además, el rechazo se perdía sin manejar.
>
> *Carrera en Reportes (Media).* No se vaciaban las filas al cambiar de tipo —columnas nuevas sobre datos viejos— ni se descartaba la petición anterior, que podía llegar tarde y pisar el estado. Un contador de carga vigente resuelve las dos.
>
> *Margen truncado (Baja).* La división de BigInt descarta el resto, así que el error siempre iba hacia abajo: 26.67 % salía 26.6 %. Una prueba existente **afirmaba el valor truncado**; estaba fijando el defecto.
>
> *Costo promedio (Baja, y el de más alcance).* `avg_cost` era BIGINT en centavos enteros y cada recálculo redondeaba; ese medio centavo se multiplica por la existencia al valorizar y se acumula en cada compra (D-062). Ahora es `NUMERIC(16,4)` y **el contrato del API no cambia**: se guarda con decimales y se muestra al centavo.
>
> *Aviso de código repetido que no se iba* y *proveedores que aceptaban NIT "abc"*: los dos Baja, corregidos.
>
> **Escáner por cámara, rehecho (D-063).** Pedido aparte del dueño con máxima prioridad: "en algunos entornos no da". Cuatro causas medibles, no una. El bucle iba en `requestAnimationFrame` (~60 Hz) sobre una cámara de 30 fps, así que **la mitad de las pasadas analizaban un cuadro ya analizado**; analizaba los 2 millones de píxeles del cuadro completo; no pedía enfoque continuo —la causa número uno de "a veces no lee"— ni resolución, y muchos equipos entregan 640×480, donde un EAN-13 está al límite. Ahora: un cuadro nuevo por pasada, recorte de la franja central con un cuadro completo intercalado cada cinco, enfoque continuo y 1920×1080 ideal. Más **linterna** —un mostrador está a contraluz y un código en plástico brillante no tiene contraste sin luz propia—, **elección de cámara** —un Android expone varias traseras y el sistema suele entregar la gran angular, que no enfoca a 15 cm, que es justo donde se pone el código—, zoom y pitido.
>
> Para iPhone, donde **Safari nunca implementó `BarcodeDetector`** y por eso todos caen en ZXing (JavaScript puro): el recorte que se le entrega baja a 1024 px —sobra margen: un EAN-13 son 95 módulos y quedan 10 px por módulo— y a los 2,5 segundos sin leer se cambia a un lector con `TRY_HARDER`. En iPhone no hay linterna por navegador y eso no se puede arreglar desde aquí.
>
> **Pruebas:** 164 en el API y 37 en la web (de 155 y 11). Cada corrección con su prueba, varias verificadas fallando antes del arreglo. Las fases 2 y 3 quedan **diseñadas y sin implementar** en [fase2-interfaz.md](docs/fase2-interfaz.md) y [fase3-funciones.md](docs/fase3-funciones.md).

**Seguridad cerrada y escáner a fondo — ✅ 2026-11-25**

> **Usuarios y permisos (D-064): el RBAC deja de ser inalcanzable.** Era el hallazgo más grave y no era una función que faltaba, era una puerta que nunca se abrió: el catálogo de permisos, los roles por tienda, el PIN de supervisor y el ocultamiento de costos estaban construidos y probados desde la Fase 0, pero `users.manage` **no lo consumía ningún endpoint**. El dueño no podía crear un cajero, así que le prestaba su cuenta — y la bitácora atribuía todo al dueño, que es lo que deja un registro de auditoría sin valor. Se agregaron el módulo y la pantalla: sin interfaz, un endpoint no arregla nada en el mostrador.
>
> Las reglas viven en el servicio (D-037) y son tres: **nadie otorga un rol que no tiene** —comparado por conjunto de permisos, no por nombre, para que siga valiendo con roles personalizados—, las tiendas asignadas tienen que ser del actor **y de su negocio**, y no se puede dejar al negocio sin dueño activo ni desactivarse uno mismo. Desactivar a alguien o reiniciarle la clave **cierra sus sesiones en el acto**.
>
> *Un agujero que destapó una prueba:* la de aislamiento esperaba 403 al asignar la tienda de otro cliente y recibió **201**. `canAccessStore` le da al OWNER "todas las tiendas de su tenant" pero solo recibe un identificador: no puede saber de qué negocio es. La llave foránea aceptaba la fila porque esa tienda existe, y RLS la aceptaba porque la fila nueva llevaba el tenant correcto. El daño no era teórico — la membresía quedaba apuntando a una tienda que RLS no deja ver y el listado reventaba con 500.
>
> *Dos choques con el modelo, resueltos:* `users.email` es obligatorio y único global (D-018) pero el ingreso es por usuario (D-036) y un cajero de barrio no tiene correo → se sintetiza uno interno. Y `refresh_tokens` tiene **revocado** el acceso para el rol de ejecución, así que la transacción entera reventaba al revocar sesiones → se usa el rol administrativo solo para ese paso, como ya hace el cambio de contraseña.
>
> **Credenciales publicadas: el arranque se niega (D-065).** El repositorio es público y en él están, porque hacen falta para levantar el proyecto, la contraseña del rol de ejecución, el secreto de ejemplo del JWT y la clave inicial del super admin. Ya pasó una vez que la del rol de ejecución siguiera siendo válida contra producción. Una contraseña rotada se puede volver a olvidar en el próximo despliegue; un arranque que se niega, no. Revisa las dos cadenas de conexión (la **contraseña**, no la cadena entera, para no dar falsos positivos), el secreto de firma, y la clave del super admin contra su hash con argon2. En producción sale con código 1; en desarrollo solo avisa.
>
> **Escáner, segunda y tercera tanda.** La cámara pasó a **modo continuo** en el punto de venta —una compra son varios productos y cerrar el visor tras cada uno obliga a reabrir, enfocar y apuntar de nuevo—, con antirrebote por código: la cámara ve el mismo código treinta veces por segundo, así que apoyar un producto frente al lente lo habría agregado treinta veces. Se bloquea el mismo código 1,8 s y uno distinto entra de inmediato. Los códigos de la cámara pasan ahora por **la misma cola que el lector físico**.
>
> Y deja de callarse al fallar: mide la luminancia del cuadro y dice qué hacer —encienda la linterna, acerque, incline contra el reflejo— y al final ofrece **escribir el código a mano**, que es la salida que un cajero con un cliente enfrente necesita de verdad. En iPhone, donde no hay linterna por navegador, el consejo cambia en vez de ofrecer algo que no existe. También: tocar el visor vuelve a enfocar, la linterna se recuerda por equipo, y los códigos impresos en blanco sobre fondo oscuro se intentan invirtiendo el lienzo (D-066).
>
> **Lector físico: captura global de ráfagas (D-067).** D-010 decía desde el día uno que el lector HID se atiende con "captura global de ráfagas con sufijo Enter", pero lo implementado era un campo enfocado — y el foco se va solo todo el tiempo. Ahora se escucha el teclado entero, y **no rompe los demás campos porque la detección es por velocidad**: un lector teclea 4 ms entre teclas y nadie sostiene menos de 80 ms durante trece caracteres.
>
> 184 pruebas en el API y 58 en la web. Verificado en navegador: la pantalla de usuarios, la entrada manual del escáner con la cámara bloqueada, y una ráfaga sintética de 13 caracteres con el foco fuera del campo que agrega exactamente una unidad.

**Escáner para iPhone y Android: decodificador WebAssembly — ✅ 2026-11-26**

> Pedido del dueño: "sobre todo enfócate más en el escáner para que funcione en iPhone y Android". Las dos tandas anteriores arreglaron el bucle, el enfoque, la luz y la salida a mano; faltaba la causa de fondo en iPhone, y resultó ser medible.
>
> **El diagnóstico, con números.** Safari nunca implementó `BarcodeDetector`, así que **todos los iPhone** decodifican con la librería de JavaScript puro. Medido en la misma máquina, sobre un cuadro sin ningún código (que es el 95 % de los cuadros):
>
> | | JavaScript | WebAssembly |
> |---|---|---|
> | recorte 1024 px, rápido | 7,4 ms | **0,7 ms** |
> | recorte 1600 px, rápido | 8,2 ms | **1,5 ms** |
> | insistiendo (`tryHarder`) | **48,8 ms** | **3,1 ms** |
>
> El número que explica el reporte es el último. A 30 cuadros por segundo hay 33 ms de presupuesto por cuadro: **insistiendo, la versión de JavaScript tardaba más de un cuadro completo en una computadora de escritorio** — en un iPhone, varios. Y el modo insistente se enciende a los 2,5 s sin leer, o sea justo cuando el cajero está batallando: el sistema se volvía más lento precisamente cuando necesitaba ser más rápido.
>
> **Lo que se hizo (D-068):** el mismo ZXing, el de C++, compilado a WebAssembly (`zxing-wasm`). Se carga **en paralelo** al abrir el visor, no antes de empezar: mientras llega se decodifica con la versión de JavaScript, así que los primeros segundos no están muertos, y en cuanto el módulo está listo el bucle lo usa a él. El `.wasm` **se sirve desde el propio origen**, no desde un CDN: una tienda puede estar sin internet aunque su servidor responda, y además no hay por qué contarle a un tercero cuándo escanea cada tienda. Entra al build (946 KB, 412 KB comprimido) y queda en el precaché de la PWA, así que también funciona sin red.
>
> Como el WebAssembly cuesta una fracción, ahora se le entrega un recorte **más grande** (1600 px en vez de 1024): más píxeles son más módulos por barra, y eso es exactamente lo que decide si un código pequeño o lejano se lee. Comprobado en navegador: lee un EAN-13 **girado 90°** (el código de una botella, que nadie endereza), **borroso y con 55 % de contraste**, y a **1 píxel por módulo** (un código de 95 px de ancho).
>
> **Y una suposición mía que la prueba tumbó:** daba por hecho que `tryInvert` de la librería cubriría los códigos impresos en blanco sobre fondo oscuro. No: solo se aplica a los matriciales (QR, DataMatrix), porque la norma de los lineales no admite reflectancia invertida. Con un EAN-13 en negativo devuelve nada. La inversión de píxeles a mano se quedó en el bucle. `tryRotate` sí funciona, así que eso dejó de hacerse a mano.
>
> **Android: el modo de fallo más traicionero (D-069).** `BarcodeDetector` se apoya en el módulo de códigos de Google Play Services. En los equipos donde ese módulo no está instalado —teléfonos sin servicios de Google, versiones recortadas de fábrica, algunas ROMs— el objeto **existe**, construirlo no falla, y `detect()` devuelve una lista vacía para siempre: el escáner se queda mirando sin leer nunca nada y no hay ningún error que lo delate. Es el caso textual de "en algunos entornos no da". Ahora se le pregunta con `getSupportedFormats()`: si no declara ninguno de los formatos de tienda, se usa el WebAssembly, que no depende de nada del sistema.
>
> **Android, de paso:** el camino nativo decodifica **del vídeo directo**, sin copiar a un lienzo. El `drawImage` de 1920×1080 que se hacía en cada cuadro era trabajo puro de más, y en un teléfono barato se come buena parte del presupuesto. Además ahora mira siempre el cuadro **entero**, así que deja de castigar a quien apunta un poco fuera de la franja; el lienzo quedó solo para medir la luz, una vez cada 15 cuadros.
>
> **La cámara equivocada, elegida sola (D-070).** `facingMode: environment` deja que el sistema escoja entre las tres o cuatro traseras de un teléfono moderno, y muchas veces escoge la **ultra gran angular**, que reparte los mismos píxeles en un campo tres veces más ancho y deforma el código. Antes había un selector; ahora, además, se corrige sin preguntar: se puntúan las cámaras por su etiqueta y se reabre con la buena solo cuando el cambio vale el parpadeo. Se penaliza *ultra*, *teleobjetivo*, *profundidad*, *infrarroja* y, poco, *macro*. **"Wide" a secas no se penaliza**: en un iPhone, "Back Dual Wide Camera" es la cámara principal, y penalizar esa palabra habría elegido mal justo en el equipo que el dueño estaba probando.
>
> **Dos defectos propios que aparecieron al revisar esto:**
> 1. *El escáner podía quedar muerto para siempre en un equipo.* La cámara recordada se pedía con `deviceId: { exact }`. Si ese identificador era de otro teléfono, de otro navegador o de una cámara que ya no está, el navegador rechazaba **todo** con `OverconstrainedError` — y el identificador malo seguía guardado, así que el siguiente intento volvía a fallar igual. Ahora hay tres intentos cada vez menos exigentes (cámara recordada → trasera → cualquiera) y el identificador que falla se olvida.
> 2. *iOS podía quedarse en negro.* `playsinline` y `muted` se pasaban como propiedades de React, que no siempre deja el atributo en el DOM; sin el atributo en el momento del `play()`, Safari abre el reproductor a pantalla completa o no pinta nada. Se ponen a mano antes de reproducir.
>
> **Lo que el visor ahora dice de sí mismo:** la línea de ayuda indica con qué motor está leyendo ("lector rápido" / "lector compatible"). No es adorno: cuando el dueño reporte "en este teléfono no da", esa línea ya es media respuesta sin tener el teléfono en la mano.
>
> **Pruebas:** 69 en la web (de 58) y 184 en el API. Las 11 nuevas cubren la puntuación de cámaras con las etiquetas textuales de iOS y de Android, en inglés y en español, y el diagnóstico de `http`. Verificado en navegador: el WebAssembly carga desde el propio origen y decodifica 4 de 4 códigos generados en 0–3 ms; venta completa con la interfaz (comprobante No. 467, cambio Q10.00, caja Q200 → Q210.00); ráfaga del lector físico con el foco en el botón de Cobrar que agrega el producto, y la misma ráfaga a velocidad humana que **no** se dispara; cámara bloqueada que muestra la causa y abre la entrada a mano; y el carrito sobreviviendo a una recarga.
>
> **Lo que no se puede verificar aquí:** linterna, enfoque continuo, elección de cámara y zoom necesitan un teléfono real. Eso se prueba en la tienda.

**Arranque del escáner: la pantalla negra — ✅ 2026-11-26**

> Reporte del dueño tras probarlo en iPhone: *"se tarda unos segundos en cargar la cámara… abre el escáner y se queda negra la pantalla, como que la cámara no iniciara"*. El diagnóstico es que había **cuatro cosas en la ruta crítica** y ninguna hacía falta ahí, más una quinta que no era lentitud sino silencio.
>
> **1. Se bajaban los DOS decodificadores.** El arranque pedía la librería de JavaScript (~448 kB) *y* el WebAssembly en paralelo, para no dejar el visor muerto mientras el segundo llegaba. El efecto real fue el contrario: dos descargas grandes compitiendo por la red y por el hilo principal — que es **el mismo hilo que tiene que pintar el vídeo**. Ahora se espera solo al WebAssembly y la librería de JavaScript únicamente se baja si aquel falla. Verificado en navegador: **0 peticiones** a `@zxing` al abrir el visor.
>
> **2. Se abría la cámara dos veces.** Se abría con `facingMode`, se miraba qué había dado el sistema y, si era la ultra gran angular, se **reabría** con la buena (D-070). Correcto en el resultado y carísimo en el camino: doble arranque de cámara, o sea el doble de pantalla negra, justo en el equipo donde ya era lenta. Ahora la cámara se elige **antes** de abrir: `enumerateDevices()` cuesta milisegundos y devuelve los nombres en cuanto el permiso ya se concedió — o sea siempre, salvo la primerísima vez. La reapertura queda como red de seguridad para esa primera vez, y pasa una sola vez por equipo porque la elección se recuerda.
>
> **3. Se pedía 1080p.** Un EAN-13 son 95 módulos: a 1280 de ancho, la franja de análisis mide 1152 px y un código que ocupe la mitad da **~6 píxeles por módulo**, cuando con 2 o 3 ya se decodifica (medido: el WebAssembly lee uno limpio a 1 píxel por módulo). O sea que 1080p compraba margen que no hacía falta y lo pagaba **dos veces**: la cámara tarda más en entregar el primer cuadro —que es exactamente el rato de pantalla negra— y cada cuadro mueve 2,25 veces más píxeles. Ahora pide 1280×720 con `min: 640`.
>
> **4. Se esperaba lo opcional.** El enfoque continuo, la linterna recordada y el bloqueo de pantalla se pedían con `await` antes de arrancar el bucle. Cada `applyConstraints` tarda decenas o cientos de milisegundos en un teléfono y **nada** depende de ellos para ver la imagen ni para decodificar. Ahora van sin esperar.
>
> **5. Y lo que no era lentitud: el silencio (D-072).** Abrir la cámara de un teléfono tarda de medio segundo a dos y eso no se puede llevar a cero. Lo que sí se podía es dejar de mostrar un rectángulo **negro y mudo** mientras pasa. Ahora el visor dice en qué va —"Pidiendo acceso a la cámara…", "Iniciando la cámara…"— con un indicador girando, y **la guía de encuadre no se dibuja hasta que hay imagen**: encuadrar sobre negro no significa nada y hacía creer que ya se podía escanear. El cambio a "vivo" se dispara con `loadeddata`/`playing`, no cuando `play()` resuelve, porque en iOS resuelve **antes** de que se pinte el primer cuadro — anunciarlo ahí habría dejado el mismo negro sin aviso.
>
> **Precalentado (D-072).** El decodificador empieza a bajarse al **apoyar el dedo** en el botón (`onPointerDown`), unos cientos de milisegundos antes de que el visor se monte; no abre la cámara ni pide permiso. Y en los equipos que ya usaron la cámara —hay una cámara recordada— se precalienta al abrir el punto de venta, así que el visor arranca sin bajar nada. Solo en esos: son 412 kB comprimidos, y cobrárselos a quien escanea con lector físico y nunca abre la cámara sería un regalo envenenado en una conexión que se paga por megabyte.
>
> **Verificado en navegador:** el aviso aparece en el mismo clic y sin guía falsa; `@zxing` no se pide nunca; el binario del WebAssembly no se baja hasta que se toca el botón (en la carga del punto de venta son 0 kB); y el build sigue separando los trozos — el pegamento del WebAssembly son 37 kB diferidos, la librería de JavaScript 448 kB diferidos, y el bundle principal creció **1,15 kB**. 69 pruebas en la web.
>
> **Lo que no se puede medir aquí:** cuánto baja el tiempo real de arranque en un iPhone o un Android. Las cuatro causas son de las que se quitan, no de las que se estiman; el número solo sale con el teléfono en la mano.

**Compra sin proveedor, e inicio en el día de hoy — ✅ 2026-11-26**

> Dos pedidos del dueño después de usar el sistema.
>
> **El proveedor deja de ser obligatorio (D-073).** Una tienda de barrio no le compra todo a un proveedor con NIT: el cartón de huevos se trae de la tienda de la esquina y la caja de tomate del mercado. La columna era `NOT NULL` y el DTO exigía un uuid, así que cada compra de ocasión obligaba a inventar una ficha —y el maestro de proveedores se llenaba de basura— o, peor, la compra no se registraba y el inventario quedaba mal.
>
> *Lo que casi se rompe en silencio.* El reporte de compras por proveedor hacía `JOIN suppliers` —interno—. Con la columna aceptando nulos y ese join intacto, las compras sin proveedor **habrían desaparecido del reporte sin un solo error**, y su total habría dejado de cuadrar con el de compras del tablero. Un descuadre callado entre dos pantallas es lo que hace que el dueño deje de creerle a las cifras, así que la prueba que compara los dos totales vale más que la que registra la compra. Ahora es `LEFT JOIN` y todas caen en un renglón «Sin proveedor».
>
> El último costo por proveedor (`product_suppliers`) se omite cuando no hay a quién atribuírselo; el CPP del producto se recalcula igual. Y opcional no es «sin validar»: un identificador de proveedor que no existe sigue dando 404.
>
> **El resumen de inicio arranca en HOY (D-074).** Venía en 7 días. Quien abre el sistema a las siete de la mañana quiere saber cómo va su día, no un promedio que mezcla el sábado bueno con el martes flojo; la semana y el mes siguen a un clic. El rótulo de la cifra protagonista ahora dice de cuándo es («Vendido hoy»), que antes decía siempre «en el periodo».
>
> Eso dejó un cabo: con el rango en un solo día, la gráfica de «Ventas por día» sería **una barra**, que no dice nada. Se le pide la semana aparte —una petición más, solo en ese caso— y pasa a titularse «Ventas de la semana»: la cifra de arriba es la del día y la gráfica queda como contexto.
>
> **Migración compatible con los datos existentes:** `ALTER COLUMN supplier_id DROP NOT NULL` solo quita la restricción; ninguna fila se toca y las compras que ya existen conservan su proveedor.
>
> **Verificado en navegador:** compra de 10 Maseca a Q 9.00 **sin proveedor** → «Compra registrada por Q 90.00», existencia 53→63 y CPP 703→**734,2698**, que es exactamente (53×703 + 10×900)/63 calculado a mano; el reporte muestra «Sin proveedor · 3 compras · Q 172.34», idéntico a la consulta directa sobre la base. El inicio abre en «Hoy» con «Vendido hoy Q 3,085.00», igual al último punto de la serie. **188 pruebas en el API** (3 nuevas) y 69 en la web.
>
> **Lo que NO se hizo, y por qué.** El dueño señaló que gastos y retiro de caja parecen lo mismo. En la pantalla lo son —botón, monto, motivo, sale plata del cajón— pero el gasto **baja la utilidad** y el retiro no, y está bien que no: llevar efectivo a la caja fuerte no es un costo. Fundirlos rompería la única cifra que el producto promete. Lo correcto es unir el *flujo* —un botón, y una pregunta que el tendero sí puede contestar («¿en qué se fue?», con «no se gastó, solo lo saqué» como respuesta válida)— dejando los datos separados. Queda pendiente.
>
> **Y un hueco real que esa pregunta destapó, sin corregir todavía:** el retiro exige PIN de supervisor a un trabajador ([cash.service.ts](apps/api/src/modules/cash/cash.service.ts)), y el gasto pagado desde la caja **no exige nada** — el WORKER tiene `expenses.create`. Es el mismo cajón y el mismo acto físico: quien quiera sacar efectivo sin autorización solo tiene que escribirlo como gasto. El control de A6 está puesto en una puerta y la de al lado está abierta.

**Interruptor de lector de códigos, y el teclado del teléfono deja de subir en cada escaneo — ✅ 2026-11-26**

> Reporte del dueño probando en el teléfono: el teclado en pantalla se desplegaba solo cada vez que se escaneaba.
>
> **La causa era una línea puesta a propósito, y por una buena razón.** El punto de venta devolvía el foco al campo de escaneo tras cada acción, porque el cajero trabaja con el lector en la mano y no con el mouse. En una computadora eso no se nota. En un teléfono, **enfocar un campo de texto ES abrir el teclado**: escaneando con la cámara en modo continuo, cada producto que entraba al carrito lo hacía subir y tapar media pantalla — incluido el visor desde el que se estaba escaneando. El mismo efecto en «Agregar por código de barras», que vuelve a enfocar el campo tras cada consulta.
>
> **Y el foco ya no hacía falta para lo que se puso.** El lector físico se atiende con captura global del teclado desde D-067, no con un campo enfocado; en un teléfono, además, no hay lector físico que servir. Así que ahí el foco automático no compraba nada y costaba el teclado.
>
> **Quién lo decide: la persona, no una adivinanza (D-075).** El dueño pidió el interruptor explícito, y tiene razón — el navegador se equivoca en los dos sentidos: un teléfono con lector Bluetooth y una computadora de mostrador sin lector son igual de reales, y no hay forma de preguntárselo al sistema. Así que **«Lector de códigos» vive en el menú de la cuenta, bajo «Este equipo»**, y se guarda por equipo: la computadora del mostrador y el teléfono del dueño son la misma cuenta y necesitan respuestas distintas. Encendido, el campo de escaneo se queda el foco para que el lector escriba ahí; apagado, no — que en un teléfono es lo mismo que decir «no me subas el teclado en cada producto».
>
> **La heurística solo pone el valor inicial**, para que nadie tenga que configurar nada el primer día: `(hover: none) and (pointer: coarse)` —el dedo como único puntero— deja el interruptor encendido en computadora y apagado en teléfono. No se mira el agente de usuario, que miente y envejece, ni `maxTouchPoints`, que da positivo en cualquier portátil con pantalla táctil, donde el teclado es físico y el foco automático sí conviene. En cuanto alguien toca el interruptor, manda lo elegido.
>
> **Se nota en el acto.** El valor se lee con `useSyncExternalStore`, así que encenderlo desde el menú enfoca el campo sin esperar al siguiente escaneo —se verificó— y dos pestañas del punto de venta abiertas no discrepan (se escucha también el evento `storage`). Apagarlo no le quita el foco al campo que ya lo tenía: arrebatárselo a alguien que está escribiendo el nombre de un producto sería peor que el teclado.
>
> **No se tocaron los campos que la persona abre para escribir:** el monto de apertura, el efectivo recibido, el motivo de un retiro y la entrada manual del escáner siguen autoenfocándose. Ahí el teclado es justo lo que se pidió, y quitarlo sería el error contrario. Tampoco se enfoca mientras el visor está abierto: el campo queda detrás, así que llevarle el foco se lo quitaba a la cámara sin que se viera por qué.
>
> **Verificado en navegador en los dos modos**, con emulación de teléfono (que reporta las dos consultas de medios tal como un teléfono real):
> - *Teléfono, sin tocar nada:* el interruptor aparece apagado con la leyenda «no sube el teclado al escanear»; abrir el turno y dos ráfagas del lector dejan el carrito en Q 25.00 **sin que el campo tome el foco ni una vez**. En «Agregar por código de barras», la consulta devuelve «Ya está registrado · Agua pura 500ml · 39 unidad en existencia» y el campo tampoco lo toma.
> - *Teléfono, encendiéndolo:* el campo toma el foco **en el mismo clic**, se guarda `1` y sobrevive a recargar — el caso del lector Bluetooth.
> - *Volviéndolo a apagar:* se guarda `0` y el escaneo siguiente ya no enfoca.
> - *Computadora, sin tocar nada:* encendido, y el campo con el foco como siempre.
>
> **80 pruebas en la web** (11 nuevas) y 188 en el API.
>
> **Un defecto que la verificación destapó, sin corregir:** en «Agregar por código de barras» el `autoFocus` del campo **no hace nada**, en ningún dispositivo. `Modal` se lleva el foco al panel en su propio efecto, que corre después del commit de React (los efectos del hijo van primero). Medido en navegador: con `autoFocus` activo, el foco acaba en el `div[role=dialog]`. O sea que en una computadora **el lector físico no escribe en ninguna parte hasta que alguien toca el campo** — el mismo defecto que D-067 arregló en el punto de venta, aquí todavía vivo. Es una regresión del rediseño «Cristal», que introdujo el portal y el foco del panel. Por eso el intento de hacer ese `autoFocus` condicional se revirtió: habría sido letra muerta con un comentario afirmando un efecto que no ocurre.

**Cierre de sesión: por inactividad, y al cerrar la pestaña si se pide — ✅ 2026-11-27**

> Pedido del dueño: *"cuando se cierra la pestaña, automáticamente se cierra sesión. O que después de tanto tiempo se cierra la sesión. Porque si no, el servidor va a seguir trabajando."*
>
> **La premisa, corregida en parte, y lo que la medición encontró.** Una pestaña **cerrada** no hace trabajar al API: es stateless, y sin pestaña no hay peticiones. Pero una pestaña **abierta y olvidada** sí — y ahí el reporte era exacto: la campana de notificaciones sondeaba cada 2 minutos **sin detenerse cuando la pestaña estaba oculta**, o sea ~720 peticiones al día por pestaña abandonada, a cambio de cero, porque nadie estaba mirando la campana. Con cientos de tiendas eso es carga pagada por nada. Ahora se pausa con `visibilityState` y se recarga al volver a verla, así que la campana nunca queda vieja: lo que se quitó es el sondeo a ciegas.
>
> **Y el riesgo que de verdad importaba no era el servidor.** El refresh token vive 30 días en el navegador (D-021). En la computadora del mostrador —que es compartida— eso significa que el siguiente que se siente **es** el cajero del turno anterior: anula ventas, retira efectivo, ve márgenes, y la bitácora se lo atribuye a quien ya se fue. Eso es exactamente lo que deja un registro de auditoría sin valor (D-064), y es el agujero que esto cierra.
>
> **Dos mecanismos, por equipo, en el menú de la cuenta** (mismo patrón que el lector de códigos de D-075, porque la computadora del mostrador y el teléfono del dueño son la misma cuenta y necesitan respuestas distintas):
>
> *Cerrar sin actividad* — **encendido, 30 minutos** por omisión, con opciones de 15 min a 4 horas y «Nunca». Es el predeterminado porque protege el caso que importa sin depender de que alguien cierre algo, que es justo lo que no va a pasar al final de un turno. Treinta minutos porque más corto expulsa a un cajero que está trabajando —una tarde floja tiene ratos largos sin nadie en el mostrador— y más largo deja la computadora compartida abierta demasiado tiempo.
>
> *Salir al cerrar la pestaña* — **apagado**, opcional. Se implementa guardando el token en `sessionStorage`: muere con la pestaña pero **sobrevive a recargar**, que es la distinción que importa en una tienda (D-059: ahí se recarga). Queda apagado porque el sistema de un teléfono descarta pestañas en segundo plano por su cuenta: encenderlo por omisión expulsaría al cajero que se fue a WhatsApp y volvió, con el cliente enfrente.
>
> **Lo que NO se hizo, y es la decisión técnica de fondo (D-076).** Revocar con `beforeunload` o un beacon suena correcto y está mal: esos eventos **también se disparan al recargar**, así que revocarían el token que la página está a punto de volver a usar. `sessionStorage` hace la distinción que el evento no puede hacer.
>
> **El carrito no se pierde.** `clearSession` solo borra el token; el carrito vive aparte, por tienda y caja, con 12 h de vigencia (D-059). Al volver a entrar sigue ahí — que es justo lo que hace tolerable un cierre automático.
>
> **Un defecto propio que la verificación destapó.** «Sigo aquí» tardaba hasta **5 segundos** en quitar el aviso: el botón anotaba la actividad pero no bajaba el estado local, así que el cuadro seguía puesto hasta el siguiente tic del reloj. Y la misma causa tenía una variante peor: esconder el aviso estaba **detrás del limitador de escrituras**, de modo que tocar la pantalla dos veces en 15 segundos dejaba el aviso puesto la segunda vez. Un botón que tarda en reaccionar se presiona dos veces, y el segundo clic cae sobre lo que haya debajo cuando el cuadro por fin se cierre. Corregido: esconder es gratis y va primero, sin limitador.
>
> **Verificado en navegador, extremo a extremo:** el aviso aparece con la cuenta regresiva exacta («se cerrará en 45 segundos») al rebobinar la actividad a 29 min 10 s; «Sigo aquí» lo quita en **150 ms** (antes hasta 5 s); pasado el plazo cierra, redirige a la pantalla de ingreso y —lo que de verdad importa— **el token viejo devuelve 401 contra el servidor**, o sea que quedó revocado y no solo escondido. El interruptor mueve el token de `localStorage` a `sessionStorage` **en el mismo clic** y de vuelta al apagarlo; con él encendido, **recargar NO saca de la sesión**. Y el sondeo de la campana: **0 peticiones** con la pestaña oculta, **1 inmediata** al volver a verla.
>
> **96 pruebas en la web** (16 nuevas sobre la regla del plazo: «Nunca» como sin límite y no como cero —confundirlos expulsaría al instante a quien pidió lo contrario—, la actividad compartida entre pestañas, un reloj adelantado que no regala sesión eterna, y un valor corrupto que cae al predeterminado y no a ninguno de los dos extremos) y 188 en el API.
>
> **Lo que queda fuera:** el panel de plataforma tiene su propio armazón y su propia clave de sesión (D-031), así que esto no lo cubre — y es la sesión más sensible del sistema. Queda pendiente. Tampoco se bajó `REFRESH_TOKEN_TTL_DAYS` de 30: es una decisión que afecta a todos los clientes y merece decidirse aparte, no de pasada.

**Base compartida en Supabase — preparada y ensayada 2026-12-02, sin ejecutar** (reemplazada el mismo día por el proyecto propio: ver la entrada siguiente)

> Decisión del dueño: **un solo proyecto de Supabase para sus dos SaaS**, cada uno en su espacio. Hoy en el plan Free, y en Pro con el segundo cliente (D-078). Reemplaza el "un proyecto por sistema" de D-077. Lo que quedaba por resolver era cómo compartir sin que los dos sistemas se vieran.
>
> **Lo que el ensayo midió.** Se armó en local una base que imita a la compartida: el otro sistema en `public` con tablas de los **mismos nombres** (`users`, `tenants`), los roles de la API de datos de Supabase con sus permisos por omisión, y un `postgres` sin superusuario. Con las migraciones tal como estaban, las dos salidas eran malas. Corridas como el `postgres` del proyecto, pasaban sin un error y dejaban al rol de ejecución con lectura y escritura sobre **todas las tablas del otro sistema**, incluida una creada después; en el ensayo, leyó sus datos. Corridas como un administrador propio, fallaban con "permiso denegado a la tabla users", que era la del otro sistema.
>
> La causa era una sola migración, `rls_security`, que escribía `public` a mano en sus `GRANT` y en sus `ALTER DEFAULT PRIVILEGES`. Ahora usa el esquema de la conexión (`current_schema()`). En una base propia ese esquema ES `public`, así que en desarrollo y en Aiven el resultado es idéntico.
>
> **El diseño.** Minimarket vive en el esquema `minimarket`, cuyo dueño es `minimarket_admin` (sin superusuario ni BYPASSRLS), con su propio `app_runtime`. Ninguna aplicación se conecta como `postgres`. Prisma recibe el esquema por la URL (`&schema=minimarket`), que fija el `search_path`; se comprobó que vale también para el SQL crudo.
>
> **Tres piezas nuevas:**
> - `npm run volcado:esquema` reescribe un volcado de `pg_dump` de un esquema a otro. `pg_dump` siempre escribe `INSERT INTO public.x` y no tiene opción para cambiarlo. El script toca solo los encabezados de sentencia, nunca el interior de un texto: un motivo de anulación que diga "public." pasa intacto aunque ocupe varias líneas. Además rechaza el volcado mal hecho y dice qué opción le falta. Una versión intermedia aceptaba un volcado **cortado**, porque dos comillas impares se anulaban entre sí; ahora exige la marca de fin que escribe `pg_dump`.
> - `verificar:base` gana la **sección 8, la frontera**. Comprueba que el rol de ejecución no alcance ninguna tabla fuera de su esquema, que `anon`, `authenticated` y `service_role` no alcancen ninguna de Minimarket, y que no haya permisos dados a `PUBLIC`. También imprime el tamaño, porque el plan Free da 500 MB para los dos sistemas juntos.
> - `tests/migraciones.test.ts` falla si una migración vuelve a escribir `public`. Contra la versión anterior de `rls_security` habría señalado sus 6 líneas.
>
> **Editar una migración ya aplicada se midió antes de hacerlo.** `migrate deploy` (el build de Render) y `migrate status` no notan el cambio, así que Aiven no se entera. `migrate dev` sí lo nota, y exige **borrar la base**. Por eso, en la base de desarrollo se actualizó la huella de esa migración en `_prisma_migrations`: una sola fila, y el procedimiento se probó antes en una base desechable. La versión anterior de la guía afirmaba que `migrate deploy` fallaría; era falso, y se corrigió.
>
> **Plan Free con un cliente real.** No hay respaldos automáticos, así que el respaldo semanal deja de ser buena práctica: es la única copia. Ese respaldo copia solo el esquema de Minimarket (en el ensayo no salió una sola línea del otro sistema), y se restauró en los dos sentidos: en un proyecto nuevo y en una base local. Además, el proyecto se pausa tras una semana con poca actividad, y pausado el punto de venta no funciona.
>
> **Resultados del ensayo:**
> - las 12 migraciones pasan como `minimarket_admin`;
> - la mudanza movió 44 MB en 5 s, con 35 tablas y 168,485 filas idénticas;
> - las 9 secciones del verificador quedan en verde;
> - la suite del API da **189 de 189 contra la base compartida**, y la purga, que borra de tablas llamadas `users` y `tenants`, no tocó las del otro sistema;
> - contra la base de desarrollo, también 189 de 189, con el typecheck limpio;
> - respaldo y restauración dan 172,430 filas idénticas.
>
> **Lo que falta, y no se puede hacer desde aquí:** el paso 2 de [docs/supabase.md](docs/supabase.md), antes llamado "paso 0". Comprueba que los dos roles entran por el pooler de Supabase y que `current_user` es su nombre literal. Hay un reporte público de un rol propio rechazado ahí con `28P01`. Hasta pasar ese paso no se mueve un dato, y **Aiven sigue siendo producción**.

**Proyecto propio en Supabase y mudanza guiada — preparada y ensayada 2026-12-02, sin ejecutar**

> Dos pedidos del dueño, el mismo día. El primero: el plan Free admite dos proyectos, así que Minimarket va a uno propio, **«Mini Market»**, y el del otro sistema, **Autotel SAAS**, queda como está (D-079, que revisa D-078). El segundo: *"avanzame todo lo que puedas para que no me equivoque"*, con las contraseñas en sus manos y Render en otra cuenta, donde él cambia las variables. De ahí sale el comando guiado (D-080).
>
> **Lo que se conserva del diseño compartido, y por qué.** Se quedan el esquema `minimarket` de `minimarket_admin`, el `app_runtime` propio, los dos sin superusuario ni BYPASSRLS, y ninguna aplicación conectada como `postgres`. En un proyecto propio sería más corto migrar como `postgres` en `public`, pero la política de paso nace atada a quien migra (`TO CURRENT_USER`): el API quedaría usando la cuenta maestra del proyecto, que alcanza también `auth` y `storage`. Además, `public` es el esquema que expone la API de datos, y Minimarket tiene tablas sin RLS a propósito (`platform_users`, `refresh_tokens`, `user_totp`). La API de datos se apaga al crear el proyecto. El SQL del paso 1 trae una **guarda**: si `public` tiene tablas, no es el proyecto de Minimarket, y no crea nada.
>
> **El comando guiado** (`npm.cmd run supabase -w apps/api <pasos>`), en [mudanza-supabase.ts](apps/api/scripts/mudanza-supabase.ts). Tiene siete pasos que corren siempre en el mismo orden: `claves`, `prueba`, `tablas`, `datos`, `verificar`, `render` y `respaldo`. Esto es lo que evita tener que acordarse de nada:
> - *Las contraseñas no tocan el disco, la pantalla ni el historial.* El comando las genera (32 letras y números), espera a que estén en el gestor y pide pegarlas **de vuelta desde el gestor**, para comprobar que lo guardado es lo que se fija. A `psql` y `pg_dump` les llegan solo por el entorno del proceso hijo, nunca como argumento, porque la línea de comandos la lee cualquier programa. Lo que pasa por el portapapeles va marcado para que Windows no lo guarde en el historial ni lo suba a la nube, y se borra cuando deja de hacer falta.
> - *La contraseña tampoco viaja a Supabase.* El proyecto registra toda sentencia de estructura (`log_statement = ddl`, medido en el otro proyecto), así que un `ALTER ROLE … PASSWORD` dejaría la clave en texto plano en sus registros. El comando calcula en local la **huella SCRAM-SHA-256**, que es lo que hace `\password` de `psql`. Se probó contra PostgreSQL: la huella es idéntica a la que él guarda, la contraseña entra y una equivocada no.
> - *Pregunta el destino una vez.* Se pega la cadena del Session pooler, que trae `[YOUR-DATABASE-PASSWORD]` y no es secreta. El comando la recuerda en la carpeta de respaldos después de comprobar que es el proyecto correcto.
> - *Se niega* a trabajar en el proyecto equivocado, a cargar dos veces, a tomar una URI de Supabase o la `APP_DATABASE_URL` como origen, al puerto 6543, a la conexión directa (IPv6 en Free), a una carpeta dentro del repositorio y a apuntar Render a una base vacía. Antes de entregar los valores para Render, pide guardar los de Aiven, que son la vuelta atrás.
>
> **`npm.cmd`, no `npm`.** Se midió en esta computadora. En PowerShell, `npm` es `npm.ps1`, que la política *Restricted* de Windows bloquea, y donde corre se come el `--`, así que npm se queda con las opciones. `npm.cmd` no tiene ninguno de los dos problemas. Por eso el comando no pide opciones: pregunta lo que falta, y si detecta una opción que PowerShell se comió, lo explica.
>
> **Los respaldos necesitan PostgreSQL 17.** Los proyectos nuevos corren la 17, y `pg_dump` tiene que ser de la versión del servidor o más nueva. Aquí está instalada la 16. El comando usa la versión más nueva instalada, y el paso `prueba` dice si sirve.
>
> **Ensayo de punta a punta.** Se hizo en un PostgreSQL desechable que imita un proyecto nuevo, con un `postgres` sin superusuario y los roles de la API de datos con los permisos más abiertos. Al lado, una base hacía el papel de Autotel.
> - `claves`, `prueba` y `tablas`: los dos roles entran con su nombre exacto y las 12 migraciones se aplican; repetirlo no hace nada.
> - `datos`: **35 tablas y 176,375 filas idénticas**, carga en 5 a 6 s, las 9 secciones del verificador en verde y el stock consistente.
> - `respaldo`: 46 MB, ni una línea fuera de `minimarket`, y la restauración, idéntica.
> - Guardas: se dispararon todas, y el SQL del paso 1 y el de `claves` no crearon ni cambiaron nada en la base «Autotel».
> - Terminal simulada: contraseña generada, pegado equivocado rechazado, retroceso, Ctrl+C.
> - **Ninguna contraseña en la salida**, en ninguna corrida. El portapapeles se verificó sin escribir en el real.
>
> **Lo que quedó en Autotel SAAS.** Con el plan anterior, el paso 1 se corrió en ese proyecto. Quedaron dos roles **sin contraseña**, que no pueden entrar, un esquema `minimarket` **vacío** y a `postgres` como miembro de `minimarket_admin`. No se tocó ninguna tabla, dato ni permiso del otro sistema. El SQL para retirarlos está en [docs/supabase.md](docs/supabase.md); correrlo lo decide el dueño.
>
> **Ya hecho en Supabase (2026-12-03).** El dueño creó el proyecto «Mini Market» (PostgreSQL 17.12, API de datos apagada), y el paso 1 se corrió en él con su guarda: dos roles sin contraseña y el esquema vacío. Una consulta de solo lectura lo confirmó: ninguno es superusuario ni tiene BYPASSRLS, el esquema es de `minimarket_admin`, y `anon`, `authenticated` y `service_role` no tienen acceso. También confirmó `log_statement = ddl`, que es la razón de la huella SCRAM. El comando ya tiene anotado el proyecto, fuera del repositorio, así que no pregunta por él.
>
> **Lo que falta, y lo hace el dueño porque lleva contraseñas:** instalar las herramientas de PostgreSQL 17 y correr `claves prueba tablas`. El paso que decide es `prueba` (el paso 2 de la guía, antes llamado «paso 0»): los dos roles tienen que entrar por el pooler de Supabase con su nombre literal. Hasta entonces no se mueve un dato, y **Aiven sigue siendo producción**.

**Supabase en producción, empezando sin datos — ✅ 2026-12-16**

> Reporte urgente del dueño, con un cliente esperando: *"se borró la base, no hay ni una tabla"*. No se había borrado nada. Una consulta de solo lectura encontró las 36 tablas y las 12 migraciones en el esquema `minimarket`. El editor de tablas de Supabase abre en `public`, que está vacío a propósito (D-079). Lo que sí pasó: el proyecto Free se pausó tras una semana sin actividad y se restauró ese día, y el paso `datos` nunca se había corrido, así que no había super admin ni planes.
>
> Los datos de Aiven eran de prueba y el dueño decidió no traerlos. Para eso el comando guiado gana el paso **`inicial`** (D-082). Siembra permisos, unidades, planes y un super admin con contraseña nueva, y nunca tiendas de prueba. Es uno u otro con `datos`, y `render` se niega si no hay super admin.
>
> Dos fallas más, ya en el despliegue:
> - *El build de Render falló con P1013* ("invalid domain character in database URL"): la `DATABASE_URL` se había editado a mano. Se corrigió copiando los valores que entrega el paso `render`.
> - *`prueba` falló con "Can't reach database server"*, aunque el puerto respondía y `psql` llegaba a pedir contraseña. Prisma espera 5 s por la conexión, y el pooler de Supabase recién despertado tarda más. Las URL que arma el comando llevan ahora `connect_timeout=30` (también las de Render), y el comando reintenta solo dos veces.
>
> El aviso «Enter cuando la haya guardado» mostraba en pantalla lo que se pegara, y ahí se pegó una contraseña. Ahora esa entrada no se muestra. Las contraseñas de esta instalación son de demostración y se cambian al pasar al servidor del cliente.
>
> **Ensayo** en un PostgreSQL desechable: `tablas inicial render`, y luego el API en modo producción. El ingreso del super admin, el alta de un cliente, el ingreso del dueño y la lectura con el rol de ejecución dieron todos en verde. **Producción responde** desde Render contra Supabase (2026-12-17: `/health` 200). **Aiven deja de ser producción.**

**Corregir un producto mal registrado — ✅ 2026-12-17**

> Pedido del primer cliente por WhatsApp: escribió el precio de venta en la casilla del costo, así que cada venta le daba 0 % de ganancia. Preguntó cómo corregirlo, o si se podía eliminar el producto y registrarlo de nuevo.
>
> **Eliminar y volver a registrar no sirve.** Un producto con movimientos no se puede borrar (D-007, llaves en `RESTRICT`). Aunque se pudiera, el SKU y el código de barras seguirían ocupados. Lo correcto es editar. La edición existía en el API desde la Fase 1 (`PATCH /api/products/:id` y la configuración por tienda), pero **ninguna pantalla la usaba**. Es el punto 1 de [fase2-interfaz.md](docs/fase2-interfaz.md), diseñado y sin hacer hasta hoy.
>
> **El costo no tenía ningún camino (D-081).** Entra por la existencia inicial y por cada compra. Una compra mal registrada se corrige anulándola, y eso revierte el CPP con exactitud (Fase 3). Pero la existencia inicial no tiene compra que anular, y es justo ahí donde el cliente se equivocó. El nuevo endpoint es `POST /api/inventory/cost-corrections`:
> - Fija el CPP del producto en una tienda, con `FOR UPDATE` para no cruzarse con una venta o una compra en curso.
> - Exige motivo, el permiso de ajustar inventario **y** el de ver costos: quien no puede ver un costo tampoco puede fijarlo (A10). Una prueba lo comprueba con un trabajador al que se le delegan los ajustes, pero no los costos.
> - No escribe en el kardex, porque no cambia cantidades (el kardex exige `qty <> 0`). La huella va a la bitácora con el costo anterior, el nuevo, la existencia y el motivo, y cuenta como acción crítica.
> - Las ventas ya hechas conservan su costo (D-006). Si una venta de prueba quedó sin ganancia, se anula y se registra de nuevo. La pantalla lo dice.
>
> **La pantalla.** Cada fila de Productos tiene un botón **Editar**. Corrige nombre, categoría (por nombre, como en el alta), precio de venta y existencia mínima. A quien ve costos le muestra además el costo de compra. La ganancia por unidad y su margen se calculan mientras se escribe, en rojo si son cero o negativos. El motivo se pide solo si el costo cambia.
>
> Abajo está **Desactivar producto**, que es la respuesta honesta a "eliminar": el producto deja de aparecer en Vender y conserva su historial. Para que eso sea cierto, Vender busca ahora con `active=true`. Antes un producto desactivado aparecía en la búsqueda, y la venta fallaba recién al cobrar. El catálogo sigue mostrando los desactivados, tachados, para poder reactivarlos.
>
> La bitácora de la edición guarda ahora qué cambió, con su antes y su después. Antes registraba `product.update` sin detalle.
>
> **Sin migración:** no se toca ningún dato existente.
>
> **Pruebas:** 198 en el API (9 nuevas) y 96 en la web. Verificado en navegador con el caso del cliente:
> 1. Un producto a Q10.00 con costo Q10.00: la pantalla marca «Q 0.00 (0 %)».
> 2. El costo se corrige a Q6.50 con motivo: «Q 3.50 (35 %)».
> 3. La venta No. 583 congela 650 centavos de costo.
> 4. Desactivado el producto, Vender responde «Sin resultados».

**Contraseñas desde el panel de plataforma — ✅ 2026-12-24**

> Pedido del dueño: *"que pueda desde el super admin cambiar la contraseña si es necesario"*. Son dos casos distintos, y faltaban los dos.
>
> **La contraseña de un cliente (D-083).** El dueño de una tienda le reinicia la contraseña a su cajero desde Usuarios (D-064). Pero si el dueño perdía la suya, no había quien se la devolviera. El nuevo `POST /api/platform/tenants/:id/users/:userId/password` le pone una contraseña nueva:
> - La elige el super admin, o el sistema genera una fácil de dictar por teléfono.
> - Queda como temporal: al entrar con ella, el sistema pide cambiarla.
> - La anterior deja de servir y se cierran las sesiones de esa persona.
> - Exige motivo, y queda en la bitácora **del cliente** como acción crítica, con el motivo y sin la contraseña. El cliente ve quién lo hizo y por qué.
> - No quita la verificación en dos pasos. Si está activa, la pantalla avisa que además le van a pedir el código del teléfono.
> - Rechaza a un usuario desactivado: con la contraseña nueva tampoco podría entrar.
>
> No contradice D-028: una sesión de soporte («Ver como») sigue sin poder tocar credenciales. Lo que cambia es que aquí nada pasa en silencio.
>
> **En el panel.** La ficha del cliente (clic en su nombre) muestra ahora sus usuarios: nombre, usuario, rol, si debe cambiar su contraseña y su último ingreso. Cada usuario activo tiene un botón «Cambiar contraseña». La contraseña nueva se muestra una sola vez. De paso se corrigió un defecto: la ficha mostraba «dueño:» con un usuario que el API nunca enviaba.
>
> **La contraseña del propio super admin.** El endpoint ya existía desde D-045; faltaba el botón. Ahora hay un candado en la barra del panel. Pide la contraseña actual, cierra las demás sesiones y deja abierta la de quien la cambió.
>
> La generación de contraseñas temporales quedó en un solo lugar ([contrasena-temporal.ts](apps/api/src/lib/contrasena-temporal.ts)); antes había dos copias.
>
> **Pruebas:** 207 en el API (9 nuevas) y 96 en la web. Verificado en navegador: el cambio desde la ficha devolvió la contraseña temporal y el ingreso con ella pidió cambiarla; el cambio de la propia sobrevivió a recargar la página.

**Post-lanzamiento (priorizar según clientes):** ver §10 Mejoras futuras.

---

## 10. Riesgos técnicos y mejoras futuras

**Riesgos principales:**

| Riesgo | Mitigación |
|---|---|
| Fuga de datos entre tenants (el riesgo existencial del SaaS) | Doble capa app+RLS, tests de aislamiento en CI, revisión obligatoria de toda query cruda. |
| Carreras de stock / ventas duplicadas | Decremento atómico, idempotencia por `client_op_id`, tests de concurrencia. |
| Internet inestable en tiendas | PWA con reintentos idempotentes v1; **offline-first real es la mejora futura #1** (cola local + sincronización — proyecto grande, no improvisar). |
| Crecimiento sin límite de ledgers/auditoría | Particionado mensual día 1 + archivado a frío. |
| Diversidad de impresoras térmicas | Vía CSS universal como base + ESC/POS/QZ para experiencia premium; matriz de hardware probado documentada. |
| Deriva entre stock materializado y kardex | Job nocturno de reconciliación que alerta, nunca corrige en silencio. |
| Regulatorio (FEL/SAT) | Modelo de datos ya reserva campos; integración con certificador como fase dedicada. |
| Bus factor (equipo pequeño) | Este documento + ADRs + CI estricta + código aburrido y estándar. |

**Mejoras futuras (backlog priorizado):**
1. **Modo offline-first** del POS (cola local + sync). 2. **FEL** (facturación electrónica SAT vía Infile/Digifact). 3. **Ventas al crédito / "fiado"** con cuenta por cliente — altísimo valor en tiendas de barrio GT. 4. Cobro de suscripciones con **Recurrente**. 5. Transferencias de stock entre tiendas. 6. Notificaciones por **WhatsApp** (canal dominante en GT). 7. Conteo físico ciclado (inventarios parciales guiados). 8. Promociones/combos y precios por volumen. 9. Roles personalizados por tenant. 10. App móvil nativa para el dueño (solo dashboards). 11. API pública + webhooks. 12. BI multi-tienda comparativo.

---

## 11. Registro de decisiones (ADR)

> Formato: `D-###` | fecha | decisión | contexto/justificación breve. Toda decisión nueva se agrega aquí; si se revierte, se registra la reversión (no se edita la original).

| ID | Fecha | Decisión | Justificación |
|---|---|---|---|
| D-001 | 2026-07-31 | Monolito modular NestJS con Clean Architecture; no microservicios | §2.1: volumen del dominio, transaccionalidad, equipo pequeño. |
| D-002 | 2026-07-31 | Multi-tenancy: esquema compartido + `tenant_id` + RLS, defensa en dos capas | §2.2: costo marginal ~0 por tenant, migración única; RLS cubre bugs de app. |
| D-003 | 2026-07-31 | Tenant = negocio; tiendas como hijas; `tenant_id` denormalizado en tablas operativas | Requisito multi-tienda por cliente; RLS e índices sin joins. |
| D-004 | 2026-07-31 | PostgreSQL 16 + Prisma; dinero en `BIGINT` centavos; stock `NUMERIC(12,3)` | RLS nativo, ACID; sin floats en dinero; granel soportado. |
| D-005 | 2026-07-31 | Auth propia: JWT 15 min + refresh rotativo con detección de reuso; Argon2id | Costo de IdP externo por cajero; revocación por dispositivo. |
| D-006 | 2026-07-31 | Costeo por promedio ponderado por tienda; costo congelado en línea de venta | Estándar retail; utilidad histórica inmutable. |
| D-007 | 2026-07-31 | Ledgers inmutables (kardex, caja, auditoría) con triggers anti UPDATE/DELETE; anulaciones compensatorias | Requisito de trazabilidad total; nada crítico se borra. |
| D-008 | 2026-07-31 | Stock materializado en `store_products` + kardex como fuente de verdad + reconciliación nocturna | O(1) en POS sin sacrificar auditabilidad. |
| D-009 | 2026-07-31 | Impresión en dos vías: CSS 58/80 mm (universal) y ESC/POS vía QZ Tray (fase 6) | Funciona día 1 en todo hardware; experiencia premium después. |
| D-010 | 2026-07-31 | Escaneo: lector HID (principal) + cámara con BarcodeDetector/ZXing (fallback) | HID sin integración; cámara para quien no tiene lector. |
| D-011 | 2026-07-31 | Compras solo a fecha actual en v1 (sin retroactivas) | Evita recálculo retroactivo de CPP; se reevalúa con feedback real. |
| D-012 | 2026-07-31 | Precios con IVA incluido; régimen fiscal solo desglose informativo; FEL pospuesto | Práctica retail GT; FEL es fase dedicada (campos ya reservados). |
| D-013 | 2026-07-31 | Suscripciones: gestión manual v1; Recurrente como pasarela futura; Stripe descartado | Stripe no opera en GT; no bloquear lanzamiento. |
| D-014 | 2026-07-31 | Monorepo pnpm+Turborepo con `packages/shared` (tipos/DTOs/permisos) | Contratos tipados front-back; una fuente de validación (Zod). |
| D-015 | 2026-07-31 | DDL de referencia en [docs/schema.sql](docs/schema.sql); CLAUDE.md explica el porqué, el SQL define el qué | Mantiene este documento legible y el esquema exacto versionado. |
| D-016 | 2026-07-31 | **Stack definitivo por decisión del dueño del proyecto:** Express 5 + TypeScript (sustituye NestJS de D-001), React 19 + Vite SPA (sustituye Next.js), deploy en Render (Static Site + Web Service) con PostgreSQL en Aiven (sustituye VPS+Docker). Monorepo con npm workspaces (ajusta D-014: sin pnpm/Turborepo). | Familiaridad del desarrollador y cero operación de infraestructura — trabaja una sola persona. La arquitectura (monolito modular, Clean Architecture, multi-tenancy RLS) se conserva íntegra; solo cambia el andamiaje. |
| D-017 | 2026-07-31 | Tooling ligero para equipo de uno: sin Husky, sin pre-commit hooks, sin CI/CD pesado; TypeScript estricto + vitest **solo** en rutas críticas (aislamiento de tenants, auth, dinero/CPP, caja); deploy = autodeploy de Render en push | Pedido explícito del dueño: priorizar velocidad. Los tests se concentran donde un bug cuesta dinero o filtra datos. Se reevalúa si el equipo crece. |
| D-018 | 2026-07-31 | `users.email` **único global** (no por tenant) en v1 | Permite login con solo email+contraseña, sin selector de tenant. El caso "misma persona en dos negocios distintos" es raro; si aparece, se migra a `UNIQUE(tenant_id,email)` + selector. Actualizado en schema.sql. |
| D-019 | 2026-07-31 | Auditoría por llamada explícita `audit(tx, …)` en cada servicio, dentro de la misma transacción — no interceptor genérico | En Express, la llamada visible es más fiable (no hay acción auditable sin su línea de audit a la vista) y trivial de revisar. |
| D-020 | 2026-07-31 | Redis/BullMQ pospuestos a Fase 4 (rate limit y cache en memoria mientras haya una sola instancia); particionado de ledgers pospuesto hasta que el volumen lo amerite (se activa por migración SQL sin romper nada) | YAGNI aplicado a infraestructura: el diseño reserva los puntos de corte, el costo se paga cuando el problema existe. |
| D-021 | 2026-07-31 | Refresh token en `localStorage` en v1 (rotación + detección de reuso como mitigación), migrar a cookie `httpOnly` al tener dominio propio | `onrender.com` está en la Public Suffix List: el Static Site y el Web Service no pueden compartir cookies entre subdominios de Render. |
| D-022 | 2026-07-31 | Subida de evidencias (fotos de retiros/gastos) pospuesta hasta tener bucket R2/S3 (Fase 6); el campo `evidence_url` ya existe en los modelos | Sin credenciales de storage no hay nada que verificar; el modelo no bloquea la integración futura (URLs prefirmadas). |
| D-023 | 2026-07-31 | Las compras NO se vinculan a caja en v1 (no hay pago contado/crédito modelado); son recepciones de inventario. El pago al proveedor se registra, si sale de caja, como retiro o gasto | Cuentas por pagar es contabilidad de proveedores — dominio propio que merece su fase (va al backlog); mezclarlo ahora ensuciaría el arqueo. |
| D-024 | 2026-08-01 | El WORKER **no entra** al módulo de reportes (403); su "reporte de turno" es el detalle de su sesión de caja (Fase 2). El ocultamiento de costos (`costs.view`) sigue siendo load-bearing porque un tenant puede delegar `reports.view` a un trabajador vía `extraPermissions` | Cumple la matriz §3.2 ("solo su turno") sin construir un segundo módulo de reportes recortado. Un test cubre explícitamente el caso delegado: ve ventas, nunca costos ni utilidades. |
| D-025 | 2026-08-01 | Bucketing de reportes por día **local de Guatemala** (`AT TIME ZONE`), no por día UTC | Un cierre de caja de las 23:30 caería en el día siguiente si se agrupara por UTC: los totales diarios no cuadrarían con lo que el tendero contó esa noche. |
| D-026 | 2026-08-01 | `daily_store_stats` se recomputa por rango bajo demanda (borrar+reinsertar), no se actualiza incrementalmente | Idempotente por construcción: imposible que el agregado quede desincronizado del ledger. Cuando haya scheduler (Fase 6+) se llama al mismo endpoint por cron. |
| D-027 | 2026-08-01 | CSV con **BOM UTF-8** y separador coma | Sin BOM, Excel en Windows —el destino real de estos archivos— muestra "Categorï¿½a" en vez de "Categoría". Verificado byte a byte. |
| D-028 | 2026-08-01 | Impersonación **estrictamente de solo lectura** (403 en todo método ≠ GET), token de 15 min sin refresh, motivo obligatorio y auditada con `impersonating=true`. Actúa como el OWNER del tenant | El requisito dice "ver como tenant": soporte, no operar el negocio ajeno. Escribir como otro usuario es difícil de justificar ante un cliente y arruinaría la trazabilidad de su bitácora (¿quién hizo esa venta?). Sin refresh, la sesión muere sola y renovarla deja otra huella. |
| D-029 | 2026-08-01 | La contraseña temporal del onboarding se genera legible (sin `l/1/O/0`), se devuelve **una sola vez** y fuerza cambio al primer ingreso | El super admin se la dicta al cliente por teléfono o WhatsApp; no se guarda en claro en ningún lado. |
| D-030 | 2026-08-01 | Registrar un pago con estado ACTIVE **reactiva** al tenant suspendido por mora, sin paso manual aparte | El flujo real de cobranza es "me pagaron → vuelve a operar"; obligar a dos acciones invita a dejar clientes suspendidos por olvido. |
| D-031 | 2026-08-01 | Las sesiones de plataforma y de tienda usan claves de almacenamiento distintas (`mm.platformRefresh` vs `mm.refreshToken`), y el token de soporte vive en `sessionStorage` | Permite que el super admin tenga ambas sesiones abiertas sin pisarse — que es justo lo que ocurre al usar "ver como" — y que la sesión de soporte muera al cerrar la pestaña. |
| D-032 | 2026-08-01 | La PWA cachea **solo el armazón** (JS/CSS/HTML). Las respuestas del API **nunca** se cachean | Un POS que muestra stock o precios viejos es peor que uno que avisa "sin conexión": el cajero cobraría mal sin saberlo. El modo offline real (cola local + sincronización) sigue siendo mejora futura #1, y es un proyecto en sí mismo. |
| D-033 | 2026-08-01 | El secreto de 2FA vive en la tabla `user_totp`, no en una columna de `users`. Se revierte el intento de restringir por columna | Restringir columnas de `users` rompía toda consulta sin `select` explícito — la autorización por PIN de supervisor dejó de funcionar — y dejaba una trampa para cada función futura. Con el secreto aislado, `users` es una tabla normal para el runtime y el material de 2FA queda simplemente fuera de su alcance, igual que `refresh_tokens`. |
| D-034 | 2026-08-01 | Límites de autenticación en tres cubos: por cuenta (ip+correo, 10), por conexión (100) y por desafío 2FA (10). Configurables por entorno | Limitar solo por IP castiga a toda una tienda: los cajeros comparten conexión y el error de uno bloqueaba a los demás en pleno mostrador. La lógica de las claves se prueba por unidad; los límites se elevan en la suite para no chocar con una defensa calibrada para humanos. |
| D-035 | 2026-08-01 | El script de prueba de carga crea su **propio tenant desechable** en lugar de reutilizar el demo | Los ledgers son inmutables por diseño (los triggers rechazan `DELETE` incluso al superusuario), así que sus datos no se pueden retirar. En el tenant demo contaminarían para siempre las tiendas y los reportes; en uno aparte, no molestan a nadie. |
| D-036 | 2026-08-01 | El ingreso es por **nombre de usuario**, no por correo. El correo se conserva en el modelo y se sigue aceptando en el login | Un cajero de tienda de barrio no siempre tiene correo, y teclear una dirección larga en cada cambio de turno es fricción real con clientes esperando. Aceptar ambos evita romper integraciones y permite migrar sin avisos. |
| D-037 | 2026-08-01 | La comprobación de **acceso por tienda** vive en los servicios, no en los routers | Una ruta nueva que olvide la comprobación quedaría abierta; en el servicio, cualquier llamador —presente o futuro— queda cubierto. El permiso dice *qué* puede hacer alguien; la membresía, *dónde*. |
| D-038 | 2026-08-01 | Los reportes reparten el descuento del encabezado **en proporción a cada línea** (`line_total − line_total × descuento / subtotal`) | Sumar `line_total` a secas inflaba ingresos y utilidad en cualquier venta con descuento. El reparto proporcional es exacto a nivel de venta (las líneas suman el subtotal) y es la única atribución defendible a nivel de producto; el único margen es un centavo de redondeo por grupo. |
| D-039 | 2026-08-01 | Tema con **dos ejes que el usuario combina** (fondo oscuro + acento) sobre variables CSS, con interruptor para apagar el vidrio | Pedido explícito del dueño: colores oscuros y minimalistas, combinables con anaranjados, elegidos por el usuario. Escribir todo contra variables hace que cambiar de tema sea instantáneo y no deje ni un borde fuera de tono. El vidrio se apaga porque las computadoras de tienda no siempre tienen GPU decente. |
| D-040 | 2026-08-01 | Iconos SVG propios, **cero emojis**, en estilo **dúotono** (silueta rellena al 18 % + trazo) | En Windows los emojis se pintan con su propia paleta, que ningún tema puede corregir. El dúotono da volumen y calidez donde un pictograma de línea se ve genérico y frío, y sigue legible a 16 px, que es el tamaño de la barra. |
| D-041 | 2026-08-01 | **Un solo formulario de ingreso** para el tendero y el super admin: el servidor resuelve el tipo de cuenta y responde con `scope`, y la aplicación encamina a cada quien | Pedido del dueño: sobraba el enlace de "¿administra la plataforma?". Nadie tiene que saber que existen dos puertas. No filtra nada: una cuenta inexistente y una contraseña incorrecta dan exactamente el mismo error, verificado por prueba. |
| D-042 | 2026-08-01 | Tipografía **Outfit** (títulos) + **Manrope** (todo lo demás, incluidas las cifras con `tabular-nums`). Se descarta la monoespaciada para el dinero | Manrope alinea columnas igual de bien con cifras tabulares, pero un precio se lee como parte de la interfaz y no como salida de terminal. La monoespaciada anterior se sentía dura para lo que un cajero mira ocho horas al día. |
| D-043 | 2026-08-01 | Marca propia (toldo de tienda) en lugar del icono de caja registradora | A 24–32 px la caja registradora se leía como un rectángulo con ruido dentro. Un toldo se reconoce al instante, dice "tienda" sin ambigüedad y toma el acento del tema. |
| D-048 | 2026-11-20 | Tipografía **Fraunces** (serif variable, solo títulos y cifras protagonistas) + **Manrope** (interfaz y dinero) | Una serif con eje óptico le da carácter de rótulo de tienda a un producto que competía en pantallas iguales a las de todos. Se limita a los títulos: en una tabla de precios la legibilidad pesa más que el carácter, y ahí Manrope con cifras tabulares sigue siendo lo correcto. |
| D-047 | 2026-11-20 | El eje de temas pasa de "cuatro fondos oscuros" a **modo claro / oscuro / del sistema**, con acentos de croma bajo que traen un valor distinto por modo | Elegir entre cuatro negros no es una elección. Un modo claro sí cambia la vida de quien atiende junto a una ventana al mediodía. Y un acento que contrasta sobre basalto se pierde sobre papel, así que cada uno necesita su pareja: un solo valor para ambos modos obliga a sacrificar el contraste en uno de los dos. |
| D-046 | 2026-08-08 | Retirar a un cliente son **dos operaciones distintas**: dar de baja (reversible, conserva el historial) y eliminar definitivamente (irreversible, solo sobre un cliente ya dado de baja y escribiendo su identificador). La purga abre los disparadores de inmutabilidad con `SET LOCAL app.purge_tenant`, y **solo** para roles distintos de `app_runtime` | Un `DELETE` era imposible por diseño (D-007), y esa imposibilidad es lo que hace auditable al sistema: no se podía quitar sin más. La variable de transacción limita la excepción a la operación que la declara, y excluir al rol de ejecución garantiza que ni un bug de la aplicación ni un atacante que llegue hasta él puedan borrar un movimiento. Separar los dos niveles evita que "el cliente se fue" —que pasa seguido— termine borrando historial que quizá haga falta. |
| D-045 | 2026-08-08 | Cambiar la contraseña **revoca todas las sesiones** y devuelve uno nuevo a quien la cambió; exige la contraseña actual; una sesión de soporte no puede hacerlo. El super admin puede fijar la contraseña inicial del cliente | Cerrar sesiones es lo que la gente espera al cambiar su clave: si alguien más había quedado dentro, sale. Devolver un token nuevo evita expulsar también a quien hizo el cambio. Pedir la actual impide que una sesión olvidada en el mostrador se convierta en apropiación de la cuenta. Y que soporte no pueda cambiarla es la contraparte necesaria de la impersonación de solo lectura. |
| D-058 | 2026-11-25 | El API **rechaza cuerpos comprimidos** (`Content-Encoding` ≠ identity → 415) y el seed de demos pasa a **opt-in** (`SEED_DEMO_TENANTS=true`), ignorado en producción | Ningún cliente de este sistema comprime, así que aceptar `Content-Encoding` solo abría la ruta del aviso de DoS de body-parser; cerrarlo en código no depende de que una dependencia transitiva suba de versión, y el `override` de npm no prende con workspaces. El seed fallaba ABIERTO: la contraseña demo está en el archivo y el repositorio es público, así que olvidar la variable dejaba una cuenta conocida en el servidor que atiende clientes. |
| D-059 | 2026-11-25 | Los escaneos del POS entran a una **cola** que los procesa de uno en uno, y el campo se limpia al recibir, no al responder. El carrito se persiste en `localStorage` por tienda y caja, con vigencia de 12 h | El lector HID no espera a la red: limpiar el campo después del `await` borraba el código siguiente, y sin orden dos búsquedas competían por el mismo estado. Se descartó el caché del catálogo por código que sugería el informe: resuelve lo mismo pero agrega invalidación y el problema no era la latencia sino el orden. Para el carrito se eligió disco sobre contexto de React porque el contexto no sobrevive a recargar, y en una tienda se recarga. |
| D-060 | 2026-11-25 | Toda pantalla con datos remotos distingue **cargando / vacío / error**, con una primitiva propia y `aria-live` | Confundir "todavía no sé" con "no hay" es mentirle a quien usa el sistema: el cajero que lee "no hay turno abierto" abre un segundo turno y el tendero que lee "sin productos" cree que perdió su inventario. En el teléfono esa espera llegó a durar siete segundos. |
| D-061 | 2026-11-25 | Un identificador **opcional vacío en la URL** (`?storeId=`) se trata como ausente, no como inválido. Con basura ("abc") sigue siendo 400 | Las pantallas cargan la lista de tiendas de forma asíncrona, así que durante el primer segundo arman la URL sin valor. Rechazar eso convierte una carrera normal de la interfaz en un error que el cajero ve como "presioné Enter y no pasó nada". |
| D-062 | 2026-11-25 | El **costo promedio** se guarda en `NUMERIC(16,4)` y no en BIGINT de centavos; el API lo **redondea al salir**, y la valorización del inventario usa el valor preciso. Los montos que se cobran siguen todos en BIGINT | El CPP no es dinero que se cobre: es un valor derivado. Redondearlo al centavo multiplicaba el error por la existencia al valorizar y lo acumulaba en cada compra — con 24 unidades y dos compras, 17 centavos de desvío respecto de lo pagado. Redondear al salir mantiene intacto el contrato del API y lo que se congela en cada venta (`unit_cost_at_sale`), que sí es dinero. La migración ensancha la columna: no pierde un dato. |
| D-064 | 2026-11-25 | Módulo y pantalla de **usuarios de tienda**, con tres reglas en el servicio: nadie otorga un rol que no tiene (comparado por conjunto de permisos), las tiendas asignadas son del actor y de su negocio, y no se puede dejar al negocio sin dueño activo | El RBAC entero existía desde la Fase 0 y era inalcanzable: `users.manage` no lo consumía ningún endpoint, el dueño no podía crear un cajero y terminaba prestando su cuenta — con lo que la bitácora atribuía todo al dueño y dejaba de servir. Comparar por permisos y no por nombre de rol hace que la regla siga valiendo si mañana hay roles personalizados. La comprobación de que la tienda es del negocio cerró un agujero real: la llave foránea y RLS aceptaban una membresía apuntando a la tienda de otro cliente. |
| D-065 | 2026-11-25 | El API **se niega a arrancar en producción** si encuentra una credencial publicada en el repositorio: la contraseña del rol de ejecución, el secreto de ejemplo del JWT o la clave inicial del super admin | El repositorio es público y esas credenciales tienen que estar ahí para poder levantar el proyecto. Ya ocurrió que la del rol de ejecución siguiera siendo válida contra producción, y RLS no protege de eso porque quien se conecta con ese rol elige él mismo el `app.tenant_id`. Rotarla una vez no evita olvidarla en el siguiente despliegue; por eso la comprobación vive en el código y no en una lista de pasos. Se mira la contraseña y no la cadena entera, para no dar falsos positivos con un servidor que se llame parecido. |
| D-066 | 2026-11-25 | La cámara del POS trabaja en **modo continuo** con antirrebote por código, mide la luz para explicar por qué no lee, y siempre ofrece **escribir el código a mano** | Una compra son varios productos: cerrar el visor tras cada lectura obliga a reabrir, esperar el enfoque y apuntar de nuevo. El antirrebote es obligatorio en ese modo porque la cámara ve el mismo código treinta veces por segundo. Y callarse mientras falla es la peor opción: quien escanea no sabe si el problema es la distancia, la luz o el código — medir la luminancia permite decirlo, y la entrada manual es la salida que hace falta cuando hay un cliente esperando. |
| D-067 | 2026-11-25 | El lector físico se atiende con **captura global del teclado**, distinguiendo máquina de persona por la VELOCIDAD de la ráfaga (~4 ms entre teclas) y no por dónde está el foco | Es lo que D-010 decía desde el principio y nunca se implementó: lo que había era un campo enfocado, y el foco se pierde al tocar una cantidad, cerrar un diálogo o cambiar de tienda — el cajero dispara el lector, no pasa nada y no tiene cómo saber por qué. La prueba de velocidad es lo que permite escuchar el teclado entero sin romper los demás campos: nadie teclea trece caracteres a menos de 80 ms sostenidos, así que escribir en un campo nunca dispara la detección. |
| D-071 | 2026-11-26 | El listado de tiendas **filtra las inactivas**; el acceso por identificador no se toca. Los fixtures de prueba que crean tiendas nacen con `isActive: false`. Las 122 que ya existían se **desactivaron, no se borraron** | `stores.is_active` existía desde la Fase 0 y ningún listado lo filtraba: una sucursal cerrada seguía en el selector del cajero, lista para venderle — la columna era adorno. Y hay una interacción que nadie había atado: los ledgers son inmutables (D-007), así que una tienda **no se puede borrar nunca**, y `reports.test.ts` y `fase7-correcciones.test.ts` crean una tienda virgen en cada corrida —con razón: calculan totales a mano—, de modo que cada `npm test` dejaba cuatro para siempre en la lista que el dueño ve al abrir turno. Llegaron a 123 contra 1 real. Es el mismo razonamiento de D-035: lo que no se puede retirar, no se deja en los datos de alguien. El acceso NO se filtra porque cerrar una sucursal no debe romper un turno en curso ni esconder su historial de los reportes. Y se desactiva en vez de borrar porque borrar exigiría abrir la puerta de inmutabilidad (D-046) sobre un cliente que no se está dando de baja, para destruir 757 ventas y 4.372 movimientos de kardex; desactivar logra lo que se pide —que desaparezcan del selector— sin tocar un asiento, y es reversible. |
| D-076 | 2026-11-27 | La sesión se cierra **por inactividad** (encendido, 30 min por omisión, configurable por equipo de 15 min a 4 h o «Nunca») y, opcionalmente, **al cerrar la pestaña** (apagado por omisión), esto último guardando el token en `sessionStorage` y **nunca** con `beforeunload` ni un beacon. El cierre por inactividad **revoca en el servidor**. La campana deja de sondear cuando la pestaña está oculta | El refresh token vive 30 días en el navegador (D-021) y la computadora del mostrador es compartida: el siguiente que se siente ES el cajero del turno anterior — anula ventas, retira efectivo, ve márgenes, y la bitácora se lo atribuye a quien ya se fue, que es lo que deja un registro de auditoría sin valor (D-064). La inactividad es el predeterminado porque no depende de que alguien cierre algo, que es justo lo que no pasa al final de un turno; 30 minutos porque menos expulsa a un cajero que trabaja en una tarde floja y más deja la computadora abierta demasiado tiempo. `beforeunload`/beacon se descartan por una razón concreta: también se disparan AL RECARGAR, así que revocarían el token que la página está por reusar — `sessionStorage` hace la distinción que el evento no puede hacer (muere con la pestaña, sobrevive a recargar, que es lo que una tienda necesita: ahí se recarga, D-059). Y queda apagado por omisión porque el sistema de un teléfono descarta pestañas en segundo plano: encenderlo para todos expulsaría al cajero que se fue a WhatsApp y volvió. La pausa del sondeo cierra una fuga medida: la campana golpeaba el API cada 2 minutos incluso oculta, ~720 peticiones al día por pestaña abandonada, a cambio de nada. |
| D-077 | 2026-12-02 | La base **puede** mudarse a Supabase, con condiciones: **un proyecto por sistema** (nunca compartir base con el otro SaaS), conexión por el **pooler compartido en modo sesión** (5432), esquema creado con `prisma migrate deploy` como `postgres`, y datos movidos con `pg_dump -d … --data-only --enable-row-security --rows-per-insert=500 --exclude-table=_prisma_migrations` cargados con `--single-transaction`. Nada se apunta en Render sin `npm run verificar:base` en verde. Procedimiento en [docs/supabase.md](docs/supabase.md); **paso 0 pendiente**: comprobar que `app_runtime.<ref>` conecta por el pooler y que `current_user` es `app_runtime` literal | Compartir base con el otro sistema le daría a `app_runtime` lectura y escritura sobre sus tablas, presentes y futuras (`GRANT … ON ALL TABLES` + `ALTER DEFAULT PRIVILEGES IN SCHEMA public`). Modo sesión porque el aislamiento viaja en `set_config(…, TRUE)` por transacción y el modo transacción es el único lugar donde equivocarse por poco cruza clientes. Las tres opciones del volcado salieron de un ensayo local con un administrador sin superusuario ni BYPASSRLS, y cada una corrige una falla medida: sin `--enable-row-security` el archivo trae `row_security = off` y ni vuelca ni carga; sin `--rows-per-insert`, PostgreSQL prohíbe `COPY FROM` bajo RLS; con la URI antes de las opciones, el `psql`/`pg_dump` de Windows las ignora. Resultado del ensayo: 12 migraciones sin superusuario, 35 tablas y 168,485 filas idénticas, carga en 4 s, los 8 chequeos del verificador en verde. Se descartó apagar FORCE durante la carga: funciona, pero abre una ventana sin aislamiento. El mismo defecto del volcado estaba en docs/respaldos.md, oculto porque el ensayo de agosto se hizo como superusuario; corregido. |
| D-078 | 2026-12-02 | **Revisa D-077 por decisión del dueño:** los dos SaaS comparten **un solo proyecto de Supabase**, cada uno en su esquema. Minimarket vive en `minimarket`, cuyo dueño es `minimarket_admin` (NOSUPERUSER, NOBYPASSRLS), con su propio `app_runtime`. **Ninguna aplicación se conecta como `postgres`**; esto deja sin efecto el "esquema creado como `postgres`" de D-077. La URL de Prisma lleva `&schema=minimarket`. La migración `rls_security` da los permisos sobre `current_schema()` y no sobre `public` fijo, y en la base de desarrollo se actualizó su huella (una fila de `_prisma_migrations`). Se agregan `volcado:esquema`, la sección 8 de `verificar:base` (la frontera con el otro sistema) y una prueba que impide escribir `public` en una migración | Un proyecto por sistema era lo más simple de defender, pero compartir es decisión del dueño, y este diseño lo hace seguro. El ensayo midió por qué hace falta cada pieza. Con la migración vieja, migrar como `postgres` le daba al runtime lectura y escritura sobre todas las tablas del otro sistema, presentes y futuras (y las leyó), y migrar como el dueño del esquema fallaba. Con `current_schema()` una base propia no cambia, porque su esquema actual ES `public`. Editar una migración aplicada se midió antes de hacerlo: `migrate deploy` y `migrate status` no lo notan (Aiven intacto), y `migrate dev` exige borrar la base; por eso se actualizó la huella local en vez de aceptar el borrado. El nombre `app_runtime` no puede cambiar, porque la puerta de purga lo compara literal (D-046); el otro sistema no puede usar ese nombre de rol, porque un rol es uno solo para todo el proyecto. El plan Free no hace respaldos automáticos, así que el respaldo semanal del esquema es obligatorio (ensayado de ida y de vuelta). Procedimiento en [docs/supabase.md](docs/supabase.md). **Sigue pendiente** su paso 2: que los roles propios conecten por el pooler. |
| D-079 | 2026-12-02 | **Revisa D-078 por decisión del dueño:** Minimarket va a **su propio proyecto de Supabase** («Mini Market»), y el del otro sistema (Autotel SAAS) no se toca. De D-078 se conserva todo lo demás: el esquema `minimarket` de `minimarket_admin`, `app_runtime`, ninguna aplicación como `postgres`, `&schema=minimarket` en la URL y `rls_security` sobre `current_schema()`. La API de datos se apaga al crear el proyecto. El SQL del paso 1 se niega a correr si `public` tiene tablas. Los restos del paso 1 que se corrió en Autotel con el plan anterior (dos roles sin contraseña, un esquema vacío y la membresía de `postgres`) se retiran solo con el visto bueno del dueño | El plan Free admite dos proyectos, y separados no hay frontera que cuidar entre los dos sistemas: cada uno tiene su servidor, sus roles y su pooler. El esquema y los roles propios se quedan por dos razones. Migrar como `postgres` en `public` ataría la política de paso (`TO CURRENT_USER`) a la cuenta maestra del proyecto, así que el API tendría la contraseña que alcanza también `auth` y `storage`. Y pondría las tablas sin RLS a propósito (`platform_users`, `refresh_tokens`, `user_totp`) en el esquema que expone la API de datos. Desde octubre de 2026 Supabase ya no las abre por su cuenta, pero basta un permiso de más. La guarda del paso 1 existe porque el SQL Editor cambia de proyecto con un clic, y el error caro es correrlo en el otro. |
| D-080 | 2026-12-02 | La mudanza la hace un **comando guiado** (`npm.cmd run supabase -w apps/api <pasos>`). Genera las contraseñas y exige pegarlas de vuelta desde el gestor. Las fija en Supabase con su **huella SCRAM-SHA-256**, calculada en local. Se las pasa a `psql` y `pg_dump` solo por el entorno del proceso hijo. Usa el portapapeles excluido del historial y de la nube, y lo vacía. Pregunta y recuerda el proyecto de destino, y se niega a lo que no tiene vuelta. Se invoca con **`npm.cmd`**, no con `npm` | Pedido del dueño: *"avanzame todo lo que puedas para que no me equivoque"*, con las contraseñas en sus manos. Una guía de comandos sueltos depende de no equivocarse en ninguno; el comando convierte cada error caro en una negativa con explicación. La huella SCRAM, porque Supabase registra toda sentencia de estructura (`log_statement = ddl`) y un `ALTER ROLE … PASSWORD 'clave'` dejaría la clave en sus registros. El entorno del hijo, porque la línea de comandos de un proceso la lee cualquier programa de la máquina. Pegar de vuelta desde el gestor, porque una contraseña fijada en la base y mal guardada deja el sistema sin acceso justo el día de un respaldo. Y `npm.cmd`, porque se midió que `npm.ps1` está bloqueado por la política *Restricted* de Windows y que, donde corre, se come el `--`. |
| D-081 | 2026-12-17 | El **costo de compra (CPP) se puede corregir** por producto y tienda con `POST /api/inventory/cost-corrections`. Exige motivo, permiso de ajustar inventario **y** de ver costos, no escribe en el kardex y deja bitácora (antes, después y motivo) como acción crítica. Las ventas ya hechas conservan su costo. Un producto con historial se **desactiva**, no se borra, y Vender busca solo los activos (`active=true`) | Un cliente real cargó la existencia inicial con el precio de venta como costo, y cada venta salía con 0 % de ganancia. La compra mal registrada ya tenía arreglo (anularla revierte el CPP); la existencia inicial no tenía ninguno. Sin kardex, porque el kardex registra cantidades y aquí la cantidad no cambia. Se pide ver costos además de ajustar porque un dueño puede delegar los ajustes a un trabajador sin mostrarle los costos (A10), y fijar un número que no se puede ver no tiene sentido. Reescribir el costo congelado de las ventas pasadas se descartó: rompería D-006, y la utilidad de un mes ya cerrado cambiaría sin que nadie anulara nada. |
| D-082 | 2026-12-16 | El comando de mudanza gana el paso **`inicial`**, excluyente con `datos`: empieza sin datos, con catálogo, planes y super admin, y nunca con tiendas de prueba. Las URL que arma llevan `connect_timeout=30`, y la conexión se reintenta dos veces ante "Can't reach database server" | Los datos de Aiven eran de prueba y el dueño decidió no traerlos, con un cliente esperando. Prisma espera 5 s por omisión, y el pooler de Supabase recién despertado de una pausa del plan Free tarda más; falla igual que un servidor caído, aunque el puerto responda. El tiempo de espera va también en las URL de Render, porque el API arranca justo después de esas pausas. |
| D-083 | 2026-12-18 | El super admin puede **ponerle una contraseña nueva a un usuario de un cliente** con `POST /api/platform/tenants/:id/users/:userId/password`: elegida por él o generada. Queda como temporal, cierra las sesiones de esa persona, exige motivo y se escribe en la bitácora **del cliente** como acción crítica, sin la contraseña. No quita la verificación en dos pasos (la respuesta avisa si está activa) y rechaza a un usuario desactivado. En el panel: la ficha del cliente lista sus usuarios con un botón por cada uno, y la barra tiene «Cambiar mi contraseña» para el propio super admin | A un cajero se la reinicia el dueño (D-064), pero al dueño que perdía la suya no había quien se la devolviera. No contradice D-028: una sesión de soporte sigue sin poder tocar credenciales. La diferencia es que aquí nada pasa en silencio: la contraseña anterior deja de servir, la nueva hay que cambiarla al entrar, y el cliente ve en su bitácora quién lo hizo y por qué. |
| D-075 | 2026-11-26 | El foco automático del campo de escaneo lo gobierna un **interruptor por equipo** —«Lector de códigos», en el menú de la cuenta— y no una heurística. La heurística `(hover: none) and (pointer: coarse)` solo fija el valor inicial (encendido en computadora, apagado en teléfono); nunca el agente de usuario ni `maxTouchPoints`. Tampoco se enfoca mientras el visor de la cámara está abierto, y los campos que la persona abre para escribir (montos, motivos, el código a mano) no se tocan | En un teléfono, enfocar un campo de texto ES abrir el teclado: con la cámara en modo continuo, cada producto que entraba al carrito lo hacía subir y tapar media pantalla, el visor incluido. Y el foco ya no servía para lo que se puso, porque el lector físico se atiende con captura global desde D-067. Pero adivinarlo no alcanza: un teléfono con lector Bluetooth y una computadora de mostrador sin lector son igual de reales, y el navegador no tiene forma de saber si hay un lector conectado — así que se pregunta. Por equipo y no por cuenta, porque la computadora del mostrador y el teléfono del dueño son el mismo usuario y necesitan respuestas distintas. `maxTouchPoints` da positivo en cualquier portátil con pantalla táctil, donde el teclado es físico y el foco sí conviene; el agente de usuario miente y envejece. Ante la duda se deja el foco: de los dos errores posibles es el que nadie nota. |
| D-073 | 2026-11-26 | El **proveedor de una compra es opcional** (`supplier_id` pasa a aceptar nulos). El reporte por proveedor cambia a `LEFT JOIN` y agrupa las de ocasión en «Sin proveedor»; `product_suppliers` no se toca cuando no hay proveedor. Opcional no es sin validar: un identificador inexistente sigue dando 404 | Una tienda de barrio no le compra todo a un proveedor con NIT — el cartón de huevos se trae de la esquina y la caja de tomate del mercado. Obligarlo llenaba el maestro de fichas inventadas, o hacía que la compra no se registrara, que es peor porque deja el inventario mal. El `LEFT JOIN` no es un detalle: con el join interno las compras sin proveedor habrían desaparecido del reporte **sin un solo error**, y su total habría dejado de cuadrar con el del tablero — un descuadre callado entre dos pantallas es lo que hace que el dueño deje de creerle a las cifras. La migración solo quita la restricción: ninguna fila existente se toca. |
| D-074 | 2026-11-26 | El resumen de inicio abre en **HOY**, no en 7 días, y el rótulo de la cifra protagonista dice de cuándo es. Con ese rango la gráfica se alimenta de la semana por una petición aparte y se titula «Ventas de la semana» | Quien abre el sistema a las siete de la mañana quiere saber cómo va SU día; un promedio de siete días mezcla el sábado bueno con el martes flojo y no responde la pregunta con la que se abre la tienda. La semana y el mes siguen a un clic. La gráfica se separa del selector porque «ventas por día» de un solo día es una barra: no dice nada, y dejarla así habría sido cambiar un valor por defecto a costa de romper un panel. |
| D-072 | 2026-11-26 | El arranque del escáner quita de la ruta crítica todo lo que no hace falta: **un solo decodificador** (se espera al WebAssembly; la librería de JavaScript solo si aquel falla), la cámara se **elige antes de abrir** con `enumerateDevices()` en vez de abrir, mirar y reabrir, se pide **1280×720** y no 1080p, y enfoque/linterna/bloqueo de pantalla van sin `await`. Además el visor **dice en qué va** mientras la cámara abre y no dibuja la guía hasta que hay imagen; el decodificador se precalienta al apoyar el dedo en el botón y, en equipos con cámara recordada, al abrir el punto de venta | Reporte del dueño en iPhone: "abre el escáner y se queda negra la pantalla, como que la cámara no iniciara". Eran cuatro costos sumados y uno de ellos autoinfligido: bajar los dos decodificadores ponía ~448 kB de JavaScript a competir por el hilo que tiene que pintar el vídeo, y la reapertura para corregir la cámara (D-070) duplicaba literalmente el rato de negro. 1080p compraba margen innecesario —un EAN-13 a 720p deja ~6 píxeles por módulo y se decodifica con 2 o 3— y lo pagaba en latencia del primer cuadro y en píxeles por cuadro. Lo quinto no era lentitud: medio segundo a dos segundos de apertura es irreducible, pero un rectángulo negro y mudo se lee como una falla y una espera explicada se tolera; por eso el aviso y por eso la guía no aparece antes de la imagen. El precalentado se limita a quien usa la cámara porque son 412 kB comprimidos y quien escanea con lector físico no tiene por qué pagarlos. |
| D-068 | 2026-11-26 | El escáner decodifica con **ZXing compilado a WebAssembly** (`zxing-wasm`), cargado en paralelo al abrir el visor y con la versión de JavaScript como respaldo mientras llega o si no carga. El `.wasm` se sirve **desde el propio origen**, no desde un CDN, y entra al precaché de la PWA | Safari nunca implementó `BarcodeDetector`, así que todos los iPhone decodifican en JavaScript puro. Medido: un cuadro de 1600×600 cuesta 8,2 ms en JavaScript y 1,5 ms en WebAssembly; insistiendo con `tryHarder`, 48,8 ms contra 3,1 ms. A 30 cuadros por segundo hay 33 ms por cuadro, o sea que el modo insistente tardaba **más de un cuadro completo** en una computadora de escritorio, y se enciende justo cuando el cajero está batallando. Desde el propio origen porque una tienda puede estar sin internet con el servidor respondiendo, y porque un CDN ajeno no tiene por qué saber cuándo escanea cada tienda. En paralelo, y no antes de empezar, para que los primeros segundos del visor no estén muertos. Comprobado además que `tryInvert` NO cubre códigos lineales (solo matriciales): la inversión de píxeles a mano se queda. |
| D-069 | 2026-11-26 | Antes de usar el detector nativo se le pregunta con `getSupportedFormats()`; si no declara los formatos de tienda, se usa el WebAssembly. El camino nativo decodifica **del vídeo directo**, sin copiar a un lienzo | En Android, `BarcodeDetector` depende del módulo de códigos de Google Play Services. Donde ese módulo no está, el objeto existe, construirlo no falla y `detect()` devuelve vacío para siempre: no lee nunca y no hay error que lo delate — el caso textual de "en algunos entornos no da". Y el `drawImage` de 1920×1080 por cuadro era trabajo de más que en un teléfono barato se come el presupuesto; al vídeo directo además se mira el cuadro entero, así que deja de castigar a quien apunta fuera de la franja. |
| D-070 | 2026-11-26 | La cámara trasera se **elige sola** puntuando su etiqueta (se penaliza ultra gran angular, teleobjetivo, profundidad, infrarroja y, poco, macro; "wide" a secas no), y solo se reabre cuando la ventaja justifica el parpadeo. La cámara recordada se pide con tres intentos cada vez menos exigentes y el identificador que falla se olvida | `facingMode: environment` deja elegir al sistema entre las tres o cuatro traseras de un teléfono moderno, y suele dar la ultra gran angular, que reparte los píxeles en un campo tres veces más ancho: es la causa de "en este teléfono no escanea". Se juzga por la etiqueta porque el navegador no expone la distancia mínima de enfoque por ninguna vía, y las etiquetas son honestas. "Wide" no se penaliza porque en un iPhone "Back Dual Wide Camera" ES la principal. Los tres intentos cierran un defecto propio: un `deviceId` recordado de otro equipo hacía que el navegador rechazara todo con `OverconstrainedError`, y como el identificador malo seguía guardado, el escáner quedaba muerto para siempre en esa computadora o teléfono. |
| D-063 | 2026-11-25 | El escáner decodifica **un cuadro nuevo por pasada** (`requestVideoFrameCallback`) sobre la **franja central**, con un cuadro completo intercalado cada cinco; pide enfoque continuo y 1920×1080; ofrece **linterna**, elección de cámara y zoom. Para ZXing el recorte se reduce a 1024 px y, tras 2,5 s sin leer, se insiste con `TRY_HARDER` | El bucle anterior iba en `requestAnimationFrame` sobre una cámara de 30 fps: la mitad de las pasadas analizaban un cuadro ya analizado, y cada pasada cuesta decenas de milisegundos sobre dos millones de píxeles. El enfoque continuo es la causa número uno de "a veces no lee". La linterna importa porque un mostrador está a contraluz. La elección de cámara, porque un Android expone varias traseras y el sistema suele dar la gran angular, que no enfoca a los 15 cm donde se pone un código. Y el recorte reducido es solo para ZXing porque Safari nunca implementó `BarcodeDetector`: todos los iPhone decodifican en JavaScript puro y son los que pagan cada píxel. |
| D-057 | 2026-11-20 | Una sola capa de animación de entrada por pantalla: `Page` la aplica y ninguna página vuelve a aplicarla a sus secciones. La opacidad del fotograma termina al 38 % del recorrido; el resto es desplazamiento | Dos `.surgir` anidadas multiplican sus opacidades, y el resultado es media pantalla translúcida durante casi medio segundo. Sobre fondo oscuro eso no se lee como una entrada sino como un velo blanco encima de todo — se reportó tres veces como "sombra blanca" antes de encontrarlo. Terminar la opacidad temprano deja el movimiento sin el fantasma: la pieza se desliza, pero ya sólida. |
| D-056 | 2026-11-20 | En modo oscuro, una superficie de vidrio se levanta del fondo con **`backdrop-filter: brightness()`**, no con un relleno blanco. El relleno queda en el mínimo (0,07–0,02) y el brillo del fondo hace el trabajo | Un velo blanco sube el valor y mata el croma al mismo tiempo: la superficie queda más clara pero más muerta, que es exactamente la sensación de "opaco". El brillo del backdrop amplifica la luz que ya hay detrás —el azul del lienzo sigue siendo azul, solo que más luminoso— y es además lo que hace físicamente el vidrio esmerilado: dispersa la luz, no la cubre. Con esto el panel queda al doble de luminosidad del lienzo conservando su color, y el marco (barra lateral y superior) se queda sin brillo a propósito para seguir hundido. |
| D-055 | 2026-11-20 | El modo oscuro se construye con **cuatro escalones de valor separados** (suelo 7 %, cromo por debajo del lienzo, superficies 15–24 %), matiz fijo en 222–226°, degradado vertical en el lienzo, cinco campos de luz ambiental, y la luz de las superficies puesta en líneas (canto y aro) con tinta azul clara en vez de blanco puro | Un modo oscuro se ve genérico cuando fondo, marco y superficies caen en el mismo valor: sin escalones no hay nada que mirar y el resultado es indistinguible del tema por omisión de cualquier editor. Hundir el cromo por debajo del área de trabajo es lo que convierte la pantalla en una composición —marco quieto, contenido iluminado— y la luz ambiental es lo que le da al vidrio algo que refractar. Todo se consigue con valor y posición, no con saturación: ninguna superficie sube de croma. El intento de poner esa luz como mancha —un foco radial en la esquina de cada panel— se revirtió el mismo día: sobre oscuro lee como velo blanco sucio, no como reflejo. La luz en un material oscuro va en los cantos, y con tinta fría, no blanca. |
| D-054 | 2026-11-20 | Cada módulo tiene su **color propio** (variable `--tono-*`, un valor por modo), aplicado solo al glifo y a su pastilla; texto y superficies siguen neutros. Se redibujan los glifos de Vender, Caja, Compras y Gastos | Ocho iconos del mismo color obligan a leer las ocho etiquetas para encontrar una; con un tono cada uno, el icono es la referencia y la navegación se vuelve muscular. Limitarlo al glifo evita el semáforo: el color identifica, no decora la superficie. El redibujo corrigió además un choque real — el icono de Compras era un carrito, el mismo símbolo del logotipo, repetido dentro de la aplicación — y dos glifos que no sobrevivían por debajo de 24 px. |
| D-049 | 2026-11-20 | La identidad visual se deriva del **logotipo del producto** (azul marino `#002055` + azul `#0061F3`): neutros fríos de croma 12–20 % para el 95 % de la pantalla y el azul de la marca al 68 % solo para lo accionable. El logo se sirve en **dos versiones de tinta** (una por modo) en vez de redibujarse o recolorearse a un solo color | Lo "saturado" lo produce el área, no el color: el acento en poca superficie se ve elegante; un fondo teñido, nunca. Y el logo es del cliente: redibujarlo como SVG propio habría sido una reinterpretación, y pintarlo de un solo color habría perdido el bicolor que lo identifica. Dos archivos y una regla de CSS conservan el trazo original y lo dejan legible en los dos modos, ya pintado en el primer fotograma (sin el parpadeo de resolver el tema en JavaScript). |
| D-050 | 2026-11-20 | La navegación pasa de **barra horizontal de ocho enlaces** a **columna izquierda con los módulos agrupados por tarea** (Mostrador / Inventario / Administración), plegable a riel; en teléfono, cajón lateral más barra inferior con los cuatro módulos de mostrador. La tabla de módulos es fuente única y la consumen columna, barra, buscador (Ctrl/⌘+K) y tablero de inicio | Ocho elementos iguales en fila obligan a leerlos todos para encontrar uno, y ponen "Proveedores" al mismo nivel que "Cobrar", que es el 90 % de los usos. Tres grupos de dos o tres se recorren de un vistazo. Una columna permanente además enseña el sistema completo —el cliente entiende qué compró sin capacitación— y muestra siempre dónde está parado. Fuente única porque cuatro listas de módulos divergen a la tercera función nueva. |
| D-051 | 2026-11-20 | El efecto **vidrio es obligatorio**: se elimina el interruptor de D-039. Solo lo atenúa `prefers-reduced-transparency` | Pedido explícito del dueño: el material es parte de la identidad del producto, no un adorno opcional. Un interruptor de apariencia que el cliente puede dejar apagado significa que la mitad de los clientes ve otro producto. La necesidad real —menos transparencia por accesibilidad— ya la declara la persona en su sistema operativo, y ese canal sí se atiende. |
| D-052 | 2026-11-20 | Tipografía **Inter** (interfaz) + **Inter Tight** (titulares y cifras protagonistas). Revierte la serif Fraunces de D-048 | Pedido del dueño: letras más sencillas. Una serif con eje óptico da carácter, pero el carácter de este producto ya lo pone el logotipo; la letra de un sistema que alguien mira ocho horas tiene que desaparecer, no competir. Inter en dos anchos da jerarquía sin introducir una segunda voz. |
| D-053 | 2026-11-20 | Las clases del material (`glass*`, `surgir`, tipografía) viven en `@layer components`, por debajo de las utilidades de Tailwind | Sin capa, el `position: relative` que el vidrio necesita para su aro de 1 px le ganaba a la utilidad `sticky` y la barra lateral desaparecía al bajar por la página. Dentro de la capa, cualquier utilidad manda sobre el material — que es el orden correcto: el material define cómo se ve una superficie, la utilidad dónde se coloca. |
| D-044 | 2026-08-02 | El alta por escaneo usa un endpoint de coincidencia **exacta** (`/api/products/barcode/:code`), no la búsqueda del catálogo, y ofrece **vincular el código a un producto existente** además de crear uno nuevo | La búsqueda hace `contains` sobre el nombre: un código contenido en otro texto daría un falso positivo y crearía una ficha duplicada. Y quien cargó su catálogo por CSV no tiene códigos: sin la opción de vincular, cada escaneo de un producto que ya existe generaría un duplicado — exactamente el problema que el escáner debía evitar. |

---

## 12. Estructura de proyecto prevista

```
/
├── CLAUDE.md                  ← este documento (mantener SIEMPRE actualizado)
├── docs/
│   ├── schema.sql             ← modelo relacional de referencia (PostgreSQL)
│   └── deploy.md              ← pasos de despliegue Render + Aiven
├── apps/
│   ├── api/                   ← Express: src/modules/{auth,platform,tenancy,audit,
│   │                             catalog,inventory,sales,cash,purchasing,expenses,reports}
│   │                             src/middleware/ · src/lib/ · prisma/ · tests/
│   └── web/                   ← React+Vite: src/{pages,api,auth,components}
└── packages/
    └── shared/                ← tipos, DTOs Zod, catálogo de permisos, utilidades de dinero
```
Dev local: PostgreSQL instalado en la máquina (o instancia dev en Aiven); producción: Aiven. Sin Docker ni CI por decisión D-017 — el deploy es `git push` (autodeploy de Render).

**Reglas de trabajo permanentes (checklist previo a crear cualquier archivo):** ¿es la solución más simple que cumple? ¿escala a miles de tiendas? ¿mantiene aislamiento entre tenants? ¿respeta la separación de módulos (sin imports cruzados de repositorios)? ¿evita duplicación contra `packages/shared`? ¿queda auditado lo que deba auditarse? Si alguna respuesta es no → replantear antes de escribir.
