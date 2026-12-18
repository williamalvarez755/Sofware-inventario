/**
 * Comando guiado para llevar Minimarket a su proyecto de Supabase
 * (docs/supabase.md · D-079 y D-080).
 *
 * POR QUÉ EXISTE. Los pasos que llevan contraseñas son justo donde un despiste
 * sale caro: una clave pegada en un chat, un comando que queda en el historial
 * de PowerShell, un volcado cargado en el proyecto equivocado, Render apuntado
 * a una base vacía. Este comando hace esos pasos sin que las contraseñas toquen
 * el disco, la línea de comandos de otro proceso ni la pantalla. Antes de cada
 * paso comprueba lo que tiene que ser cierto, y si no lo es se detiene y dice
 * por qué.
 *
 *   npm.cmd run supabase -w apps/api <pasos…>
 *
 * La primera vez pregunta a qué proyecto va: la cadena del Session pooler, que
 * Supabase muestra con [YOUR-DATABASE-PASSWORD] en vez de la contraseña. Una vez
 * comprobado que es el de Minimarket, lo recuerda junto a los respaldos.
 *
 * npm.cmd Y SIN OPCIONES, A PROPÓSITO. En PowerShell, `npm` es npm.ps1: Windows
 * trae los scripts bloqueados (política Restricted), y aunque no lo estén, se
 * come el "--" y npm se queda con todo lo que empiece con "--". npm.cmd no tiene
 * ninguno de los dos problemas. Las opciones (--pooler, --ref, --puerto, --base,
 * --ssl, --carpeta, --pg) existen para un ensayo o un caso raro, después de un --.
 *
 * Los pasos corren siempre en este orden, aunque se escriban en otro:
 *   claves     las dos contraseñas, y el SQL que las fija sin escribirlas
 *   prueba     entra por el pooler como cada rol y comprueba current_user
 *   tablas     corre las migraciones como minimarket_admin
 *   inicial    empezar SIN datos: permisos, unidades, planes y un super admin nuevo
 *   datos      Aiven → Supabase con la tienda cerrada, y cuenta fila por fila
 *   verificar  verificar:base y check:stock contra Supabase
 *   render     copia las dos variables del API, una por una
 *   respaldo   respaldo del esquema minimarket (semanal en el plan Free)
 *
 * DÓNDE VIVE CADA SECRETO. Las contraseñas, en memoria mientras dura el
 * comando. A psql y pg_dump les llegan por PGPASSWORD en el entorno de ESE
 * proceso, nunca como argumento: la línea de comandos de un proceso la puede
 * leer cualquier programa de la máquina. Lo que se copia al portapapeles va
 * marcado para que Windows no lo guarde en su historial ni lo suba a la nube,
 * y se borra en cuanto deja de hacer falta.
 *
 * SIN TERMINAL (entrada redirigida) lee una respuesta por línea y no usa el
 * portapapeles. Existe para ensayar el comando de punta a punta en local; la
 * mudanza de verdad se hace desde una terminal.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes, randomInt } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';

// ── Rutas ────────────────────────────────────────────────────────────────────
const API = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(API, '..', '..');
const requerir = createRequire(join(API, 'package.json'));
// tsx y prisma se corren con este mismo node, sin pasar por npm: en Windows npm
// es un .cmd, ejecutarlo exige una shell, y la shell parte en dos cualquier
// ruta con espacios (la de este repositorio los tiene).
const TSX = requerir.resolve('tsx/cli');
const PRISMA = requerir.resolve('prisma/build/index.js');
const MIGRACIONES = join(API, 'prisma', 'migrations');

const PASOS = ['claves', 'prueba', 'tablas', 'inicial', 'datos', 'verificar', 'render', 'respaldo'] as const;
type Paso = (typeof PASOS)[number];
const ADMIN = 'minimarket_admin';
const RUNTIME = 'app_runtime';
type Rol = typeof ADMIN | typeof RUNTIME;
const ESQUEMA = 'minimarket';

interface Opciones {
  ref?: string;
  pooler?: string;
  puerto: number;
  base: string;
  ssl: string;
  carpeta: string;
  pg?: string;
}

/** Datos de conexión de libpq. La contraseña nunca se arma en una línea de comandos. */
interface Conexion {
  host: string;
  puerto: number;
  usuario: string;
  clave: string;
  base: string;
  ssl: string;
}

// ── Salida: ningún secreto llega a la pantalla ───────────────────────────────
const secretos = new Set<string>();
function sinSecretos(texto: string): string {
  let t = texto;
  for (const s of secretos) if (s.length >= 4) t = t.split(s).join('•••');
  return t;
}
/** Lo que dice un error, sin el encabezado genérico de Prisma. */
function detalle(e: unknown): string {
  const texto = sinSecretos(e instanceof Error ? e.message : String(e));
  return (
    texto
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('Invalid `prisma'))
      .slice(0, 3)
      .join(' ') || 'sin mensaje'
  );
}
function salir(mensaje: string, codigo = 1): never {
  console.error(`\n✖ ${sinSecretos(mensaje)}\n`);
  process.exit(codigo);
}
const ok = (m: string) => console.log(`  ✔ ${m}`);
const nota = (m: string) => console.log(`  · ${m}`);

// ── Argumentos ───────────────────────────────────────────────────────────────
const CARPETA_POR_OMISION = String.raw`C:\respaldos-minimarket`;
const ARCHIVO_DESTINO = 'proyecto-supabase.json';

function ayuda(): void {
  console.log(`
Comando guiado para mudar Minimarket a su proyecto de Supabase (docs/supabase.md).

  npm.cmd run supabase -w apps/api <pasos…>

En PowerShell, npm.cmd y no npm: npm.ps1 viene bloqueado en Windows y se come el --.
La primera vez pregunta a qué proyecto va (la cadena del Session pooler) y lo
recuerda en ${join(CARPETA_POR_OMISION, ARCHIVO_DESTINO)}.

Pasos (corren en este orden aunque se escriban en otro):
  claves     genera o recibe las dos contraseñas y prepara el SQL que las fija
  prueba     entra por el pooler como cada rol y comprueba que la base lo vea con su nombre
  tablas     crea las tablas con las migraciones, como minimarket_admin
  inicial    empezar SIN datos: permisos, unidades, planes y un super admin nuevo
  datos      copia Aiven a Supabase con la tienda cerrada, cuenta fila por fila y verifica
  verificar  aislamiento (verificar:base) e inventario (check:stock), contra Supabase
  render     copia, una por una, las dos variables que cambian en Render
  respaldo   respaldo del esquema minimarket; en el plan Free, cada semana

En orden:
  1. claves prueba tablas    en cualquier momento: no toca datos de clientes
  2. datos                   con la tienda cerrada (o inicial, para empezar sin datos)
  3. render                  y Render vuelve a desplegar el API
  4. respaldo                cada semana

Opciones (casi nunca hacen falta), después de un --:
  npm.cmd run supabase -w apps/api -- respaldo --pg <carpeta de psql y pg_dump>
  --pooler   host del Session pooler, en vez de preguntarlo
  --ref      Project ref (Settings → General → Project ID), si el host es de Supabase
  --puerto   5432, el modo sesión (por omisión). El 6543, modo transacción, se rechaza.
  --base     postgres (por omisión)
  --ssl      require (por omisión); disable, solo para ensayar en local
  --carpeta  volcados y respaldos (por omisión ${CARPETA_POR_OMISION}), fuera del repositorio
  --pg       carpeta de psql y pg_dump (por omisión, la versión más nueva instalada)
`);
}

