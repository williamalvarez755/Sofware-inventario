# Minimarket en su propio proyecto de Supabase

> **Estado:** **en producción desde el 2026-12-16.** El proyecto «Mini Market»
> (PostgreSQL 17, API de datos apagada) se armó con `claves prueba tablas
> inicial render`: se empezó **sin datos**, porque los de Aiven eran de prueba,
> y Render ya apunta aquí. Aiven deja de ser producción.
> Complementa a [deploy.md](deploy.md), que sigue siendo la guía de Render.
> Decisiones: D-079 (proyecto propio; revisa D-078), D-080 (el comando guiado) y
> D-082 (el paso `inicial` y el tiempo de espera de la conexión).

## Cómo queda

Dos proyectos en la misma cuenta de Supabase, que es lo que el plan Free permite:

| | Autotel SAAS | Mini Market |
|---|---|---|
| Proyecto | el que ya existía, con el otro sistema | uno nuevo, solo para Minimarket |
| Qué le hace esta guía | **nada** (ver «Autotel SAAS no se toca») | todo |

Un proyecto es un servidor de PostgreSQL aparte: otra base, otros roles, otra
contraseña de `postgres`, otro pooler. Nada de lo que se haga en uno alcanza al
otro.

Dentro de Mini Market, Minimarket vive en el esquema `minimarket`, cuyo dueño es
`minimarket_admin`. El API se conecta con `minimarket_admin` (administración y
migraciones) y con `app_runtime` (lo que piden los clientes). `postgres` solo se
usa en el SQL Editor, para crear los roles.

**Por qué, aun en un proyecto propio, un esquema y roles propios.** Sería más
corto migrar como `postgres` en `public`, y sería un error:

- **La política de paso del administrador nace atada al rol que corre las
  migraciones** (`TO CURRENT_USER`). Atada a `postgres`, el API tendría que
  conectarse con la cuenta maestra del proyecto, la del panel, que alcanza
  también los esquemas internos de Supabase (`auth`, `storage`). Una fuga de esa
  contraseña sería la del proyecto entero.
- **`public` es el esquema que expone la API de datos de Supabase.** Desde fines
  de octubre de 2026, Supabase ya no abre automáticamente las tablas nuevas de
  `public` a los roles de esa API, pero basta un permiso de más para abrirlas. Y
  Minimarket tiene tablas sin RLS a propósito, porque al rol de ejecución se le
  niegan enteras: `platform_users`, `refresh_tokens` y `user_totp`. En un
  esquema que la API no expone, ese error no tiene por dónde salir.
- **Es el diseño ya ensayado**, con la suite completa del API (189 de 189) y con
  `npm run verificar:base`, cuya sección 8 comprueba justamente esa frontera.

Al crear el proyecto se deja apagada la API de datos (casilla *Enable Data
API*), porque Minimarket no la usa. Si quedó encendida, da igual: el esquema
`minimarket` no está expuesto.

---

## El plan Free

1. **Admite dos proyectos activos, y ya están los dos**: Autotel SAAS y Mini
   Market. Un tercero exige pasar a Pro o pausar uno.
2. **No hace respaldos automáticos.** El respaldo semanal del paso 7 no es
   opcional: hoy sería la única copia.
3. **Pausa el proyecto tras una semana con poca actividad**, cada proyecto por
   su cuenta. Supabase avisa por correo una semana antes. Una tienda que vende a
   diario lo mantiene despierto; el riesgo es una semana entera sin uso, como
   unas vacaciones o Semana Santa. Pausado, **el punto de venta no funciona**
   hasta que alguien entre al panel y lo reanude. Los datos se conservan. **Ese
   correo no se ignora.**

**500 MB por proyecto**, ahora solo para Minimarket. `npm run verificar:base`
imprime el tamaño y avisa al pasar de 400 MB. Como referencia, la base de
desarrollo, con 176 mil filas de prueba, ocupa 62 MB.

Al pasar a Pro no cambia nada de esta guía: mismo proyecto, mismas URLs. Se
ganan respaldos diarios y el proyecto deja de pausarse. Ojo con el costo: el
plan Pro es **por organización**, no por proyecto. Si los dos proyectos
comparten organización, pasan a Pro los dos y cada uno paga su propia instancia.
Si solo Minimarket necesita Pro, puede ir en una organización aparte. Conviene
revisar los precios de Supabase antes de cambiar.

