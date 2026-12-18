/**
 * Ninguna migración puede fijar el esquema `public` (D-078).
 *
 * En la base compartida de Supabase, Minimarket vive en `minimarket` y otro
 * sistema en `public`. Una migración que escriba `public` a mano hace una de dos
 * cosas, y las dos son graves: si la corre el dueño del esquema, falla; si la
 * corre el administrador del proyecto, le entrega al rol de ejecución las tablas
 * del otro sistema, presentes y futuras. Le pasó a rls_security y se midió en el
 * ensayo (docs/supabase.md).
 *
 * Las migraciones que genera Prisma nunca califican el esquema: siguen al
 * `?schema=` de la conexión. Esta prueba vigila las que se escriben a mano, que
 * son justo las de seguridad. Es estática: no necesita base.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CARPETA = fileURLToPath(new URL('../prisma/migrations', import.meta.url));

describe('Migraciones', () => {
  it('ninguna fija el esquema public: todas siguen al esquema de la conexión', () => {
    const culpables: string[] = [];
    const migraciones = readdirSync(CARPETA, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const m of migraciones) {
      const sql = readFileSync(join(CARPETA, m.name, 'migration.sql'), 'utf8');
      sql.split('\n').forEach((linea, i) => {
        // Los comentarios pueden nombrarlo (para explicar justamente esto).
        const codigo = linea.replace(/--.*$/, '');
        if (/\bpublic\b/i.test(codigo)) culpables.push(`${m.name}:${i + 1}  ${linea.trim()}`);
      });
    }
    expect(migraciones.length).toBeGreaterThan(10);
    expect(culpables).toEqual([]);
  });
});