function leerArgumentos(argv: string[]): { pasos: Paso[]; op: Opciones } {
  const elegidos = new Set<Paso>();
  const op: Opciones = { puerto: 5432, base: 'postgres', ssl: 'require', carpeta: CARPETA_POR_OMISION };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--ayuda' || a === '--help' || a === '-h') {
      ayuda();
      process.exit(0);
    }
    if (a.startsWith('--')) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) salir(`Falta el valor de ${a}.`);
      if (a === '--ref') op.ref = v;
      else if (a === '--pooler') op.pooler = v;
      else if (a === '--puerto') op.puerto = Number(v);
      else if (a === '--base') op.base = v;
      else if (a === '--ssl') op.ssl = v;
      else if (a === '--carpeta') op.carpeta = v;
      else if (a === '--pg') op.pg = v;
      else salir(`Opción desconocida: ${a} (vea --ayuda).`);
      continue;
    }
    if (!(PASOS as readonly string[]).includes(a)) {
      // En PowerShell npm se queda con las opciones y aquí llegan sueltos sus
      // valores (un host, un puerto, una carpeta). Mejor decirlo que confundir.
      if (/[.:\/]|^\d+$/.test(a)) {
        salir(
          `"${a}" no es un paso: parece el valor de una opción que se perdió. En PowerShell, npm (npm.ps1) ` +
            'se come el -- y npm se queda con las opciones. Use npm.cmd, que no lo hace; o mejor, no pase ' +
            'opciones: escriba solo los pasos y el comando pregunta lo que falte.',
        );
      }
      salir(`Paso desconocido: "${a}". Los pasos son: ${PASOS.join(', ')}.`);
    }
    elegidos.add(a as Paso);
  }
  if (!elegidos.size) {
    ayuda();
    salir('Falta al menos un paso.');
  }
  if (!/^[A-Za-z0-9_]+$/.test(op.base)) salir(`--base inválida: "${op.base}".`);
  if (op.ssl !== 'require' && op.ssl !== 'disable') salir('--ssl va en require (o disable, solo en un ensayo local).');
  op.carpeta = resolve(op.carpeta);
  const dentro = relative(REPO, op.carpeta);
  if (!dentro.startsWith('..') && !isAbsolute(dentro)) {
    salir(
      `${op.carpeta} está dentro del repositorio, que es público. Los volcados traen datos de ` +
        'clientes y hashes de contraseñas: use una carpeta fuera de él.',
    );
  }
  if (elegidos.has('inicial') && elegidos.has('datos')) {
    salir('inicial es para empezar sin datos y datos trae los de Aiven: uno u otro, no los dos.');
  }
  // `datos` termina verificando; pedir los dos no debe correr la verificación dos veces.
  if (elegidos.has('datos')) elegidos.delete('verificar');
  return { pasos: PASOS.filter((p) => elegidos.has(p)), op };
}

const { pasos, op } = leerArgumentos(process.argv.slice(2));

// ── Preguntas ────────────────────────────────────────────────────────────────
const interactivo = Boolean(process.stdin.isTTY);
let lector: Interface | undefined;
let lineas: AsyncIterator<string> | undefined;

async function leer(pregunta: string, oculto = false): Promise<string> {
  process.stdout.write(pregunta);
  if (!interactivo) {
    lector ??= createInterface({ input: process.stdin, crlfDelay: Infinity });
    lineas ??= lector[Symbol.asyncIterator]();
    const r = await lineas.next();
    if (r.done) salir('La entrada se terminó antes de tiempo.');
    process.stdout.write(oculto ? '\n' : `${r.value}\n`);
    return r.value.trim();
  }
  const valor = await leerTeclado(oculto);
  // Lo que se pega en un campo oculto es un secreto: no se deja en el portapapeles.
  if (oculto && valor) vaciarPortapapeles();
  return valor;
}

/** Lee del teclado en modo crudo: así lo oculto no se ve, y pegar con Ctrl+V funciona. */
function leerTeclado(oculto: boolean): Promise<string> {
  const entrada = process.stdin;
  return new Promise((listo) => {
    let valor = '';
    const terminar = (cancelado: boolean) => {
      entrada.off('data', alTeclear);
      entrada.setRawMode(false);
      entrada.pause();
      process.stdout.write('\n');
      if (cancelado) salir('Cancelado: no se hizo nada más.', 130);
      listo(valor.trim());
    };
    const alTeclear = (trozo: Buffer) => {
      const texto = trozo.toString('utf8');
      // Flechas, Supr y las demás teclas especiales llegan como secuencias de escape.
      if (texto.startsWith('\u001b')) return;
      for (const c of texto) {
        if (c === '\r' || c === '\n') return terminar(false);
        if (c === '\u0003') return terminar(true); // Ctrl+C
        if (c === '\u0008' || c === '\u007f') {
          if (valor) {
            valor = valor.slice(0, -1);
            if (!oculto) process.stdout.write('\b \b');
          }
          continue;
        }
        if (c < ' ') continue;
        valor += c;
        if (!oculto) process.stdout.write(c);
      }
    };
    entrada.setRawMode(true);
    entrada.resume();
    entrada.on('data', alTeclear);
  });
}

// Los avisos de "Enter cuando…" leen oculto: es justo donde, con una contraseña
// recién copiada, se pega por reflejo, y en pantalla quedaría a la vista.
async function pausa(texto: string): Promise<string> {
  const r = await leer(`  ${texto} › `, true);
  if (r) console.log("  (Lo que pegó aquí no se usó ni se muestra: en este aviso basta con Enter.)");
  return r;
}

// ── El proyecto de destino ───────────────────────────────────────────────────
interface Destino {
  pooler: string;
  ref?: string;
  puerto: number;
  base?: string;
}
function aplicarDestino(d: Destino): void {
  op.pooler = d.pooler;
  op.ref = d.ref;
  op.puerto = d.puerto;
  if (d.base) op.base = d.base;
}
/** Si vino del archivo, o ya se escribió en esta corrida, no se vuelve a escribir. */
let destinoRecordado = false;
const archivoDestino = () => join(op.carpeta, ARCHIVO_DESTINO);

const FALTA_REF =
  'Falta el Project ref: en el pooler de Supabase el usuario lleva el ref del proyecto (minimarket_admin.<ref>).';

/** Lo que tiene que cumplir el destino, venga de las opciones, del archivo o de la respuesta. */
function problemaDelDestino(d: Destino): string | null {
  if (!/^[A-Za-z0-9.-]+$/.test(d.pooler)) return `"${d.pooler}" no parece el nombre de un servidor.`;
  if (/^db\.[a-z0-9]+\.supabase\.co$/i.test(d.pooler)) {
    return 'Esa es la conexión directa (db.….supabase.co), que en el plan Free solo funciona por IPv6. Minimarket va por el Session pooler: Connect → Session pooler.';
  }
  if (d.ref !== undefined && !/^[a-z0-9]{10,40}$/.test(d.ref)) return `"${d.ref}" no parece un Project ref.`;
  if (d.puerto === 6543) {
    return 'Esa es la del modo transacción (puerto 6543). Minimarket va por el Session pooler, puerto 5432 (docs/supabase.md).';
  }
  if (!Number.isInteger(d.puerto) || d.puerto < 1 || d.puerto > 65535) return `Puerto inválido: ${d.puerto}.`;
  if (d.base !== undefined && !/^[A-Za-z0-9_]+$/.test(d.base)) return `"${d.base}" no parece el nombre de una base.`;
  // Al final: es lo único que se arregla preguntando.
  if (/supabase\.(com|co)$/i.test(d.pooler) && !d.ref) return FALTA_REF;
  return null;
}

/**
 * Lo que se pega cuando se pregunta el proyecto: la cadena del Session pooler
 * tal como la muestra Supabase (postgresql://postgres.REF:[YOUR-DATABASE-PASSWORD]@HOST:5432/postgres),
 * o solo el host. Devuelve el destino, o el motivo por el que no sirve.
 */