---

## Antes de empezar

- **Las herramientas de línea de comandos de PostgreSQL 17.** Los proyectos
  nuevos de Supabase corren PostgreSQL 17, y para *respaldar* hace falta un
  `pg_dump` de la misma versión mayor que el servidor o más nueva. El que está
  instalado es el 16. Del instalador de EDB (PostgreSQL 17, Windows x86-64)
  basta el componente *Command Line Tools*: no hace falta otro servidor, y el 16
  local sigue sirviendo a desarrollo. El comando usa la versión más nueva que
  encuentre en `C:\Program Files\PostgreSQL`, y el paso 2 confirma si sirve.
- **Un gestor de contraseñas.** Las dos contraseñas las genera el comando y van
  ahí. No se pegan en ningún chat ni en el repositorio.
- **La carpeta `C:\respaldos-minimarket`**, que el comando crea sola. Está fuera
  del repositorio, que es público, porque los volcados traen datos de clientes y
  hashes de contraseñas. Ahí queda también `proyecto-supabase.json`, que recuerda
  el proyecto de destino.
- **La región del proyecto**: la misma de Render o la más cercana. Cada consulta
  del API cruza esa distancia, una venta hace varias, y la región no se cambia
  después de crear el proyecto. Si no coincide, lo más simple es crearlo de
  nuevo mientras esté vacío, o sea antes del paso 4.

Los comandos se corren en PowerShell, **desde la carpeta del repositorio**, y
con **`npm.cmd`, no `npm`**.

> En PowerShell, `npm` es `npm.ps1`, un script, y Windows trae los scripts
> bloqueados (política *Restricted*): `npm run …` responde que «la ejecución de
> scripts está deshabilitada». Donde no están bloqueados, `npm.ps1` se come el
> `--` y npm se queda con las opciones. `npm.cmd` no tiene ninguno de los dos
> problemas. Las dos cosas se midieron en esta computadora.

---

## El comando guiado

Todo lo que lleva contraseñas lo hace `npm run supabase`
([mudanza-supabase.ts](../apps/api/scripts/mudanza-supabase.ts)). Se le dicen
los pasos y los corre siempre en este orden:

| Paso | Qué hace | Cuándo |
|---|---|---|
| `claves` | Genera las dos contraseñas, espera a que estén en el gestor y prepara el SQL que las fija | Una vez |
| `prueba` | Entra por el pooler como cada rol y comprueba que la base lo vea con su nombre exacto | Una vez, y cuando haya dudas |
| `tablas` | Crea las tablas con las migraciones, como `minimarket_admin` | Una vez |
| `inicial` | Empezar **sin datos**: siembra permisos, unidades, planes y un super admin con contraseña nueva (nunca tiendas de prueba). Es uno u otro con `datos` | Cuando no hay nada que traer de Aiven (2026-12-16: los datos eran de prueba) |
| `datos` | Copia Aiven a Supabase, cuenta fila por fila y verifica | La noche de la mudanza, con la tienda cerrada |
| `verificar` | Aislamiento (`verificar:base`) e inventario (`check:stock`) | `datos` ya lo hace; se repite cuando se quiera |
| `render` | Entrega, una por una, las dos variables que cambian en Render | Justo después de `datos` |
| `respaldo` | Respaldo del esquema `minimarket` | Cada semana |

La primera vez pregunta **a qué proyecto** va. Se copia del panel la cadena del
*Session pooler* (botón **Connect** → *Session pooler*), que trae
`[YOUR-DATABASE-PASSWORD]` en lugar de la contraseña, así que no es un secreto. Cuando el
comando comprueba que es el proyecto de Minimarket, lo recuerda en
`C:\respaldos-minimarket\proyecto-supabase.json` y no vuelve a preguntar. Para
cambiarlo, se borra ese archivo.

Los pasos que entran a Supabase piden la contraseña del rol que usan. Se copia
del gestor, se pega y no se ve.

**Lo que hace por su cuenta, para que no haya que acordarse:**

