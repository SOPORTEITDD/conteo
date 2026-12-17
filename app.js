/* Conteo de inventario — app del celular.
 * Funciona sin internet: todo se guarda en el celular y se envía al servidor (Apps Script) cuando hay conexión.
 */
'use strict';

const VERSION_APP = '1.8';
const $ = (id) => document.getElementById(id);
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

// ------------------------------------------------------------------ estado
let cfg = LS.get('cfg', { url: '', clave: '', nombre: '', disp: '', inv: '', auto: false, lector: false });
if (!cfg.disp) { cfg.disp = 'CEL-' + Math.random().toString(36).slice(2, 7).toUpperCase(); LS.set('cfg', cfg); }

let inv = null;            // datos del inventario elegido
let cat = { version: '', items: [] };
let mapa = new Map();      // clave normalizada -> {cod, desc, via}
let vinculos = [];
let ubicaciones = [];
let ubicActual = '';
let cola = [];             // lecturas de ESTE celular
let ops = [];              // cambios de ubicaciones / vínculos por enviar
let anulExt = [];          // lecturas de OTROS celulares anuladas desde aquí al corregir: [{uid, enviado}]
let aquiServidor = [];     // lo que ya hay en la ubicación actual (todos los celulares)
let reconteo = [], recontados = new Set();
let contadosServidor = new Set();
let ultimoOk = 0, enviando = false, errorSync = '';
let prod = null;           // producto en la tarjeta
let tipo = 'CONTEO';
let editandoUbic = false;
let fotosTarjeta = [];     // fotos de la avería que se está registrando: [{fid, img}]
let fotosPend = 0, enviandoFotos = false;

// ------------------------------------------------------------------ utilidades
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const claveCod = (s) => { let t = String(s || '').trim().toUpperCase(); if (/^\d+$/.test(t)) t = t.replace(/^0+(?=\d)/, ''); return t; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n).toLocaleString('es', { maximumFractionDigits: 3 });
const ahora = () => { const d = new Date(), p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
const uid = () => cfg.disp + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
const claveInv = (k) => k + '_' + (cfg.inv || 'x');

function toast(txt, clase = '', ms = 2200) {
  const t = $('toast'); t.textContent = txt; t.className = 'toast ' + clase; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), ms);
}
function pitido(ok = true) {
  try {
    const ctx = pitido.ctx || (pitido.ctx = new (window.AudioContext || window.webkitAudioContext)());
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = ok ? 1650 : 300; o.type = ok ? 'sine' : 'square';
    g.gain.value = 0.15; o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (ok ? 0.12 : 0.35));
  } catch (e) {}
  if (navigator.vibrate) navigator.vibrate(ok ? 60 : [80, 60, 80]);
}

/** Diálogo simple. botones: [{t:'Texto', v:valor, c:'verde'}]. Devuelve el valor elegido (y el texto si hay input). */
function dialogo(titulo, html, botones, input) {
  return new Promise((res) => {
    $('dTit').textContent = titulo; $('dTxt').innerHTML = html;
    const inp = $('dInp'); inp.hidden = !input;
    inp.type = input && input.clave ? 'password' : 'text';
    if (input) { inp.value = input.valor || ''; inp.placeholder = input.ph || ''; inp.inputMode = input.modo || 'text'; }
    const cont = $('dBtns'); cont.innerHTML = '';
    botones.forEach((b) => {
      const el = document.createElement('button'); el.type = 'button'; el.textContent = b.t; el.className = b.c || 'secundario';
      el.onclick = () => { $('dlg').hidden = true; res(input ? { v: b.v, txt: inp.value.trim() } : b.v); };
      cont.appendChild(el);
    });
    $('dlg').hidden = false;
    if (input) setTimeout(() => inp.focus(), 50);
  });
}
const confirmar = (tit, html, si = 'Sí', no = 'No') =>
  dialogo(tit, html, [{ t: si, v: true, c: 'verde' }, { t: no, v: false }]);

// ------------------------------------------------------------------ servidor
// Google a veces deja una petición sin contestar: se corta pronto y se reintenta.
// Todas las acciones se pueden repetir sin riesgo (el servidor ignora lecturas con UID repetido).
async function api(accion, datos = {}, tiempo = 30000) {
  const esperas = [Math.min(15000, tiempo), Math.min(20000, tiempo), tiempo];
  for (let n = 0; ; n++) {
    try { return await api1(accion, datos, esperas[n]); }
    catch (e) { if (e.servidor || n === esperas.length - 1) throw e; }
  }
}

async function api1(accion, datos, tiempo) {
  if (!cfg.url) throw new Error('Falta configurar el servidor');
  const ctrl = new AbortController(); const h = setTimeout(() => ctrl.abort(), tiempo);
  try {
    const r = await fetch(cfg.url, {
      method: 'POST', redirect: 'follow', signal: ctrl.signal,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ accion, clave: cfg.clave }, datos)),
    });
    if (!r.ok) throw new Error('El servidor respondió ' + r.status);
    const j = await r.json();
    if (!j.ok) { const e = new Error(j.error || 'Error del servidor'); e.servidor = true; throw e; }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Sin respuesta del servidor (revise el WiFi)');
    if (e instanceof TypeError) throw new Error('Sin conexión con el servidor');
    throw e;
  } finally { clearTimeout(h); }
}