function interpretarDestino(texto: string): Destino | string {
  const t = texto.trim().replace(/^["']|["']$/g, '');
  const uri = /^postgres(?:ql)?:\/\/([^:@\/]+)(?::[^@]*)?@([^:\/?#]+)(?::(\d+))?(?:\/([^?#\/]*))?/i.exec(t);
  if (uri) {
    const usuario = uri[1]!;
    const punto = usuario.indexOf('.');
    return {
      pooler: uri[2]!,
      ref: punto > 0 ? usuario.slice(punto + 1) : undefined,
      puerto: uri[3] ? Number(uri[3]) : 5432,
      base: uri[4] || undefined,
    };
  }
  if (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(t)) return { pooler: t, puerto: 5432 };
  return 'Eso no parece la cadena de conexión: la del Session pooler empieza con postgresql://';
}

async function resolverDestino(): Promise<void> {
  if (op.pooler) {
    const problema = problemaDelDestino({ pooler: op.pooler, ref: op.ref, puerto: op.puerto });
    if (problema) salir(problema);
    return;
  }
  if (existsSync(archivoDestino())) {
    let d: { pooler?: unknown; ref?: unknown; puerto?: unknown; base?: unknown } = {};
    try {
      d = JSON.parse(readFileSync(archivoDestino(), 'utf8')) as typeof d;
    } catch {
      // Ilegible: se pregunta de nuevo y se reescribe.
    }
    if (typeof d.pooler === 'string') {
      const destino: Destino = {
        pooler: d.pooler,
        ref: typeof d.ref === 'string' ? d.ref : undefined,
        puerto: typeof d.puerto === 'number' ? d.puerto : 5432,
        base: typeof d.base === 'string' ? d.base : undefined,
      };
      const problema = problemaDelDestino(destino);
      if (problema) salir(`${archivoDestino()}: ${problema} Bórrelo y el comando volverá a preguntar.`);
      aplicarDestino(destino);
      destinoRecordado = true;
      return;
    }
  }
  console.log(`
  ¿A qué proyecto? En Supabase: proyecto «Mini Market» → botón Connect → Session pooler.
  Copie la cadena que muestra: trae [YOUR-DATABASE-PASSWORD] en lugar de la contraseña, así que
  no es un secreto. Se recuerda para la próxima vez.`);
  for (let intento = 0; intento < 3; intento++) {
    const r = interpretarDestino(await leer('  Cadena del Session pooler: '));
    if (typeof r === 'string') {
      console.log(`  ${r}`);
      continue;
    }
    let problema = problemaDelDestino(r);
    if (problema === FALTA_REF) {
      r.ref = await leer('  Project ref (Settings → General → Project ID): ');
      problema = problemaDelDestino(r);
    }
    if (problema) {
      console.log(`  ${problema}`);
      continue;
    }
    aplicarDestino(r);
    return;
  }
  salir('Sin el proyecto de destino no se puede seguir.');
}

/** Se llama cuando el destino ya demostró ser el proyecto de Minimarket. */
function recordarDestino(): void {
  if (destinoRecordado) return;
  destinoRecordado = true;
  try {
    mkdirSync(op.carpeta, { recursive: true });
    const recuerdo = { ref: op.ref ?? null, pooler: op.pooler, puerto: op.puerto, base: op.base };
    writeFileSync(archivoDestino(), `${JSON.stringify(recuerdo, null, 2)}\n`);
    nota(`proyecto recordado en ${archivoDestino()}: la próxima vez no se pregunta`);
  } catch {
    // Recordarlo es una comodidad: si no se puede escribir, la próxima vez se pregunta.
  }
}

// ── Portapapeles ─────────────────────────────────────────────────────────────
// Con .NET desde PowerShell. Tres formatos extra le dicen a Windows que esta
// copia NO va al historial (Win+V) ni a la nube; es lo que hacen los gestores de
// contraseñas. El texto viaja por la entrada estándar, en base64.
const SCRIPT_PORTAPAPELES = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '$b64 = [Console]::In.ReadToEnd().Trim()',
  "if ($b64 -eq '') {",
  '  for ($i = 0; $i -lt 10; $i++) { try { [System.Windows.Forms.Clipboard]::Clear(); exit 0 } catch { Start-Sleep -Milliseconds 100 } }',
  '  exit 1',
  '}',
  '$d = New-Object System.Windows.Forms.DataObject',
  '$d.SetData([System.Windows.Forms.DataFormats]::UnicodeText, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)))',
  "foreach ($f in 'ExcludeClipboardContentFromMonitorProcessing', 'CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard') {",
  '  $d.SetData($f, [IO.MemoryStream]::new([byte[]](0, 0, 0, 0)))',
  '}',
  '[System.Windows.Forms.Clipboard]::SetDataObject($d, $true, 10, 100)',
].join('\n');

let secretoEnPortapapeles = false;
function portapapeles(texto: string): boolean {
  if (process.platform !== 'win32' || !interactivo) return false;
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-EncodedCommand',
      Buffer.from(SCRIPT_PORTAPAPELES, 'utf16le').toString('base64'),
    ],
    { input: texto ? Buffer.from(texto, 'utf8').toString('base64') : '', windowsHide: true, timeout: 20_000 },
  );
  return r.status === 0;
}
function copiar(texto: string, secreto: boolean): boolean {
  const hecho = portapapeles(texto);
  if (hecho && secreto) secretoEnPortapapeles = true;
  return hecho;
}
function vaciarPortapapeles(): void {
  if (portapapeles('')) secretoEnPortapapeles = false;
}
// Si el comando termina antes de tiempo (un error, Ctrl+C), lo copiado no se queda.
process.on('exit', () => {
  if (secretoEnPortapapeles) vaciarPortapapeles();
});
process.on('SIGINT', () => salir('Cancelado: no se hizo nada más.', 130));

// ── Herramientas de PostgreSQL ───────────────────────────────────────────────
interface Herramientas {
  dir: string | null;
  mayor: number;
  version: string;
}
const EXT = process.platform === 'win32' ? '.exe' : '';
const NULO = process.platform === 'win32' ? 'NUL' : '/dev/null';

function versionDe(ejecutable: string): { mayor: number; version: string } | null {
  const r = spawnSync(ejecutable, ['--version'], { encoding: 'utf8', windowsHide: true });
  const m = r.status === 0 ? /\)\s*(\d+)(\.\d+)?/.exec(r.stdout ?? '') : null;
  return m ? { mayor: Number(m[1]), version: m[1]! + (m[2] ?? '') } : null;
}

let encontradas: Herramientas | null | undefined;
/** La versión más nueva instalada: sirve para Aiven (16) y para respaldar Supabase (17). */
function buscarHerramientas(): Herramientas | null {
  if (encontradas !== undefined) return encontradas;
  const dirs: string[] = [];
  if (op.pg) dirs.push(resolve(op.pg));
  else if (process.platform === 'win32') {
    const raiz = 'C:\\Program Files\\PostgreSQL';
    if (existsSync(raiz)) {
      const versiones = readdirSync(raiz).filter((d) => /^\d+$/.test(d));
      for (const d of versiones.sort((a, b) => Number(b) - Number(a))) dirs.push(join(raiz, d, 'bin'));
    }
  }
  for (const dir of dirs) {
    if (!existsSync(join(dir, `pg_dump${EXT}`)) || !existsSync(join(dir, `psql${EXT}`))) continue;
    const v = versionDe(join(dir, `pg_dump${EXT}`));
    if (v) return (encontradas = { dir, ...v });
  }
  const enPath = op.pg ? null : versionDe('pg_dump');
  return (encontradas = enPath ? { dir: null, ...enPath } : null);
}
function herramientas(): Herramientas {
  const h = buscarHerramientas();
  if (!h) {
    salir(
      op.pg
        ? `No están psql y pg_dump en ${op.pg}.`
        : 'No encontré psql ni pg_dump. Instale las herramientas de línea de comandos de PostgreSQL ' +
            '(docs/supabase.md, "Antes de empezar").',
    );
  }
  return h;
}
const programa = (h: Herramientas, nombre: 'psql' | 'pg_dump') => (h.dir ? join(h.dir, nombre + EXT) : nombre);

