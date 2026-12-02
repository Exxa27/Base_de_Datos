// Gestión (alta / cambios / bajas) de reclusos, traslados, visitas y empleados.
// Cada ruta exige los permisos del rol del usuario tal como están en la BD
// (usuario -> rol -> rol_permiso -> permiso). Se consultan en cada petición,
// así que un cambio de permisos en la BD aplica de inmediato.
'use strict';

// Capacidad por tipo de celda: la misma regla que usa la vista v_ocupacion_celdas
const CAPACIDAD_SQL = `CASE c.tipo_celda WHEN 'individual' THEN 1 WHEN 'aislamiento' THEN 1 WHEN 'enfermeria' THEN 2 WHEN 'compartida' THEN 4 END`;
const OCUPANTES_SQL = `(SELECT count(*) FROM recluso r WHERE r.id_celda = c.id_celda AND r.estatus IN ('activo','hospitalizado'))`;

module.exports = function montarGestion(app, { pool, sql, mdb }) {
  // -------------------------------------------------------------------
  // Permisos
  // -------------------------------------------------------------------
  const permisosDe = async (idUsuario) => (await sql(
    `SELECT p.permiso FROM usuario u
       JOIN rol_permiso rp ON rp.id_rol = u.id_rol
       JOIN permiso p ON p.id_permiso = rp.id_permiso
      WHERE u.id_usuario = $1 AND u.estatus = 'activo'`, [idUsuario])).map((r) => r.permiso);

  // modo 'todos': se requieren todos los permisos; 'alguno': basta con uno
  const exigir = (modo, lista) => async (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'No autenticado' });
    try {
      const tiene = await permisosDe(req.session.user.id);
      const ok = modo === 'todos' ? lista.every((p) => tiene.includes(p)) : lista.some((p) => tiene.includes(p));
      if (!ok) {
        const falta = modo === 'todos' ? lista.filter((p) => !tiene.includes(p)).join(', ') : lista.join(' o ');
        return res.status(403).json({ error: `Tu rol (${req.session.user.rol}) no tiene el permiso: ${falta}` });
      }
      next();
    } catch (e) { next(e); }
  };
  const permiso = (...lista) => exigir('todos', lista);
  const algunPermiso = (...lista) => exigir('alguno', lista);

  // /api/me ampliado con los permisos para que el frontend muestre solo lo permitido
  app.get('/api/permisos', async (req, res) => {
    if (!req.session.user) return res.status(401).json({ error: 'No autenticado' });
    try { res.json({ user: req.session.user, permisos: await permisosDe(req.session.user.id) }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  // -------------------------------------------------------------------
  // Utilidades
  // -------------------------------------------------------------------
  class ErrorUsuario extends Error {
    constructor(status, msg) { super(msg); this.status = status; }
  }
  const falla = (status, msg) => { throw new ErrorUsuario(status, msg); };

  // Traduce errores de PostgreSQL / Mongo a mensajes entendibles (400/409)
  const PG_MSG = {
    '23514': 'Algún dato no cumple las reglas de la base de datos (revisa fechas, estatus y montos).',
    '23503': 'El registro hace referencia a otro que no existe, o tiene registros dependientes.',
    '23505': 'Ya existe un registro con esos datos.',
    '22007': 'Formato de fecha u hora inválido.',
    '22008': 'Fecha u hora fuera de rango.',
    '22P02': 'Algún valor tiene un formato inválido.',
    '23502': 'Falta un dato obligatorio.',
    '22001': 'Algún texto es demasiado largo.',
  };
  const ruta = (f) => (req, res) => f(req, res).catch((e) => {
    if (e instanceof ErrorUsuario) return res.status(e.status).json({ error: e.message });
    if (e.code && PG_MSG[e.code]) return res.status(e.code === '23503' ? 409 : 400).json({ error: PG_MSG[e.code], detalle: e.detail || e.message });
    if (e.code === 121) return res.status(400).json({ error: 'El documento no cumple el validador de MongoDB.', detalle: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  });

  const texto = (v, campo, max = 255, opcional = false) => {
    const s = typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
    if (!s) { if (opcional) return null; falla(400, `Falta el campo: ${campo}`); }
    if (s.length > max) falla(400, `${campo}: máximo ${max} caracteres`);
    return s;
  };
  const entero = (v, campo, opcional = false) => {
    if (v === '' || v == null) { if (opcional) return null; falla(400, `Falta el campo: ${campo}`); }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) falla(400, `${campo} inválido`);
    return n;
  };
  const fecha = (v, campo, opcional = false) => {
    if (!v) { if (opcional) return null; falla(400, `Falta el campo: ${campo}`); }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) falla(400, `${campo}: fecha inválida`);
    return v;
  };
  const hora = (v, campo, opcional = false) => {
    if (!v) { if (opcional) return null; falla(400, `Falta el campo: ${campo}`); }
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(v)) falla(400, `${campo}: hora inválida`);
    return v;
  };
  const enLista = (v, campo, lista) => {
    if (!lista.includes(v)) falla(400, `${campo} debe ser: ${lista.join(', ')}`);
    return v;
  };
  const aFechaMongo = (s) => new Date(`${s}T00:00:00Z`);   // mismo formato que los seeds (medianoche UTC)
  const hoy = () => new Date().toISOString().slice(0, 10);

  // Siguiente id numérico de una colección (los seeds usan ids enteros, no ObjectId)
  const siguienteId = async (col, campo) => {
    const [d] = await mdb().collection(col).find({}, { projection: { [campo]: 1 } }).sort({ [campo]: -1 }).limit(1).toArray();
    return (d ? d[campo] : 0) + 1;
  };

  // Transacción de PostgreSQL; `antesDeCommit` permite escribir en Mongo y
  // deshacer PostgreSQL si Mongo falla (no hay transacción entre motores).
  const transaccion = async (fn) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { c.release(); }
  };

  // Verifica que la celda exista y tenga lugar (activos + hospitalizados < capacidad)
  const verificarCelda = async (c, idCelda, idReclusoExcluir = 0) => {
    const { rows: [cel] } = await c.query(
      `SELECT c.id_celda, ${CAPACIDAD_SQL} AS capacidad,
              (SELECT count(*) FROM recluso r WHERE r.id_celda = c.id_celda AND r.estatus IN ('activo','hospitalizado') AND r.id_recluso <> $2)::int AS ocupantes
         FROM celda c WHERE c.id_celda = $1 FOR UPDATE`, [idCelda, idReclusoExcluir]);
    if (!cel) falla(400, 'La celda no existe');
    if (cel.ocupantes >= cel.capacidad) falla(409, `La celda está llena (${cel.ocupantes}/${cel.capacidad})`);
  };

  // -------------------------------------------------------------------
  // Catálogos para los formularios
  // -------------------------------------------------------------------
  app.get('/api/gestion/catalogos', algunPermiso(
    'registrar_reclusos', 'editar_reclusos', 'asignar_celdas', 'registrar_visitas', 'ver_empleados', 'administrar_empleados',
  ), ruta(async (_q, res) => {
    const [celdas, puestos, turnos, secciones, salas, parentescos, delitos] = await Promise.all([
      sql(`SELECT c.id_celda, s.seccion, p.pabellon, c.numero_celda, c.tipo_celda,
                  ${CAPACIDAD_SQL} AS capacidad, ${OCUPANTES_SQL}::int AS ocupantes
             FROM celda c JOIN pabellon p ON p.id_pabellon = c.id_pabellon JOIN seccion s ON s.id_seccion = p.id_seccion
            ORDER BY s.seccion, p.pabellon, c.numero_celda`),
      sql('SELECT id_puesto, puesto FROM puesto ORDER BY puesto'),
      sql(`SELECT id_turno, turno, dias, to_char(hora_inicio,'HH24:MI') AS hora_inicio, to_char(hora_salida,'HH24:MI') AS hora_salida FROM turno ORDER BY id_turno`),
      sql('SELECT id_seccion, seccion FROM seccion ORDER BY seccion'),
      sql('SELECT id_sala, nombre FROM sala ORDER BY nombre'),
      sql('SELECT id_parentesco, parentesco FROM parentesco ORDER BY parentesco'),
      mdb().collection('delitos').find({}, { projection: { _id: 0 } }).sort({ delito: 1 }).toArray(),
    ]);
    res.json({ celdas, puestos, turnos, secciones, salas, parentescos, delitos });
  }));

  // -------------------------------------------------------------------
  // RECLUSOS
  // -------------------------------------------------------------------
  const ESTATUS_RECLUSO = ['activo', 'liberado', 'trasladado', 'hospitalizado'];
  const ESTADOS_SENTENCIA = ['vigente', 'cumplida', 'suspendida', 'apelada'];

  const leerRecluso = (b) => ({
    nombre: texto(b.nombre, 'Nombre', 120),
    sexo: enLista(b.sexo, 'Sexo', ['M', 'F', 'O']),
    fecha_nacimiento: fecha(b.fecha_nacimiento, 'Fecha de nacimiento'),
    fecha_ingreso: fecha(b.fecha_ingreso, 'Fecha de ingreso'),
    estatus: enLista(b.estatus || 'activo', 'Estatus', ESTATUS_RECLUSO),
  });

  // Documento de sentencia validado contra el catálogo de delitos (Mongo)
  const armarSentencia = async (b, idRecluso) => {
    const idDelito = entero(b.id_delito, 'Delito');
    const delito = await mdb().collection('delitos').findOne({ id_delito: idDelito }, { projection: { _id: 0 } });
    if (!delito) falla(400, 'El delito no existe en el catálogo');
    const inicio = fecha(b.inicio_condena, 'Inicio de condena');
    const termino = fecha(b.termino_condena, 'Término de condena');
    if (termino < inicio) falla(400, 'El término de la condena no puede ser anterior al inicio');
    return {
      id_sentencia: await siguienteId('sentencias', 'id_sentencia'),
      id_recluso: idRecluso,
      sentencia: texto(b.sentencia, 'Sentencia', 150),
      inicio_condena: aFechaMongo(inicio),
      termino_condena: aFechaMongo(termino),
      estado: enLista(b.estado || 'vigente', 'Estado de la sentencia', ESTADOS_SENTENCIA),
      delito,
    };
  };
  const armarContacto = async (b, idRecluso) => ({
    id_contacto: await siguienteId('contactos_emergencia', 'id_contacto'),
    id_recluso: idRecluso,
    nombre: texto(b.nombre, 'Nombre del contacto', 120),
    telefono: texto(b.telefono, 'Teléfono del contacto', 20),
    parentesco: texto(b.parentesco, 'Parentesco del contacto', 40),
  });
  // ¿El usuario llenó alguno de estos campos? (los selects con valor por defecto no cuentan)
  const hayDatos = (o, claves) => !!o && claves.some((k) => o[k] != null && String(o[k]).trim() !== '');

  // Ficha editable: datos crudos + listas con sus ids
  app.get('/api/gestion/reclusos/:id', permiso('ver_reclusos'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    const [recluso] = await sql(
      `SELECT r.*, s.seccion, p.pabellon, c.numero_celda, c.tipo_celda
         FROM recluso r JOIN celda c ON c.id_celda = r.id_celda JOIN pabellon p ON p.id_pabellon = c.id_pabellon
         JOIN seccion s ON s.id_seccion = p.id_seccion WHERE r.id_recluso = $1`, [id]);
    if (!recluso) falla(404, 'Recluso no encontrado');
    const sinId = { projection: { _id: 0 } }, m = mdb();
    const [visitas, sentencias, contactos, traslados] = await Promise.all([
      sql(`SELECT v.id_visita, v.fecha, to_char(v.hora_ingreso,'HH24:MI') AS hora_ingreso, to_char(v.hora_salida,'HH24:MI') AS hora_salida,
                  v.id_visitante, vi.nombre AS visitante, v.id_parentesco, pa.parentesco, v.razon_visita
             FROM visita v JOIN visitante vi ON vi.id_visitante = v.id_visitante JOIN parentesco pa ON pa.id_parentesco = v.id_parentesco
            WHERE v.id_recluso = $1 ORDER BY v.fecha DESC, v.hora_ingreso DESC LIMIT 100`, [id]),
      m.collection('sentencias').find({ id_recluso: id }, sinId).sort({ inicio_condena: -1 }).toArray(),
      m.collection('contactos_emergencia').find({ id_recluso: id }, sinId).toArray(),
      m.collection('traslados').find({ id_recluso: id }, sinId).sort({ fecha_traslado: -1 }).toArray(),
    ]);
    // Etiquetas legibles para las celdas de los traslados
    const idsCeldas = [...new Set(traslados.flatMap((t) => [t.id_celda_origen, t.id_celda_nueva]))];
    const etiquetas = Object.fromEntries((idsCeldas.length ? await sql(
      `SELECT c.id_celda, s.seccion || ' · ' || p.pabellon || ' · celda ' || c.numero_celda AS etiqueta
         FROM celda c JOIN pabellon p ON p.id_pabellon = c.id_pabellon JOIN seccion s ON s.id_seccion = p.id_seccion
        WHERE c.id_celda = ANY($1)`, [idsCeldas]) : []).map((c) => [c.id_celda, c.etiqueta]));
    res.json({
      recluso, visitas, contactos,
      sentencias: sentencias.map((s) => ({ ...s, delito: s.delito.delito, id_delito: s.delito.id_delito, fianza: s.fianza ? s.fianza.monto : null })),
      traslados: traslados.map((t) => ({ ...t, origen: etiquetas[t.id_celda_origen] || `celda ${t.id_celda_origen}`, destino: etiquetas[t.id_celda_nueva] || `celda ${t.id_celda_nueva}` })),
    });
  }));

  // Alta de recluso: PostgreSQL (recluso) + MongoDB (antecedentes, sentencia y contacto opcionales)
  app.post('/api/gestion/reclusos', permiso('registrar_reclusos'), ruta(async (req, res) => {
    const b = req.body || {};
    const datos = leerRecluso(b);
    const idCelda = entero(b.id_celda, 'Celda');
    if (datos.fecha_ingreso < datos.fecha_nacimiento) falla(400, 'La fecha de ingreso no puede ser anterior al nacimiento');

    const docsMongo = [];   // [colección, filtro] de lo insertado, para deshacer si algo falla
    try {
      const id = await transaccion(async (c) => {
        await verificarCelda(c, idCelda);
        const { rows: [r] } = await c.query(
          `INSERT INTO recluso (id_celda, nombre, sexo, fecha_nacimiento, fecha_ingreso, estatus)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id_recluso`,
          [idCelda, datos.nombre, datos.sexo, datos.fecha_nacimiento, datos.fecha_ingreso, datos.estatus]);
        const idR = r.id_recluso;

        // Se arman (y validan) todos los documentos antes de escribir en Mongo
        const antecedente = {
          id_antecedente: await siguienteId('antecedentes', 'id_antecedente'), id_recluso: idR,
          reincidente: false, total_cargos_previos: 0, cargos_previos: [],
          observaciones: 'Sin antecedentes registrados al ingreso.', fecha_actualizacion: new Date(),
        };
        const sentencia = hayDatos(b.sentencia, ['sentencia', 'id_delito', 'inicio_condena', 'termino_condena'])
          ? await armarSentencia(b.sentencia, idR) : null;
        const contacto = hayDatos(b.contacto, ['nombre', 'telefono', 'parentesco']) ? await armarContacto(b.contacto, idR) : null;

        await mdb().collection('antecedentes').insertOne(antecedente);
        docsMongo.push(['antecedentes', { id_antecedente: antecedente.id_antecedente }]);
        if (sentencia) {
          await mdb().collection('sentencias').insertOne(sentencia);
          docsMongo.push(['sentencias', { id_sentencia: sentencia.id_sentencia }]);
        }
        if (contacto) {
          await mdb().collection('contactos_emergencia').insertOne(contacto);
          docsMongo.push(['contactos_emergencia', { id_contacto: contacto.id_contacto }]);
        }
        return idR;
      });
      console.log(`recluso #${id} registrado por ${req.session.user.username}`);
      res.status(201).json({ ok: true, id_recluso: id });
    } catch (e) {
      // PostgreSQL ya hizo ROLLBACK; se quitan los documentos de Mongo que alcanzaron a entrar
      await Promise.all(docsMongo.map(([col, f]) => mdb().collection(col).deleteOne(f).catch(() => {})));
      throw e;
    }
  }));

  app.put('/api/gestion/reclusos/:id', permiso('editar_reclusos'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    const d = leerRecluso(req.body || {});
    if (d.fecha_ingreso < d.fecha_nacimiento) falla(400, 'La fecha de ingreso no puede ser anterior al nacimiento');
    const r = await sql(
      `UPDATE recluso SET nombre=$1, sexo=$2, fecha_nacimiento=$3, fecha_ingreso=$4, estatus=$5
        WHERE id_recluso=$6 RETURNING id_recluso`,
      [d.nombre, d.sexo, d.fecha_nacimiento, d.fecha_ingreso, d.estatus, id]);
    if (!r.length) falla(404, 'Recluso no encontrado');
    res.json({ ok: true });
  }));

  // Baja definitiva: borra todo lo del recluso en ambos motores
  app.delete('/api/gestion/reclusos/:id', permiso('registrar_reclusos', 'editar_reclusos'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    await transaccion(async (c) => {
      const { rows: [r] } = await c.query('SELECT id_recluso FROM recluso WHERE id_recluso=$1 FOR UPDATE', [id]);
      if (!r) falla(404, 'Recluso no encontrado');
      const { rows: visitas } = await c.query('SELECT id_visita FROM visita WHERE id_recluso=$1', [id]);
      await c.query('DELETE FROM receta WHERE id_consulta IN (SELECT id_consulta FROM consulta_medica WHERE id_recluso=$1)', [id]);
      await c.query('DELETE FROM examen WHERE id_consulta IN (SELECT id_consulta FROM consulta_medica WHERE id_recluso=$1)', [id]);
      await c.query('DELETE FROM consulta_medica WHERE id_recluso=$1', [id]);
      await c.query('DELETE FROM expediente WHERE id_recluso=$1', [id]);
      await c.query('DELETE FROM visita WHERE id_recluso=$1', [id]);
      await c.query('UPDATE asignacion_trabajo SET id_recluso=NULL WHERE id_recluso=$1', [id]);
      await c.query('DELETE FROM recluso WHERE id_recluso=$1', [id]);

      // MongoDB: documentos del recluso + ingresos/decomisos de sus visitas
      const m = mdb(), idsVisita = visitas.map((v) => v.id_visita);
      await borrarIngresosDeVisitas(idsVisita);
      await Promise.all([
        ...['sentencias', 'antecedentes', 'bitacoras', 'traslados', 'contactos_emergencia', 'castigos']
          .map((col) => m.collection(col).deleteMany({ id_recluso: id })),
        m.collection('incidentes').updateMany({ 'castigos.id_recluso': id }, { $pull: { castigos: { id_recluso: id } } }),
      ]);
    });
    console.log(`recluso #${id} eliminado por ${req.session.user.username}`);
    res.json({ ok: true });
  }));

  const borrarIngresosDeVisitas = async (idsVisita) => {
    if (!idsVisita.length) return;
    const m = mdb();
    const ingresos = await m.collection('ingresos').find({ id_visita: { $in: idsVisita } }, { projection: { id_ingreso: 1 } }).toArray();
    await m.collection('decomisos').deleteMany({ id_ingreso: { $in: ingresos.map((i) => i.id_ingreso) } });
    await m.collection('ingresos').deleteMany({ id_visita: { $in: idsVisita } });
  };

  const existeRecluso = async (id) => {
    if (!(await sql('SELECT 1 FROM recluso WHERE id_recluso=$1', [id])).length) falla(404, 'Recluso no encontrado');
  };

  // Sentencias y contactos de emergencia (MongoDB)
  app.post('/api/gestion/reclusos/:id/sentencias', permiso('editar_reclusos'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    await existeRecluso(id);
    const doc = await armarSentencia(req.body || {}, id);
    await mdb().collection('sentencias').insertOne(doc);
    res.status(201).json({ ok: true, id_sentencia: doc.id_sentencia });
  }));
  app.delete('/api/gestion/sentencias/:id', permiso('editar_reclusos'), ruta(async (req, res) => {
    const r = await mdb().collection('sentencias').deleteOne({ id_sentencia: entero(req.params.id, 'id') });
    if (!r.deletedCount) falla(404, 'Sentencia no encontrada');
    res.json({ ok: true });
  }));
  app.post('/api/gestion/reclusos/:id/contactos', permiso('editar_reclusos'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    await existeRecluso(id);
    const doc = await armarContacto(req.body || {}, id);
    await mdb().collection('contactos_emergencia').insertOne(doc);
    res.status(201).json({ ok: true, id_contacto: doc.id_contacto });
  }));
  app.delete('/api/gestion/contactos/:id', permiso('editar_reclusos'), ruta(async (req, res) => {
    const r = await mdb().collection('contactos_emergencia').deleteOne({ id_contacto: entero(req.params.id, 'id') });
    if (!r.deletedCount) falla(404, 'Contacto no encontrado');
    res.json({ ok: true });
  }));

  // -------------------------------------------------------------------
  // TRASLADOS: registro en MongoDB + cambio de celda en PostgreSQL
  // -------------------------------------------------------------------
  app.post('/api/gestion/reclusos/:id/traslados', permiso('asignar_celdas'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    const b = req.body || {};
    const nueva = entero(b.id_celda_nueva, 'Celda destino');
    const razon = texto(b.razon_traslado, 'Razón del traslado', 255);
    const f = fecha(b.fecha_traslado || hoy(), 'Fecha del traslado');
    let idTraslado = null;
    try {
      await transaccion(async (c) => {
        const { rows: [r] } = await c.query('SELECT id_celda FROM recluso WHERE id_recluso=$1 FOR UPDATE', [id]);
        if (!r) falla(404, 'Recluso no encontrado');
        if (r.id_celda === nueva) falla(400, 'El recluso ya está en esa celda');
        await verificarCelda(c, nueva, id);
        await c.query('UPDATE recluso SET id_celda=$1 WHERE id_recluso=$2', [nueva, id]);
        idTraslado = await siguienteId('traslados', 'id_traslado');
        await mdb().collection('traslados').insertOne({
          id_traslado: idTraslado, id_recluso: id, razon_traslado: razon,
          id_celda_origen: r.id_celda, id_celda_nueva: nueva, fecha_traslado: aFechaMongo(f),
        });
      });
    } catch (e) {
      if (idTraslado) await mdb().collection('traslados').deleteOne({ id_traslado: idTraslado }).catch(() => {});
      throw e;
    }
    console.log(`traslado #${idTraslado} (recluso #${id}) por ${req.session.user.username}`);
    res.status(201).json({ ok: true, id_traslado: idTraslado });
  }));

  // Borra solo el registro histórico; no regresa al recluso a la celda anterior
  app.delete('/api/gestion/traslados/:id', permiso('asignar_celdas'), ruta(async (req, res) => {
    const r = await mdb().collection('traslados').deleteOne({ id_traslado: entero(req.params.id, 'id') });
    if (!r.deletedCount) falla(404, 'Traslado no encontrado');
    res.json({ ok: true });
  }));

  // -------------------------------------------------------------------
  // VISITAS (PostgreSQL)
  // -------------------------------------------------------------------
  app.get('/api/gestion/visitantes', algunPermiso('registrar_visitas', 'ver_visitas'), ruta(async (req, res) => {
    const q = String(req.query.q || '').trim();
    res.json(await sql(
      `SELECT vi.id_visitante, vi.nombre, d.ciudad, d.estado FROM visitante vi JOIN domicilio d ON d.id_domicilio = vi.id_domicilio
        WHERE vi.nombre ILIKE $1 ORDER BY vi.nombre LIMIT 30`, [`%${q}%`]));
  }));

  const leerVisita = (b) => {
    const v = {
      id_parentesco: entero(b.id_parentesco, 'Parentesco'),
      razon_visita: texto(b.razon_visita, 'Razón de la visita', 150),
      fecha: fecha(b.fecha, 'Fecha'),
      hora_ingreso: hora(b.hora_ingreso, 'Hora de ingreso'),
      hora_salida: hora(b.hora_salida, 'Hora de salida', true),
    };
    if (v.hora_salida && v.hora_salida <= v.hora_ingreso) falla(400, 'La hora de salida debe ser posterior a la de ingreso');
    return v;
  };

  app.post('/api/gestion/reclusos/:id/visitas', permiso('registrar_visitas'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    const b = req.body || {};
    const v = leerVisita(b);
    const idVisita = await transaccion(async (c) => {
      const { rows: [r] } = await c.query('SELECT 1 FROM recluso WHERE id_recluso=$1', [id]);
      if (!r) falla(404, 'Recluso no encontrado');
      let idVisitante = entero(b.id_visitante, 'Visitante', true);
      if (!idVisitante) {
        // Visitante nuevo con su domicilio
        const n = b.visitante || {};
        const { rows: [dom] } = await c.query(
          'INSERT INTO domicilio (direccion, ciudad, estado) VALUES ($1,$2,$3) RETURNING id_domicilio',
          [texto(n.direccion, 'Dirección del visitante', 150), texto(n.ciudad, 'Ciudad del visitante', 80), texto(n.estado, 'Estado del visitante', 80)]);
        const { rows: [vi] } = await c.query('INSERT INTO visitante (id_domicilio, nombre) VALUES ($1,$2) RETURNING id_visitante',
          [dom.id_domicilio, texto(n.nombre, 'Nombre del visitante', 120)]);
        idVisitante = vi.id_visitante;
      }
      const { rows: [nv] } = await c.query(
        `INSERT INTO visita (id_recluso, id_visitante, id_parentesco, razon_visita, fecha, hora_ingreso, hora_salida)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id_visita`,
        [id, idVisitante, v.id_parentesco, v.razon_visita, v.fecha, v.hora_ingreso, v.hora_salida]);
      return nv.id_visita;
    });
    res.status(201).json({ ok: true, id_visita: idVisita });
  }));

  app.put('/api/gestion/visitas/:id', permiso('registrar_visitas'), ruta(async (req, res) => {
    const v = leerVisita(req.body || {});
    const r = await sql(
      `UPDATE visita SET id_parentesco=$1, razon_visita=$2, fecha=$3, hora_ingreso=$4, hora_salida=$5
        WHERE id_visita=$6 RETURNING id_visita`,
      [v.id_parentesco, v.razon_visita, v.fecha, v.hora_ingreso, v.hora_salida, entero(req.params.id, 'id')]);
    if (!r.length) falla(404, 'Visita no encontrada');
    res.json({ ok: true });
  }));

  app.delete('/api/gestion/visitas/:id', permiso('registrar_visitas'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    const r = await sql('DELETE FROM visita WHERE id_visita=$1 RETURNING id_visita', [id]);
    if (!r.length) falla(404, 'Visita no encontrada');
    await borrarIngresosDeVisitas([id]);   // ingresos y decomisos de esa visita (MongoDB)
    res.json({ ok: true });
  }));

  // -------------------------------------------------------------------
  // EMPLEADOS (empleado + su asignación de trabajo)
  // -------------------------------------------------------------------
  const ESTADOS_EMPLEADO = ['activo', 'vacaciones', 'licencia', 'baja'];
  const EMPLEADO_SQL = `
    SELECT e.id_empleado, e.nombre, e.fecha_ingreso, e.sueldo, e.estado,
           a.id_puesto, pu.puesto, a.id_turno, t.turno, a.id_seccion, a.id_sala,
           COALESCE(sa.nombre, se.seccion) AS lugar_de_trabajo, a.inicio_trabajo,
           u.nombre_usuario AS usuario_sistema
      FROM empleado e
      LEFT JOIN LATERAL (SELECT * FROM asignacion_trabajo x WHERE x.id_empleado = e.id_empleado
                          ORDER BY x.inicio_trabajo DESC, x.id_asignacion DESC LIMIT 1) a ON true
      LEFT JOIN puesto pu ON pu.id_puesto = a.id_puesto
      LEFT JOIN turno t ON t.id_turno = a.id_turno
      LEFT JOIN seccion se ON se.id_seccion = a.id_seccion
      LEFT JOIN sala sa ON sa.id_sala = a.id_sala
      LEFT JOIN usuario u ON u.id_usuario = e.id_usuario`;

  app.get('/api/gestion/empleados', algunPermiso('ver_empleados', 'administrar_empleados'), ruta(async (req, res) => {
    const q = String(req.query.q || '').trim();
    res.json(await sql(`${EMPLEADO_SQL} WHERE e.nombre ILIKE $1 OR e.id_empleado::text = $2 OR pu.puesto ILIKE $1
                         ORDER BY e.nombre LIMIT 200`, [`%${q}%`, q]));
  }));

  const leerEmpleado = (b) => {
    const sueldo = Number(b.sueldo);
    if (!Number.isFinite(sueldo) || sueldo <= 0) falla(400, 'El sueldo debe ser mayor a 0');
    const a = b.asignacion || {};
    const asig = {
      id_puesto: entero(a.id_puesto, 'Puesto'),
      id_turno: entero(a.id_turno, 'Turno'),
      id_seccion: entero(a.id_seccion, 'Sección', true),
      id_sala: entero(a.id_sala, 'Sala', true),
      inicio_trabajo: fecha(a.inicio_trabajo || b.fecha_ingreso, 'Inicio de trabajo'),
    };
    if (!asig.id_seccion && !asig.id_sala) falla(400, 'Indica el lugar de trabajo: una sección o una sala');
    return {
      nombre: texto(b.nombre, 'Nombre', 120),
      fecha_ingreso: fecha(b.fecha_ingreso, 'Fecha de ingreso'),
      sueldo: sueldo.toFixed(2),
      estado: enLista(b.estado || 'activo', 'Estado', ESTADOS_EMPLEADO),
      asig,
    };
  };
  const registroAsig = async (c, idPuesto, verbo) => {
    const { rows: [p] } = await c.query('SELECT puesto FROM puesto WHERE id_puesto=$1', [idPuesto]);
    return `${verbo} de asignación del ${new Date().toLocaleDateString('es-MX')} (${p ? p.puesto : 'puesto ' + idPuesto})`.slice(0, 120);
  };

  app.post('/api/gestion/empleados', permiso('administrar_empleados'), ruta(async (req, res) => {
    const d = leerEmpleado(req.body || {});
    const id = await transaccion(async (c) => {
      const { rows: [e] } = await c.query(
        'INSERT INTO empleado (nombre, fecha_ingreso, sueldo, estado) VALUES ($1,$2,$3,$4) RETURNING id_empleado',
        [d.nombre, d.fecha_ingreso, d.sueldo, d.estado]);
      await c.query(
        `INSERT INTO asignacion_trabajo (id_empleado, id_puesto, id_turno, id_seccion, id_sala, registro, inicio_trabajo)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [e.id_empleado, d.asig.id_puesto, d.asig.id_turno, d.asig.id_seccion, d.asig.id_sala, await registroAsig(c, d.asig.id_puesto, 'Alta'), d.asig.inicio_trabajo]);
      return e.id_empleado;
    });
    console.log(`empleado #${id} registrado por ${req.session.user.username}`);
    res.status(201).json({ ok: true, id_empleado: id });
  }));

  app.put('/api/gestion/empleados/:id', permiso('administrar_empleados'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    const d = leerEmpleado(req.body || {});
    await transaccion(async (c) => {
      const { rows } = await c.query('UPDATE empleado SET nombre=$1, fecha_ingreso=$2, sueldo=$3, estado=$4 WHERE id_empleado=$5 RETURNING id_empleado',
        [d.nombre, d.fecha_ingreso, d.sueldo, d.estado, id]);
      if (!rows.length) falla(404, 'Empleado no encontrado');
      // Cada empleado tiene una asignación vigente: se actualiza (o se crea si no tenía)
      const { rows: [a] } = await c.query(
        'SELECT id_asignacion FROM asignacion_trabajo WHERE id_empleado=$1 ORDER BY inicio_trabajo DESC, id_asignacion DESC LIMIT 1', [id]);
      const registro = await registroAsig(c, d.asig.id_puesto, a ? 'Cambio' : 'Alta');
      if (a) {
        await c.query(
          `UPDATE asignacion_trabajo SET id_puesto=$1, id_turno=$2, id_seccion=$3, id_sala=$4, inicio_trabajo=$5, registro=$6 WHERE id_asignacion=$7`,
          [d.asig.id_puesto, d.asig.id_turno, d.asig.id_seccion, d.asig.id_sala, d.asig.inicio_trabajo, registro, a.id_asignacion]);
      } else {
        await c.query(
          `INSERT INTO asignacion_trabajo (id_empleado, id_puesto, id_turno, id_seccion, id_sala, registro, inicio_trabajo) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [id, d.asig.id_puesto, d.asig.id_turno, d.asig.id_seccion, d.asig.id_sala, registro, d.asig.inicio_trabajo]);
      }
    });
    res.json({ ok: true });
  }));

  app.delete('/api/gestion/empleados/:id', permiso('administrar_empleados'), ruta(async (req, res) => {
    const id = entero(req.params.id, 'id');
    await transaccion(async (c) => {
      const { rows: [e] } = await c.query('SELECT id_empleado FROM empleado WHERE id_empleado=$1 FOR UPDATE', [id]);
      if (!e) falla(404, 'Empleado no encontrado');
      const { rows: [n] } = await c.query('SELECT count(*)::int AS n FROM consulta_medica WHERE id_empleado=$1', [id]);
      if (n.n > 0) falla(409, `No se puede eliminar: atendió ${n.n} consulta(s) médica(s) que forman parte del historial clínico. Cambia su estado a "baja" en su lugar.`);
      await c.query('DELETE FROM asignacion_trabajo WHERE id_empleado=$1', [id]);
      await c.query('DELETE FROM empleado WHERE id_empleado=$1', [id]);
    });
    console.log(`empleado #${id} eliminado por ${req.session.user.username}`);
    res.json({ ok: true });
  }));

  // Errores no controlados (p. ej. al consultar permisos): siempre JSON
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: err.message || 'Error interno' });
  });
};
