/**
 * Pasa un volcado de datos de pg_dump de un esquema a otro.
 *
 * POR QUÉ EXISTE. En la base compartida (D-078) Minimarket vive en el esquema
 * `minimarket`, no en `public`. pg_dump escribe cada sentencia con el esquema
 * por delante —`INSERT INTO public.tenants VALUES …`— y no tiene ninguna opción
 * para cambiarlo, así que el volcado de la base actual hay que reescribirlo
 * antes de cargarlo. Sirve también al revés, para traer un respaldo de la base
 * compartida a una base propia (`minimarket` → `public`).
 *
 * POR QUÉ NO UN BUSCAR-Y-REEMPLAZAR. Los datos de los clientes son texto libre
 * —una nota, un motivo de anulación, el nombre de un producto— y cualquiera
 * puede contener "public.". Un reemplazo ciego cambiaría ese dato sin avisar.
 * Aquí solo se tocan los ENCABEZADOS de sentencia, y solo fuera de los literales
 * de texto: la cuenta de comillas se lleva a lo largo de todo el archivo, porque
 * un literal puede ocupar varias líneas (una nota con saltos de línea).
 *
 * LOS DATOS NO SE TOCAN NI UN BYTE. Se trabaja sobre bytes, sin decodificar, y
 * se parte solo por el salto de línea: un "\r" que alguien escribió dentro de
 * una nota sigue ahí, y una codificación distinta de UTF-8 viaja intacta.
 *
 * TAMBIÉN VALIDA EL VOLCADO. Cada opción de pg_dump que falte produce, a mitad
 * de la carga, un error distinto y difícil de relacionar con su causa
 * (docs/supabase.md). Aquí se detecta antes, y se dice qué opción agregar.
 *
 *   npm run volcado:esquema -- <entrada.sql> <esquema-destino> [esquema-origen]
 *
 * El origen por omisión es `public`. Escribe <entrada>.<destino>.sql junto a la
 * entrada, que no se modifica. Si algo no cuadra, no escribe nada.
 */