- **Las contraseñas no tocan el disco, la pantalla ni el historial de
  PowerShell.** Se piden ocultas. A `psql` y `pg_dump` les llegan por el entorno
  de ese proceso y nunca como argumento, porque la línea de comandos de un
  proceso la puede leer cualquier programa de la máquina. Lo que el comando
  copia al portapapeles va marcado para que Windows no lo guarde en el historial
  (Win+V) ni lo suba a la nube, y se borra en cuanto deja de hacer falta. Lo que
  se pega en una pregunta oculta también se borra del portapapeles.
- **No deja variables de entorno puestas.** Un `npm run dev` posterior sigue
  yendo a la base local, no a la de los clientes.
- **Se niega a trabajar en el proyecto equivocado.** El de Minimarket tiene
  `public` vacío y el esquema `minimarket` de `minimarket_admin`. Si encuentra
  tablas en `public`, se detiene: ese es otro proyecto, como el de Autotel.
- **Se niega a lo que no tiene vuelta:** cargar datos sobre una base que ya
  tiene clientes, apuntar Render a una base vacía, el puerto 6543 (modo
  transacción), la conexión directa (que en Free solo funciona por IPv6) o una
  carpeta dentro del repositorio.
- **Si algo falla, dice qué revisar**, sin mostrar la contraseña: la que no
  coincide, el proyecto que no existe, el servidor que no responde o las
  opciones que PowerShell se comió.

---

## Paso 1. El espacio de Minimarket

En el **SQL Editor del proyecto Mini Market** (arriba a la izquierda tiene que
decir *Mini Market*): *New query*, pegar, *Run*.

```sql
-- Minimarket, paso 1: su espacio en SU proyecto de Supabase.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public') THEN
    RAISE EXCEPTION 'Este no es el proyecto de Minimarket: aqui public tiene tablas. Cambie de proyecto arriba a la izquierda.';
  END IF;
END $$;
CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE minimarket_admin LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
GRANT minimarket_admin TO postgres;
CREATE SCHEMA minimarket AUTHORIZATION minimarket_admin;
GRANT CONNECT ON DATABASE postgres TO minimarket_admin, app_runtime;
```

Tiene que responder *Success. No rows returned*. El editor corre todo junto: si
una sentencia falla, no se aplica ninguna.

- **Si responde «Este no es el proyecto de Minimarket»**, el editor está en otro
  proyecto. No se creó nada: se cambia de proyecto y se repite.
- **Si responde que `app_runtime` ya existe**, el paso 1 ya se había corrido en
  este proyecto. Esta vez no se aplicó nada, y se sigue con el paso 2.
- **Si el último `GRANT` avisa `no privileges were granted`**, no pasa nada: ya
  podían conectarse.
- **Los roles nacen sin contraseña**, así que no pueden entrar hasta el paso 2,
  que la fija sin que viaje.
- **Sin superusuario y sin BYPASSRLS**, para que las políticas por filas valgan
  también para ellos. Por eso **no se copia el `bypassrls` de la guía de Prisma
  de Supabase**: allí da igual porque esa aplicación no usa RLS, y aquí el rol
  de ejecución vería los datos de todos los clientes.
- **`GRANT minimarket_admin TO postgres`** permite que `postgres` le entregue el
  esquema, y que el panel de Supabase muestre sus tablas.
- **Los roles van antes de las migraciones.** Si `app_runtime` no existiera, la
  migración `rls_security` lo crearía con la contraseña de desarrollo, que está
  publicada en este repositorio.

---

## Paso 2. Las contraseñas y la prueba del pooler

Los pasos 2 y 3 se corren juntos, cualquier día: no tocan datos de clientes.

```powershell
npm.cmd run supabase -w apps/api claves prueba tablas
```

**`claves`.** Para cada rol: Enter, y el comando genera una contraseña de 32
letras y números y la deja en el portapapeles. También acepta una escrita a
mano, de 16 o más letras y números. Se pega en el gestor (por ejemplo
«Supabase · Mini Market · minimarket_admin»), Enter, y el comando pide pegarla
de vuelta *desde el gestor*: así se comprueba que lo guardado es exactamente lo
que se va a fijar. Después deja en el portapapeles un SQL que se corre en el SQL
Editor de Mini Market y tiene que responder *Success*.