// ------------------------------------------------------------------ fotos de averías
// Las fotos no caben en localStorage: se guardan en IndexedDB hasta que el servidor las recibe.
const FDB = {
  abrir() {
    return this.db || (this.db = new Promise((res, rej) => {
      const r = indexedDB.open('conteo-fotos', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('fotos', { keyPath: 'fid' });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
  },
  async op(modo, fn) {
    const db = await this.abrir();
    return new Promise((res, rej) => {
      const t = db.transaction('fotos', modo); let out; const q = fn(t.objectStore('fotos'));
      if (q) q.onsuccess = () => (out = q.result);
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('No se pudo guardar la foto'));
    });
  },
  poner(f) { return this.op('readwrite', (s) => s.put(f)); },
  quitar(fid) { return this.op('readwrite', (s) => s.delete(fid)); },
  todas() { return this.op('readonly', (s) => s.getAll()); },
};

/** Abre la cámara del celular y devuelve la foto reducida (JPEG en dataURL), o null si se canceló. */
function tomarFoto() {
  return new Promise((res) => {
    const i = $('iFoto'); i.value = '';
    i.onchange = async () => {
      const f = i.files && i.files[0];
      if (!f) return res(null);
      try { res(await reducirFoto(f)); } catch (e) { toast('No se pudo leer la foto', 'error'); res(null); }
    };
    i.oncancel = () => res(null);
    i.click();
  });
}

async function reducirFoto(file) {
  let img;
  try { img = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (e) {
    img = await new Promise((ok, mal) => { const im = new Image(); im.onload = () => ok(im); im.onerror = mal; im.src = URL.createObjectURL(file); });
  }
  const k = Math.min(1, 1280 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  let q = 0.72, url = c.toDataURL('image/jpeg', q);
  while (url.length > 350000 && q > 0.3) { q -= 0.12; url = c.toDataURL('image/jpeg', q); }
  return url;
}

function pintarFotosTarjeta() {
  const c = $('fotosPrev'); c.innerHTML = '';
  fotosTarjeta.forEach((f, i) => {
    const d = document.createElement('div'); d.className = 'ft';
    d.innerHTML = `<img src="${f.img}" alt="Foto ${i + 1}">`;
    const b = document.createElement('button'); b.type = 'button'; b.textContent = '✕'; b.setAttribute('aria-label', 'Quitar foto');
    b.onclick = () => { fotosTarjeta.splice(i, 1); pintarFotosTarjeta(); };
    d.appendChild(b); c.appendChild(d);
  });
  $('zFotos').classList.toggle('ok', fotosTarjeta.length > 0);
  $('bFoto').textContent = fotosTarjeta.length ? '📷 Agregar otra foto' : '📷 TOMAR FOTO';
}

async function fotoTarjeta() {
  if (fotosTarjeta.length >= 3) return toast('Máximo 3 fotos por registro', 'error');
  const img = await tomarFoto();
  if (!img || !prod) return;
  fotosTarjeta.push({ fid: 'F' + uid(), img });
  pintarFotosTarjeta();
}

/** Guarda las fotos en el celular (para enviarlas después) y devuelve sus ID. */
async function guardarFotos(lista, cod, ubic) {
  for (const f of lista) await FDB.poner({ fid: f.fid, inv: cfg.inv, cod, ubic, contador: cfg.nombre, fh: ahora(), img: f.img });
  fotosPend += lista.length;
  return lista.map((f) => f.fid);
}

async function contarFotos() {
  try { fotosPend = (await FDB.todas()).length; } catch (e) { fotosPend = 0; }
  pintarSync();
}

async function enviarFotos() {
  if (enviandoFotos || !cfg.url) return;
  enviandoFotos = true; pintarSync();
  try {
    const l = await FDB.todas();
    for (const f of l) {
      try {
        await api1('foto', { inv: f.inv, fid: f.fid, img: f.img, cod: f.cod, ubic: f.ubic, contador: f.contador, fh: f.fh }, 90000);
      } catch (e) {
        if (e.servidor && /no existe/i.test(e.message)) { await FDB.quitar(f.fid); continue; }   // inventario borrado: se descarta
        throw e;
      }
      await FDB.quitar(f.fid);
      fotosPend = Math.max(0, fotosPend - 1); pintarSync();
    }
  } catch (e) { errorSync = e.message; }
  finally { enviandoFotos = false; await contarFotos(); }
}

// ------------------------------------------------------------------ navegación
function ir(id) {
  if (id === 'pInv' && fijo()) { avisoFijo(); id = ubicActual ? 'pConteo' : 'pUbic'; }
  document.querySelectorAll('.pantalla').forEach((s) => (s.hidden = s.id !== id));
  $('menu').hidden = true;
  $('bUbic').hidden = !(inv && ubicActual) || ['pConfig', 'pInv', 'pActas', 'pActa'].includes(id);
  pintarTitulo();
  if (id === 'pActas') cargarActas();
  if (id === 'pConfig') pintarConfig();
  if (id === 'pInv') cargarInventarios();
  if (id === 'pUbic') pintarUbicaciones();
  if (id === 'pConteo') { if (!ubicActual) return ir('pUbic'); pintarConteo(); estado(); }
  if (id === 'pLect') pintarLecturas();
  if (id === 'pRec') pintarReconteo();
  window.scrollTo(0, 0);
}

// La barra de arriba siempre dice en qué inventario está el celular.
function pintarTitulo() {
  $('titulo').textContent = inv ? `${inv.sucursal} ${inv.fecha} · ${cfg.nombre}` : 'Conteo de inventario';
}

// ------------------------------------------------------------------ 1. configuración
function leerLinkConfig() {
  const m = /[#&]c=([^&]+)/.exec(location.hash);
  if (!m) return false;
  try {
    const b = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const j = JSON.parse(decodeURIComponent(escape(atob(b))));
    if (j.u) cfg.url = j.u; if (j.k) cfg.clave = String(j.k);
    if (j.i && j.i !== cfg.inv) {
      // Fijo en otro inventario que sigue abierto: el link se guarda y se abre cuando ese se finalice.
      if (cfg.inv && (LS.get(claveInv('inv'), null) || {}).cerrado !== true && cfg.url === (j.u || cfg.url)) cfg.invLink = j.i;
      else { cfg.inv = j.i; delete cfg.invLink; }
    }
    LS.set('cfg', cfg);
    history.replaceState(null, '', location.pathname + location.search);
    return true;
  } catch (e) { return false; }
}
function linkConfig() {
  const j = JSON.stringify({ u: cfg.url, k: cfg.clave, i: cfg.inv });
  const b = btoa(unescape(encodeURIComponent(j))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return location.origin + location.pathname + '#c=' + b;
}
function pintarConfig() {
  $('cNombre').value = cfg.nombre; $('cUrl').value = cfg.url; $('cClave').value = cfg.clave; $('cMsg').textContent = '';
}
async function guardarConfig() {
  const msg = $('cMsg');
  const nombre = $('cNombre').value.trim(), url = $('cUrl').value.trim(), clave = $('cClave').value.trim();
  if (!nombre) { msg.textContent = 'Escriba su nombre.'; msg.className = 'msg error'; return; }
  if (!/^https?:\/\//.test(url)) { msg.textContent = 'La dirección del servidor no es válida.'; msg.className = 'msg error'; return; }
  const ant = Object.assign({}, cfg);
  cfg.nombre = nombre; cfg.url = url; cfg.clave = clave;
  msg.textContent = 'Conectando…'; msg.className = 'msg';
  try {
    await api('ping');
    LS.set('cfg', cfg);
    msg.textContent = '✔ Conectado'; msg.className = 'msg ok';
    if (cfg.inv && ant.url === cfg.url) return abrirInventario(cfg.inv);
    ir('pInv');
  } catch (e) {
    if (!e.servidor && ant.url === url && ant.clave === clave) { LS.set('cfg', cfg); msg.textContent = 'Guardado. ' + e.message; }
    else { cfg = ant; msg.textContent = '✘ ' + e.message; }
    msg.className = 'msg error';
  }
}

// ------------------------------------------------------------------ 2. inventarios
async function cargarInventarios() {
  const cont = $('listaInv'), msg = $('iMsg');
  cont.innerHTML = '<p class="nota">Buscando inventarios abiertos…</p>'; msg.textContent = '';
  try {
    const r = await api('inventarios');
    if (!r.inventarios.length) {
      cont.innerHTML = '<p class="nota">No hay inventarios abiertos. El auditor debe presionar «SUBIR STOCK A CELULARES» en el Excel.</p>';
      return;
    }
    cont.innerHTML = '';
    r.inventarios.forEach((i) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'item';
      const actual = i.id === cfg.inv ? ' <span class="mini">✔ (abierto en este celular)</span>' : '';
      b.innerHTML = `<b>${esc(i.sucursal)}</b> — ${esc(i.fecha)}${actual}<br><span class="mini">Almacén ${esc(i.almacen)} · ${i.productos} productos${i.ronda > 1 ? ' · RECONTEO ronda ' + i.ronda : ''}</span>`;
      b.onclick = () => abrirInventario(i.id);
      cont.appendChild(b);
    });
  } catch (e) { cont.innerHTML = ''; msg.textContent = '✘ ' + e.message; msg.className = 'msg error'; }
}

// ------------------------------------------------------------------ celular fijo en un inventario
// Una vez abierto un inventario, el celular queda fijo en esa sucursal hasta que el auditor lo finalice
// («Cerrar inventario en celulares» en el Excel). Entonces se libera y puede elegir otro.
const fijo = () => !!(cfg.inv && inv && inv.id === cfg.inv && !inv.cerrado);

function avisoFijo() {
  toast(`🔒 Este celular está fijo en ${inv.sucursal} ${inv.fecha} hasta que se finalice ese inventario`, 'error', 4500);
}

/** El servidor dice que el inventario ya se cerró (o se borró): se libera el celular. */
function inventarioTerminado(msg) {
  if (!inv || inv.cerrado) return;
  inv.cerrado = true; LS.set(claveInv('inv'), inv);
  const sig = cfg.invLink; delete cfg.invLink; LS.set('cfg', cfg);
  dialogo('Inventario finalizado', `El inventario <b>${esc(inv.sucursal)} ${esc(inv.fecha)}</b> ya se finalizó.<br><span class="mini">${esc(msg)}</span>`,
    [{ t: 'Aceptar', v: 1, c: 'verde' }]).then(() => { if (sig) abrirInventario(sig); else ir('pInv'); });
}

let abriendo = false;
async function abrirInventario(id) {
  if (abriendo) return;
  if (fijo() && id !== cfg.inv) return avisoFijo();
  if (cfg.inv && cfg.inv !== id && pendientes() > 0) {
    if (!await confirmar('Hay lecturas sin enviar', `Este celular tiene <b>${pendientes()}</b> lecturas del inventario anterior sin enviar. Se guardan y se enviarán cuando vuelva a ese inventario. ¿Cambiar igual?`)) return;
  }
  cfg.inv = id; LS.set('cfg', cfg);
  cargarLocal(); pintarTitulo();
  abriendo = true;
  // La red a veces tarda: que se vea claro que está cambiando y que hay que esperar.
  if (!$('pInv').hidden) $('listaInv').innerHTML = `<p class="nota">⏳ Abriendo <b>${esc(id)}</b>…<br>Espere, puede tardar hasta un minuto.</p>`;
  toast('Abriendo ' + id + '…', '', 90000);
  try {
    await estado(true);
    if (!inv) throw new Error('No se pudo abrir el inventario');
    toast(`✔ Ahora cuenta en ${inv.sucursal} ${inv.fecha} (${cat.items.length} productos)`, 'ok', 4000);
    ir(ubicActual ? 'pConteo' : 'pUbic');
  } catch (e) {
    if (cat.items.length) { toast('Sin conexión: uso los productos guardados', 'error', 3500); ir(ubicActual ? 'pConteo' : 'pUbic'); }
    else { toast('✘ No se pudo abrir: ' + e.message + '. Toque el inventario otra vez.', 'error', 6000); ir('pInv'); }
  } finally { abriendo = false; }
}

function cargarLocal() {
  inv = LS.get(claveInv('inv'), null);
  cat = LS.get(claveInv('cat'), { version: '', items: [] });
  vinculos = LS.get('vinculos', []);
  ubicaciones = LS.get(claveInv('ubic'), []);
  cola = LS.get(claveInv('cola'), []);
  ops = LS.get(claveInv('ops'), []);
  anulExt = LS.get(claveInv('anulExt'), []);
  ubicActual = LS.get(claveInv('ubicActual'), '');
  reconteo = LS.get(claveInv('rec'), []);
  armarMapa();
}
function guardarCola() { LS.set(claveInv('cola'), cola); LS.set(claveInv('ops'), ops); LS.set(claveInv('anulExt'), anulExt); pintarSync(); }

function armarMapa() {
  mapa = new Map();
  cat.items.forEach(([c, d]) => mapa.set(claveCod(c), { cod: c, desc: d, via: 'sap' }));
  vinculos.forEach(([b, c, d]) => {
    const k = claveCod(b);
    if (!mapa.has(k)) { const p = mapa.get(claveCod(c)); mapa.set(k, { cod: c, desc: p ? p.desc : d, via: 'vinculo', barra: b }); }
  });
  cola.forEach((r) => { if (r.nuevo && !r.anulado && !mapa.has(claveCod(r.cod))) mapa.set(claveCod(r.cod), { cod: r.cod, desc: r.desc, via: 'nuevo' }); });
  cat.busq = cat.items.map(([c, d]) => [c, d, norm(c + ' ' + d)]);
}

// ------------------------------------------------------------------ sincronización
const pendientes = () => cola.filter((r) => (r.anulado ? !r.anulEnviado : !r.enviado)).length + ops.length + anulExt.filter((a) => !a.enviado).length + fotosPend;

async function enviar() {
  if (fotosPend) enviarFotos();
  if (enviando || !cfg.inv || !cfg.url) return;
  const lote = [];
  for (const r of cola) {
    if (lote.length >= 150) break;
    if (r.anulado) { if (!r.anulEnviado) lote.push({ uid: r.uid, anular: true }); }
    else if (!r.enviado) lote.push(r);
  }
  for (const a of anulExt) { if (lote.length >= 150) break; if (!a.enviado) lote.push({ uid: a.uid, anular: true }); }
  const misOps = ops.slice(0, 50);
  if (!lote.length && !misOps.length) return;
  enviando = true; pintarSync();
  try {
    const r = await api('lote', { inv: cfg.inv, registros: lote, ops: misOps });
    const ok = new Set(r.recibidos || []);
    cola.forEach((x) => { if (ok.has(x.uid)) { if (x.anulado) x.anulEnviado = true; else x.enviado = true; } });
    anulExt.forEach((a) => { if (ok.has(a.uid)) a.enviado = true; });
    ops = ops.slice(misOps.length);
    errorSync = ''; ultimoOk = Date.now();
    guardarCola();
  } catch (e) {
    errorSync = e.message;
    if (e.servidor && /cerrado|no existe/i.test(e.message)) { toast('✘ ' + e.message, 'error', 5000); inventarioTerminado(e.message); }
  } finally { enviando = false; pintarSync(); }
  if (pendientes() - fotosPend > 0 && !errorSync) setTimeout(enviar, 300);
}

async function estado(forzarCatalogo = false) {
  if (!cfg.inv) return;
  await enviar();
  try {
    const r = await api('estado', { inv: cfg.inv, ubic: ubicActual });
    inv = r.inv; LS.set(claveInv('inv'), inv);
    ubicaciones = aplicarOpsLocales(r.ubicaciones); LS.set(claveInv('ubic'), r.ubicaciones);
    vinculos = r.vinculos; LS.set('vinculos', vinculos);
    reconteo = r.reconteo || []; LS.set(claveInv('rec'), reconteo);
    recontados = new Set(r.recontados || []);
    contadosServidor = new Set((r.contados || []).map(String));
    aquiServidor = r.aqui || [];
    if (forzarCatalogo || inv.version !== cat.version || !cat.items.length) {
      const c = await api('catalogo', { inv: cfg.inv }, 60000);
      cat = { version: c.version, items: c.items }; LS.set(claveInv('cat'), cat);
    }
    armarMapa();
    errorSync = ''; ultimoOk = Date.now();
  } catch (e) {
    errorSync = e.message;
    if (e.servidor && /cerrado|no existe/i.test(e.message)) inventarioTerminado(e.message);
    if (forzarCatalogo && !cat.items.length) throw e;
  } finally { pintarSync(); pintarRonda(); refrescarPantalla(); }
}

function aplicarOpsLocales(lista) {
  let l = lista.slice();
  ops.forEach((o) => {
    if (o.op === 'ubic_add') o.nombres.forEach((n) => { if (!l.some((x) => x.toUpperCase() === n)) l.push(n); });
    if (o.op === 'ubic_del') l = l.filter((x) => x.toUpperCase() !== o.nombre);
    if (o.op === 'ubic_ren') l = l.map((x) => (x.toUpperCase() === o.de ? o.a : x));
  });
  return l.sort(ordenNatural);
}

function pintarSync() {
  const p = pendientes(), punto = $('pSync'), t = $('tSync');
  if (!cfg.inv) { punto.className = 'punto'; t.textContent = ''; return; }
  if (enviando || enviandoFotos) { punto.className = 'punto pend'; t.textContent = enviandoFotos && !enviando ? `enviando fotos (${fotosPend})…` : 'enviando…'; }
  else if (errorSync) { punto.className = 'punto error'; t.textContent = p ? p + ' sin enviar' : 'sin conexión'; }
  else if (p) { punto.className = 'punto pend'; t.textContent = p + ' por enviar'; }
  else { punto.className = 'punto ok'; t.textContent = 'al día'; }
}

function pintarRonda() {
  const b = $('bandaRonda');
  const enRec = inv && inv.ronda > 1 && reconteo.length;
  b.hidden = !enRec; $('mRec').hidden = !enRec;
  if (enRec) {
    const hechos = reconteo.filter((c) => recontados.has(c) || cola.some((r) => !r.anulado && r.cod === c && r.ronda >= inv.ronda)).length;
    b.textContent = `🔁 RECONTEO (ronda ${inv.ronda}): ${hechos} de ${reconteo.length} productos`;
    b.onclick = () => ir('pRec');
  }
}

function refrescarPantalla() {
  const vis = document.querySelector('.pantalla:not([hidden])');
  if (!vis) return;
  if (vis.id === 'pConteo') pintarConteo();
  if (vis.id === 'pUbic' && !editandoUbic) pintarUbicaciones();
  if (vis.id === 'pRec') pintarReconteo();
}

// ------------------------------------------------------------------ 3. ubicaciones
function ordenNatural(a, b) {
  const ra = /^([A-Za-z]*)(\d*)(.*)$/.exec(a), rb = /^([A-Za-z]*)(\d*)(.*)$/.exec(b);
  const la = ra[1].toUpperCase(), lb = rb[1].toUpperCase();
  if (la !== lb) return la < lb ? -1 : 1;
  const na = ra[2] === '' ? -1 : +ra[2], nb = rb[2] === '' ? -1 : +rb[2];
  if (na !== nb) return na - nb;
  return ra[3].localeCompare(rb[3]);
}

function pintarUbicaciones() {
  if (!inv) return ir('pInv');
  $('uTitulo').textContent = editandoUbic ? 'Toque una ubicación para cambiarla o borrarla' : '¿En qué ubicación está?';
  const f = $('uBuscar').value.trim().toUpperCase();
  const grid = $('gridUbic'); grid.innerHTML = ''; grid.classList.toggle('editando', editandoUbic);
  const lista = ubicaciones.filter((u) => !f || u.toUpperCase().includes(f));
  let letraAnt = null;
  lista.forEach((u) => {
    const letra = (/^[A-Za-z]+/.exec(u) || [''])[0].toUpperCase();
    if (lista.length > 12 && letra !== letraAnt) {
      const l = document.createElement('div'); l.className = 'letra'; l.textContent = letra ? 'Estante ' + letra : 'Otras'; grid.appendChild(l);
    }
    letraAnt = letra;
    const b = document.createElement('button'); b.type = 'button'; b.textContent = u;
    if (u === ubicActual) b.className = 'actual';
    b.onclick = () => (editandoUbic ? editarUbic(u) : elegirUbic(u));
    grid.appendChild(b);
  });
  if (f && !ubicaciones.some((u) => u.toUpperCase() === f) && !editandoUbic) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = '+ ' + f; b.className = 'actual';
    b.style.background = 'var(--verde)'; b.style.borderColor = 'var(--verde)';
    b.onclick = async () => { if (await confirmar('Nueva ubicación', `¿Crear la ubicación <b>${esc(f)}</b> y contar ahí?`)) { agregarUbics([f]); elegirUbic(f); } };
    grid.appendChild(b);
  }
  $('uVacio').hidden = ubicaciones.length > 0 || !!f;
  $('uEdicion').hidden = !editandoUbic;
  $('uEditar').hidden = editandoUbic;
  vistaGenerar();
}

function elegirUbic(u) {
  ubicActual = u; LS.set(claveInv('ubicActual'), u);
  $('uBuscar').value = ''; aquiServidor = [];
  toast('📍 Ubicación ' + u, 'ok', 1500);
  ir('pConteo');
  if (recPendiente) { const c = recPendiente; recPendiente = null; mostrarProducto(c, descDe(c)); volverRec = true; }
}

function agregarUbics(nombres) {
  nombres = nombres.map((n) => n.trim().toUpperCase()).filter((n) => n && !ubicaciones.some((x) => x.toUpperCase() === n));
  if (!nombres.length) return 0;
  ops.push({ op: 'ubic_add', nombres });
  ubicaciones = ubicaciones.concat(nombres).sort(ordenNatural);
  guardarCola(); enviar();
  return nombres.length;
}

async function editarUbic(u) {
  const r = await dialogo('Ubicación ' + u, 'Escriba el nombre nuevo o bórrela.',
    [{ t: 'Guardar nombre', v: 'ren', c: 'verde' }, { t: '🗑 Borrar ubicación', v: 'del', c: 'rojo' }, { t: 'Cancelar', v: null }],
    { valor: u, ph: 'Nombre' });
  if (!r.v) return;
  if (r.v === 'del') {
    const hay = cola.some((x) => !x.anulado && x.ubic === u);
    if (!await confirmar('Borrar ' + u, (hay ? '<b>Ya hay lecturas en esta ubicación.</b> Esas lecturas NO se borran. ' : '') + '¿Quitar la ubicación de la lista?')) return;
    ops.push({ op: 'ubic_del', nombre: u.toUpperCase() });
    ubicaciones = ubicaciones.filter((x) => x !== u);
    if (ubicActual === u) { ubicActual = ''; LS.set(claveInv('ubicActual'), ''); }
  } else {
    const a = r.txt.toUpperCase();
    if (!a || a === u.toUpperCase()) return;
    if (ubicaciones.some((x) => x.toUpperCase() === a)) return toast('Ya existe ' + a, 'error');
    ops.push({ op: 'ubic_ren', de: u.toUpperCase(), a });
    ubicaciones = ubicaciones.map((x) => (x === u ? a : x)).sort(ordenNatural);
    if (ubicActual === u) { ubicActual = a; LS.set(claveInv('ubicActual'), a); }
  }
  guardarCola(); enviar(); pintarUbicaciones();
}

function generarLista() {
  const est = Math.max(1, Math.min(26, parseInt($('gEst').value, 10) || 0));
  const niv = Math.max(1, Math.min(20, parseInt($('gNiv').value, 10) || 0));
  const l0 = (($('gLetra').value || 'A').toUpperCase().charCodeAt(0));
  const r = [];
  for (let e = 0; e < est; e++) {
    const code = l0 + e; if (code > 90) break;
    for (let n = 1; n <= niv; n++) r.push(String.fromCharCode(code) + n);
  }
  return r;
}
function vistaGenerar() {
  const l = generarLista();
  if (!l.length) { $('gVista').textContent = ''; return; }
  const ult = String.fromCharCode(l[l.length - 1].charCodeAt(0));
  $('gVista').textContent = `Crea ${l.length} ubicaciones: ${l[0]} … ${l[l.length - 1]} (estantes ${l[0][0]} a ${ult}).`;
}

// ------------------------------------------------------------------ 4. conteo
function buscarProductos(q) {
  const t = norm(q); if (!t) return [];
  const pal = t.split(' ');
  const r = [];
  for (const [c, d, n] of cat.busq) {
    if (pal.every((p) => n.includes(p))) { r.push({ cod: c, desc: d }); if (r.length >= 40) break; }
  }
  return r;
}

async function leerCodigo(txt, desdeCamara) {
  txt = String(txt || '').trim();
  if (!txt) return;
  $('qBuscar').value = '';
  $('resultados').innerHTML = '';
  // ¿Es una ubicación? (etiqueta de estante)
  const u = ubicaciones.find((x) => x.toUpperCase() === txt.toUpperCase());
  if (u && !mapa.has(claveCod(txt))) { pitido(true); elegirUbic(u); return; }
  const p = mapa.get(claveCod(txt));
  if (p) { pitido(true); mostrarProducto(p.cod, p.desc, { barra: p.via === 'vinculo' ? txt : '', nuevo: p.via === 'nuevo' }); return; }
  if (!desdeCamara && /\D/.test(txt)) {   // texto: buscar por nombre
    const res = buscarProductos(txt);
    pintarResultados(res, null);
    if (!res.length) $('resultados').innerHTML = `<p class="nota">No encontré «${esc(txt)}».</p>`;
    return;
  }
  pitido(false);
  codigoDesconocido(txt);
}

function pintarResultados(res, barraVincular) {
  const cont = $('resultados'); cont.innerHTML = '';
  res.forEach((p) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'item';
    b.innerHTML = `<span class="codigo">${esc(p.cod)}</span><span class="desc">${esc(p.desc)}</span>`;
    b.onclick = async () => {
      if (barraVincular) {
        if (!await confirmar('Vincular código', `El código de barras <b>${esc(barraVincular)}</b> quedará vinculado a:<br><br><b>${esc(p.cod)}</b> — ${esc(p.desc)}<br><br>La próxima vez se reconoce solo, en todos los celulares.`, 'Vincular', 'Cancelar')) return;
        ops.push({ op: 'vincular', barra: barraVincular, cod: p.cod, desc: p.desc, quien: cfg.nombre });
        vinculos.push([barraVincular, p.cod, p.desc]); LS.set('vinculos', vinculos); armarMapa(); guardarCola(); enviar();
        toast('✔ Código vinculado', 'ok');
      }
      cont.innerHTML = ''; $('qBuscar').value = '';
      mostrarProducto(p.cod, p.desc, { barra: barraVincular || '' });
    };
    cont.appendChild(b);
  });
}

async function codigoDesconocido(barra) {
  const v = await dialogo('Código no encontrado',
    `El código <b>${esc(barra)}</b> no está en la lista de productos.<br><br>Si es un producto de SAP con otro código de barras, búsquelo por nombre para vincularlo.`,
    [{ t: '🔗 Buscar por nombre y vincular', v: 'vin', c: 'verde' }, { t: '➕ Registrar como producto nuevo', v: 'nuevo' }, { t: 'Cancelar', v: null }]);
  if (v === 'vin') {
    const r = await dialogo('Buscar producto', 'Escriba parte del nombre del producto:', [{ t: 'Buscar', v: true, c: 'verde' }, { t: 'Cancelar', v: false }], { ph: 'Ej.: vaso 12 oz' });
    if (!r.v || !r.txt) return;
    const res = buscarProductos(r.txt);
    if (!res.length) { toast('No encontré «' + r.txt + '»', 'error'); return codigoDesconocido(barra); }
    pintarResultados(res, barra);
    $('resultados').insertAdjacentHTML('afterbegin', `<div class="aviso">Toque el producto al que pertenece el código ${esc(barra)}:</div>`);
  } else if (v === 'nuevo') {
    const r = await dialogo('Producto que no está en SAP', `Código <b>${esc(barra)}</b>. Escriba qué producto es:`,
      [{ t: 'Continuar', v: true, c: 'verde' }, { t: 'Cancelar', v: false }], { ph: 'Descripción del producto' });
    if (!r.v || !r.txt) return;
    mostrarProducto(barra, r.txt.toUpperCase(), { nuevo: true });
  }
}

function enReconteo(cod) { return inv && inv.ronda > 1 && reconteo.includes(String(cod)); }

function mostrarProducto(cod, desc, extra = {}) {
  prod = { cod: String(cod), desc, nuevo: !!extra.nuevo, barra: extra.barra || '' };
  $('tCod').textContent = prod.cod;
  $('tDesc').textContent = desc;
  $('tNuevo').hidden = !prod.nuevo;
  $('tVincular').hidden = !prod.barra;
  $('tVincular').textContent = prod.barra ? `Leído con el código de barras ${prod.barra} (vinculado)` : '';
  const ya = totalesAqui().filter((a) => a.cod === prod.cod);
  const aq = $('tAqui');
  if (ya.length) {
    aq.hidden = false;
    aq.innerHTML = '⚠ Ya contado en <b>' + esc(ubicActual) + '</b>: ' + ya.map((a) =>
      `<b>${fmt(a.cant)}</b> ${a.tipo !== 'CONTEO' ? '(' + a.tipo.toLowerCase() + ') ' : ''}<span class="mini">${esc(a.quien)}</span>`).join(' · ') +
      '<br><span class="mini">Lo que escriba ahora se SUMA.</span>';
  } else aq.hidden = true;
  const rec = $('tRec');
  if (inv && inv.ronda > 1) {
    rec.hidden = false;
    rec.textContent = enReconteo(prod.cod) ? `🔁 En reconteo: cuéntelo de nuevo en todas sus ubicaciones.` : 'Este producto no está en la lista de reconteo: se suma al primer conteo.';
  } else rec.hidden = true;
  fotosTarjeta = []; pintarFotosTarjeta();
  ponerTipo('CONTEO');
  $('tCant').value = ''; $('tCom').value = '';
  $('tarjeta').hidden = false; $('zonaLeer').hidden = true;
  setTimeout(() => { $('tCant').focus(); $('tarjeta').scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 60);
}

function ponerTipo(t) {
  tipo = t;
  document.querySelectorAll('.tipos button').forEach((b) => b.classList.toggle('activo', b.dataset.tipo === t));
  $('lCom').hidden = t === 'CONTEO';
  $('zFotos').hidden = t !== 'AVERIA';
}

function cerrarTarjeta() {
  prod = null; volverRec = false; fotosTarjeta = []; $('tarjeta').hidden = true; $('zonaLeer').hidden = false;
  if (cfg.lector) setTimeout(() => $('qBuscar').focus(), 50);
}

async function guardarLectura() {
  if (!prod) return;
  const s = $('tCant').value.trim().replace(',', '.');
  const n = Number(s);
  if (s === '' || !isFinite(n) || n < 0) { toast('Escriba una cantidad válida', 'error'); $('tCant').focus(); return; }
  if (n === 0 && !await confirmar('Cantidad cero', '¿Registrar <b>0</b> (buscado y no hay)?')) return;
  if (n > 100000 && !await confirmar('Cantidad muy grande', `¿Seguro que son <b>${fmt(n)}</b>?`)) return;
  let fotos = [];
  if (tipo === 'AVERIA') {
    if (!fotosTarjeta.length) {
      pitido(false);
      const v = await dialogo('Falta la foto', 'Para registrar una <b>avería</b> hay que tomar una foto del producto dañado como evidencia.',
        [{ t: '📷 Tomar foto', v: true, c: 'verde' }, { t: 'Cancelar', v: false }]);
      if (v) await fotoTarjeta();
      return;                                   // con la foto ya puesta, se toca GUARDAR otra vez
    }
    try { fotos = await guardarFotos(fotosTarjeta, prod.cod, ubicActual); }
    catch (e) { toast('✘ No se pudo guardar la foto en el celular: ' + (e.message || e), 'error', 5000); return; }
  }
  const r = {
    uid: uid(), fh: ahora(), contador: cfg.nombre, disp: cfg.disp, ubic: ubicActual, cod: prod.cod, desc: prod.desc,
    cant: n, tipo, com: tipo === 'CONTEO' ? '' : $('tCom').value.trim(), ronda: enReconteo(prod.cod) ? inv.ronda : 1,
    nuevo: prod.nuevo, barra: prod.barra, enviado: false, fotos,
  };
  cola.push(r); guardarCola();
  if (prod.nuevo) armarMapa();
  pitido(true);
  toast(`✔ ${fmt(n)} — ${prod.desc.slice(0, 40)}`, 'ok');
  const deLista = volverRec;
  cerrarTarjeta(); pintarConteo(); pintarRonda();
  enviar();
  if (deLista) { ir('pRec'); return; }          // vino de la lista de reconteo: volver a ella
  if (cfg.auto && !cfg.lector) setTimeout(() => abrirCamara(leerCodigo), 400);
}

/** Momento en que se registró una lectura: va dentro del uid (CEL-XXXXX-<ms en base 36>-<azar>). */
function tsDe(uid) {
  const p = String(uid || '').split('-');
  const n = p.length >= 2 ? parseInt(p[p.length - 2], 36) : NaN;
  return isFinite(n) ? n : 0;
}

/** Totales de la ubicación actual: servidor + lecturas locales que el servidor todavía no tiene.
 *  Cada total lleva los uid que lo forman (para poder corregirlo) y la hora de la última lectura. */
function totalesAqui() {
  const m = new Map();
  const enServidor = new Set();
  const anul = new Set(cola.filter((r) => r.anulado).map((r) => r.uid).concat(anulExt.map((a) => a.uid)));
  const local = new Map(cola.map((r) => [r.uid, r]));
  aquiServidor.forEach(([cod, t, cant, quien, ronda, uids, desc, fotos]) => {
    uids = uids || [];
    uids.forEach((u) => enServidor.add(u));
    const k = cod + '|' + t + '|' + ronda;
    const vivos = uids.filter((u) => !anul.has(u));
    const a = { cod, tipo: t, cant: Number(cant), quien, ronda, desc, uids: vivos, ts: Math.max(0, ...vivos.map(tsDe)), fotos: (fotos || []).slice() };
    if (uids.length && !vivos.length) { a.cant = 0; a.quien = ''; a.restado = true; }   // corregido/borrado: el servidor aún no lo sabe
    else uids.forEach((u) => { const r = local.get(u); if (r && r.anulado) { a.cant -= r.cant; a.restado = true; } });
    m.set(k, a);
  });
  cola.forEach((r) => {
    if (r.ubic !== ubicActual || r.anulado || enServidor.has(r.uid)) return;
    const k = r.cod + '|' + r.tipo + '|' + r.ronda;
    if (!m.has(k)) m.set(k, { cod: r.cod, tipo: r.tipo, cant: 0, quien: '', ronda: r.ronda, desc: r.desc, uids: [], ts: 0, fotos: [] });
    const a = m.get(k); a.cant += r.cant; a.uids.push(r.uid); a.ts = Math.max(a.ts, tsDe(r.uid));
    (r.fotos || []).forEach((f) => { if (!a.fotos.includes(f)) a.fotos.push(f); });
    if (!a.quien.includes(cfg.nombre)) a.quien = a.quien ? a.quien + ', ' + cfg.nombre : cfg.nombre;
  });
  return [...m.values()].filter((a) => a.uids.length && !(a.restado && Math.abs(a.cant) < 1e-9));
}

/** Anula todas las lecturas de un total (de este celular o de otros). */
function anularTotal(a) {
  const mias = new Map(cola.map((r) => [r.uid, r]));
  a.uids.forEach((u) => {
    const r = mias.get(u);
    if (r) { if (!r.anulado) { r.anulado = true; r.anulEnviado = false; } }
    else if (!anulExt.some((x) => x.uid === u)) anulExt.push({ uid: u, enviado: false });
  });
}

// ------------------------------------------------------------------ contraseña para corregir
// El Excel genera una contraseña al subir el stock. El celular solo recibe su huella (SHA-256 de "id|contraseña"),
// así la puede revisar sin internet. Después de escribirla bien, no se vuelve a pedir durante 3 minutos.
let claveOkHasta = 0;
async function huellaClave(txt) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inv.id + '|' + txt));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function pedirClave(que) {
  if (!inv || !inv.pinh) return true;                 // inventario sin contraseña (subido con un Excel anterior)
  if (Date.now() < claveOkHasta) return true;
  for (let intento = 0; intento < 3; intento++) {
    const r = await dialogo('🔒 Contraseña', `Para <b>${esc(que)}</b> se necesita la contraseña del encargado.` +
      (intento ? '<br><span class="msg error">Contraseña incorrecta. Intente otra vez.</span>' : ''),
      [{ t: 'Aceptar', v: true, c: 'verde' }, { t: 'Cancelar', v: false }], { ph: 'Contraseña', modo: 'numeric', clave: true });
    if (!r.v) return false;
    if (r.txt && await huellaClave(r.txt.trim()) === inv.pinh) { claveOkHasta = Date.now() + 3 * 60000; return true; }
    pitido(false);
  }
  toast('✘ Contraseña incorrecta', 'error', 3000);
  return false;
}

/** Registra una lectura nueva (usada al corregir). */
function nuevaLectura(a, ubic, cant, com, fotos) {
  const via = mapa.get(claveCod(a.cod))?.via;
  cola.push({ uid: uid(), fh: ahora(), contador: cfg.nombre, disp: cfg.disp, ubic, cod: a.cod, desc: a.desc,
    cant, tipo: a.tipo, com: a.tipo === 'CONTEO' ? '' : com, ronda: a.ronda, nuevo: via === 'nuevo', barra: '', enviado: false,
    fotos: a.tipo === 'AVERIA' ? (fotos || a.fotos || []).slice() : [] });
}

async function corregir(a) {
  const nombreTipo = a.tipo === 'CONTEO' ? '' : ` (${a.tipo.toLowerCase()})`;
  const otros = a.quien && a.quien.split(', ').some((q) => q !== cfg.nombre) ? `<br><span class="mini">Contado por: ${esc(a.quien)}</span>` : '';
  const nf = (a.fotos || []).length;
  const infoFoto = a.tipo === 'AVERIA' ? `<br><span class="mini">${nf ? '📷 ' + nf + (nf === 1 ? ' foto' : ' fotos') : '⚠ Sin foto de evidencia'}</span>` : '';
  const v = await dialogo('Corregir', `<b>${esc(a.cod)}</b> ${esc(a.desc)}<br>En <b>${esc(ubicActual)}</b>: <b>${fmt(a.cant)}</b>${nombreTipo}${otros}${infoFoto}`,
    [{ t: '✏ Cambiar cantidad', v: 'cant', c: 'verde' }, { t: '📍 Cambiar ubicación', v: 'ubic' }, { t: '🔄 Cambiar producto', v: 'prod' }]
      .concat(a.tipo === 'AVERIA' ? [{ t: '📷 Agregar foto', v: 'foto' }] : [])
      .concat([{ t: '🗑 Borrar', v: 'del', c: 'rojo' }, { t: 'Cancelar', v: null }]));
  if (!v) return;
  if (v !== 'foto' && !await pedirClave({ cant: 'cambiar la cantidad', ubic: 'cambiar la ubicación', prod: 'cambiar el producto', del: 'borrar' }[v])) return;
  const com = (cola.find((r) => a.uids.includes(r.uid) && r.com) || {}).com || '';
  if (v === 'prod') {
    const r = await dialogo('Cambiar producto', `Se registró <b>${fmt(a.cant)}</b> como<br><b>${esc(a.cod)}</b> ${esc(a.desc)}.<br>Escriba el código correcto:`,
      [{ t: 'Cambiar', v: true, c: 'verde' }, { t: 'Cancelar', v: false }], { ph: 'Código', modo: 'text' });
    if (!r.v || !r.txt) return;
    const p = mapa.get(claveCod(r.txt));
    if (!p) return toast('✘ Ese código no está en la lista de SAP', 'error', 3500);
    if (claveCod(p.cod) === claveCod(a.cod)) return;
    if (!await confirmar('Cambiar producto', `Pasar <b>${fmt(a.cant)}</b> de<br>${esc(a.cod)} ${esc(a.desc)}<br>a <b>${esc(p.cod)}</b> ${esc(p.desc)}?`, 'Cambiar', 'No')) return;
    anularTotal(a);
    nuevaLectura(Object.assign({}, a, { cod: String(p.cod), desc: p.desc, ronda: enReconteo(p.cod) ? inv.ronda : 1 }), ubicActual, a.cant, com);
    toast(`✔ Cambiado a ${p.cod}`, 'ok');
  } else if (v === 'foto') {
    const img = await tomarFoto();
    if (!img) return;
    let fids;
    try { fids = await guardarFotos([{ fid: 'F' + uid(), img }], a.cod, ubicActual); }
    catch (e) { return toast('✘ No se pudo guardar la foto en el celular', 'error', 5000); }
    anularTotal(a); nuevaLectura(a, ubicActual, a.cant, com, (a.fotos || []).concat(fids));
    toast('✔ Foto agregada', 'ok');
  } else if (v === 'cant') {
    const r = await dialogo('Cantidad correcta', `<b>${esc(a.desc)}</b> en ${esc(ubicActual)}.<br>Escriba la cantidad TOTAL correcta (reemplaza a ${fmt(a.cant)}):`,
      [{ t: 'Guardar', v: true, c: 'verde' }, { t: 'Cancelar', v: false }], { valor: String(a.cant), modo: 'decimal' });
    if (!r.v) return;
    const n = Number(r.txt.replace(',', '.'));
    if (r.txt === '' || !isFinite(n) || n < 0) return toast('Cantidad no válida', 'error');
    if (Math.abs(n - a.cant) < 1e-9) return;
    anularTotal(a); nuevaLectura(a, ubicActual, n, com);
    toast(`✔ Corregido: ${fmt(n)} — ${a.desc.slice(0, 30)}`, 'ok');
  } else if (v === 'ubic') {
    const r = await dialogo('Cambiar ubicación', `Mover <b>${fmt(a.cant)}</b> de ${esc(a.desc)}<br>de <b>${esc(ubicActual)}</b> a:`,
      [{ t: 'Mover', v: true, c: 'verde' }, { t: 'Cancelar', v: false }], { ph: 'Ej.: B2' });
    if (!r.v) return;
    const dest = r.txt.trim().toUpperCase();
    if (!dest || dest === ubicActual.toUpperCase()) return;
    let u = ubicaciones.find((x) => x.toUpperCase() === dest);
    if (!u) {
      if (!await confirmar('Ubicación nueva', `La ubicación <b>${esc(dest)}</b> no existe. ¿Crearla y mover ahí?`)) return;
      agregarUbics([dest]); u = dest;
    }
    anularTotal(a); nuevaLectura(a, u, a.cant, com);
    toast(`✔ Movido a ${u}`, 'ok');
  } else {
    if (!await confirmar('Borrar', `¿Borrar <b>${fmt(a.cant)}</b> de ${esc(a.desc)} en ${esc(ubicActual)}?`, 'Borrar', 'No')) return;
    anularTotal(a);
    toast('Borrado');
  }
  guardarCola(); pintarConteo(); pintarRonda(); enviar();
}

function descDe(cod) { const p = mapa.get(claveCod(cod)); return p ? p.desc : ''; }

function pintarConteo() {
  if (!inv) return;
  $('tUbic').textContent = ubicActual || '—';
  $('bUbic').hidden = !ubicActual;
  pintarTitulo();
  // progreso
  const total = cat.items.length;
  const todos = new Set([...contadosServidor, ...cola.filter((r) => !r.anulado).map((r) => r.cod)]);
  const cont = [...todos].filter((c) => mapa.get(claveCod(c))?.via === 'sap').length;
  const pct = total ? Math.round((cont / total) * 100) : 0;
  $('progBarra').style.width = pct + '%';
  $('progTxt').textContent = `${cont} de ${total} productos con conteo (${pct} %)`;
  // en esta ubicación
  // el último registrado arriba
  const lista = totalesAqui().map((a) => Object.assign(a, { desc: descDe(a.cod) || a.desc || '' })).sort((a, b) => b.ts - a.ts || a.desc.localeCompare(b.desc));
  const c = $('listaAqui'); c.innerHTML = '';
  if (!lista.length) c.innerHTML = '<p class="nota">Todavía no hay nada contado aquí.</p>';
  else c.insertAdjacentHTML('beforeend', '<p class="nota">Toque un producto para corregir la cantidad, cambiarlo de ubicación o borrarlo.</p>');
  lista.forEach((a) => {
    const d = document.createElement('div'); d.className = 'item tocable'; d.onclick = () => corregir(a);
    const etq = a.tipo === 'AVERIA' ? '<span class="etq rojo">AVERÍA</span> ' + (a.fotos.length ? `<span class="etq">📷 ${a.fotos.length}</span> ` : '<span class="etq rojo">SIN FOTO</span> ')
      : a.tipo === 'MUESTRA' ? '<span class="etq nar">MUESTRA</span> ' : '';
    const noSap = mapa.get(claveCod(a.cod))?.via === 'sap' || mapa.get(claveCod(a.cod))?.via === 'vinculo' ? '' : ' <span class="etq rojo">NO SAP</span>';
    d.innerHTML = `<div class="crece"><span class="codigo">${esc(a.cod)}</span>${etq}${a.ronda > 1 ? '<span class="etq verde">R' + a.ronda + '</span> ' : ''}${noSap}<span class="desc">${esc(a.desc)}</span><div class="mini">${esc(a.quien)}</div></div><div class="cant">${fmt(a.cant)}</div>`;
    c.appendChild(d);
  });
  $('aquiTot').textContent = lista.length ? lista.length + (lista.length === 1 ? ' producto' : ' productos') : '';
  if (cfg.lector && $('tarjeta').hidden && document.activeElement !== $('qBuscar')) $('qBuscar').focus();
}

// ------------------------------------------------------------------ 5. mis lecturas
function pintarLecturas() {
  const f = norm($('lFiltro').value);
  const c = $('listaLect'); c.innerHTML = '';
  const l = cola.slice().reverse().filter((r) => !f || norm(r.ubic + ' ' + r.cod + ' ' + r.desc).includes(f));
  if (!l.length) c.innerHTML = '<p class="nota">No hay lecturas.</p>';
  l.slice(0, 400).forEach((r) => {
    const d = document.createElement('div'); d.className = 'item' + (r.anulado ? ' anulado' : '');
    const est = r.anulado ? 'anulada' : r.enviado ? '✔ enviada' : '⏳ por enviar';
    const etq = r.tipo === 'AVERIA' ? '<span class="etq rojo">AVERÍA</span> ' + ((r.fotos || []).length ? `<span class="etq">📷 ${r.fotos.length}</span> ` : '') : r.tipo === 'MUESTRA' ? '<span class="etq nar">MUESTRA</span> ' : '';
    d.innerHTML = `<div class="crece"><span class="codigo">${esc(r.cod)}</span><span class="etq">${esc(r.ubic)}</span> ${etq}<span class="desc">${esc(r.desc)}</span><div class="mini">${esc(r.fh.slice(11, 16))} · ${est}${r.com ? ' · ' + esc(r.com) : ''}</div></div><div class="cant">${fmt(r.cant)}</div>`;
    if (!r.anulado) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'rojo'; b.textContent = 'Anular';
      b.onclick = async () => {
        if (!await confirmar('Anular lectura', `¿Anular <b>${fmt(r.cant)}</b> de ${esc(r.desc)} en ${esc(r.ubic)}?`, 'Anular', 'No')) return;
        if (!await pedirClave('anular una lectura')) return;
        r.anulado = true; r.anulEnviado = false; guardarCola(); enviar(); pintarLecturas(); toast('Lectura anulada');
      };
      d.appendChild(b);
    }
    c.appendChild(d);
  });
}

function respaldoCSV() {
  const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const filas = [['Fecha/hora', 'Contador', 'Ubicación', 'Código', 'Descripción', 'Cantidad', 'Tipo', 'Comentario', 'Ronda', 'Estado']];
  cola.forEach((r) => filas.push([r.fh, r.contador, r.ubic, r.cod, r.desc, r.cant, r.tipo, r.com, r.ronda, r.anulado ? 'ANULADA' : r.enviado ? 'ENVIADA' : 'PENDIENTE']));
  const csv = '﻿' + filas.map((f) => f.map(q).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `respaldo conteo ${cfg.inv} ${cfg.nombre}.csv`.replace(/[\\/:*?"<>|]/g, '-');
  document.body.appendChild(a); a.click(); a.remove();
}

// ------------------------------------------------------------------ 6. reconteo
let recPendiente = null;          // producto de la lista de reconteo que espera a que se elija ubicación
let volverRec = false;            // al guardar, volver a la lista de reconteo

function pintarReconteo() {
  const c = $('listaRec'); c.innerHTML = '';
  // lo recontado en ESTE celular (de otros celulares solo se sabe que ya se recontó)
  const miasDe = (cod) => cola.filter((r) => !r.anulado && r.cod === cod && inv && r.ronda >= inv.ronda);
  const lista = reconteo.map((cod) => { const mias = miasDe(cod); return { cod, mias, hecho: recontados.has(cod) || mias.length > 0 }; });
  const faltan = lista.filter((x) => !x.hecho), listos = lista.filter((x) => x.hecho);
  // los que faltan, arriba; los ya recontados, abajo
  [[faltan, `⏳ Faltan ${faltan.length}`], [listos, `✔ Ya recontados ${listos.length}`]].forEach(([grupo, titulo]) => {
    if (!grupo.length) return;
    c.insertAdjacentHTML('beforeend', `<h3>${titulo}</h3>`);
    grupo.forEach(({ cod, mias, hecho }) => pintarItemRec(c, cod, mias, hecho));
  });
}

function pintarItemRec(c, cod, mias, hecho) {
  {
    const porUbic = {};
    mias.forEach((r) => { const k = r.tipo === 'CONTEO' ? r.ubic : r.tipo.toLowerCase(); porUbic[k] = (porUbic[k] || 0) + Number(r.cant); });
    const detalle = Object.keys(porUbic).map((k) => `${esc(k)}: <b>${fmt(porUbic[k])}</b>`).join(' · ');
    const d = document.createElement('button'); d.type = 'button';
    d.className = 'item tocable' + (hecho ? ' ok' : '');
    d.innerHTML = `<div class="crece"><span class="codigo">${esc(cod)}</span><div class="desc">${esc(descDe(cod))}</div>` +
      (detalle ? `<div class="mini">Recontado aquí: ${detalle}</div>` : '') + `</div>` +
      `<div>${hecho ? '✔' : 'pendiente'}<div class="mini">Toque para contar</div></div>`;
    d.onclick = () => recontarDeLista(cod);
    c.appendChild(d);
  }
}

/** Tocar un producto de la lista de reconteo: se cuenta en la ubicación actual (o se elige una) y se escribe la cantidad. */
async function recontarDeLista(cod) {
  if (ubicActual) {
    const v = await dialogo('Reconteo', `<span class="codigo">${esc(cod)}</span> ${esc(descDe(cod))}<br><br>` +
      `¿En qué ubicación lo está contando?`,
      [{ t: `📍 En ${ubicActual}`, v: 'aqui', c: 'verde' }, { t: '📍 Otra ubicación', v: 'otra' }, { t: 'Cancelar', v: null }]);
    if (v === 'aqui') { ir('pConteo'); mostrarProducto(cod, descDe(cod)); volverRec = true; return; }
    if (v !== 'otra') return;
  }
  recPendiente = cod;
  toast('Elija la ubicación donde está el producto', 'ok', 2500);
  ir('pUbic');
}

// ------------------------------------------------------------------ 7. acta de finalización: firmas
let acta = null;

async function cargarActas() {
  const c = $('listaActas');
  c.innerHTML = '<p class="nota">Buscando actas…</p>';
  try {
    const r = await api('actas');
    if (!r.actas.length) { c.innerHTML = '<p class="nota">No hay actas para firmar. El auditor debe presionar «PEDIR FIRMAS» en el Excel.</p>'; return; }
    c.innerHTML = '';
    r.actas.forEach((a) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'item';
      const listo = a.firmadas >= a.participantes;
      b.innerHTML = `<b>${esc(a.sucursal)}</b> — ${esc(a.fecha)}<br><span class="mini">${a.firmadas} de ${a.participantes} firmas${listo ? ' ✔ completa' : ''}</span>`;
      b.onclick = () => abrirActa(a.id);
      c.appendChild(b);
    });
  } catch (e) { c.innerHTML = `<p class="msg error">✘ ${esc(e.message)}</p>`; }
}

async function abrirActa(id) {
  ir('pActa');
  $('actaDatos').innerHTML = '<p class="nota">⏳ Abriendo el acta… puede tardar hasta un minuto.</p>';
  $('actaListas').innerHTML = ''; $('actaPart').innerHTML = '';
  try {
    const r = await api('acta', { inv: id });
    acta = r.acta; pintarActa();
  } catch (e) { $('actaDatos').innerHTML = `<p class="msg error">✘ ${esc(e.message)}</p>`; }
}

function pintarActa() {
  if (!acta) return;
  const d = acta.datos;
  const fila = (k, v) => (v ? `<div><span class="nota">${k}:</span> <b>${esc(v)}</b></div>` : '');
  $('actaDatos').innerHTML = fila('Sucursal', d.sucursal) + fila('Fecha', d.fecha) + fila('Hora de finalización', d.hora_fin) +
    fila('Proceso', d.proceso) + fila('Total de ítems inventariados', d.total) + fila('Diferencias encontradas', d.diferencias) +
    (d.observaciones ? `<div class="nota">Observaciones: ${esc(d.observaciones)}</div>` : '');
  const lista = (titulo, l) => {
    if (!l.length) return '';
    const filas = l.map(([c, de, n]) => `<div class="item"><div class="crece"><span class="codigo">${esc(c)}</span><span class="desc">${esc(de)}</span></div><div class="cant">${esc(n)}</div></div>`).join('');
    return `<details class="caja"><summary><b>${titulo}</b> (${l.length})</summary><div class="lista compacta">${filas}</div></details>`;
  };
  $('actaListas').innerHTML = lista('Faltantes injustificados', acta.fi) + lista('Faltantes justificados', acta.fj) + lista('Sobrantes', acta.so);
  const c = $('actaPart'); c.innerHTML = '';
  acta.participantes.forEach((p) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'item' + (p.firmado ? ' ok' : '');
    const est = p.firmado ? `✔ Firmó ${esc(p.fh.slice(0, 16))}` : p.vieja ? '⚠ El acta cambió: debe firmar de nuevo' : 'Toque para firmar';
    b.innerHTML = `<div class="crece"><b>${esc(p.nombre)}</b><div class="mini">${esc(p.cargo)}</div><div class="mini">${est}</div></div>`;
    b.onclick = () => pedirFirma(p);
    c.appendChild(b);
  });
}

async function pedirFirma(p) {
  if (p.firmado && !await confirmar('Ya firmó', `<b>${esc(p.nombre)}</b> ya firmó esta acta. ¿Firmar de nuevo (reemplaza la firma)?`)) return;
  if (!await confirmar('Firmar acta', `Yo, <b>${esc(p.nombre)}</b> (${esc(p.cargo)}), revisé el acta de <b>${esc(acta.datos.sucursal)}</b> del ${esc(acta.datos.fecha)} y estoy de acuerdo con su contenido.`, 'Sí, voy a firmar', 'Cancelar')) return;
  const img = await capturarFirma(p);
  if (!img) return;
  toast('Enviando firma…', '', 60000);
  try {
    await api('firmar', { inv: acta.id, version: acta.version, nombre: p.nombre, img, fh: ahora(), disp: cfg.disp }, 30000);
    toast('✔ Firma guardada: ' + p.nombre, 'ok', 3000);
    const r = await api('acta', { inv: acta.id }); acta = r.acta; pintarActa();
  } catch (e) {
    toast('✘ ' + e.message, 'error', 6000);
    if (e.servidor && /cambió/.test(e.message)) abrirActa(acta.id);
  }
}

/** Abre el recuadro para firmar. Devuelve la firma como PNG (data URL) recortada, o null si cancela. */
function capturarFirma(p) {
  return new Promise((resolver) => {
    $('fNombre').textContent = p.nombre; $('fCargo').textContent = p.cargo;
    $('firma').hidden = false;
    const cv = $('fLienzo'), ctx = cv.getContext('2d');
    const esc2 = Math.min(window.devicePixelRatio || 1, 2);
    const ancho = cv.clientWidth, alto = cv.clientHeight;
    cv.width = Math.round(ancho * esc2); cv.height = Math.round(alto * esc2);
    ctx.setTransform(esc2, 0, 0, esc2, 0, 0);
    ctx.lineWidth = 2.6; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0b1f4d';
    let caja = null, dibujando = false, ult = null;
    const pos = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const marcar = (q) => { caja = caja ? { x0: Math.min(caja.x0, q.x), y0: Math.min(caja.y0, q.y), x1: Math.max(caja.x1, q.x), y1: Math.max(caja.y1, q.y) } : { x0: q.x, y0: q.y, x1: q.x, y1: q.y }; };
    cv.onpointerdown = (e) => { e.preventDefault(); cv.setPointerCapture(e.pointerId); dibujando = true; ult = pos(e); marcar(ult);
      ctx.beginPath(); ctx.arc(ult.x, ult.y, 1.2, 0, 7); ctx.fillStyle = ctx.strokeStyle; ctx.fill(); };
    cv.onpointermove = (e) => { if (!dibujando) return; e.preventDefault(); const q = pos(e);
      ctx.beginPath(); ctx.moveTo(ult.x, ult.y); ctx.lineTo(q.x, q.y); ctx.stroke(); ult = q; marcar(q); };
    cv.onpointerup = cv.onpointercancel = () => { dibujando = false; };
    const limpiar = () => { ctx.clearRect(0, 0, ancho, alto); caja = null; };
    const fin = (v) => { $('firma').hidden = true; cv.onpointerdown = cv.onpointermove = cv.onpointerup = cv.onpointercancel = null; resolver(v); };
    limpiar();
    $('fBorrar').onclick = limpiar;
    $('fCancelar').onclick = () => fin(null);
    $('fGuardar').onclick = () => {
      if (!caja || (caja.x1 - caja.x0 < 25 && caja.y1 - caja.y0 < 25)) { toast('Firme dentro del recuadro', 'error'); return; }
      // recortar al trazo (con margen) y achicar para que pese poco
      const m = 6, x0 = Math.max(0, caja.x0 - m), y0 = Math.max(0, caja.y0 - m);
      const w = Math.min(ancho, caja.x1 + m) - x0, h = Math.min(alto, caja.y1 + m) - y0;
      let url = '';
      for (const max of [600, 450, 320]) {
        const o = document.createElement('canvas');
        o.width = Math.max(1, Math.round(Math.min(max, w * 1.5))); o.height = Math.max(1, Math.round(h * o.width / w));
        o.getContext('2d').drawImage(cv, x0 * esc2, y0 * esc2, w * esc2, h * esc2, 0, 0, o.width, o.height);
        url = o.toDataURL('image/png');
        if (url.length < 45000) break;
      }
      fin(url);
    };
  });
}

// ------------------------------------------------------------------ cámara
let camStream = null, camActiva = false;
const FORMATOS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'codabar', 'qr_code', 'data_matrix'];

async function abrirCamara(alLeer, texto = 'Apunte al código de barras') {
  if (!('BarcodeDetector' in window)) {
    await dialogo('Cámara no disponible', 'Este navegador no puede leer códigos con la cámara.<br><br>Use <b>Google Chrome</b> actualizado en Android, o escriba el código / use un lector Bluetooth.', [{ t: 'Entendido', v: 1, c: 'verde' }]);
    return;
  }
  let det;
  try {
    const sop = await BarcodeDetector.getSupportedFormats();
    det = new BarcodeDetector({ formats: FORMATOS.filter((f) => sop.includes(f)) });
  } catch (e) { det = new BarcodeDetector(); }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) {
    toast('No se pudo abrir la cámara: dé permiso a la cámara en Chrome', 'error', 4000); return;
  }
  const v = $('video'); v.srcObject = camStream; $('camTxt').textContent = texto;
  $('cam').hidden = false; camActiva = true;
  try { await v.play(); } catch (e) {}
  const pista = camStream.getVideoTracks()[0];
  const cap = pista.getCapabilities ? pista.getCapabilities() : {};
  $('camLuz').hidden = !cap.torch; let luz = false;
  $('camLuz').onclick = () => { luz = !luz; pista.applyConstraints({ advanced: [{ torch: luz }] }).catch(() => {}); };
  let ultimo = '', veces = 0;
  const ciclo = async () => {
    if (!camActiva) return;
    try {
      if (v.readyState >= 2) {
        const r = await det.detect(v);
        if (r.length) {
          const val = r[0].rawValue;
          veces = val === ultimo ? veces + 1 : 1; ultimo = val;
          if (veces >= 2 || /^(ean|upc)/.test(r[0].format)) { cerrarCamara(); alLeer(val, true); return; }
        }
      }
    } catch (e) {}
    setTimeout(ciclo, 90);
  };
  ciclo();
}
function cerrarCamara() {
  camActiva = false; $('cam').hidden = true;
  if (camStream) camStream.getTracks().forEach((t) => t.stop());
  camStream = null;
}

// ------------------------------------------------------------------ eventos
function eventos() {
  $('bGuardarCfg').onclick = guardarConfig;
  $('bRecargarInv').onclick = cargarInventarios;
  $('bMenu').onclick = () => {
    $('mInfo').innerHTML = inv ? `<b>${esc(inv.sucursal)}</b> · ${esc(inv.fecha)}<br>${esc(cfg.nombre)} · ${esc(cfg.disp)} · v${VERSION_APP}` : 'v' + VERSION_APP;
    $('optAuto').checked = !!cfg.auto; $('optLector').checked = !!cfg.lector;
    $('mCambiarInv').hidden = fijo();
    if (fijo()) $('mInfo').insertAdjacentHTML('beforeend', '<br>🔒 Fijo en esta sucursal hasta que se finalice el inventario');
    $('menu').hidden = false;
  };
  $('menu').onclick = (e) => { if (e.target.id === 'menu') $('menu').hidden = true; };
  $('mCerrar').onclick = () => ($('menu').hidden = true);
  document.querySelectorAll('[data-ir]').forEach((b) => (b.onclick = () => {
    if ((b.dataset.ir === 'pConteo' || b.dataset.ir === 'pUbic' || b.dataset.ir === 'pLect') && !inv) return ir('pInv');
    ir(b.dataset.ir);
  }));
  $('mSync').onclick = async () => { $('menu').hidden = true; toast('Sincronizando…'); await estado(); toast(errorSync ? '✘ ' + errorSync : '✔ Al día', errorSync ? 'error' : 'ok'); };
  $('optAuto').onchange = (e) => { cfg.auto = e.target.checked; LS.set('cfg', cfg); };
  $('optLector').onchange = (e) => { cfg.lector = e.target.checked; LS.set('cfg', cfg); };
  $('mCompartir').onclick = async () => {
    const url = linkConfig();
    const txt = 'Abra este link en Chrome para configurar el conteo de inventario:';
    if (navigator.share) { try { await navigator.share({ title: 'Conteo de inventario', text: txt, url }); return; } catch (e) { if (e.name === 'AbortError') return; } }
    try { await navigator.clipboard.writeText(url); toast('Link copiado: péguelo en WhatsApp', 'ok', 3000); }
    catch (e) { dialogo('Link de configuración', `<input value="${esc(url)}" readonly onclick="this.select()">`, [{ t: 'Cerrar', v: 1 }]); }
  };

  $('bUbic').onclick = () => ir('pUbic');
  $('uBuscar').oninput = pintarUbicaciones;
  $('uBuscar').onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    const f = $('uBuscar').value.trim().toUpperCase(); if (!f) return;
    const u = ubicaciones.find((x) => x.toUpperCase() === f);
    if (u) elegirUbic(u); else pintarUbicaciones();
  };
  $('uCam').onclick = () => abrirCamara((t) => {
    const u = ubicaciones.find((x) => x.toUpperCase() === t.trim().toUpperCase());
    if (u) { pitido(true); elegirUbic(u); } else { pitido(false); $('uBuscar').value = t.trim().toUpperCase(); pintarUbicaciones(); toast('Ubicación no está en la lista', 'error'); }
  }, 'Apunte a la etiqueta de la ubicación');
  $('uEditar').onclick = () => { editandoUbic = true; pintarUbicaciones(); };
  $('uListo').onclick = () => { editandoUbic = false; pintarUbicaciones(); };
  ['gEst', 'gNiv', 'gLetra'].forEach((id) => ($(id).oninput = vistaGenerar));
  $('gCrear').onclick = async () => {
    const l = generarLista();
    const nuevas = l.filter((n) => !ubicaciones.some((x) => x.toUpperCase() === n));
    if (!nuevas.length) return toast('Esas ubicaciones ya existen');
    if (!await confirmar('Crear ubicaciones', `Se crean <b>${nuevas.length}</b>: ${esc(nuevas.slice(0, 12).join(', '))}${nuevas.length > 12 ? '…' : ''}`)) return;
    agregarUbics(nuevas); toast(`✔ ${nuevas.length} ubicaciones creadas`, 'ok'); pintarUbicaciones();
  };
  $('uAgregar').onclick = () => {
    const n = $('uNueva').value.trim(); if (!n) return;
    if (agregarUbics([n])) { toast('✔ ' + n.toUpperCase() + ' agregada', 'ok'); $('uNueva').value = ''; pintarUbicaciones(); }
    else toast('Ya existe', 'error');
  };

  $('bEscanear').onclick = () => abrirCamara(leerCodigo);
  $('camCerrar').onclick = cerrarCamara;
  $('bBuscar').onclick = () => leerCodigo($('qBuscar').value, false);
  $('qBuscar').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); leerCodigo($('qBuscar').value, false); } };
  $('qBuscar').oninput = () => {
    const t = $('qBuscar').value.trim();
    if (t.length >= 3 && /\D/.test(t)) pintarResultados(buscarProductos(t), null); else $('resultados').innerHTML = '';
  };
  document.querySelectorAll('.tipos button').forEach((b) => (b.onclick = () => ponerTipo(b.dataset.tipo)));
  $('tCant').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); guardarLectura(); } };
  $('bGuardar').onclick = guardarLectura;
  $('bCancelar').onclick = cerrarTarjeta;
  $('bFoto').onclick = fotoTarjeta;

  $('bRecargarActas').onclick = cargarActas;
  $('bRecargarActa').onclick = () => acta && abrirActa(acta.id);
  $('lFiltro').oninput = pintarLecturas;
  $('bRespaldo').onclick = respaldoCSV;

  window.addEventListener('online', () => estado());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) estado(); });
  setInterval(() => { if (!document.hidden && pendientes()) enviar(); }, 8000);
  setInterval(() => { if (!document.hidden && inv) estado(); }, 40000);
  window.addEventListener('beforeunload', (e) => { if (pendientes() && !navigator.onLine) { e.preventDefault(); e.returnValue = ''; } });
}

// ------------------------------------------------------------------ inicio
function iniciar() {
  eventos();
  const deLink = leerLinkConfig();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  pintarSync();
  contarFotos().then(() => { if (fotosPend) enviarFotos(); });
  if (!cfg.url || !cfg.nombre) { ir('pConfig'); if (deLink) { $('cMsg').textContent = 'Servidor configurado. Escriba su nombre y toque CONECTAR.'; $('cMsg').className = 'msg ok'; } return; }
  if (!cfg.inv) return ir('pInv');
  cargarLocal();
  if (inv && cat.items.length) { ir(ubicActual ? 'pConteo' : 'pUbic'); estado(); }
  else abrirInventario(cfg.inv);
}
iniciar();
