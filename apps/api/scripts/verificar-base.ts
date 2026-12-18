/**
 * Verificación de la base: ¿sigue puesto el aislamiento?
 *
 * POR QUÉ EXISTE ESTE SCRIPT.
 *
 * En este sistema el aislamiento entre clientes NO es código de la aplicación:
 * son un rol de Postgres sin BYPASSRLS, las políticas RLS con FORCE de cada
 * tabla y los disparadores de inmutabilidad (CLAUDE.md §2.2 — D-002, D-007,
 * D-046). Todo eso vive EN LA BASE, no en el repositorio.
 *
 * Esa es la parte incómoda: mudar la base de proveedor, o restaurar un
 * respaldo, puede dejar la aplicación andando perfectamente —login, ventas,
 * reportes— y el aislamiento abierto, sin un solo error en los logs. El día que
 * se note, se nota porque un cliente vio los datos de otro.
 *
 * El ensayo de restauración de la Fase 6 comprobó esto A MANO (docs/respaldos.md).
 * Esto es lo mismo, automatizado, y corre contra CUALQUIER base: la de
 * desarrollo, una restaurada o la de producción.
 *
 * No reemplaza a tests/isolation.test.ts: esa suite prueba el comportamiento
 * contra los tenants de demostración y solo corre en desarrollo. Esto comprueba
 * la ESTRUCTURA y los permisos reales del rol de ejecución, y es seguro contra
 * una base con clientes de verdad.
 *
 * TAMBIÉN SIRVE PARA LA BASE COMPARTIDA (D-078). En Supabase, Minimarket vive en
 * su propio esquema junto a otro sistema. Todo se mide sobre el esquema de la
 * conexión (`?schema=` en la URL), y una sección aparte comprueba la frontera:
 * que el rol de ejecución no alcance tablas de otro sistema y que la API de
 * datos de Supabase no alcance las de Minimarket.
 *
 * ES DE SOLO LECTURA, con una excepción deliberada: comprobar que la puerta de
 * purga está cerrada exige intentar un borrado de verdad. Se intenta sobre UNA
 * fila, dentro de una transacción que SIEMPRE se revierte.
 *
 *   npm run verificar:base -w apps/api
 */
import 'dotenv/config';
import { prismaAdmin, prismaRuntime } from '../src/lib/prisma.js';

const fallos: string[] = [];
const avisos: string[] = [];

const ok = (m: string) => console.log(`  ✔ ${m}`);
const mal = (m: string) => {
  fallos.push(m);
  console.error(`  ✖ ${m}`);
};
const aviso = (m: string) => {
  avisos.push(m);
  console.warn(`  · ${m}`);
};
const titulo = (m: string) => console.log(`\n${m}`);
/** Mensaje completo. Los de Prisma EMPIEZAN con un salto de línea, así que
 *  quedarse con la primera línea daba cadena vacía — y la prueba de la puerta
 *  de purga terminaba comparando su expresión contra ''. */
const completo = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Una línea legible para el informe, sin perder el contenido al recortar. */
const linea = (e: unknown) =>
  completo(e)
    .split('\n')
    .map((l) => l.trim())
    // El encabezado genérico de Prisma ("Invalid `prisma.$queryRawUnsafe()`
    // invocation:") no dice nada; la causa viene después —"Authentication
    // failed…", "Raw query failed. Code: …"—. En Supabase es justo la línea que
    // distingue un 28P01 del pooler de cualquier otra cosa.
    .filter((l) => l && !l.startsWith('Invalid `prisma'))[0] ?? 'sin mensaje';

// ── 1. Conexión ──────────────────────────────────────────────────────────────
// El rol de runtime es el que decide si esta base sirve. Si no puede conectarse,
// no hay segunda capa de defensa y nada más de lo que sigue importa.
titulo('1. Conexión');

type Quien = { usuario: string; base: string; version: string; esquema: string | null };
// current_schema() es el primer esquema del search_path que EXISTE. Prisma lo
// fija con `?schema=` en la URL; sin el parámetro, es public.
const SELECT_QUIEN = `SELECT current_user AS usuario, current_database() AS base,
                             current_setting('server_version') AS version,
                             current_schema() AS esquema`;