Ese SQL no lleva las contraseñas, sino su **huella SCRAM**, que es lo que
PostgreSQL guarda. Supabase registra toda sentencia que cambia la estructura
(`log_statement = ddl`), así que un `ALTER ROLE … PASSWORD 'clave'` dejaría la
clave en texto plano en sus registros. Con la huella, la contraseña no sale de
esta computadora. Es lo mismo que hace `\password` de `psql`, que sirve como
alternativa manual. El SQL también se niega a correr en un proyecto con tablas
en `public` o sin el paso 1.

**`prueba`.** Es la que decide si se sigue (antes «paso 0»). La conexión
directa de Supabase es solo IPv6, salvo que se pague el complemento de IPv4, así
que se entra por el *pooler*. Hay un reporte público del 31 de octubre de 2026
de un rol propio rechazado ahí con `28P01`. La guía de Prisma de Supabase
conecta un rol propio exactamente así, de modo que lo esperable es que funcione,
pero se comprueba:

| | Qué se espera | Si no |
|---|---|---|
| Los dos roles entran | sin `28P01` | Si el SQL de `claves` se acaba de correr, el pooler puede tardar un minuto en verla: el comando ofrece reintentar. Si sigue fallando, **parar**. Las salidas son pagar el complemento de IPv4 y usar la conexión directa, o quedarse en Aiven. |
| La base los ve como `minimarket_admin` y `app_runtime`, letra por letra | `current_user` exacto | **Parar**, y el comando se detiene solo. La puerta de purga compara `current_user <> 'app_runtime'` literal (D-046): con otro nombre, el rol de ejecución podría borrar ledgers. |

También dice la versión del servidor y si el `pg_dump` instalado sirve para
respaldarlo.

**No insistir muchas veces seguidas con una contraseña mala.** Tras varios
intentos fallidos, Supabase bloquea la dirección IP un rato. El bloqueo se
levanta en la configuración de la base del proyecto, sección *Network Bans*.

Si hay que parar, esto deshace el paso 1, en el SQL Editor de Mini Market:

```sql
DROP SCHEMA minimarket;                -- vacío; si ya tiene tablas, avisa en vez de borrar
REVOKE CONNECT ON DATABASE postgres FROM minimarket_admin, app_runtime;
DROP ROLE app_runtime;
DROP ROLE minimarket_admin;
```

---

## Paso 3. Las tablas

`tablas` corre `prisma migrate deploy` como `minimarket_admin`, con la URL de
Prisma terminada en `&schema=minimarket`. Prisma lo convierte en el
`search_path` de cada conexión, y así todas las tablas nacen en el esquema de
Minimarket. Tiene que terminar con las 12 migraciones aplicadas; si ya están, no
hace nada.

- **Nunca como `postgres`.** Pasa sin errores, y por eso es peligroso: ver «Por
  qué, aun en un proyecto propio…».
- **El esquema sale de las migraciones, no de un volcado.** La estructura viene
  de la fuente de verdad, que es el repositorio, y la política de paso nace
  atada a `minimarket_admin`. Un volcado completo de Aiven la traería atada a
  `avnadmin`, un rol que en Supabase no existe.

---

## Paso 4. Los datos

**Con la tienda cerrada.** El volcado es una foto: una venta hecha después de
tomarlo se pierde al cambiar de base. Se hace de noche, con la caja cerrada, y
en seguida el paso 6.

```powershell
npm.cmd run supabase -w apps/api datos
```

Pide escribir `CERRADA` y después la `DATABASE_URL` de Aiven, la que hoy tiene
el API en Render. Se pega oculta y no se guarda. El comando comprueba que Aiven
tenga las mismas 12 migraciones que el repositorio y que muestre clientes, y
entonces:

1. **Vuelca Aiven** con `pg_dump` en `C:\respaldos-minimarket\datos-FECHA.sql`.
2. **Lo pasa al esquema `minimarket`** con `volcado:esquema`. `pg_dump` escribe
   cada sentencia con el esquema por delante (`INSERT INTO public.tenants …`) y
   no tiene opción para cambiarlo. El script reescribe solo esos encabezados y
   **nunca dentro de un texto**: un motivo de anulación que diga «public.» pasa
   intacto aunque ocupe varias líneas. Además rechaza un volcado mal hecho.
3. **Lo carga en Supabase en una sola transacción**: o entra todo, o no entra
   nada.
