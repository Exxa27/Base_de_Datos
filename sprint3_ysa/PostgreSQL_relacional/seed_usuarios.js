#!/usr/bin/env node
/**
 * seed_usuarios.js  |  Usuarios de prueba de la aplicación web (La Penal)
 *
 * Crea/actualiza, de forma idempotente, los tres usuarios con los que se
 * demuestra el inicio de sesión sobre la tabla `usuario` (contraseñas bcrypt):
 *
 *   admin    / admin123    -> rol administrador
 *   guardia  / guardia123  -> rol custodio
 *   consulta / consulta123 -> rol archivista
 *
 * Se ejecuta solo (al final de seeder.py) o a mano:  node seed_usuarios.js
 * Usa la misma configuración de conexión que app/server.js (DATABASE_URL o PG*).
 * Requiere haber hecho `npm install` dentro de sprint3_ysa/app/.
 */
'use strict';

const path = require('path');
const { createRequire } = require('module');

const RAIZ_APP = path.join(__dirname, '..', 'app');
const RONDAS_BCRYPT = 10;

// Las dependencias viven en app/node_modules; se resuelven desde ahí.
// La configuración de conexión se mantiene en sincronía con app/server.js.
let Pool, bcrypt;
try {
  const requerirApp = createRequire(path.join(RAIZ_APP, 'package.json'));
  ({ Pool } = requerirApp('pg'));
  bcrypt = requerirApp('bcrypt');
  try {
    requerirApp('dotenv').config({ path: path.join(RAIZ_APP, '.env') });
  } catch (_) { /* dotenv es opcional para este script */ }
} catch (e) {
  console.error('No se pudieron cargar pg/bcrypt. Ejecuta primero:  cd app && npm install');
  console.error(`Detalle: ${e.message}`);
  process.exit(1);
}

const pool = new Pool(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {
  host: process.env.PGHOST || 'localhost',
  port: +(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || undefined,
  database: process.env.PGDATABASE || 'la_penal',
});

// Usuario -> rol existente en la tabla `rol` (ver DML.sql)
const USUARIOS = [
  { username: 'admin', contrasena: 'admin123', rol: 'administrador' },
  { username: 'guardia', contrasena: 'guardia123', rol: 'custodio' },
  { username: 'consulta', contrasena: 'consulta123', rol: 'archivista' },
];

async function main() {
  const cliente = await pool.connect();
  const resumen = [];
  try {
    for (const u of USUARIOS) {
      const [rol] = (await cliente.query('SELECT id_rol FROM rol WHERE LOWER(rol) = LOWER($1)', [u.rol])).rows;
      if (!rol) throw new Error(`el rol "${u.rol}" no existe en la tabla rol (¿cargaste DML.sql?)`);

      const hash = await bcrypt.hash(u.contrasena, RONDAS_BCRYPT);
      // Idempotente: si el usuario ya existe se reescribe su hash y se reactiva.
      const { rows: [fila] } = await cliente.query(
        `INSERT INTO usuario (id_rol, nombre_usuario, contrasena_hash, estatus, fecha_registro)
              VALUES ($1, $2, $3, 'activo', NOW())
         ON CONFLICT (nombre_usuario) DO UPDATE
                 SET id_rol = EXCLUDED.id_rol,
                     contrasena_hash = EXCLUDED.contrasena_hash,
                     estatus = 'activo'
           RETURNING id_usuario, nombre_usuario, (xmax = 0) AS nuevo`,
        [rol.id_rol, u.username, hash]);
      resumen.push({ ...fila, rol: u.rol });
    }
  } finally {
    cliente.release();
  }

  const nuevos = resumen.filter((u) => u.nuevo).length;
  console.log('\nUsuarios de prueba de la aplicación:');
  for (const u of resumen) {
    console.log(`  ${u.nombre_usuario.padEnd(10)} id=${String(u.id_usuario).padEnd(4)} rol=${u.rol.padEnd(15)} ${u.nuevo ? 'creado' : 'actualizado'}`);
  }
  console.log(`\n${resumen.length} usuarios listos (${nuevos} nuevos, ${resumen.length - nuevos} actualizados).`);
  console.log('Contraseñas de prueba: ver sprint3_ysa/LOGIN.md (nunca se imprimen aquí).');
}

main()
  .catch((e) => {
    console.error(`\nError sembrando usuarios: ${e.message}`);
    if (/ECONNREFUSED/.test(e.code || '')) console.error('¿Está PostgreSQL levantado y cargado DDL.sql + DML.sql?');
    process.exitCode = 1;
  })
  .finally(() => pool.end());
