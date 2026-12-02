# Inicio de sesión — La Penal (sprint 3)

Módulo de autenticación del frontend de consultas. Las credenciales se validan **contra la tabla
`usuario` de PostgreSQL** (contraseñas almacenadas como hash **bcrypt**), se guarda una sesión en
cookie `httpOnly` y todas las rutas de consulta quedan protegidas.

> **Nota de diseño:** el prompt original proponía crear una tabla `usuarios` con columnas
> `username / password_hash / rol / activo`. El esquema del proyecto ya tenía una tabla
> **`usuario`** normalizada (`id_rol` → `rol`, `nombre_usuario`, `contrasena_hash`, `estatus`),
> así que se **reutilizó** en lugar de duplicar la autenticación. El mapeo es:
> `username` → `nombre_usuario`, `password_hash` → `contrasena_hash`,
> `rol` → `rol.rol` (JOIN), `activo` → `estatus = 'activo'`.

---

## 1. Puesta en marcha (comandos exactos)

Requisitos: PostgreSQL y MongoDB corriendo, `psql` y `mongosh` en el PATH, Python 3 con
`faker` y `bcrypt`, y Node.js 18+.

```powershell
# 1) Base de datos: esquema, datos, vistas y usuarios de la app
cd sprint3_ysa
.\run.ps1 -Paso postgres        # equivale a: npm run db:postgres

# 2) Dependencias del servidor web
cd app
npm install

# 3) (Opcional) sembrar/refrescar solo los usuarios de la app: es idempotente
node ..\PostgreSQL_relacional\seed_usuarios.js

# 4) Arrancar el servidor
npm start                       # http://localhost:3000
```

Si MongoDB está vacío y quieres las colecciones del proyecto:

```powershell
cd sprint3_ysa
.\run.ps1 -Paso mongo           # requiere mongosh + mongoimport
```

> El servidor **no arranca si MongoDB no responde** (comportamiento previo del proyecto: el
> `app.listen` está encadenado a `mongo.connect()`).

### Configuración opcional (`.env`)

`app/.env.example` es la plantilla. Cópialo a `app/.env` (ese archivo **no** se versiona):

```powershell
Copy-Item app\.env.example app\.env
```

| Variable | Uso | Valor por defecto |
|---|---|---|
| `DATABASE_URL` | URL completa de PostgreSQL; si existe **manda** sobre las `PG*` | — |
| `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` | Conexión por partes | `localhost` / `5432` / `postgres` / vacío / `la_penal` |
| `SESSION_SECRET` | Secreto de firma de la cookie de sesión | `prision-equipo-rojo-dev-secret` |
| `MONGO_URI` | Conexión a MongoDB | `mongodb://localhost:27017` |
| `PORT` | Puerto HTTP | `3000` |

---

## 2. Usuarios de prueba

### Usuarios de la aplicación web (los del login)

| Usuario | Contraseña | Rol en la BD | Permisos relevantes |
|---|---|---|---|
| `admin` | `admin123` | `administrador` | todos |
| `guardia` | `guardia123` | `custodio` | ver reclusos, celdas, visitas, incidentes |
| `consulta` | `consulta123` | `archivista` | ver/registrar/editar reclusos, ver empleados |

Los crea `sprint3_ysa/PostgreSQL_relacional/seed_usuarios.js` (idempotente: `INSERT … ON CONFLICT
(nombre_usuario) DO UPDATE`). Se ejecuta solo al final de `seeder.py` y desde `run.ps1 -Paso postgres`.

### Usuarios sintéticos del seeder

`seeder.py` genera **130** usuarios, uno por rol con nombre de usuario = nombre del rol
(`administrador`, `director`, `medico`, `custodio`, …) y contraseña común `Prueba123!`.
Todos los hashes son bcrypt con sal distinta.

> El **nombre de usuario no distingue mayúsculas**: `ADMIN`, `Admin` y `admin` entran igual.

---

## 3. Flujo de la aplicación