let adminRol = '';
let adminEsquema: string | null = null;
try {
  const [a] = await prismaAdmin.$queryRawUnsafe<[Quien]>(SELECT_QUIEN);
  adminRol = a.usuario;
  adminEsquema = a.esquema;
  ok(
    `DATABASE_URL conecta como "${a.usuario}" a "${a.base}", esquema "${a.esquema ?? '—'}" ` +
      `(PostgreSQL ${a.version})`,
  );
} catch (e) {
  mal(`DATABASE_URL no conecta: ${linea(e)}`);
}

let runtimeRol = '';
let runtimeEsquema: string | null = null;
try {
  const [r] = await prismaRuntime.$queryRawUnsafe<[Quien]>(SELECT_QUIEN);
  runtimeRol = r.usuario;
  runtimeEsquema = r.esquema;
  ok(`APP_DATABASE_URL conecta como "${r.usuario}" a "${r.base}", esquema "${r.esquema ?? '—'}"`);
} catch (e) {
  mal(`APP_DATABASE_URL no conecta: ${linea(e)}`);
  console.error(
    '\n  El rol de ejecución es la segunda capa de defensa del sistema.\n' +
      '  Sin él no se arranca: todo el tráfico de clientes iría con el rol\n' +
      '  administrativo, que puede ver cualquier tenant.\n',
  );
}

if (!adminRol || !runtimeRol) {
  console.error('\nVerificación abortada: sin las dos conexiones no hay nada que comprobar.');
  process.exit(1);
}

// Todo lo que sigue se mide sobre el esquema de la conexión. Si una URL apunta
// a un esquema que no existe, o las dos a esquemas distintos, nada de lo demás
// significa algo — y en una base compartida, el runtime podría estar resolviendo
// nombres como `users` contra las tablas del OTRO sistema.
if (!adminEsquema || !runtimeEsquema) {
  mal(
    'una de las URLs apunta a un esquema que no existe en esta base ' +
      '(¿falta crear el esquema, o está mal escrito el ?schema= de la URL?)',
  );
  console.error('\nVerificación abortada: sin esquema no hay nada que comprobar.');
  process.exit(1);
}
if (adminEsquema !== runtimeEsquema) {
  mal(
    `DATABASE_URL usa el esquema "${adminEsquema}" y APP_DATABASE_URL "${runtimeEsquema}": ` +
      'las dos tienen que llevar el mismo ?schema=',
  );
  console.error('\nVerificación abortada: las dos conexiones miran a lugares distintos.');
  process.exit(1);
}
const esquema = adminEsquema;

// ── 2. El rol de ejecución no puede saltarse RLS ─────────────────────────────
titulo('2. Rol de ejecución');

const [atributos] = await prismaRuntime.$queryRawUnsafe<
  { rolsuper: boolean; rolbypassrls: boolean }[]
>(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);

if (atributos?.rolsuper) mal(`"${runtimeRol}" es SUPERUSUARIO: ignora RLS por completo`);
else ok(`"${runtimeRol}" no es superusuario`);

if (atributos?.rolbypassrls) mal(`"${runtimeRol}" tiene BYPASSRLS: las políticas no lo tocan`);
else ok(`"${runtimeRol}" no tiene BYPASSRLS`);

// La puerta de purga (D-046) se cierra comparando `current_user <> 'app_runtime'`
// DENTRO de la base. Si el rol efectivo tuviera otro nombre —porque un pooler
// reescribió el usuario, o porque alguien creó el rol con otro nombre— la
// condición se cumpliría y el rol de ejecución podría borrar ledgers.
if (runtimeRol !== 'app_runtime') {
  mal(
    `el rol efectivo se llama "${runtimeRol}", no "app_runtime": la puerta de purga ` +
      `compara contra ese nombre literal (D-046) y quedaría abierta para el runtime`,
  );
} else {
  ok('el rol efectivo se llama "app_runtime" (es el nombre que compara la puerta de purga)');
}

if (adminRol === runtimeRol) {
  mal('las dos URLs usan el MISMO rol: no hay separación admin/runtime');
}