/** Corre un proceso sin shell y reenvía su salida, sin secretos. */
function correr(ejecutable: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((listo) => {
    const hijo = spawn(ejecutable, args, { cwd: API, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const reenviar = (destino: NodeJS.WriteStream) => (trozo: Buffer) => {
      destino.write(sinSecretos(trozo.toString('utf8')));
    };
    hijo.stdout.on('data', reenviar(process.stdout));
    hijo.stderr.on('data', reenviar(process.stderr));
    hijo.on('error', (e) => {
      console.error(`  No se pudo ejecutar ${ejecutable}: ${e.message}`);
      listo(-1);
    });
    hijo.on('close', (codigo) => listo(codigo ?? -1));
  });
}

// ── Conexiones ───────────────────────────────────────────────────────────────
const claves: Partial<Record<Rol, string>> = {};
// Solo letras y números: un @, un : o un / rompen la URL de conexión, y así
// SASLprep (la normalización de SCRAM) no cambia nada.
const PATRON_CLAVE = /^[A-Za-z0-9]{16,}$/;

const usuarioDe = (rol: Rol) => (op.ref ? `${rol}.${op.ref}` : rol);
const supabase = (rol: Rol, clave: string): Conexion => ({
  host: op.pooler!,
  puerto: op.puerto,
  usuario: usuarioDe(rol),
  clave,
  base: op.base,
  ssl: op.ssl,
});

function urlPrisma(c: Conexion, esquema: string, extra: Record<string, string> = {}): string {
  const u = new URL(`postgresql://${c.host}:${c.puerto}/${encodeURIComponent(c.base)}`);
  u.username = c.usuario;
  u.password = c.clave;
  u.searchParams.set('sslmode', c.ssl);
  u.searchParams.set('schema', esquema);
  // Prisma espera 5 s por omisión para conectar. Recién despierto de una pausa
  // del plan Free, el pooler tarda más en abrir la primera conexión, y Prisma lo
  // reporta como "Can't reach database server" aunque el servidor esté bien.
  u.searchParams.set('connect_timeout', '30');
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  return u.toString();
}

function entornoPg(c: Conexion): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: c.host,
    PGPORT: String(c.puerto),
    PGUSER: c.usuario,
    PGPASSWORD: c.clave,
    PGDATABASE: c.base,
    PGSSLMODE: c.ssl,
    PGAPPNAME: 'minimarket-mudanza',
  };
  // Cualquiera de estas desviaría la conexión a otro servidor o a otra base.
  for (const k of ['PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS', 'PGHOSTADDR', 'PGPASSFILE']) delete env[k];
  return env;
}

const abiertos: PrismaClient[] = [];
function prisma(url: string): PrismaClient {
  const c = new PrismaClient({ datasourceUrl: url });
  abiertos.push(c);
  return c;
}

interface Identidad {
  usuario: string;
  sesion: string;
  esquema: string | null;
  version: string;
  num: number;
}
const IDENTIDAD = `SELECT current_user::text AS usuario, session_user::text AS sesion,
       current_schema()::text AS esquema, current_setting('server_version') AS version,
       current_setting('server_version_num')::int AS num`;

async function claveDe(rol: Rol): Promise<string> {
  const guardada = claves[rol];
  if (guardada) return guardada;
  for (let intento = 0; intento < 3; intento++) {
    const c = await leer(`  Contraseña de ${rol} (la de su gestor; no se ve al pegarla): `, true);
    if (PATRON_CLAVE.test(c)) {
      secretos.add(c);
      claves[rol] = c;
      return c;
    }
    console.log('  Esa no puede ser: las de este procedimiento son 16 o más letras y números, sin espacios.');
  }
  salir(`Sin la contraseña de ${rol} no se puede seguir.`);
}

const esFallaDeClave = (e: unknown, mensaje: string) =>
  (e as { errorCode?: string }).errorCode === 'P1000' || /authentication failed|28P01/i.test(mensaje);

function explicarFalla(rol: Rol, e: unknown): never {
  const mensaje = detalle(e);
  console.error(`\n✖ ${usuarioDe(rol)} no pudo entrar a ${op.pooler}:${op.puerto}.`);
  if (esFallaDeClave(e, mensaje)) {
    console.error(`  La contraseña no es la que tiene Supabase. Revise, en este orden:
    · que el SQL del paso claves se corrió en el proyecto Mini Market y dijo "Success";
    · que es la misma que guardó en su gestor;
    · si lo acaba de correr, espere un minuto y repita.
  No insista muchas veces seguidas: tras varios intentos fallidos Supabase bloquea la
  dirección IP un rato (Database → Settings → Network Bans, para levantar el bloqueo).`);
  } else if (/tenant or user not found/i.test(mensaje)) {
    console.error(`  El pooler no encuentra ese proyecto o ese rol. Revise que el paso 1 se haya corrido en
  el proyecto Mini Market, y que la cadena del Session pooler sea la de ese proyecto.`);
    if (destinoRecordado) console.error(`  El proyecto sale de ${archivoDestino()}: si no es el correcto, bórrelo.`);
  } else if (
    (e as { errorCode?: string }).errorCode === 'P1001' ||
    /can't reach|ECONNREFUSED|ENOTFOUND|timed out/i.test(mensaje)
  ) {
    console.error('  No se llega al servidor. Revise internet, y la cadena del Session pooler (Connect → Session pooler).');
  }
  salir(`Detalle: ${mensaje}`);
}

async function conectar(rol: Rol): Promise<{ db: PrismaClient; id: Identidad }> {
  for (let intento = 1; ; intento++) {
    const db = prisma(urlPrisma(supabase(rol, await claveDe(rol)), ESQUEMA));
    try {
      const [id] = await db.$queryRawUnsafe<Identidad[]>(IDENTIDAD);
      return { db, id: id! };
    } catch (e) {
      await db.$disconnect().catch(() => undefined);
      if (intento <= 2 && /P1001|Can't reach database server/i.test(detalle(e))) {
        console.log(`  El pooler no respondió a tiempo (intento ${intento}); se reintenta en 10 s…`);
        await new Promise((listo) => setTimeout(listo, 10_000));
        continue;
      }
      if (intento <= 3 && interactivo && esFallaDeClave(e, detalle(e))) {
        console.log(`\n  ${usuarioDe(rol)} no pudo entrar: Supabase no reconoce la contraseña (todavía).
  Si acaba de correr el SQL del paso claves, el pooler puede tardar hasta un minuto en verla.`);
        const r = (await leer('  Enter: reintentar en 30 s · C: escribirla otra vez · N: salir › ')).toUpperCase();
        if (r === 'N') explicarFalla(rol, e);
        if (r === 'C') delete claves[rol];
        else await new Promise((listo) => setTimeout(listo, 30_000));
        continue;
      }
      explicarFalla(rol, e);
    }
  }
}

function exigirIdentidad(id: Identidad, rol: Rol): void {
  if (id.usuario !== rol || id.sesion !== rol) {
    salir(
      `La base ve a ${usuarioDe(rol)} como "${id.usuario}" (sesión "${id.sesion}"), no como "${rol}". ` +
        'Así no se sigue: la puerta de purga compara current_user con "app_runtime" letra por letra ' +
        '(D-046), y con otro nombre el rol de ejecución podría borrar los ledgers. Ver docs/supabase.md, paso 2.',
    );
  }
}

/**
 * En el proyecto de Minimarket todo vive en el esquema minimarket y public está
 * vacío. Tablas en public son la señal de estar en OTRO proyecto (el de Autotel),
 * y ahí este comando no hace nada. El respaldo solo exige el esquema: leer no
 * puede dañar otro proyecto.
 */