4. **Cuenta fila por fila, tabla por tabla, en los dos lados**, y corre la
   verificación del paso 5.

Las opciones del volcado no son de adorno. Cada falla de esta tabla ocurrió de
verdad en un ensayo cuando faltó la opción:

| Opción | Sin ella |
|---|---|
| `--enable-row-security` | `pg_dump` escribe `SET row_security = off`, y con eso un rol sin BYPASSRLS **no puede ni volcar ni cargar**. |
| `--rows-per-insert=500` | `pg_dump` usa `COPY`, y PostgreSQL **prohíbe `COPY FROM` en tablas con seguridad por filas** a un rol que no la salta. `INSERT` sí entra por las políticas. |
| `--schema=public` y `--exclude-table=public._prisma_migrations` | El registro de migraciones ya tiene sus filas del paso 3, y traer las de Aiven choca por llave primaria. Es la única tabla que se excluye. |
| `--single-transaction`, al cargar | Una falla a la mitad dejaría la mitad de los datos. |

**El conteo no es un trámite.** Volcar con un rol que la política de paso no
cubre no da error: da un volcado **vacío o incompleto**, en silencio. Por eso el
comando exige además que `tenants` y `users` traigan filas, porque dos ceros
iguales también «cuadran». Si alguien pega la `APP_DATABASE_URL` de Aiven en vez
de la `DATABASE_URL`, el comando lo nota y lo dice.

**Si la carga falla**, no queda nada a medias: se corrige lo que diga y se
repite `datos`.

**Por qué no «apagar FORCE mientras se carga».** También funcionaría, pero abre
una ventana sin aislamiento. Y si se olvida volver a encenderlo, el sistema
pierde una capa de defensa sin que nada falle a la vista.

---

## Paso 5. Verificar antes de apuntar Render

`datos` termina corriendo `verificar:base` y `check:stock` contra Supabase, y se
puede repetir cuando se quiera:

```powershell
npm.cmd run supabase -w apps/api verificar
```

`verificar:base` tiene que terminar en `✔ El aislamiento está puesto`. Revisa
nueve cosas que una mudanza puede romper en silencio:

1. Que los dos roles conecten, **y al mismo esquema**.
2. Que el de ejecución no sea superusuario, no tenga BYPASSRLS y se llame
   `app_runtime`.
3. Que toda tabla con dueño tenga RLS, FORCE y su política, o esté negada por
   completo al runtime.
4. Que la política de paso cubra al rol administrativo.
5. Que estén los disparadores de inmutabilidad.
6. Que, sin contexto de cliente, no se vea una sola fila con dueño.
7. Que las credenciales y el registro de migraciones sigan negados al runtime.
8. **La frontera.** Que el rol de ejecución no alcance ninguna tabla fuera de
   `minimarket`, y que `anon`, `authenticated` y `service_role` no alcancen
   ninguna de `minimarket`. Aquí se imprime también el tamaño.
9. Que la puerta de purga siga cerrada para el runtime. Lo comprueba intentando
   un borrado de verdad, dentro de una transacción que siempre se revierte.

`check:stock` confirma que el kardex y las existencias coinciden.

---

## Paso 6. Render

```powershell
npm.cmd run supabase -w apps/api render
```

En la cuenta de Render donde está el API: servicio del API → **Environment**.
Cambian dos variables y nada más. **Antes de tocarlas, se copian al gestor de
contraseñas los dos valores que tienen ahora, los de Aiven**: son la vuelta
atrás. El comando lo pide, y después deja cada valor nuevo en el portapapeles,
uno a la vez:

| Variable | Forma del valor |
|---|---|
| `DATABASE_URL` | `postgresql://minimarket_admin.PROJECT-REF:…@aws-N-REGION.pooler.supabase.com:5432/postgres?sslmode=require&schema=minimarket&connection_limit=3` |
| `APP_DATABASE_URL` | `postgresql://app_runtime.PROJECT-REF:…@aws-N-REGION.pooler.supabase.com:5432/postgres?sslmode=require&schema=minimarket&connection_limit=5` |

Después, **Save Changes**: Render vuelve a desplegar el API. Su build corre
`prisma migrate deploy` con `DATABASE_URL`, o sea como `minimarket_admin` y en
su esquema, y tiene que responder que no hay migraciones pendientes. Cuando diga
*Live*, se entra al sistema y se hace una venta de prueba.