// Qué tablas alcanza siquiera el rol de ejecución. Hace falta ANTES de juzgar
// RLS: una tabla que el runtime no puede ni leer no necesita política.
const alcance = await prismaRuntime.$queryRawUnsafe<{ tabla: string }[]>(
  // Por OID y no por nombre: Postgres puede evaluar has_table_privilege ANTES
  // del filtro de esquema, y entonces le toca resolver nombres de
  // information_schema que no existen sin calificar (42P01).
  `SELECT c.relname AS tabla
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind = 'r'
      AND has_table_privilege(current_user, c.oid, 'SELECT')`,
);
const alcanzables = new Set(alcance.map((a) => a.tabla));

// ── 3. RLS y FORCE en toda tabla con tenant_id ───────────────────────────────
// La lista no se escribe a mano: se le pregunta a la base cuáles tablas tienen
// `tenant_id`. Mismo criterio que la prueba de la purga — si mañana alguien
// agrega una tabla y olvida su política, esto lo dice en vez de esperar la fuga.
titulo('3. RLS en las tablas de clientes');

const conTenantId = await prismaAdmin.$queryRawUnsafe<{ table_name: string }[]>(
  `SELECT DISTINCT table_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name = 'tenant_id'
    ORDER BY table_name`,
);
// `tenants` se aísla por su propia `id`, no por `tenant_id`, así que se suma a mano.
const tablas = ['tenants', ...conTenantId.map((t) => t.table_name)];

const estado = await prismaAdmin.$queryRawUnsafe<
  { tabla: string; rls: boolean; forzado: boolean }[]
>(
  `SELECT c.relname AS tabla, c.relrowsecurity AS rls, c.relforcerowsecurity AS forzado
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind = 'r'`,
);
const porTabla = new Map(estado.map((e) => [e.tabla, e]));

const politicas = await prismaAdmin.$queryRawUnsafe<
  { tabla: string; politica: string; roles: string }[]
>(
  `SELECT c.relname AS tabla, p.polname AS politica,
          COALESCE((SELECT string_agg(pg_get_userbyid(r), ',')
                      FROM unnest(p.polroles) AS r WHERE r <> 0), 'PUBLIC') AS roles
     FROM pg_policy p
     JOIN pg_class c ON c.oid = p.polrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()`,
);

const sinRls: string[] = [];
const sinForce: string[] = [];
const sinPolitica: string[] = [];
const fueraDeAlcance: string[] = [];

for (const tabla of tablas) {
  const e = porTabla.get(tabla);
  if (!e) {
    sinRls.push(`${tabla} (no existe)`);
    continue;
  }
  // Una tabla con tenant_id puede estar protegida de DOS maneras, y las dos
  // valen: con RLS, o negándosela POR COMPLETO al rol de ejecución. Las de
  // credenciales y sesiones usan la segunda (D-033, y los REVOKE de
  // rls_security) — que es la más fuerte, porque no hay política que
  // equivocarse. Exigirles RLS sería pedir un candado a una puerta tapiada.
  if (!alcanzables.has(tabla)) {
    fueraDeAlcance.push(tabla);
    continue;
  }
  if (!e.rls) sinRls.push(tabla);
  // Sin FORCE, el dueño de la tabla —el rol de migraciones— se salta sus propias
  // políticas. Es lo que obliga a la política explícita admin_bypass.
  if (!e.forzado) sinForce.push(tabla);
  if (!politicas.some((p) => p.tabla === tabla && p.politica === 'tenant_isolation')) {
    sinPolitica.push(tabla);
  }
}

if (sinRls.length) mal(`sin RLS activo: ${sinRls.join(', ')}`);
if (sinForce.length) mal(`sin FORCE ROW LEVEL SECURITY: ${sinForce.join(', ')}`);
if (sinPolitica.length) mal(`sin política tenant_isolation: ${sinPolitica.join(', ')}`);
if (!sinRls.length && !sinForce.length && !sinPolitica.length) {
  ok(`${tablas.length - fueraDeAlcance.length} tablas con RLS + FORCE + tenant_isolation`);
}
if (fueraDeAlcance.length) {
  ok(`negadas por completo al runtime (no necesitan RLS): ${fueraDeAlcance.join(', ')}`);
}
ok(`${politicas.length} políticas en total`);