async function exigirProyecto(db: PrismaClient, publicVacio: boolean): Promise<void> {
  const [f] = await db.$queryRawUnsafe<{ enPublic: number; dueno: string | null }[]>(
    `SELECT (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS "enPublic",
            (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname = $1) AS dueno`,
    ESQUEMA,
  );
  if (publicVacio && f!.enPublic > 0) {
    salir(
      `Este proyecto tiene ${f!.enPublic} tabla(s) en public: no es el de Minimarket, que lo tiene vacío. ` +
        (destinoRecordado
          ? `El destino sale de ${archivoDestino()}: bórrelo y el comando preguntará de nuevo.`
          : 'Copie la cadena del Session pooler del proyecto Mini Market.'),
    );
  }
  if (f!.dueno !== ADMIN) {
    salir(
      f!.dueno
        ? `El esquema minimarket es de "${f!.dueno}", no de minimarket_admin: revise el paso 1.`
        : 'En este proyecto no existe el esquema minimarket: falta el paso 1 (docs/supabase.md).',
    );
  }
  recordarDestino();
}

// ── Migraciones y conteos ────────────────────────────────────────────────────
function migracionesLocales(): string[] {
  return readdirSync(MIGRACIONES)
    .filter((d) => statSync(join(MIGRACIONES, d)).isDirectory())
    .sort();
}

async function migracionesAplicadas(db: PrismaClient, esquema: string): Promise<{ hechas: string[]; fallidas: string[] }> {
  const [t] = await db.$queryRawUnsafe<{ existe: boolean }[]>(
    'SELECT to_regclass($1) IS NOT NULL AS existe',
    `${esquema}._prisma_migrations`,
  );
  if (!t!.existe) return { hechas: [], fallidas: [] };
  const filas = await db.$queryRawUnsafe<{ nombre: string; hecha: boolean; fallida: boolean }[]>(
    `SELECT migration_name AS nombre,
            finished_at IS NOT NULL AND rolled_back_at IS NULL AS hecha,
            finished_at IS NULL AND rolled_back_at IS NULL AS fallida
       FROM "${esquema}"._prisma_migrations`,
  );
  const nombres = (cual: 'hecha' | 'fallida') => [...new Set(filas.filter((f) => f[cual]).map((f) => f.nombre))].sort();
  return { hechas: nombres('hecha'), fallidas: nombres('fallida') };
}

const iguales = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

async function contar(db: PrismaClient, esquema: string, tabla: string): Promise<bigint> {
  const [f] = await db.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n FROM "${esquema}"."${tabla.replace(/"/g, '""')}"`,
  );
  return f!.n;
}

async function conteos(db: PrismaClient, esquema: string): Promise<Map<string, bigint>> {
  const tablas = await db.$queryRawUnsafe<{ t: string }[]>(
    `SELECT tablename AS t FROM pg_tables
      WHERE schemaname = $1 AND tablename <> '_prisma_migrations' ORDER BY 1`,
    esquema,
  );
  const m = new Map<string, bigint>();
  for (const { t } of tablas) m.set(t, await contar(db, esquema, t));
  return m;
}

// ── Archivos ─────────────────────────────────────────────────────────────────
const hoy = () => new Date().toLocaleDateString('sv-SE'); // AAAA-MM-DD, hora local
const ahora = () => `${hoy()}-${new Date().toLocaleTimeString('sv-SE').slice(0, 5).replace(':', '')}`;

function libre(ruta: string): string {
  if (!existsSync(ruta)) return ruta;
  for (let i = 2; ; i++) {
    const otra = ruta.replace(/\.sql$/i, `-${i}.sql`);
    if (!existsSync(otra)) return otra;
  }
}

/** pg_dump escribe esta marca al terminar bien; sin ella, el archivo está cortado. */
function terminaBien(archivo: string): boolean {
  const tam = statSync(archivo).size;
  const largo = Math.min(tam, 4096);
  const fin = Buffer.alloc(largo);
  const fd = openSync(archivo, 'r');
  try {
    readSync(fd, fin, 0, largo, tam - largo);
  } finally {
    closeSync(fd);
  }
  return fin.toString('latin1').includes('-- PostgreSQL database dump complete');
}

// ── Paso: claves ─────────────────────────────────────────────────────────────
const ALFABETO = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function generarClave(): string {
  let s = '';
  for (let i = 0; i < 32; i++) s += ALFABETO[randomInt(ALFABETO.length)];
  return s;
}

/**
 * Huella SCRAM-SHA-256 de una contraseña, en el formato en que PostgreSQL la
 * guarda. Supabase registra toda sentencia DDL (log_statement = ddl): un
 * ALTER ROLE … PASSWORD 'clave' dejaría la clave en texto plano en sus
 * registros. Con la huella, PostgreSQL la guarda tal cual y la contraseña no
 * sale de esta computadora. Es lo mismo que hace \password de psql.
 */
function huellaScram(clave: string): string {
  const sal = randomBytes(16);
  const iteraciones = 4096;
  const salada = pbkdf2Sync(clave, sal, iteraciones, 32, 'sha256');
  const deCliente = createHmac('sha256', salada).update('Client Key').digest();
  const almacenada = createHash('sha256').update(deCliente).digest();
  const deServidor = createHmac('sha256', salada).update('Server Key').digest();
  return (
    `SCRAM-SHA-256$${iteraciones}:${sal.toString('base64')}` +
    `$${almacenada.toString('base64')}:${deServidor.toString('base64')}`
  );
}

async function nuevaClave(
  rol: string,
  guardarComo = `Supabase · Mini Market · ${rol}`,
  uso = 'Hace falta en Render y en cada respaldo.',
): Promise<string> {
  for (;;) {
    const escrita = await leer(`\n  ${rol} · Enter para generarla, o escriba la suya (no se ve): `, true);
    if (escrita) {
      if (!PATRON_CLAVE.test(escrita)) {
        console.log('  No sirve: 16 o más letras y números, sin espacios ni símbolos (un @ o un : rompen la URL).');
        continue;
      }
      if ((await leer('  Repítala: ', true)) !== escrita) {
        console.log('  No coinciden. Otra vez.');
        continue;
      }
      secretos.add(escrita);
      return escrita;
    }
    if (!interactivo) salir('Sin terminal no se generan contraseñas: no habría cómo entregarla.');
    const clave = generarClave();
    secretos.add(clave);
    if (copiar(clave, true)) {
      console.log(`  Generada y copiada. Péguela AHORA en su gestor de contraseñas, con un nombre como
  «${guardarComo}». ${uso}`);
      await pausa('Enter cuando la haya guardado');
      vaciarPortapapeles();
    } else {
      console.log(`  No se pudo usar el portapapeles. Cópiela de aquí a su gestor de contraseñas:\n\n      ${clave}\n`);
      await pausa('Enter cuando la haya guardado (la pantalla se borra)');
      process.stdout.write('\u001b[2J\u001b[3J\u001b[H');
    }
    // El portapapeles ya está vacío: lo que se pegue ahora tiene que venir del
    // gestor. Así se comprueba que lo guardado es exactamente lo que se fija.
    for (let intento = 0; intento < 3; intento++) {
      const pegada = await leer('  Cópiela DESDE su gestor y péguela aquí, para comprobar que quedó bien: ', true);
      if (pegada === clave) {
        ok('quedó guardada tal cual');
        return clave;
      }
      console.log('  No es la misma. Revise lo que quedó guardado en el gestor.');
    }
    console.log('  Se descarta esa contraseña; se genera otra.');
  }
}