- **`connection_limit`.** Sin límite, Prisma abre conexiones según los núcleos
  que vea en el servidor. El pooler en modo sesión admite un número fijo por rol
  y base (*Pool Size*, en la configuración de la base del proyecto; en el otro
  proyecto eran 15). 3 y 5 dejan margen incluso durante un despliegue, cuando el
  API viejo y el nuevo conviven unos segundos. Cinco conexiones de ejecución
  sobran: en la prueba de carga, la mediana de una venta fue de 21 ms. Si el API
  llega a registrar `MaxClientsInSessionMode`, se bajan estos valores o se sube
  el *Pool Size*.
- **Nada más cambia:** ni el Static Site, ni `CORS_ORIGIN`, ni una línea de
  código.

---

## Paso 7. Respaldo semanal (obligatorio en el plan Free)

```powershell
npm.cmd run supabase -w apps/api respaldo
```

Deja `C:\respaldos-minimarket\respaldo-FECHA.sql` y comprueba que `pg_dump`
haya terminado bien: un archivo cortado no cuenta como respaldo. Respalda solo
el esquema `minimarket`, con `--data-only --enable-row-security
--rows-per-insert=500 --column-inserts --no-owner --no-privileges` y sin el
registro de migraciones.

- **La copia va fuera de la computadora**, a una unidad en la nube o un disco
  externo. Una copia que vive en la misma máquina se pierde junto con ella. Trae
  datos de clientes, así que no va a ningún lugar público.
- **`--column-inserts`** escribe el nombre de cada columna. Así el respaldo
  carga aunque una migración posterior haya agregado columnas.
- **La versión de `pg_dump` cuenta**: la del servidor (17) o más nueva. Si no,
  el comando se niega y dice qué instalar.

**Restaurarlo** se ensayó, y llegaron 35 tablas idénticas:

- **En un proyecto nuevo o vacío:** pasos 1 a 3, y después, con el `psql` 17,
  que pide la contraseña sin mostrarla:

  ```powershell
  & "C:\Program Files\PostgreSQL\17\bin\psql.exe" -X -q -v ON_ERROR_STOP=1 --single-transaction -o NUL -d "host=aws-N-REGION.pooler.supabase.com port=5432 dbname=postgres user=minimarket_admin.PROJECT-REF sslmode=require" -f C:\respaldos-minimarket\respaldo-FECHA.sql
  ```

  y `npm.cmd run supabase -w apps/api verificar`.
- **En una base local** (esquema `public`): se reescribe con
  `npm.cmd run volcado:esquema -w apps/api -- C:\respaldos-minimarket\respaldo-FECHA.sql public minimarket`
  y se carga el `.public.sql` que produce. Un respaldo hecho con `pg_dump` 17
  puede traer `SET transaction_timeout`, que una base 16 rechaza; lo más simple
  es usar la misma versión en local.

En Pro, Supabase además respalda a diario. Esos respaldos **no guardan las
contraseñas de los roles propios**: después de restaurar uno, se fijan de nuevo
con `claves` y se actualizan en Render con `render`.

---

## Reglas para el proyecto Mini Market

La frontera la ponen los permisos, y un permiso mal dado no produce ningún error
a la vista. Por eso:

1. **Ninguna aplicación se conecta como `postgres`.**
2. **Nunca `GRANT … TO PUBLIC`** sobre tablas de `minimarket`. `PUBLIC` es
   cualquier rol, incluidos los de la API de datos.
3. **Nunca agregar `minimarket` a los *Exposed schemas*** de la API de datos, ni
   darle `USAGE` a `anon`, `authenticated` o `service_role`. Recordar que
   `service_role` se salta RLS.
4. **Después de cualquier cambio de permisos** en el proyecto, se corre
   `npm.cmd run supabase -w apps/api verificar`. Su sección 8 es justamente esa
   frontera.

---

## Autotel SAAS no se toca

El proyecto del otro sistema queda como está. Nada de Minimarket vive ahí, y
nada de esta guía se corre ahí:

- El SQL del paso 1 y el del paso `claves` se niegan a correr en un proyecto
  con tablas en `public`, que es justamente el caso de Autotel. Se probó: no
  crean ni cambian nada.