// ── 4. admin_bypass apunta al rol que realmente usa la aplicación ────────────
// La migración crea esa política con `TO CURRENT_USER`: queda atada al nombre
// del rol que corrió la migración. Si DATABASE_URL conecta con OTRO rol, el
// módulo de plataforma y el pre-login del login devuelven CERO FILAS, sin
// error — el síntoma es "no existe ese usuario" con la contraseña correcta.
titulo('4. Política de paso del rol administrativo');

const bypass = politicas.filter((p) => p.politica === 'admin_bypass');
if (!bypass.length) {
  mal('no existe la política admin_bypass: el módulo de plataforma no verá ninguna fila');
} else {
  const roles = new Set(bypass.flatMap((p) => p.roles.split(',')));
  if (roles.has(adminRol) || roles.has('PUBLIC')) {
    ok(`admin_bypass cubre a "${adminRol}" en ${bypass.length} tablas`);
  } else {
    mal(
      `admin_bypass está otorgada a ${[...roles].join(', ')}, pero DATABASE_URL ` +
        `conecta como "${adminRol}": el panel de plataforma verá cero filas`,
    );
  }
}

// ── 5. Disparadores de inmutabilidad ─────────────────────────────────────────
titulo('5. Ledgers inmutables');

const disparadores = await prismaAdmin.$queryRawUnsafe<{ tabla: string; funcion: string }[]>(
  `SELECT c.relname AS tabla, p.proname AS funcion
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_proc p ON p.oid = t.tgfoid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND n.nspname = current_schema()
      AND p.proname IN ('forbid_mutation', 'sales_guard', 'purchases_guard')
    ORDER BY c.relname`,
);
if (disparadores.length === 0) {
  mal('ningún disparador de inmutabilidad: los ledgers se pueden editar y borrar');
} else {
  ok(`${disparadores.length} disparadores: ${disparadores.map((d) => d.tabla).join(', ')}`);
}

// ── 6. Sin contexto de tenant, el runtime no ve NADA ─────────────────────────
// Es la prueba de fuego de RLS, y la que de verdad importa después de una
// mudanza: no mira la configuración, mira el resultado.
titulo('6. El rol de ejecución sin contexto de cliente');

// Solo cuentan las filas QUE PERTENECEN A ALGUIEN. `units` sirve a propósito
// el catálogo global de unidades de medida (`tenant_id IS NULL`, política
// aparte en la migración de catálogo): es el seed de Guatemala y lo tiene que
// ver cualquier tienda. Contarlo como fuga sería confundir un catálogo
// compartido con el dato de un cliente ajeno.
const conFilas: string[] = [];
let revisadas = 0;
for (const tabla of tablas) {
  if (!alcanzables.has(tabla)) continue;
  // `tenants` se aísla por su propia `id`, así que ahí cuentan todas las filas.
  const donde = tabla === 'tenants' ? '' : 'WHERE tenant_id IS NOT NULL';
  try {
    const [f] = await prismaRuntime.$queryRawUnsafe<[{ n: number }]>(
      `SELECT count(*)::int AS n FROM "${tabla}" ${donde}`,
    );
    revisadas++;
    if (f.n > 0) conFilas.push(`${tabla} (${f.n})`);
  } catch (e) {
    aviso(`no se pudo contar "${tabla}": ${linea(e)}`);
  }
}
if (conFilas.length) {
  mal(`FUGA: sin contexto de tenant devuelve filas ajenas en ${conFilas.join(', ')}`);
} else {
  ok(`${revisadas} tablas: ninguna fila con dueño es visible sin contexto de tenant`);
}

// ── 7. Lo que el runtime no debe poder tocar ─────────────────────────────────
// Los REVOKE por tabla viajan en un pg_dump, pero no en una base armada a mano.
titulo('7. Tablas negadas al rol de ejecución');

const negadas: [string, string][] = [
  ['platform_users', 'SELECT'],
  ['refresh_tokens', 'SELECT'],
  ['user_totp', 'SELECT'],
  ['plans', 'INSERT'],
  ['permissions', 'INSERT'],
  // El registro de migraciones no le incumbe (rls_security lo revoca).
  ['_prisma_migrations', 'SELECT'],
];
for (const [tabla, privilegio] of negadas) {
  try {
    const [p] = await prismaRuntime.$queryRawUnsafe<[{ puede: boolean }]>(
      `SELECT has_table_privilege(current_user, '${tabla}', '${privilegio}') AS puede`,
    );
    if (p.puede) mal(`"${runtimeRol}" tiene ${privilegio} sobre ${tabla} y no debería`);
    else ok(`${tabla}: ${privilegio} negado`);
  } catch (e) {
    aviso(`no se pudo comprobar ${tabla}: ${linea(e)}`);
  }
}