async function pasoClaves(): Promise<void> {
  console.log(`  Cada rol lleva su propia contraseña. Lo recomendado: que este comando la genere
  (32 letras y números al azar). No se muestra ni se escribe en ningún archivo.`);
  const admin = (claves[ADMIN] = await nuevaClave(ADMIN));
  const runtime = (claves[RUNTIME] = await nuevaClave(RUNTIME));
  // Sin tildes a propósito: va al editor de Supabase por el portapapeles.
  const sql = [
    '-- Minimarket: fija las contrasenas de sus dos roles. Lleva solo su huella',
    '-- SCRAM: la contrasena no viaja ni queda en los registros de Supabase.',
    'DO $$',
    'BEGIN',
    "  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') THEN",
    "    RAISE EXCEPTION 'Este no es el proyecto de Minimarket: aqui public tiene tablas. Cambie de proyecto.';",
    '  END IF;',
    "  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'minimarket') THEN",
    "    RAISE EXCEPTION 'Falta el paso 1 en este proyecto: no existe el esquema minimarket.';",
    '  END IF;',
    'END $$;',
    `ALTER ROLE ${ADMIN} PASSWORD '${huellaScram(admin)}';`,
    `ALTER ROLE ${RUNTIME} PASSWORD '${huellaScram(runtime)}';`,
  ].join('\n');
  console.log('\n  Este SQL fija las dos contraseñas sin escribirlas: solo lleva su huella SCRAM.\n');
  console.log(sql.replace(/^/gm, '    '));
  const copiado = copiar(sql, false);
  console.log(`
  ${copiado ? 'Ya está en el portapapeles. ' : ''}En Supabase, proyecto «Mini Market»${op.ref ? ` (${op.ref})` : ''}:
    SQL Editor → New query → pegue → Run.
  Tiene que responder "Success. No rows returned". No hace falta guardar la consulta.
  Si responde "Este no es el proyecto de Minimarket", está en otro proyecto:
  cámbielo en el selector de arriba y vuelva a correrlo.`);
  await pausa('Enter cuando diga Success');
  if (copiado) vaciarPortapapeles();
}

// ── Paso: prueba ─────────────────────────────────────────────────────────────
async function pasoPrueba(): Promise<void> {
  let servidor: Identidad | undefined;
  for (const rol of [ADMIN, RUNTIME] as const) {
    console.log(`\n  ${usuarioDe(rol)} → ${op.pooler}:${op.puerto}/${op.base}`);
    const { db, id } = await conectar(rol);
    exigirIdentidad(id, rol);
    ok(`entra, y la base lo ve como "${id.usuario}"`);
    if (rol === ADMIN) {
      await exigirProyecto(db, true);
      ok('es el proyecto de Minimarket: esquema minimarket de minimarket_admin y public vacío');
      servidor = id;
    } else if (id.esquema === ESQUEMA) {
      ok('trabaja en el esquema minimarket');
    } else {
      nota('todavía no tiene permiso sobre el esquema minimarket: lo recibe en el paso tablas');
    }
  }
  const mayor = Math.floor(servidor!.num / 10000);
  console.log(`\n  Servidor: PostgreSQL ${servidor!.version}.`);
  const h = buscarHerramientas();
  if (h && h.mayor >= mayor) ok(`pg_dump ${h.version} sirve para respaldarlo`);
  else {
    nota(
      `para los respaldos hace falta pg_dump ${mayor} o más nuevo${h ? `, y aquí está el ${h.version}` : ''}: ` +
        `instale las herramientas de línea de comandos de PostgreSQL ${mayor} (docs/supabase.md, "Antes de empezar")`,
    );
  }
}

// ── Paso: tablas ─────────────────────────────────────────────────────────────
async function pasoTablas(): Promise<void> {
  const { db, id } = await conectar(ADMIN);
  exigirIdentidad(id, ADMIN);
  await exigirProyecto(db, true);
  const locales = migracionesLocales();
  const antes = await migracionesAplicadas(db, ESQUEMA);
  if (antes.fallidas.length) {
    salir(`Hay una migración a medias en Supabase (${antes.fallidas.join(', ')}): no se sigue a ciegas.`);
  }
  if (iguales(antes.hechas, locales)) {
    ok(`ya están las ${locales.length} migraciones: no hay nada que hacer`);
    return;
  }
  console.log(`  ${antes.hechas.length} de ${locales.length} migraciones. Corriendo prisma migrate deploy como minimarket_admin…\n`);
  const env = { ...process.env, DATABASE_URL: urlPrisma(supabase(ADMIN, claves[ADMIN]!), ESQUEMA) };
  if ((await correr(process.execPath, [PRISMA, 'migrate', 'deploy'], env)) !== 0) {
    salir('prisma migrate deploy falló. Revise el mensaje de arriba.');
  }
  const despues = await migracionesAplicadas(db, ESQUEMA);
  if (!iguales(despues.hechas, locales)) {
    salir(`Después de migrar, Supabase tiene ${despues.hechas.length} de ${locales.length} migraciones.`);
  }
  ok(`${locales.length} migraciones aplicadas, todas en el esquema minimarket`);
}

// ── Paso: inicial ────────────────────────────────────────────────────────────
/**
 * Para empezar sin datos: corre el seed de producción (permisos, unidades,
 * planes y super admin, nunca los tenants demo) contra Supabase. El super admin
 * lleva una contraseña nueva: el API se niega a arrancar si encuentra la del
 * repositorio (D-065). Las variables van explícitas porque el seed carga el
 * .env local, y dotenv solo rellena lo que no venga ya en el entorno.
 */
async function pasoInicial(): Promise<void> {
  const { db, id } = await conectar(ADMIN);
  exigirIdentidad(id, ADMIN);
  await exigirProyecto(db, true);
  const { hechas, fallidas } = await migracionesAplicadas(db, ESQUEMA);
  if (fallidas.length || !iguales(hechas, migracionesLocales())) {
    salir('Supabase no tiene las tablas completas: corra antes el paso tablas.');
  }
  const admins = await contar(db, ESQUEMA, 'platform_users');
  if (admins > 0n) {
    ok(`ya hay ${admins} super admin(s) y su catálogo: no se siembra de nuevo`);
    return;
  }
  const correo =
    (await leer('  Correo del super admin (Enter: superadmin@minimarket.local; se entra con el usuario "superadmin"): ')) ||
    'superadmin@minimarket.local';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) salir(`"${correo}" no parece un correo.`);
  console.log('\n  La contraseña del super admin: la que usa para entrar al panel de la plataforma.');
  const clave = await nuevaClave(
    'super admin',
    'Minimarket · super admin (usuario: superadmin)',
    'Es la que usa para entrar al panel de la plataforma.',
  );
  console.log('\n  Sembrando permisos, unidades, planes y el super admin (sin tiendas de prueba)…\n');
  const env = {
    ...process.env,
    DATABASE_URL: urlPrisma(supabase(ADMIN, claves[ADMIN]!), ESQUEMA),
    NODE_ENV: 'production',
    SEED_DEMO_TENANTS: 'false',
    SEED_SUPERADMIN_EMAIL: correo,
    SEED_SUPERADMIN_PASSWORD: clave,
  };
  if ((await correr(process.execPath, [TSX, join('prisma', 'seed.ts')], env)) !== 0) {
    salir('El seed falló. Revise el mensaje de arriba.');
  }
  const n = async (t: string) => contar(db, ESQUEMA, t);
  const [permisos, roles, unidades, planes, superAdmins, clientes] = await Promise.all(
    ['permissions', 'role_permissions', 'units', 'plans', 'platform_users', 'tenants'].map(n),
  );
  if (!permisos || !roles || !unidades || !planes || superAdmins !== 1n || clientes !== 0n) {
    salir(
      `Después del seed: ${permisos} permisos, ${roles} asignaciones, ${unidades} unidades, ${planes} planes, ` +
        `${superAdmins} super admin(s), ${clientes} cliente(s). No es lo esperado: no apunte Render todavía.`,
    );
  }
  ok(`${permisos} permisos, ${unidades} unidades, ${planes} planes y el super admin (usuario "superadmin")`);
}