- El comando también se detiene si el proyecto al que entra tiene tablas en
  `public`.

**Lo que quedó ahí del plan anterior.** El 2026-12-02, cuando el plan era
compartir un solo proyecto (D-078), el paso 1 se corrió en ese proyecto. Dejó
dos roles **sin contraseña**, que no pueden entrar (`minimarket_admin` y
`app_runtime`), un esquema `minimarket` **vacío**, y a `postgres` como miembro
de `minimarket_admin`. No se tocó ninguna tabla ni dato del otro sistema, ni sus
permisos. Para dejarlo exactamente como estaba, en el SQL Editor **de ese
proyecto** (borrar `minimarket_admin` retira también la membresía):

```sql
DROP SCHEMA minimarket;   -- vacío; si tuviera algo, avisa en vez de borrar
REVOKE CONNECT ON DATABASE postgres FROM minimarket_admin, app_runtime;
DROP ROLE app_runtime;
DROP ROLE minimarket_admin;
```

El editor corre las cuatro sentencias juntas: si una encuentra algo inesperado,
no se aplica ninguna. **Pendiente: lo decide el dueño.**

---

## Qué cambia respecto de Aiven

| | Aiven | Supabase |
|---|---|---|
| Esquema de Minimarket | `public` | `minimarket` |
| Rol administrativo | `avnadmin` | `minimarket_admin` |
| Cómo se conecta | directo | pooler, modo sesión (5432) |
| Usuario en la URL | `app_runtime` | `app_runtime.PROJECT-REF` |
| Respaldos | según el plan | Free: **ninguno automático** (paso 7); Pro: diarios |

**Modo sesión, no modo transacción (6543).** En teoría el modo transacción
podría funcionar, porque el contexto de cliente se fija con
`set_config('app.tenant_id', …, TRUE)` y muere con cada transacción. Pero es el
único lugar del sistema donde equivocarse por poco significa que un cliente lea
los datos de otro, y eso no es un bug más: es el riesgo existencial del
producto. El modo sesión se comporta como una conexión directa y no deja nada
que razonar.

**El rol que corre las migraciones queda atado a la base.** La política de paso
del administrador se crea con `TO CURRENT_USER`, así que aquí queda
`TO minimarket_admin`. Si `DATABASE_URL` conectara con otro rol, el panel de
plataforma y el pre-login devolverían **cero filas, sin un solo error**. El
síntoma sería «no existe ese usuario» con la contraseña correcta. La sección 4
del verificador lo comprueba.

---

## Vuelta atrás

Aiven **no se da de baja hasta que Supabase lleve una semana funcionando**.
Volver es poner en Render los dos valores de Aiven guardados en el paso 6 y
*Save Changes*: unos dos minutos. Lo que no vuelve son las ventas hechas en
Supabase entretanto, así que si hay que volver, conviene hacerlo el mismo día.

**Repetir la carga**, por ejemplo tras un ensayo general con datos de verdad,
**solo mientras Render siga apuntando a Aiven**. En el SQL Editor de Mini
Market:

```sql
DROP SCHEMA minimarket CASCADE;   -- borra TODAS las tablas de Minimarket en Supabase
CREATE SCHEMA minimarket AUTHORIZATION minimarket_admin;
```

y después `tablas` y `datos`. Con Render apuntando a Supabase, esto borra la
operación de los clientes: ahí no se hace.

---

## Lo que hubo que corregir en el código, y por qué

Al ensayar la base compartida (D-078) apareció que **`rls_security` escribía
`public` a mano** en sus `GRANT` y en sus `ALTER DEFAULT PRIVILEGES`. Ahora usa
el esquema de la conexión con `current_schema()`. En una base propia ese esquema
*es* `public`, así que allí el resultado es idéntico al de antes. Sin esa
corrección, este proyecto propio tampoco funcionaría, porque las migraciones
corren como `minimarket_admin` en el esquema `minimarket`.

Editar una migración que ya se aplicó tiene una consecuencia, que se midió:

| Comando | ¿Nota que la migración cambió? |
|---|---|
| `prisma migrate deploy` (el build de Render) | **No.** Responde «No pending migrations»: Aiven no se entera. |
| `prisma migrate status` | **No.** |
| `prisma migrate dev` (`npm run db:migrate`) | **Sí**, y exige **borrar la base local**: «All data will be lost». |