```
GET /                → 302 a /login.html   (sin sesión)
                     → 302 a /index.html   (con sesión)
/login.html          → formulario; POST /api/login
                       ├─ 200 → location.replace('/index.html')
                       └─ 401 → "Usuario o contraseña incorrectos"
/index.html          → guard: fetch('/api/me'); si no es 200, rebota a /login.html
                       muestra "Sesión: <usuario> <rol>" y botón "Cerrar sesión"
Cerrar sesión        → POST /api/logout → vuelve a /login.html
```

Todas las llamadas `fetch` del frontend llevan `credentials: 'include'`; si alguna respuesta es
`401` (sesión caducada), la página regresa al login.

---

## 4. Endpoints de autenticación

| Método | Ruta | Body / Cookie | Respuestas |
|---|---|---|---|
| `POST` | `/api/login` | `{ "username": "...", "password": "..." }` | `200 { ok:true, user:{ id, username, rol } }` + `Set-Cookie`; `400 { error:"Faltan credenciales" }`; `401 { error:"Credenciales inválidas" }`; `429` si supera el límite |
| `GET` | `/api/me` | cookie de sesión | `200 { user:{ id, username, rol } }`; `401 { error:"No autenticado" }` |
| `POST` | `/api/logout` | cookie de sesión | `200 { ok:true }` (destruye la sesión y limpia la cookie) |

- `401` usa **siempre** el mismo mensaje: no revela si el usuario existe, está inactivo o la
  contraseña es incorrecta.
- `POST /api/register` **no** se implementó: el prompt lo marcaba opcional y el alta de usuarios
  ya se cubre con `seed_usuarios.js` (no hay UI de administración de usuarios).

### Rutas protegidas (`requireAuth` → `401 {"error":"No autenticado"}` sin cookie)

```
GET /api/reportes
GET /api/reportes/:id
GET /api/tablas
GET /api/tablas/:n
GET /api/mongo
GET /api/mongo/:c
GET /api/reclusos
GET /api/recluso/:id
```

Públicas: `POST /api/login`, `POST /api/logout`, `GET /api/me` y todo lo estático de `public/`
(`/login.html`, `/index.html`, estilos e imágenes). La protección real de `index.html` es el guard
del cliente **y** que ningún dato se sirve sin sesión.

---

## 5. Notas de seguridad

- **Contraseñas:** solo se guardan hashes **bcrypt** (`$2b$`, 10 rondas) en `usuario.contrasena_hash`.
  `DML.sql` no contiene ninguna contraseña en texto plano.
- **Cookie de sesión:** `httpOnly: true`, `sameSite: 'lax'`, `maxAge` 8 h, firmada con
  `SESSION_SECRET`. No se desactiva ninguna de esas protecciones.
- **Fijación de sesión:** en cada login se llama `req.session.regenerate()` antes de guardar el usuario.
- **Rate limiting:** `/api/login` acepta 20 intentos por IP cada 15 minutos (`express-rate-limit`).
- **Enumeración de usuarios:** si el usuario no existe se compara igual contra un hash señuelo
  (mismo costo de CPU), y el mensaje de error es idéntico en todos los fallos.
- **Logs:** el servidor solo imprime `login OK: <usuario>`; nunca contraseñas, ni en el servidor ni
  en el navegador.
- **`/api/tablas` excluye la tabla `usuario`** para no exponer los hashes a cualquier usuario
  autenticado. Si se necesita para una demo, quitar `AND table_name <> 'usuario'` en
  `app/server.js` (no recomendado).
- El `.env` está en `app/.gitignore`; solo se versiona `.env.example`.

---

## 6. Problemas comunes

| Síntoma | Causa / solución |
|---|---|
| `No se pudo conectar a MongoDB` y el proceso termina | MongoDB apagado. Levántalo (`mongod`) o revisa `MONGO_URI`. |
| `psql no se encontró` en `run.ps1` | Agrega `C:\Program Files\PostgreSQL\<v>\bin` al PATH de la sesión. |
| Todos los logins dan 401 | No corriste `seed_usuarios.js` o `DML.sql` no está cargado. Verifica: `SELECT count(*) FROM usuario;` |
| `429 Too many requests` | Espera 15 minutos o reinicia el servidor (el contador vive en memoria). |
| El login funciona pero `/index.html` rebota | Cookie bloqueada: abre `http://localhost:3000` (no `127.0.0.1` mezclado) y no uses modo incógnito con terceros bloqueados. |