// ── Paso: datos ──────────────────────────────────────────────────────────────
async function pedirAiven(): Promise<Conexion> {
  console.log(`\n  Ahora la DATABASE_URL de Aiven: la que hoy tiene el API en Render, o la URI de
  administrador del panel de Aiven. No se ve al pegarla y no se guarda.`);
  for (let intento = 0; intento < 3; intento++) {
    // Se tolera que venga pegada con el nombre de la variable delante, o entre comillas.
    const texto = (await leer('  URI de Aiven: ', true)).replace(/^[A-Z_]+=/, '').replace(/^["']|["']$/g, '');
    let u: URL;
    try {
      u = new URL(texto);
    } catch {
      console.log('  Eso no es una URI: postgres://usuario:clave@host:puerto/base');
      continue;
    }
    if (!/^postgres(ql)?:$/.test(u.protocol) || !u.hostname || !u.password) {
      console.log('  Le falta algo: tiene que ser postgres://usuario:clave@host:puerto/base');
      continue;
    }
    if (/supabase\.(com|co)$/i.test(u.hostname)) {
      console.log('  Esa es de Supabase. Aquí va la de Aiven: el ORIGEN de los datos.');
      continue;
    }
    const c: Conexion = {
      host: u.hostname,
      puerto: Number(u.port || 5432),
      usuario: decodeURIComponent(u.username),
      clave: decodeURIComponent(u.password),
      base: decodeURIComponent(u.pathname.slice(1)) || 'defaultdb',
      ssl: u.searchParams.get('sslmode') === 'disable' ? 'disable' : 'require',
    };
    secretos.add(texto);
    secretos.add(c.clave);
    return c;
  }
  salir('Tres intentos sin una URI válida.');
}

async function compararConteos(origen: PrismaClient, destino: PrismaClient): Promise<void> {
  const [a, b] = await Promise.all([conteos(origen, 'public'), conteos(destino, ESQUEMA)]);
  const nombres = [...new Set([...a.keys(), ...b.keys()])].sort();
  const distintas = nombres.filter((t) => a.get(t) !== b.get(t));
  if (distintas.length) {
    for (const t of distintas) {
      console.error(`  ✖ ${t}: Aiven ${a.get(t) ?? 'no existe'} · Supabase ${b.get(t) ?? 'no existe'}`);
    }
    salir(`${distintas.length} tabla(s) no cuadran. NO apunte Render a Supabase (docs/supabase.md, "Vuelta atrás").`);
  }
  // Dos ceros iguales también "cuadran": un volcado que no vio nada daría eso.
  for (const t of ['tenants', 'users']) {
    if (!a.get(t)) salir(`La tabla ${t} está vacía en los dos lados: el volcado no vio los datos. NO apunte Render.`);
  }
  if (!a.get('sales')) nota('no hay ventas en ninguno de los dos lados: ¿es lo esperado?');
  let filas = 0n;
  for (const n of a.values()) filas += n;
  ok(`${nombres.length} tablas y ${filas.toLocaleString('es-GT')} filas, idénticas en los dos lados`);
}

async function pasoDatos(): Promise<void> {
  const { db: destino, id } = await conectar(ADMIN);
  exigirIdentidad(id, ADMIN);
  await exigirProyecto(destino, true);
  const locales = migracionesLocales();
  if (!iguales((await migracionesAplicadas(destino, ESQUEMA)).hechas, locales)) {
    salir('Supabase no tiene las tablas completas: corra antes el paso tablas.');
  }
  if ((await contar(destino, ESQUEMA, 'platform_users')) > 0n) {
    salir('Supabase ya se sembró con el paso inicial: la carga desde Aiven es sobre tablas vacías, y ahí chocaría.');
  }
  const yaHay = await contar(destino, ESQUEMA, 'tenants');
  if (yaHay > 0n) {
    salir(
      `Supabase ya tiene ${yaHay} cliente(s). La carga se hace una sola vez, sobre tablas vacías; ` +
        'para repetirla, ver docs/supabase.md, "Vuelta atrás".',
    );
  }

  console.log(`  El volcado es una foto: una venta hecha después de tomarlo se pierde al cambiar
  de base. Desde ahora y hasta que Render apunte a Supabase (paso render), nadie
  vende: caja cerrada y el sistema sin usar.`);
  if ((await leer('  Escriba CERRADA para confirmar que la tienda está cerrada: ')).toUpperCase() !== 'CERRADA') {
    salir('No se confirmó: no se tocó nada.');
  }

  const aiven = await pedirAiven();
  const origen = prisma(urlPrisma(aiven, 'public'));
  let quien: Identidad;
  try {
    [quien] = (await origen.$queryRawUnsafe<Identidad[]>(IDENTIDAD)) as [Identidad];
  } catch (e) {
    salir(`No se pudo entrar a Aiven con esa URI. Detalle: ${detalle(e)}`);
  }
  let enAiven: { hechas: string[]; fallidas: string[] };
  try {
    enAiven = await migracionesAplicadas(origen, 'public');
  } catch (e) {
    // El rol de ejecución tiene negado el registro de migraciones: si llega
    // aquí, casi seguro se pegó APP_DATABASE_URL en vez de DATABASE_URL.
    salir(
      `Con el usuario ${aiven.usuario}, Aiven no deja leer el registro de migraciones. ¿Es la URI de ` +
        'ADMINISTRADOR (la de DATABASE_URL)? La de APP_DATABASE_URL no sirve para esto. ' +
        `Detalle: ${detalle(e)}`,
    );
  }
  if (!iguales(enAiven.hechas, locales)) {
    salir(
      `Aiven tiene ${enAiven.hechas.length} migraciones y este repositorio ${locales.length}. Las dos bases ` +
        'tienen que tener la misma estructura: primero se despliega en Render, todavía con Aiven, la ' +
        'versión del código de este repositorio.',
    );
  }
  const clientes = await contar(origen, 'public', 'tenants');
  if (clientes === 0n) {
    salir(
      `Con el usuario ${aiven.usuario}, Aiven no muestra ningún cliente. ¿Es la URI de ADMINISTRADOR (la de ` +
        'DATABASE_URL)? La de APP_DATABASE_URL no ve nada sin un cliente elegido.',
    );
  }
  ok(`Aiven: ${clientes} cliente(s) y ${enAiven.hechas.length} migraciones, como ${quien.usuario}`);

  const h = herramientas();
  mkdirSync(op.carpeta, { recursive: true });
  const volcado = libre(join(op.carpeta, `datos-${ahora()}.sql`));
  console.log(`\n  1/4 Volcando Aiven con pg_dump ${h.version} en ${volcado}…`);
  const volcar = [
    '--data-only',
    '--enable-row-security',
    '--rows-per-insert=500',
    '--no-owner',
    '--no-privileges',
    '--schema=public',
    '--exclude-table=public._prisma_migrations',
    '-f',
    volcado,
  ];
  if ((await correr(programa(h, 'pg_dump'), volcar, entornoPg(aiven))) !== 0) salir('pg_dump falló: no se cargó nada.');

  console.log('  2/4 Pasándolo al esquema minimarket…');
  if ((await correr(process.execPath, [TSX, join('scripts', 'volcado-a-esquema.ts'), volcado, ESQUEMA], process.env)) !== 0) {
    salir('El volcado no pasó la revisión: no se cargó nada.');
  }
  const reescrito = volcado.replace(/\.sql$/i, '') + `.${ESQUEMA}.sql`;

  console.log('  3/4 Cargándolo en Supabase, en una sola transacción…');
  const inicio = Date.now();
  // -o: los SELECT del volcado (set_config, setval) imprimirían tablas sin sentido.
  // Los errores van por stderr, así que siguen saliendo.
  const cargar = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-o', NULO, '-f', reescrito];
  if ((await correr(programa(h, 'psql'), cargar, entornoPg(supabase(ADMIN, claves[ADMIN]!)))) !== 0) {
    salir(
      'La carga falló y, como era una sola transacción, no quedó nada a medias. ' +
        'Corrija lo que diga arriba y repita el paso datos.',
    );
  }
  ok(`cargado en ${Math.round((Date.now() - inicio) / 1000)} s`);

  console.log('  4/4 Contando fila por fila, en los dos lados…');
  await compararConteos(origen, destino);
  console.log('');
  await pasoVerificar();
}

// ── Paso: verificar ──────────────────────────────────────────────────────────
async function pasoVerificar(): Promise<void> {
  const env = {
    ...process.env,
    DATABASE_URL: urlPrisma(supabase(ADMIN, await claveDe(ADMIN)), ESQUEMA),
    APP_DATABASE_URL: urlPrisma(supabase(RUNTIME, await claveDe(RUNTIME)), ESQUEMA),
  };
  const aislamiento = await correr(process.execPath, [TSX, join('scripts', 'verificar-base.ts')], env);
  const inventario = await correr(process.execPath, [TSX, join('scripts', 'check-stock.ts')], env);
  if (aislamiento !== 0 || inventario !== 0) salir('La verificación no pasó. NO apunte Render a Supabase hasta resolverlo.');
  ok('Supabase está listo para recibir al API');
}

// ── Paso: render ─────────────────────────────────────────────────────────────
async function pasoRender(): Promise<void> {
  const { db, id } = await conectar(ADMIN);
  exigirIdentidad(id, ADMIN);
  await exigirProyecto(db, true);
  if ((await contar(db, ESQUEMA, 'platform_users')) === 0n) {
    salir(
      'Supabase todavía no tiene datos: primero el paso datos (desde Aiven) o inicial (empezar sin datos). ' +
        'Render apuntado a una base vacía deja el sistema sin nadie que pueda entrar.',
    );
  }
  if ((await contar(db, ESQUEMA, 'tenants')) === 0n) {
    nota('todavía no hay clientes: se dan de alta desde el panel de la plataforma, con el super admin');
  }
  const variables: [string, string][] = [
    ['DATABASE_URL', urlPrisma(supabase(ADMIN, claves[ADMIN]!), ESQUEMA, { connection_limit: '3' })],
    ['APP_DATABASE_URL', urlPrisma(supabase(RUNTIME, await claveDe(RUNTIME)), ESQUEMA, { connection_limit: '5' })],
  ];
  console.log(`  En Render, en la cuenta donde está el API: servicio del API → Environment.
  Cambian estas dos variables, y nada más.

  ANTES de tocarlas, copie a su gestor de contraseñas los dos valores que tienen
  ahora (los de Aiven, si todavía existe): son la vuelta atrás (docs/supabase.md).`);
  await pausa('Enter cuando los haya guardado');
  for (const [nombre, valor] of variables) {
    if (copiar(valor, true)) {
      console.log(`\n  ${nombre} está en el portapapeles. En Render: ${nombre} → editar → borre el
  valor de Aiven → pegue.`);
      await pausa(nombre === 'DATABASE_URL' ? 'Enter para copiar la siguiente' : 'Enter cuando la haya pegado');
    } else if (interactivo) {
      console.log(`\n  No se pudo usar el portapapeles. ${nombre}:\n\n      ${valor}\n`);
      await pausa('Enter cuando la haya pegado (la pantalla se borra)');
      process.stdout.write('\u001b[2J\u001b[3J\u001b[H');
    } else {
      console.log(`\n  ${nombre} = ${sinSecretos(valor)}`);
    }
  }
  vaciarPortapapeles();
  console.log(`
  Ahora "Save Changes" en Render: vuelve a desplegar el API. Su build corre
  prisma migrate deploy, que tiene que responder que no hay migraciones pendientes.
  Cuando diga Live, entre al sistema y haga una venta de prueba.
  Aiven se queda encendido una semana: es la vuelta atrás (docs/supabase.md).`);
}

// ── Paso: respaldo ───────────────────────────────────────────────────────────
async function pasoRespaldo(): Promise<void> {
  const { db, id } = await conectar(ADMIN);
  exigirIdentidad(id, ADMIN);
  await exigirProyecto(db, false);
  const mayor = Math.floor(id.num / 10000);
  const h = herramientas();
  if (h.mayor < mayor) {
    salir(
      `pg_dump ${h.version} no puede respaldar un servidor PostgreSQL ${mayor}: hace falta pg_dump ${mayor} o más ` +
        `nuevo. Instale las herramientas de línea de comandos de PostgreSQL ${mayor} (docs/supabase.md, ` +
        '"Antes de empezar") y repita.',
    );
  }
  mkdirSync(op.carpeta, { recursive: true });
  const archivo = libre(join(op.carpeta, `respaldo-${hoy()}.sql`));
  console.log(`  Respaldando el esquema minimarket con pg_dump ${h.version}…`);
  const args = [
    '--schema=minimarket',
    '--data-only',
    '--enable-row-security',
    '--rows-per-insert=500',
    '--column-inserts',
    '--no-owner',
    '--no-privileges',
    '--exclude-table=minimarket._prisma_migrations',
    '-f',
    archivo,
  ];
  if ((await correr(programa(h, 'pg_dump'), args, entornoPg(supabase(ADMIN, claves[ADMIN]!)))) !== 0) {
    salir('pg_dump falló: NO hay respaldo de hoy.');
  }
  if (!terminaBien(archivo)) salir(`El respaldo quedó cortado (falta la marca final de pg_dump): ${archivo}. Repítalo.`);
  ok(`${archivo} (${(statSync(archivo).size / 1048576).toFixed(1)} MB)`);
  console.log(`  Cópielo FUERA de esta computadora, a una unidad en la nube o un disco externo: una
  copia que vive en la misma máquina se pierde junto con ella. Trae datos de
  clientes, así que no va a ningún lugar público.`);
}

// ── Principal ────────────────────────────────────────────────────────────────
const EJECUTAR: Record<Paso, [string, () => Promise<void>]> = {
  claves: ['Las contraseñas de los dos roles', pasoClaves],
  prueba: ['Entrar por el pooler como cada rol', pasoPrueba],
  tablas: ['Crear las tablas como minimarket_admin', pasoTablas],
  inicial: ['Empezar sin datos: catálogo y super admin', pasoInicial],
  datos: ['Mover los datos de Aiven a Supabase', pasoDatos],
  verificar: ['Aislamiento e inventario, contra Supabase', pasoVerificar],
  render: ['Las dos variables del API en Render', pasoRender],
  respaldo: ['Respaldo del esquema minimarket', pasoRespaldo],
};
const SIGUIENTE: Partial<Record<Paso, string>> = {
  claves: 'prueba tablas',
  prueba: 'tablas',
  tablas: 'datos, con la tienda cerrada (o inicial, para empezar sin datos)',
  inicial: 'render',
  datos: 'render',
  verificar: 'render',
  render: 'una venta de prueba; y cada semana, respaldo',
};

console.log('\nMinimarket → Supabase');
console.log(`  Pasos: ${pasos.join(', ')}`);
if (!interactivo) nota('sin terminal: una respuesta por línea y sin portapapeles (modo de ensayo)');
await resolverDestino();
console.log(
  `  Destino: ${op.ref ? `proyecto ${op.ref} · ` : ''}${op.pooler}:${op.puerto}/${op.base} · TLS ${op.ssl}` +
    (destinoRecordado ? ` (recordado en ${archivoDestino()})` : ''),
);

try {
  for (const [i, paso] of pasos.entries()) {
    const [nombre, ejecutar] = EJECUTAR[paso];
    console.log(`\n── ${i + 1}/${pasos.length} · ${paso} · ${nombre} ${'─'.repeat(Math.max(3, 58 - nombre.length - paso.length))}`);
    await ejecutar();
  }
} catch (e) {
  salir(detalle(e));
}
await Promise.all(abiertos.map((c) => c.$disconnect().catch(() => undefined)));
lector?.close();
const ultimo = pasos[pasos.length - 1]!;
console.log(`\n✔ Listo${SIGUIENTE[ultimo] ? `. Lo que sigue: ${SIGUIENTE[ultimo]}` : ''}.\n`);