Por eso, en la base de desarrollo se actualizó la huella de esa migración en
`_prisma_migrations`: una sola fila. Antes se comprobó en una base desechable
que, con la huella al día, `migrate dev` deja de pedir nada. Si otra base de
desarrollo llega a pedir el borrado, **no hay que aceptarlo**, sino hacer lo
mismo:

```sql
UPDATE _prisma_migrations
   SET checksum = 'b581eb00101891d0a409b572fd1a358cd500d7c1e143c902023918daa58dbdd6'
 WHERE migration_name = '20260801043927_rls_security';
```

**Para que no vuelva a pasar**, `tests/migraciones.test.ts` falla si cualquier
migración escribe `public` fuera de un comentario. Contra la versión anterior de
`rls_security`, habría señalado sus 6 líneas.

---

## Cómo se ensayó

Dos veces, en local, con PostgreSQL 16.

**Con el comando guiado, para el proyecto propio.** Un PostgreSQL desechable
que imita un proyecto nuevo de Supabase: un `postgres` sin superusuario, dueño
de la base; `anon`, `authenticated` y `service_role` con los permisos por
omisión que Supabase les daba en `public` antes del cambio de octubre, que es el
caso más abierto; un esquema `auth`, y `public` vacío. Al lado, una base con
tablas en `public`, en el papel de Autotel. Como origen, la base de desarrollo,
en el papel de Aiven y solo para leer.

| Qué | Resultado |
|---|---|
| Paso 1 y SQL de `claves` en la base «Autotel» | se niegan; no crean ni cambian nada |
| Huellas SCRAM que calcula el comando | idénticas a las que guardó PostgreSQL; las contraseñas entran y una equivocada no |
| `prueba` y `tablas` | los dos roles entran con su nombre exacto; 12 migraciones; repetir `tablas` no hace nada |
| `datos` | **35 tablas y 176,375 filas idénticas**, carga en 5 a 6 s, las 9 secciones del verificador en verde, stock consistente |
| `respaldo`, y su restauración en otra base | 46 MB, ni una línea fuera de `minimarket`; lo restaurado, idéntico |
| Guardas | se niega a cargar dos veces, a la base equivocada, a una URI de Supabase o a la `APP_DATABASE_URL` como origen, al 6543, a la conexión directa y a una carpeta dentro del repositorio; explica las opciones que PowerShell se comió |
| Terminal interactiva, simulada | contraseña generada; pegado equivocado, rechazado; error de tecleo corregido con retroceso; Ctrl+C sale sin hacer nada; contraseña rechazada ofrece reintentar |
| Portapapeles | el texto exacto y las tres marcas que lo sacan del historial y de la nube, verificado sin escribir en el portapapeles de verdad |
| Contraseñas en la salida | **ninguna**, en ninguna corrida |
| `npm.cmd` desde un PowerShell normal | pasa pasos y opciones; `npm` (npm.ps1) está bloqueado por la política de scripts |

**Base compartida (D-078).** Antes, el mismo día, sobre una base que imitaba la
compartida, con el otro sistema en `public` y tablas de los mismos nombres
(`users`, `tenants`). Migrar como `postgres` le daba al rol de ejecución lectura
y escritura sobre todas las tablas del otro sistema, presentes y futuras, y las
leyó. Migrar como `minimarket_admin` fallaba hasta corregir `rls_security`. Con
la corrección, la suite completa del API pasó 189 de 189 contra esa base, y la
purga no tocó las tablas del otro sistema.

**Lo que el ensayo NO cubre:**

- **El pooler de Supabase**: el usuario `rol.PROJECT-REF`, el IPv4 y el `28P01`
  reportado. Eso solo se prueba contra Supabase, y es el paso 2.
- **PostgreSQL 17.** El ensayo corrió en la 16. Las migraciones son SQL
  estándar; lo que cambia es la versión de `pg_dump`.
- **Los permisos reales de un proyecto nuevo.** Se imitaron con los de antes de
  octubre, que son más abiertos; la sección 8 del verificador revisa los de
  verdad.
- **El portapapeles de verdad y Render**, que se comprueban al hacerlo.