// ── 8. La frontera con otros sistemas (base compartida, D-078) ───────────────
// En una base propia esto no encuentra nada que objetar. En la compartida es lo
// que importa: el aislamiento ENTRE CLIENTES de Minimarket lo dan RLS y el rol
// de ejecución; el aislamiento ENTRE SISTEMAS lo dan los permisos, y ningún
// error de la aplicación delataría que falta.
titulo('8. Frontera con otros sistemas en la misma base');

// (a) El rol de ejecución no alcanza tablas fuera de su esquema. Se excluyen
// los esquemas que administra Supabase (auth, storage…): no son de otro sistema
// y algunos dan permisos a PUBLIC con su propia RLS.
const DE_LA_PLATAFORMA = [
  'pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', '_realtime',
  'extensions', 'graphql', 'graphql_public', 'vault', 'pgsodium', 'pgsodium_masks',
  'net', 'cron', 'supabase_functions', 'supabase_migrations', '_analytics', 'pgbouncer',
];
const ajenas = await prismaRuntime.$queryRawUnsafe<{ tabla: string }[]>(
  `SELECT n.nspname || '.' || c.relname AS tabla
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
      AND n.nspname <> current_schema()
      AND n.nspname <> ALL ($1::text[])
      AND n.nspname NOT LIKE 'pg\\_%'
      AND has_schema_privilege(current_user, n.oid, 'USAGE')
      AND (has_table_privilege(current_user, c.oid, 'SELECT')
        OR has_table_privilege(current_user, c.oid, 'INSERT')
        OR has_table_privilege(current_user, c.oid, 'UPDATE')
        OR has_table_privilege(current_user, c.oid, 'DELETE'))
    ORDER BY 1`,
  DE_LA_PLATAFORMA,
);
if (ajenas.length) {
  mal(
    `el rol de ejecución alcanza ${ajenas.length} tabla(s) fuera de "${esquema}": ` +
      `${ajenas.slice(0, 8).map((t) => t.tabla).join(', ')}${ajenas.length > 8 ? '…' : ''}. ` +
      'Son de otro sistema: un fallo de Minimarket expondría sus datos',
  );
} else {
  ok(`el rol de ejecución no alcanza ninguna tabla fuera de "${esquema}"`);
}

// (b) La API de datos de Supabase entra con anon / authenticated / service_role,
// y service_role se salta RLS. Ninguno debe poder siquiera entrar al esquema.
const rolesApi = await prismaAdmin.$queryRawUnsafe<{ rol: string; uso: boolean; tablas: number }[]>(
  `SELECT r.rolname AS rol,
          has_schema_privilege(r.oid, current_schema(), 'USAGE') AS uso,
          (SELECT count(*)::int
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
              AND (has_table_privilege(r.oid, c.oid, 'SELECT')
                OR has_table_privilege(r.oid, c.oid, 'INSERT')
                OR has_table_privilege(r.oid, c.oid, 'UPDATE')
                OR has_table_privilege(r.oid, c.oid, 'DELETE'))) AS tablas
     FROM pg_roles r
    WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
    ORDER BY 1`,
);
if (!rolesApi.length) {
  ok('esta base no tiene los roles de la API de Supabase: nada que comprobar ahí');
} else {
  for (const r of rolesApi) {
    // Lo que expone datos son los permisos sobre TABLAS. Entrar al esquema sin
    // ninguna tabla no expone nada; en `public` además es lo normal, porque
    // PostgreSQL deja entrar ahí a cualquier rol.
    if (r.tablas > 0) {
      mal(
        `"${r.rol}" tiene permisos sobre ${r.tablas} tabla(s) de "${esquema}": ` +
          'la API de datos de Supabase podría servir datos de Minimarket',
      );
    } else if (r.uso && esquema !== 'public') {
      aviso(
        `"${r.rol}" puede entrar al esquema "${esquema}" (a ninguna tabla): sobra, ` +
          `quíteselo con REVOKE USAGE ON SCHEMA ${esquema} FROM ${r.rol}`,
      );
    } else {
      ok(`"${r.rol}" (API de Supabase) no alcanza ninguna tabla de "${esquema}"`);
    }
  }
}