import { createReadStream, createWriteStream, renameSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { resolve } from 'node:path';

const [entradaArg, destino, origen = 'public'] = process.argv.slice(2);
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

function salir(msg: string): never {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

if (!entradaArg || !destino) {
  salir('Uso: npm run volcado:esquema -- <entrada.sql> <esquema-destino> [esquema-origen]');
}
if (!IDENT.test(destino) || !IDENT.test(origen)) {
  salir('Los esquemas van en minúsculas, sin espacios ni comillas (por ejemplo: minimarket).');
}
if (destino === origen) {
  salir(`Origen y destino son el mismo esquema ("${origen}"): no hay nada que reescribir.`);
}

const entrada = resolve(entradaArg);
const salida = entrada.replace(/\.sql$/i, '') + `.${destino}.sql`;
const parcial = `${salida}.parcial`;

const ascii = (s: string) => Buffer.from(s, 'latin1');
const INSERT_ORIGEN = ascii(`INSERT INTO ${origen}.`);
const INSERT_DESTINO = ascii(`INSERT INTO ${destino}.`);
const SETVAL_ORIGEN = ascii(`SELECT pg_catalog.setval('${origen}.`);
const SETVAL_DESTINO = ascii(`SELECT pg_catalog.setval('${destino}.`);
const COMILLA = 0x27;
const SALTO = 0x0a;

// Cada defecto del volcado, con la opción de pg_dump que lo corrige.
const RECHAZOS: [RegExp, string][] = [
  [/^COPY /, 'trae COPY: falta --rows-per-insert=500 (bajo RLS, PostgreSQL no admite COPY FROM)'],
  [
    /^SET row_security = off;/,
    'falta --enable-row-security: sin él, el volcado no lee las tablas con RLS y la carga no puede escribirlas',
  ],
  [
    /^(CREATE|ALTER|DROP|COMMENT|GRANT|REVOKE) /,
    'trae estructura, no solo datos: falta --data-only (la estructura la crean las migraciones)',
  ],
];

let dentroDeLiteral = false;
let numero = 0;
let conformes = false;
let rlsDeclarado = false;
// pg_dump escribe esta marca al TERMINAR bien. Sin ella el volcado está cortado,
// aunque las comillas cuadren: la paridad sola no distingue un corte que cae
// fuera de un literal.
let terminado = false;
let setvals = 0;
const porTabla = new Map<string, number>();
const problemas = new Map<string, number>(); // motivo → primera línea donde aparece

const problema = (motivo: string) => {
  if (!problemas.has(motivo)) problemas.set(motivo, numero);
};

function procesar(linea: Buffer): Buffer {
  numero++;
  let resultado = linea;
  if (!dentroDeLiteral) {
    // Solo para inspeccionar: latin1 conserva cada byte, y todo lo que se busca es ASCII.
    const texto = linea.toString('latin1');
    // Comentario de pg_dump: no es código y sus comillas no cuentan.
    if (texto.startsWith('--')) {
      if (texto.startsWith('-- PostgreSQL database dump complete')) terminado = true;
      return linea;
    }

    if (texto.startsWith('SET standard_conforming_strings = on;')) conformes = true;
    if (texto.startsWith('SET row_security = on;')) rlsDeclarado = true;
    let rechazada = false;
    for (const [patron, motivo] of RECHAZOS) {
      if (patron.test(texto)) {
        problema(motivo);
        rechazada = true;
      }
    }

    if (linea.subarray(0, INSERT_ORIGEN.length).equals(INSERT_ORIGEN)) {
      const tabla = texto.slice(INSERT_ORIGEN.length).split(/[\s(]/, 1)[0]!;
      if (tabla === '_prisma_migrations') {
        problema(
          'trae _prisma_migrations: falta --exclude-table=_prisma_migrations ' +
            '(cada base lleva su propio registro de migraciones)',
        );
      }
      porTabla.set(tabla, (porTabla.get(tabla) ?? 0) + 1);
      resultado = Buffer.concat([INSERT_DESTINO, linea.subarray(INSERT_ORIGEN.length)]);
    } else if (linea.subarray(0, SETVAL_ORIGEN.length).equals(SETVAL_ORIGEN)) {
      setvals++;
      resultado = Buffer.concat([SETVAL_DESTINO, linea.subarray(SETVAL_ORIGEN.length)]);
    } else if (texto.startsWith('INSERT INTO ')) {
      problema(`trae INSERT sobre otro esquema (${texto.slice(12, 60)}…): ¿el origen no es "${origen}"?`);
    } else if (!rechazada && /^[A-Z]/.test(texto) && texto.includes(`${origen}.`)) {
      problema(`sentencia que este script no sabe reescribir: ${texto.slice(0, 70)}`);
    }
  }
  // Con standard_conforming_strings, una comilla dentro de un literal se
  // escribe doble (''), así que solo abrir y cerrar cambian la paridad.
  let comillas = 0;
  for (const byte of linea) if (byte === COMILLA) comillas++;
  if (comillas % 2 === 1) dentroDeLiteral = !dentroDeLiteral;
  return resultado;
}

const escritor = createWriteStream(parcial);
const escribir = async (b: Buffer) => {
  if (!escritor.write(b)) await once(escritor, 'drain');
};

try {
  let resto = Buffer.alloc(0);
  for await (const trozo of createReadStream(entrada) as AsyncIterable<Buffer>) {
    let datos = resto.length ? Buffer.concat([resto, trozo]) : trozo;
    let desde = 0;
    for (let i = datos.indexOf(SALTO); i !== -1; i = datos.indexOf(SALTO, desde)) {
      await escribir(procesar(datos.subarray(desde, i)));
      await escribir(Buffer.from([SALTO]));
      desde = i + 1;
    }
    resto = Buffer.from(datos.subarray(desde));
    datos = Buffer.alloc(0);
  }
  if (resto.length) await escribir(procesar(resto));
  escritor.end();
  await once(escritor, 'finish');
} catch (e) {
  escritor.destroy();
  rmSync(parcial, { force: true });
  salir(`No se pudo leer "${entrada}": ${e instanceof Error ? e.message : String(e)}`);
}

if (!conformes) {
  problema('no declara standard_conforming_strings = on: no se puede leer con seguridad dónde empieza cada dato');
}
if (!rlsDeclarado && !problemas.size) {
  problema('no declara row_security: falta --enable-row-security');
}
if (dentroDeLiteral || !terminado) {
  problema('está incompleto: falta la marca final de pg_dump (¿se interrumpió, o se llenó el disco?)');
}
if (porTabla.size === 0) {
  problema(`no trae ningún INSERT INTO ${origen}.…: ¿está vacío, o el origen es otro esquema?`);
}

if (problemas.size) {
  rmSync(parcial, { force: true });
  console.error(`\n✖ El volcado no sirve tal como está (no se escribió nada):`);
  for (const [motivo, linea] of problemas) console.error(`  · línea ${linea}: ${motivo}`);
  console.error('\n  El comando de volcado correcto está en docs/supabase.md.\n');
  process.exit(1);
}

renameSync(parcial, salida);
const sentencias = [...porTabla.values()].reduce((a, b) => a + b, 0);
console.log(`\n✔ Volcado reescrito: ${origen} → ${destino}`);
console.log(`  ${porTabla.size} tablas con datos, ${sentencias} sentencias INSERT, ${setvals} secuencias`);
console.log(`  Ningún dato se modificó: solo los encabezados de sentencia.`);
console.log(`  Salida: ${salida}\n`);
