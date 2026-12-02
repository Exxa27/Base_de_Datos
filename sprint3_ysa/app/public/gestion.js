// Pestaña "Gestión": altas, cambios y bajas de reclusos, traslados, visitas y empleados.
// La UI solo muestra lo que el rol puede hacer; el servidor vuelve a validar cada permiso.
// Usa $, esc, fmt y api definidos en index.html.
(() => {
  'use strict';
  let P = new Set();          // permisos del usuario
  let CAT = null;             // catálogos (celdas, puestos, turnos, ...)
  let reclusoActual = null;
  const puede = (...ps) => ps.every((p) => P.has(p));
  const alguno = (...ps) => ps.some((p) => P.has(p));

  // ------------------------------------------------------------------
  // Utilidades
  // ------------------------------------------------------------------
  async function enviar(metodo, url, cuerpo) {
    const r = await fetch(url, {
      method: metodo, credentials: 'include',
      headers: cuerpo ? { 'Content-Type': 'application/json' } : {},
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    if (r.status === 401) { location.replace('/login.html'); throw new Error('Sesión expirada'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((d.error || `Error ${r.status}`) + (d.detalle ? ` (${d.detalle})` : ''));
    return d;
  }
  let tToast;
  function aviso(msg, ok = true) {
    const t = $('#toast');
    t.className = `aviso on ${ok ? 'ok' : 'mal'}`;
    t.textContent = msg;
    clearTimeout(tToast);
    tToast = setTimeout(() => t.classList.remove('on'), ok ? 3500 : 7000);
  }
  const dia = (v) => (v ? String(v).slice(0, 10) : '');
  const hoy = () => new Date().toISOString().slice(0, 10);
  const opciones = (lista, valor, vacio) => (vacio != null ? `<option value="">${esc(vacio)}</option>` : '')
    + lista.map(([v, t, dis]) => `<option value="${esc(v)}"${String(v) === String(valor ?? '') ? ' selected' : ''}${dis ? ' disabled' : ''}>${esc(t)}</option>`).join('');

  // Genera un formulario a partir de una lista de campos.
  // Campo: { n: nombre (admite "grupo.campo"), l: etiqueta, t: tipo, o: opciones, req, ancho, max }
  function campos(lista, v = {}, deshabilitado = false) {
    const valor = (n) => n.split('.').reduce((o, k) => (o ? o[k] : undefined), v);
    return lista.map((c) => {
      if (c.grupo) return `<fieldset><legend>${esc(c.grupo)}</legend>${campos(c.campos, v, deshabilitado)}</fieldset>`;
      const dis = deshabilitado || c.dis ? ' disabled' : '';
      const req = c.req ? ' required' : '';
      const val = valor(c.n) ?? c.def ?? '';
      let control;
      // `vacio`: texto de la opción vacía; null = sin opción vacía
      const vacio = 'vacio' in c ? c.vacio : (c.req ? null : '—');
      if (c.t === 'select') control = `<select name="${c.n}"${req}${dis}>${opciones(c.o, val, vacio)}</select>`;
      else if (c.t === 'textarea') control = `<textarea name="${c.n}" maxlength="${c.max || 255}"${req}${dis}>${esc(val)}</textarea>`;
      else control = `<input name="${c.n}" type="${c.t || 'text'}" value="${esc(c.t === 'date' ? dia(val) : val)}"${c.max ? ` maxlength="${c.max}"` : ''}${c.t === 'number' ? ' step="0.01" min="0.01"' : ''}${req}${dis}>`;
      return `<label${c.ancho ? ' class="ancho"' : ''}>${esc(c.l)}${c.req ? ' *' : ''}${control}</label>`;
    }).join('');
  }
  // Lee un formulario a objeto anidado: "sentencia.id_delito" -> { sentencia: { id_delito } }
  function leer(form) {
    const o = {};
    new FormData(form).forEach((val, k) => {
      const partes = k.split('.');
      let d = o;
      partes.slice(0, -1).forEach((p) => { d = d[p] = d[p] || {}; });
      d[partes[partes.length - 1]] = typeof val === 'string' ? val.trim() : val;
    });
    return o;
  }
  // Envía un formulario con manejo de errores y botón bloqueado mientras tanto
  function alEnviar(form, fn) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      if (btn) btn.disabled = true;
      try { await fn(leer(form)); } catch (x) { aviso(x.message, false); } finally { if (btn) btn.disabled = false; }
    };
  }
  function tabla(rows, cols, acciones) {
    if (!rows.length) return '<p class="m">Sin registros</p>';
    return `<div class="w"><table><thead><tr>${cols.map(([, t]) => `<th>${esc(t)}</th>`).join('')}${acciones ? '<th></th>' : ''}</tr></thead><tbody>${
      rows.map((r, i) => `<tr>${cols.map(([k]) => `<td>${esc(fmt(typeof k === 'function' ? k(r) : r[k]))}</td>`).join('')}${acciones ? `<td style="white-space:nowrap">${acciones(r, i)}</td>` : ''}</tr>`).join('')
    }</tbody></table></div>`;
  }
  const confirmar = (msg) => window.confirm(msg);

  // ------------------------------------------------------------------
  // Catálogos
  // ------------------------------------------------------------------
  async function cargarCatalogos(forzar = false) {
    if (CAT && !forzar) return CAT;
    CAT = await enviar('GET', '/api/gestion/catalogos');
    return CAT;
  }
  const optCeldas = (actual) => CAT.celdas.map((c) => {
    const llena = c.ocupantes >= c.capacidad && c.id_celda !== actual;
    return [c.id_celda, `${c.seccion} · ${c.pabellon} · celda ${c.numero_celda} (${c.tipo_celda}) — ${c.ocupantes}/${c.capacidad}${llena ? ' LLENA' : ''}`, llena];
  });
  const optDelitos = () => CAT.delitos.map((d) => [d.id_delito, `${d.delito} (${d.tipo_delito})`]);
  const optParentescos = () => CAT.parentescos.map((p) => [p.id_parentesco, p.parentesco]);
  const SEXOS = [['M', 'Masculino'], ['F', 'Femenino'], ['O', 'Otro']];
  const ESTATUS = ['activo', 'liberado', 'trasladado', 'hospitalizado'].map((x) => [x, x]);
  const EST_SENT = ['vigente', 'cumplida', 'suspendida', 'apelada'].map((x) => [x, x]);
  const EST_EMP = ['activo', 'vacaciones', 'licencia', 'baja'].map((x) => [x, x]);

  const CAMPOS_RECLUSO = [
    { n: 'nombre', l: 'Nombre completo', req: true, max: 120 },
    { n: 'sexo', l: 'Sexo', t: 'select', o: SEXOS, req: true },
    { n: 'fecha_nacimiento', l: 'Fecha de nacimiento', t: 'date', req: true },
    { n: 'fecha_ingreso', l: 'Fecha de ingreso', t: 'date', req: true },
    { n: 'estatus', l: 'Estatus', t: 'select', o: ESTATUS, req: true },
  ];
  const camposSentencia = (pref = '') => [
    { n: `${pref}sentencia`, l: 'Sentencia (p. ej. "Prisión de 5 años")', max: 150, ancho: true },
    { n: `${pref}id_delito`, l: 'Delito', t: 'select', o: optDelitos(), vacio: 'Elige…' },
    { n: `${pref}estado`, l: 'Estado', t: 'select', o: EST_SENT, def: 'vigente', vacio: null },
    { n: `${pref}inicio_condena`, l: 'Inicio de condena', t: 'date' },
    { n: `${pref}termino_condena`, l: 'Término de condena', t: 'date' },
  ];
  const camposContacto = (pref = '') => [
    { n: `${pref}nombre`, l: 'Nombre del contacto', max: 120 },
    { n: `${pref}telefono`, l: 'Teléfono', max: 20 },
    { n: `${pref}parentesco`, l: 'Parentesco', max: 40 },
  ];

  // ------------------------------------------------------------------
  // Inicio de la pestaña
  // ------------------------------------------------------------------
  let iniciado = false;
  async function iniciar() {
    if (iniciado) return;
    iniciado = true;
    try {
      const d = await enviar('GET', '/api/permisos');
      P = new Set(d.permisos);
      const rel = ['ver_reclusos', 'registrar_reclusos', 'editar_reclusos', 'asignar_celdas', 'ver_visitas', 'registrar_visitas', 'ver_empleados', 'administrar_empleados'];
      $('#gPermisos').innerHTML = `Permisos de tu rol (<b>${esc(d.user.rol)}</b>): ${rel.map((p) => `<span class="etq${P.has(p) ? ' si' : ''}">${P.has(p) ? '✓' : '✗'} ${p}</span>`).join('')}`;
      $('#gNuevo').hidden = !puede('registrar_reclusos');
      $('#eNuevo').hidden = !puede('administrar_empleados');
      if (!alguno('ver_reclusos', 'registrar_reclusos')) {
        $('#gRec').innerHTML = '<p class="aviso mal">Tu rol no tiene permisos sobre reclusos.</p>';
      }
      if (!alguno('ver_empleados', 'administrar_empleados')) {
        $('#gEmp').innerHTML = '<p class="aviso mal">Tu rol no tiene permisos sobre empleados.</p>';
      }
      if (alguno('registrar_reclusos', 'editar_reclusos', 'asignar_celdas', 'registrar_visitas', 'ver_empleados', 'administrar_empleados')) await cargarCatalogos();
    } catch (x) { iniciado = false; aviso(x.message, false); }
  }
  // Se inicia la primera vez que se abre la pestaña
  document.querySelector('nav button[data-t="ges"]').addEventListener('click', iniciar);
  $('#gSub').onclick = (e) => {
    const id = e.target.dataset.g; if (!id) return;
    document.querySelectorAll('#gSub button, .gpanel').forEach((x) => x.classList.remove('on'));
    e.target.classList.add('on'); $('#' + id).classList.add('on');
    if (id === 'gEmp' && alguno('ver_empleados', 'administrar_empleados') && !$('#eOut').innerHTML) buscarEmpleados();
  };

  // ------------------------------------------------------------------
  // RECLUSOS
  // ------------------------------------------------------------------
  async function buscarReclusos() {
    try {
      const r = await api('/api/reclusos?q=' + encodeURIComponent($('#gQ').value));
      $('#gRes').innerHTML = r.length ? r.map((x) => `<button data-id="${x.id_recluso}">#${x.id_recluso} ${esc(x.nombre)} (${esc(x.estatus)})</button>`).join('') : '<p class="m">Sin coincidencias</p>';
    } catch (x) { aviso(x.message, false); }
  }
  $('#gBuscar').onclick = buscarReclusos;
  $('#gQ').onkeydown = (e) => { if (e.key === 'Enter') buscarReclusos(); };
  $('#gRes').onclick = (e) => { if (e.target.dataset.id) abrirRecluso(+e.target.dataset.id); };

  // Formulario de alta
  $('#gNuevo').onclick = async () => {
    await cargarCatalogos();
    $('#gRes').innerHTML = '';
    $('#gOut').innerHTML = `<div class="card"><h4>Registrar nuevo recluso <small>PostgreSQL + MongoDB</small></h4>
      <form class="frm" id="fAlta">
        ${campos([...CAMPOS_RECLUSO, { n: 'id_celda', l: 'Celda asignada (ocupados/capacidad)', t: 'select', o: optCeldas(), req: true, vacio: 'Elige una celda…', ancho: true }],
          { estatus: 'activo', fecha_ingreso: hoy() })}
        ${campos([{ grupo: 'Sentencia (opcional, MongoDB)', campos: camposSentencia('sentencia.') }])}
        ${campos([{ grupo: 'Contacto de emergencia (opcional, MongoDB)', campos: camposContacto('contacto.') }])}
        <div class="acciones"><button type="submit" class="prim">Registrar recluso</button><button type="button" id="cancelarAlta">Cancelar</button></div>
      </form></div>`;
    $('#cancelarAlta').onclick = () => { $('#gOut').innerHTML = ''; };
    alEnviar($('#fAlta'), async (d) => {
      const r = await enviar('POST', '/api/gestion/reclusos', d);
      aviso(`Recluso #${r.id_recluso} registrado`);
      await cargarCatalogos(true);
      abrirRecluso(r.id_recluso);
    });
  };

  async function abrirRecluso(id) {
    const out = $('#gOut');
    try {
      await cargarCatalogos().catch(() => null);
      const d = await enviar('GET', '/api/gestion/reclusos/' + id);
      reclusoActual = d;
      const r = d.recluso;
      const editar = puede('editar_reclusos');
      const verVisitas = alguno('ver_visitas', 'registrar_visitas');

      out.innerHTML = `
        <div class="card"><h4>#${r.id_recluso} ${esc(r.nombre)}
          <small>${esc(r.seccion)} · ${esc(r.pabellon)} · celda ${r.numero_celda} (${esc(r.tipo_celda)})</small></h4>
          <form class="frm" id="fRec">${campos(CAMPOS_RECLUSO, r, !editar)}
            <div class="acciones">
              ${editar ? '<button type="submit" class="prim">Guardar cambios</button>' : '<span class="m">Solo lectura: tu rol no tiene editar_reclusos.</span>'}
              ${puede('registrar_reclusos', 'editar_reclusos') ? '<button type="button" class="peligro" id="borrarRec">Eliminar recluso</button>' : ''}
            </div>
          </form></div>

        <div class="card"><h4>Traslados / cambio de celda <small>MongoDB + PostgreSQL</small></h4>
          <div id="tTras"></div>
          ${puede('asignar_celdas') && CAT ? `<form class="frm" id="fTras" style="margin-top:10px">
            ${campos([
              { n: 'id_celda_nueva', l: 'Celda destino (ocupados/capacidad)', t: 'select', o: optCeldas(r.id_celda).filter(([idc]) => idc !== r.id_celda), req: true, vacio: 'Elige…', ancho: true },
              { n: 'razon_traslado', l: 'Razón del traslado', req: true, max: 255 },
              { n: 'fecha_traslado', l: 'Fecha', t: 'date', req: true, def: hoy() },
            ])}
            <div class="acciones"><button type="submit" class="prim">Generar traslado</button></div></form>`
            : '<p class="m">Para trasladar se requiere el permiso asignar_celdas.</p>'}
        </div>

        ${verVisitas ? `<div class="card"><h4>Visitas <small>PostgreSQL</small></h4>
          <div id="tVis"></div><div id="formVis"></div></div>` : ''}

        <div class="card"><h4>Sentencias <small>MongoDB</small></h4><div id="tSen"></div>
          ${editar && CAT ? `<form class="frm" id="fSen" style="margin-top:10px">${campos(camposSentencia().map((c) => ({ ...c, req: true })))}
            <div class="acciones"><button type="submit" class="prim">Agregar sentencia</button></div></form>` : ''}
        </div>

        <div class="card"><h4>Contactos de emergencia <small>MongoDB</small></h4><div id="tCon"></div>
          ${editar ? `<form class="frm" id="fCon" style="margin-top:10px">${campos(camposContacto().map((c) => ({ ...c, req: true })))}
            <div class="acciones"><button type="submit" class="prim">Agregar contacto</button></div></form>` : ''}
        </div>`;

      // Datos personales
      if (editar) alEnviar($('#fRec'), async (v) => {
        await enviar('PUT', '/api/gestion/reclusos/' + id, v);
        aviso('Datos del recluso actualizados');
        abrirRecluso(id);
      });
      const bRec = $('#borrarRec');
      if (bRec) bRec.onclick = async () => {
        if (!confirmar(`¿Eliminar DEFINITIVAMENTE a #${id} ${r.nombre}?\n\nSe borran sus visitas, consultas médicas y expediente (PostgreSQL) y sus sentencias, antecedentes, bitácora, traslados, contactos y castigos (MongoDB).`)) return;
        try {
          await enviar('DELETE', '/api/gestion/reclusos/' + id);
          aviso(`Recluso #${id} eliminado`);
          $('#gOut').innerHTML = ''; buscarReclusos(); cargarCatalogos(true);
        } catch (x) { aviso(x.message, false); }
      };

      // Traslados
      $('#tTras').innerHTML = tabla(d.traslados,
        [[(t) => dia(t.fecha_traslado), 'Fecha'], ['origen', 'Origen'], ['destino', 'Destino'], ['razon_traslado', 'Razón']],
        puede('asignar_celdas') ? (t) => `<button class="mini peligro" data-del-tras="${t.id_traslado}" title="Borra el registro; no regresa al recluso de celda">Eliminar registro</button>` : null);
      if ($('#fTras')) alEnviar($('#fTras'), async (v) => {
        await enviar('POST', `/api/gestion/reclusos/${id}/traslados`, v);
        aviso('Traslado generado: el recluso cambió de celda');
        await cargarCatalogos(true);
        abrirRecluso(id);
      });

      // Visitas
      if (verVisitas) pintarVisitas(id, d.visitas);

      // Sentencias
      $('#tSen').innerHTML = tabla(d.sentencias,
        [['sentencia', 'Sentencia'], ['delito', 'Delito'], ['estado', 'Estado'], [(s) => dia(s.inicio_condena), 'Inicio'], [(s) => dia(s.termino_condena), 'Término'], ['fianza', 'Fianza']],
        editar ? (s) => `<button class="mini peligro" data-del-sen="${s.id_sentencia}">Eliminar</button>` : null);
      if ($('#fSen')) alEnviar($('#fSen'), async (v) => {
        await enviar('POST', `/api/gestion/reclusos/${id}/sentencias`, v);
        aviso('Sentencia agregada'); abrirRecluso(id);
      });

      // Contactos
      $('#tCon').innerHTML = tabla(d.contactos, [['nombre', 'Nombre'], ['telefono', 'Teléfono'], ['parentesco', 'Parentesco']],
        editar ? (c) => `<button class="mini peligro" data-del-con="${c.id_contacto}">Eliminar</button>` : null);
      if ($('#fCon')) alEnviar($('#fCon'), async (v) => {
        await enviar('POST', `/api/gestion/reclusos/${id}/contactos`, v);
        aviso('Contacto agregado'); abrirRecluso(id);
      });
    } catch (x) { out.innerHTML = `<p class="aviso mal">${esc(x.message)}</p>`; }
  }

  // Botones de eliminar dentro de la ficha (delegación)
  $('#gOut').addEventListener('click', async (e) => {
    const b = e.target.dataset;
    const id = reclusoActual && reclusoActual.recluso.id_recluso;
    const borrar = async (url, msg, pregunta) => {
      if (!confirmar(pregunta)) return;
      try { await enviar('DELETE', url); aviso(msg); abrirRecluso(id); } catch (x) { aviso(x.message, false); }
    };
    if (b.delTras) borrar('/api/gestion/traslados/' + b.delTras, 'Registro de traslado eliminado', '¿Eliminar este registro de traslado? (El recluso se queda en su celda actual.)');
    if (b.delSen) borrar('/api/gestion/sentencias/' + b.delSen, 'Sentencia eliminada', '¿Eliminar esta sentencia?');
    if (b.delCon) borrar('/api/gestion/contactos/' + b.delCon, 'Contacto eliminado', '¿Eliminar este contacto de emergencia?');
    if (b.delVis) borrar('/api/gestion/visitas/' + b.delVis, 'Visita eliminada', '¿Eliminar esta visita? También se borran sus ingresos y decomisos (MongoDB).');
    if (b.edVis) formVisita(id, reclusoActual.visitas.find((v) => v.id_visita === +b.edVis));
  });

  // ------------------------------------------------------------------
  // VISITAS
  // ------------------------------------------------------------------
  function pintarVisitas(id, visitas) {
    const reg = puede('registrar_visitas');
    $('#tVis').innerHTML = tabla(visitas,
      [[(v) => dia(v.fecha), 'Fecha'], ['hora_ingreso', 'Ingreso'], ['hora_salida', 'Salida'], ['visitante', 'Visitante'], ['parentesco', 'Parentesco'], ['razon_visita', 'Razón']],
      reg ? (v) => `<button class="mini" data-ed-vis="${v.id_visita}">Editar</button> <button class="mini peligro" data-del-vis="${v.id_visita}">Eliminar</button>` : null);
    if (reg) formVisita(id, null);
    else $('#formVis').innerHTML = '<p class="m">Para registrar visitas se requiere el permiso registrar_visitas.</p>';
  }

  function formVisita(id, visita) {
    if (!CAT) return;
    const editando = !!visita;
    const base = [
      { n: 'id_parentesco', l: 'Parentesco', t: 'select', o: optParentescos(), req: true, vacio: 'Elige…' },
      { n: 'razon_visita', l: 'Razón de la visita', req: true, max: 150 },
      { n: 'fecha', l: 'Fecha', t: 'date', req: true },
      { n: 'hora_ingreso', l: 'Hora de ingreso', t: 'time', req: true },
      { n: 'hora_salida', l: 'Hora de salida (vacío si sigue dentro)', t: 'time' },
    ];
    $('#formVis').innerHTML = `<form class="frm" id="fVis" style="margin-top:10px">
      <div class="acciones" style="margin:0"><b style="color:var(--y)">${editando ? `Editando visita de ${esc(visita.visitante)}` : 'Registrar visita'}</b></div>
      ${editando ? '' : `<fieldset><legend>Visitante</legend>
        <label>Tipo<select id="visModo"><option value="ex">Visitante ya registrado</option><option value="nuevo">Visitante nuevo</option></select></label>
        <div id="visEx" style="display:contents">
          <label>Buscar por nombre<input id="visBusca" placeholder="Escribe y presiona Enter"></label>
          <label>Visitante *<select name="id_visitante" id="visSel"><option value="">Busca primero…</option></select></label>
        </div>
        <div id="visNuevo" style="display:none">${campos([
          { n: 'visitante.nombre', l: 'Nombre', max: 120 }, { n: 'visitante.direccion', l: 'Dirección', max: 150 },
          { n: 'visitante.ciudad', l: 'Ciudad', max: 80 }, { n: 'visitante.estado', l: 'Estado', max: 80 }])}</div>
      </fieldset>`}
      ${campos(base, editando ? visita : { fecha: hoy(), hora_ingreso: new Date().toTimeString().slice(0, 5) })}
      <div class="acciones"><button type="submit" class="prim">${editando ? 'Guardar visita' : 'Registrar visita'}</button>
        ${editando ? '<button type="button" id="visCancel">Cancelar edición</button>' : ''}</div>
    </form>`;

    if (editando) {
      $('#visCancel').onclick = () => formVisita(id, null);
      $('#fVis').scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      const modo = $('#visModo');
      modo.onchange = () => {
        const nuevo = modo.value === 'nuevo';
        $('#visNuevo').style.display = nuevo ? 'contents' : 'none';
        $('#visEx').style.display = nuevo ? 'none' : 'contents';
        $('#visSel').disabled = nuevo;                          // así no se envía id_visitante
        $('#visNuevo').querySelectorAll('input').forEach((i) => { i.required = nuevo; i.disabled = !nuevo; });
      };
      modo.onchange();
      $('#visBusca').onkeydown = async (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        try {
          const r = await enviar('GET', '/api/gestion/visitantes?q=' + encodeURIComponent(e.target.value));
          $('#visSel').innerHTML = r.length ? r.map((v) => `<option value="${v.id_visitante}">${esc(v.nombre)} — ${esc(v.ciudad)}, ${esc(v.estado)}</option>`).join('') : '<option value="">Sin coincidencias</option>';
        } catch (x) { aviso(x.message, false); }
      };
    }
    alEnviar($('#fVis'), async (v) => {
      if (editando) {
        await enviar('PUT', '/api/gestion/visitas/' + visita.id_visita, v);
        aviso('Visita actualizada');
      } else {
        if ($('#visModo').value === 'ex' && !v.id_visitante) throw new Error('Busca y elige un visitante, o cambia a "Visitante nuevo"');
        await enviar('POST', `/api/gestion/reclusos/${id}/visitas`, v);
        aviso('Visita registrada');
      }
      abrirRecluso(id);
    });
  }

  // ------------------------------------------------------------------
  // EMPLEADOS
  // ------------------------------------------------------------------
  let empleados = [];
  async function buscarEmpleados() {
    try {
      empleados = await enviar('GET', '/api/gestion/empleados?q=' + encodeURIComponent($('#eQ').value));
      const adm = puede('administrar_empleados');
      $('#eOut').innerHTML = `<p class="m">${empleados.length} empleado(s)${empleados.length === 200 ? ' (máximo 200; afina la búsqueda)' : ''}</p>` + tabla(empleados,
        [['id_empleado', 'ID'], ['nombre', 'Nombre'], ['puesto', 'Puesto'], ['turno', 'Turno'], ['lugar_de_trabajo', 'Lugar'], ['estado', 'Estado'], ['sueldo', 'Sueldo'], [(e) => dia(e.fecha_ingreso), 'Ingreso'], ['usuario_sistema', 'Usuario']],
        adm ? (e) => `<button class="mini" data-ed-emp="${e.id_empleado}">Editar</button> <button class="mini peligro" data-del-emp="${e.id_empleado}">Eliminar</button>` : null);
    } catch (x) { aviso(x.message, false); }
  }
  $('#eBuscar').onclick = buscarEmpleados;
  $('#eQ').onkeydown = (e) => { if (e.key === 'Enter') buscarEmpleados(); };
  $('#eNuevo').onclick = () => formEmpleado(null);

  $('#eOut').addEventListener('click', async (e) => {
    const b = e.target.dataset;
    if (b.edEmp) formEmpleado(empleados.find((x) => x.id_empleado === +b.edEmp));
    if (b.delEmp) {
      const emp = empleados.find((x) => x.id_empleado === +b.delEmp);
      if (!confirmar(`¿Eliminar al empleado #${emp.id_empleado} ${emp.nombre}?`)) return;
      try { await enviar('DELETE', '/api/gestion/empleados/' + emp.id_empleado); aviso('Empleado eliminado'); buscarEmpleados(); }
      catch (x) { aviso(x.message, false); }
    }
  });

  async function formEmpleado(emp) {
    try { await cargarCatalogos(); } catch (x) { return aviso(x.message, false); }
    const ed = !!emp;
    const v = ed ? { ...emp, asignacion: { id_puesto: emp.id_puesto, id_turno: emp.id_turno, id_seccion: emp.id_seccion, id_sala: emp.id_sala, inicio_trabajo: emp.inicio_trabajo } }
      : { estado: 'activo', fecha_ingreso: hoy(), asignacion: { inicio_trabajo: hoy() } };
    const lugar = ed && emp.id_sala ? 'sala' : 'seccion';
    $('#eForm').innerHTML = `<div class="card"><h4>${ed ? `Editar empleado #${emp.id_empleado}` : 'Registrar nuevo empleado'} <small>PostgreSQL</small></h4>
      <form class="frm" id="fEmp">
        ${campos([
          { n: 'nombre', l: 'Nombre completo', req: true, max: 120 },
          { n: 'fecha_ingreso', l: 'Fecha de ingreso', t: 'date', req: true },
          { n: 'sueldo', l: 'Sueldo mensual', t: 'number', req: true },
          { n: 'estado', l: 'Estado', t: 'select', o: EST_EMP, req: true },
          { grupo: 'Puesto de trabajo (asignación)', campos: [
            { n: 'asignacion.id_puesto', l: 'Puesto', t: 'select', o: CAT.puestos.map((p) => [p.id_puesto, p.puesto]), req: true, vacio: 'Elige…' },
            { n: 'asignacion.id_turno', l: 'Turno', t: 'select', o: CAT.turnos.map((t) => [t.id_turno, `${t.turno} (${t.hora_inicio}–${t.hora_salida})`]), req: true, vacio: 'Elige…' },
            { n: 'asignacion.inicio_trabajo', l: 'Inicio en el puesto', t: 'date', req: true },
          ] },
        ], v)}
        <fieldset><legend>Lugar de trabajo</legend>
          <label>Tipo de lugar<select id="empLugar"><option value="seccion"${lugar === 'seccion' ? ' selected' : ''}>Sección del penal</option><option value="sala"${lugar === 'sala' ? ' selected' : ''}>Sala médica</option></select></label>
          <label id="lbSec">Sección *<select name="asignacion.id_seccion">${opciones(CAT.secciones.map((s) => [s.id_seccion, s.seccion]), v.asignacion.id_seccion, 'Elige…')}</select></label>
          <label id="lbSal">Sala *<select name="asignacion.id_sala">${opciones(CAT.salas.map((s) => [s.id_sala, s.nombre]), v.asignacion.id_sala, 'Elige…')}</select></label>
        </fieldset>
        <div class="acciones"><button type="submit" class="prim">${ed ? 'Guardar cambios' : 'Registrar empleado'}</button><button type="button" id="empCancel">Cancelar</button></div>
      </form></div>`;
    const sel = $('#empLugar');
    sel.onchange = () => {
      const sala = sel.value === 'sala';
      $('#lbSec').style.display = sala ? 'none' : ''; $('#lbSal').style.display = sala ? '' : 'none';
      const sSec = $('#lbSec select'), sSal = $('#lbSal select');
      sSec.disabled = sala; sSal.disabled = !sala; sSec.required = !sala; sSal.required = sala;
    };
    sel.onchange();
    $('#empCancel').onclick = () => { $('#eForm').innerHTML = ''; };
    $('#fEmp').scrollIntoView({ behavior: 'smooth', block: 'start' });
    alEnviar($('#fEmp'), async (d) => {
      if (ed) { await enviar('PUT', '/api/gestion/empleados/' + emp.id_empleado, d); aviso('Empleado actualizado'); }
      else {
        const r = await enviar('POST', '/api/gestion/empleados', d);
        aviso(`Empleado #${r.id_empleado} registrado`);
        $('#eQ').value = d.nombre;
      }
      $('#eForm').innerHTML = '';
      buscarEmpleados();
    });
  }
})();