// PUBLIC es "cualquier rol", incluidos los que el otro sistema cree mañana.
const [publico] = await prismaAdmin.$queryRawUnsafe<[{ tablas: number }]>(
  `SELECT count(DISTINCT c.oid)::int AS tablas
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
          LATERAL aclexplode(c.relacl) a
    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND a.grantee = 0`,
);
if (publico.tablas > 0) {
  mal(`${publico.tablas} tabla(s) de "${esquema}" tienen permisos para PUBLIC: cualquier rol de la base las alcanza`);
} else {
  ok('ninguna tabla tiene permisos para PUBLIC');
}

// (c) Tamaño. El plan Free de Supabase corta en 500 MB, y en la base compartida
// ese límite es el de LOS DOS sistemas juntos.
const [tam] = await prismaAdmin.$queryRawUnsafe<[{ base: number; propio: number }]>(
  `SELECT (pg_database_size(current_database()) / 1048576)::int AS base,
          (SELECT COALESCE(sum(pg_total_relation_size(c.oid)), 0) / 1048576
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p', 'm'))::int AS propio`,
);
ok(`tamaño: ${tam.propio} MB de "${esquema}", ${tam.base} MB la base completa`);
if (tam.base > 400) {
  aviso(
    `la base completa ocupa ${tam.base} MB: si el proyecto está en el plan Free de Supabase, ` +
      'el límite es 500 MB para todo lo que hay en ella',
  );
}

// ── 9. La puerta de purga sigue cerrada para el runtime (D-046) ──────────────
// Única parte que escribe, y siempre se revierte. La condición de la puerta son
// DOS cosas a la vez: declarar `app.purge_tenant` y NO ser el rol de ejecución.
// Acá se declara la variable a propósito: lo que se comprueba es que la segunda
// condición sostenga sola.
titulo('9. Puerta de purga');

const [victima] = await prismaAdmin.$queryRawUnsafe<{ tenant_id: string; id: string }[]>(
  `SELECT tenant_id, id FROM inventory_movements LIMIT 1`,
);
if (!victima) {
  aviso('no hay movimientos de kardex en esta base: la puerta de purga no se pudo probar');
} else {
  const CENTINELA = 'reversion-deliberada';
  try {
    await prismaRuntime.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.purge_tenant', 'on', TRUE)`;
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${victima.tenant_id}, TRUE)`;
      await tx.$executeRaw`DELETE FROM inventory_movements WHERE id = ${victima.id}::uuid`;
      // Llegar acá significa que el disparador NO rechazó el borrado. Se revienta
      // para revertir la transacción de todas formas: la fila queda intacta.
      throw new Error(CENTINELA);
    });
  } catch (e) {
    const msg = completo(e);
    if (msg.includes(CENTINELA)) {
      mal(
        'CRÍTICO: el rol de ejecución borró una fila del kardex declarando app.purge_tenant. ' +
          'La transacción se revirtió y el dato está intacto, pero la puerta está abierta.',
      );
    } else if (/append-only/i.test(msg)) {
      ok('el rol de ejecución declara app.purge_tenant y el borrado se rechaza igual');
    } else {
      aviso(`el borrado falló por otra razón: ${linea(e)}`);
    }
  }
}

// ── Resumen ──────────────────────────────────────────────────────────────────
console.log('');
if (avisos.length) console.log(`${avisos.length} aviso(s) — nada que impida operar.`);
if (fallos.length === 0) {
  console.log('✔ El aislamiento está puesto: esta base es apta para clientes reales.');
} else {
  console.error(`✖ ${fallos.length} problema(s) que SÍ impiden operar:`);
  for (const f of fallos) console.error(`  · ${f}`);
}

await prismaAdmin.$disconnect();
await prismaRuntime.$disconnect();
process.exit(fallos.length === 0 ? 0 : 1);
