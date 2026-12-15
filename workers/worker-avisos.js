// ============================================================
//  Café Torrons · Avisos a la app Torrons Cocina (Cloudflare Worker)
//  Cada minuto (y cuando la tienda lo pide) revisa los pedidos en Firebase:
//   - confirma pagos con Paggo (por medio del Worker torrons-pagos)
//   - cancela pedidos con tarjeta que no se pagan en 5 minutos
//   - manda el aviso con voz al teléfono (Firebase Cloud Messaging)
//   - cancelaciones: sin pagar → se cancela y avisa 1 vez; pagado → avisa 3 veces
//  Secretos: FIREBASE_SA (cuenta de servicio de Firebase)
//  Enlace de servicio: PAGOS → torrons-pagos
// ============================================================

const RTDB = 'https://cafe-torrons-default-rtdb.firebaseio.com';
const TOPIC = 'cocina';
const MIN_PAGO = 5; // minutos para pagar con tarjeta

// ================= Avisos a la app (Firebase Cloud Messaging) =================
let tokenCache = { valor: null, vence: 0 };

function b64url(buf) {
  const bytes = typeof buf === 'string' ? new TextEncoder().encode(buf) : new Uint8Array(buf);
  let bin = ''; bytes.forEach(b => bin += String.fromCharCode(b));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function tokenGoogle(env) {
  if (tokenCache.valor && Date.now() < tokenCache.vence) return tokenCache.valor;
  const sa = JSON.parse(env.FIREBASE_SA);
  const ahora = Math.floor(Date.now() / 1000);
  const cab = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const cuerpo = b64url(JSON.stringify({
    iss: sa.client_email, aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600,
    scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform'
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), ch => ch.charCodeAt(0));
  const llave = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const firma = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', llave, new TextEncoder().encode(cab + '.' + cuerpo));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + cab + '.' + cuerpo + '.' + b64url(firma)
  });
  const d = await r.json();
  if (!d.access_token) throw new Error('Google no dio token: ' + JSON.stringify(d));
  tokenCache = { valor: d.access_token, vence: Date.now() + 50 * 60000, proyecto: sa.project_id };
  return d.access_token;
}

async function db(env, ruta, opt = {}) {
  const t = await tokenGoogle(env);
  const sep = ruta.includes('?') ? '&' : '?';
  return fetch(RTDB + '/' + ruta + sep + 'access_token=' + t, opt);
}

// Reclama el aviso para no mandarlo dos veces (escritura condicional con ETag)
async function reclamar(env, ruta) {
  const r = await db(env, ruta + '.json', { headers: { 'X-Firebase-ETag': 'true' } });
  const etag = r.headers.get('ETag');
  const v = await r.json();
  if (v !== null) return false;
  const w = await db(env, ruta + '.json', { method: 'PUT', headers: { 'if-match': etag }, body: JSON.stringify(Date.now()) });
  return w.ok;
}

async function enviarPush(env, data, tema = TOPIC) {
  const t = await tokenGoogle(env);
  const proyecto = tokenCache.proyecto || 'cafe-torrons';
  const limpio = {}; Object.keys(data).forEach(k => { if (data[k] != null) limpio[k] = String(data[k]).slice(0, 1500); });
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${proyecto}/messages:send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
    body: JSON.stringify({ message: { topic: tema, data: limpio, android: { priority: 'HIGH', ttl: '900s' } } })
  });
  return r.ok;
}

// Prefijo de llave de Firebase para una hora (las llaves push() van ordenadas por tiempo)
function prefijoLlave(ms) {
  const C = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
  let s = '';
  for (let i = 0; i < 8; i++) { s = C.charAt(ms % 64) + s; ms = Math.floor(ms / 64); }
  return s;
}

const METODOS = { delivery: '🛵 Delivery', pickup: '🏪 Retiro en local', cash: '🛵 Envío contra entrega' };
const q = n => 'Q' + (Number(n) || 0).toFixed(2);

function datosPedido(key, o) {
  const c = o.cliente || {};
  const items = Object.values(o.items || {});
  const lineas = items.map(it => {
    let l = `${it.extra ? '  + ' : ''}${it.cant} x ${it.nombre}`;
    if (it.detalle && it.detalle.length) l += '\n    ' + it.detalle.join(', ');
    if (it.nota) l += '\n    ' + it.nota;
    return l;
  });
  const dir = [c.calle, c.colonia, c.zona ? 'Zona ' + String(c.zona).replace(/^zona\s*/i, '') : ''].filter(Boolean).join(', ');
  let tel = String(c.tel || '').replace(/\D/g, '');
  if (tel.length === 8) tel = '502' + tel;
  const pago = o.pago ? (o.pago.estado === 'pagado' ? '💳 Pagado con tarjeta' : '💳 Tarjeta pendiente') : '💵 Pago manual';
  const cuerpo = [
    `${METODOS[o.metodo] || o.metodo || ''} · ${pago} · Total ${q(o.pago && o.pago.monto || o.subtotal)}`,
    c.tel ? '📞 ' + c.tel : '',
    dir ? '📍 ' + dir : '',
    '',
    ...lineas
  ].filter((x, i) => x !== '' || i === 3).join('\n');
  const mapa = c.maps && /^https:\/\//.test(c.maps) ? c.maps
    : (dir ? 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(dir + ', Guatemala') : '');
  const nombre = c.nombre || 'un cliente';
  return {
    tipo: 'pedido', key,
    titulo: `🔔 Pedido de ${nombre} · ${items.filter(i => !i.extra).length} producto(s)`,
    cuerpo,
    wa: tel ? 'https://wa.me/' + tel : '',
    mapa,
    voz: `¡Llegó un pedido nuevo de ${nombre}! ${o.metodo === 'pickup' ? 'Es para retirar en el local.' : 'Es para delivery.'} Por favor prepáralo e imprime la comanda.`
  };
}

// Minutos de cocina del pedido: el plato más lento (se cocinan a la vez) + 1 min por cada plato extra
const PREP_ID = { '1': 4, '11': 14, '13': 12, '12': 11, '28': 10, '9': 8, '10': 6, combo_papas: 10, combo_cafe: 4 };
const PREP_CATEGORIA = { churrasco: 10, hotdog: 6, otros: 8, papas: 10, bebidas: 4, turrones: 1, crea: 10 };
// Minutos de cocina del pedido: lo más lento (todo se cocina a la vez, incluidas las papas del combo)
// + 1 min por cada plato principal adicional
function minutosPreparacion(o, prep) {
  const items = Object.values(o.items || {});
  if (!items.length) return 5;
  const min = items.map(i => {
    const id = String(i.id || '');
    if (prep[id] != null) return Number(prep[id]) || 0;
    if (PREP_ID[id] != null) return PREP_ID[id];
    if (i.extra) return /^combo_/.test(id) ? 0 : 0; // bebidas del combo: listas al instante
    if (i.detalle || /crea/i.test(i.nombre || '')) return Number(prep.crea) || PREP_CATEGORIA.crea;
    return PREP_CATEGORIA[i.cat] || 8;
  });
  const principales = items.filter(i => !i.extra).reduce((a, i) => a + (Number(i.cant) || 1), 0);
  return Math.min(40, Math.max(...min) + Math.max(0, principales - 1));
}

// Crea el viaje solo si todavía no existe (escritura condicional con ETag)
async function crearEntrega(env, key, o, prep) {
  const c = o.cliente || {};
  const env_ = Number(c.envio) > 0 ? Number(c.envio) : 30;
  // Pedidos con ivaEnv: el envío del cliente incluye 12% de IVA; el motorista recibe el 100% de la tarifa (sin IVA)
  const mot_ = String(c.ivaEnv || '') === '1' ? Math.round(env_ / 1.12 * 100) / 100 : env_;
  const r = await db(env, `entregas/${key}.json`, { headers: { 'X-Firebase-ETag': 'true' } });
  const etag = r.headers.get('ETag');
  if ((await r.json()) !== null) return null;
  const entrega = {
    estado: 'disponible', creado: Date.now(), codigo: key.slice(-5).toUpperCase(),
    zona: c.zona || '', colonia: c.colonia || '', km: Number(c.km) || 0, metodo: o.metodo, prepMin: prep,
    pago: o.metodo === 'delivery' ? mot_ : 0, cobrar: o.metodo === 'cash' ? env_ : 0, iva: o.metodo === 'cash' ? Math.round((env_ - mot_) * 100) / 100 : 0, auto: true
  };
  const w = await db(env, `entregas/${key}.json`, { method: 'PUT', headers: { 'if-match': etag }, body: JSON.stringify(entrega) });
  if (!w.ok) return null;
  let tel = String(c.tel || '').replace(/\D/g, ''); if (tel.length === 8) tel = '502' + tel;
  await db(env, `entregasPrivado/${key}.json`, { method: 'PUT', body: JSON.stringify({
    cliente: c.nombre || '', tel: c.tel || '', direccion: [c.calle, c.colonia, c.zona].filter(Boolean).join(', '),
    lat: Number(c.lat) || 0, lng: Number(c.lng) || 0,
    mapa: c.lat ? `https://www.google.com/maps/dir/?api=1&destination=${c.lat},${c.lng}` : (c.maps || ''),
    wa: tel ? 'https://wa.me/' + tel : '', productos: Object.values(o.items || {}).filter(i => !i.extra).length
  }) });
  return entrega;
}

async function revisarPedidos(env) {
  if (!env.FIREBASE_SA) return { error: 'Falta FIREBASE_SA' };
  const desde = prefijoLlave(Date.now() - 6 * 3600000);
  const filtro = `orderBy=%22%24key%22&startAt=%22${desde}%22`;
  const [rp, rs, re, rc] = await Promise.all([db(env, 'pedidos.json?' + filtro), db(env, 'seguimiento.json?' + filtro), db(env, 'entregas.json?' + filtro), db(env, 'config.json')]);
  const config = (await rc.json()) || {};
  const pedidos = (await rp.json()) || {};
  const seg = (await rs.json()) || {};
  const entregas = (await re.json()) || {};
  const res = { revisados: 0, avisos: 0 };

  for (const key of Object.keys(pedidos)) {
    const o = pedidos[key]; if (!o || typeof o !== 'object') continue;
    res.revisados++;
    const s = seg[key] || {};
    let cancelado = o.estado === 'cancelado' || s.etapa === 'cancelado';
    const porFaltaDePago = cancelado && s.motivo === 'sin_pago';
    const nombre = (o.cliente || {}).nombre || 'un cliente';

    // 1) pago con tarjeta pendiente → preguntar a Paggo por medio de torrons-pagos (máx. 3 horas).
    //    También se revisan los cancelados por falta de pago: si pagó tarde, el pedido revive.
    if (o.pago && o.pago.estado !== 'pagado' && (o.pago.linkId || o.pago.link) && (!cancelado || porFaltaDePago) && (o.ts || 0) > Date.now() - 3 * 3600000 && env.PAGOS) {
      try {
        const qs = o.pago.linkId ? 'linkId=' + o.pago.linkId : 'link=' + encodeURIComponent(o.pago.link);
        const r = await env.PAGOS.fetch('https://torrons-pagos/pago?' + qs, { headers: { Origin: 'https://torronsgt.pages.dev' } });
        const d = await r.json();
        if (d && d.pagado) {
          await db(env, `pedidos/${key}/pago.json`, { method: 'PATCH', body: JSON.stringify({ estado: 'pagado', fechaPago: new Date().toISOString(), pagadoTs: Date.now() }) });
          o.pago.estado = 'pagado';
          if (porFaltaDePago) {
            await db(env, `pedidos/${key}.json`, { method: 'PATCH', body: JSON.stringify({ estado: 'pendiente' }) });
            await db(env, `seguimiento/${key}.json`, { method: 'PATCH', body: JSON.stringify({ etapa: 'recibido', motivo: null }) });
            o.estado = 'pendiente'; s.etapa = 'recibido'; cancelado = false;
          }
        }
      } catch (e) {}
    }

    // 1b) con tarjeta y sin pagar después de 5 minutos → se cancela solo
    if (!cancelado && o.pago && o.pago.estado !== 'pagado' && !o.impreso && (!s.etapa || s.etapa === 'recibido') && !(s.cancelacion || {}).estado
        && Date.now() - (o.ts || 0) > MIN_PAGO * 60000) {
      await db(env, `pedidos/${key}.json`, { method: 'PATCH', body: JSON.stringify({ estado: 'cancelado' }) });
      await db(env, `seguimiento/${key}.json`, { method: 'PATCH', body: JSON.stringify({ etapa: 'cancelado', motivo: 'sin_pago' }) });
      cancelado = true;
    }

    // 2) pedido listo para cocina → aviso
    const listo = !cancelado && !o.impreso && (!s.etapa || s.etapa === 'recibido') && (!o.pago || o.pago.estado === 'pagado');
    if (listo && !o.notificado && await reclamar(env, `pedidos/${key}/notificado`)) {
      if (await enviarPush(env, datosPedido(key, o))) res.avisos++;
    }

    // 3) ya se imprimió en otro aparato → callar la alarma del teléfono
    if (o.notificado && (o.impreso || cancelado || (s.etapa && s.etapa !== 'recibido')) && !o.avisoDetener && await reclamar(env, `pedidos/${key}/avisoDetener`)) {
      await enviarPush(env, { tipo: 'detener', key });
    }

    // 4) el cliente canceló: sin pagar → se cancela solo y avisa 1 vez; pagado → avisa 3 veces (reembolso)
    const cx = s.cancelacion || {};
    if (cx.estado === 'solicitada' && !cx.notificado && await reclamar(env, `seguimiento/${key}/cancelacion/notificado`)) {
      const pagado = !!(o.pago && o.pago.estado === 'pagado');
      if (!pagado && !o.impreso) {
        await db(env, `pedidos/${key}.json`, { method: 'PATCH', body: JSON.stringify({ estado: 'cancelado' }) });
        await db(env, `seguimiento/${key}.json`, { method: 'PATCH', body: JSON.stringify({ etapa: 'cancelado', 'cancelacion/estado': 'aceptada' }) });
      }
      await enviarPush(env, pagado ? {
        tipo: 'cancelacion', key: key + '-cx', repetir: '3',
        titulo: `⚠️ ${nombre} canceló un pedido PAGADO`,
        cuerpo: `Pagó ${q(o.pago.montoPaggo || o.pago.monto)} con tarjeta.\nAcepta la cancelación en la app y haz el reembolso total en Paggo.`,
        voz: `Atención. ${nombre} canceló su pedido ya pagado. Hay que hacer el reembolso.`
      } : {
        tipo: 'cancelacion', key: key + '-cx', repetir: '1',
        titulo: `↩️ ${nombre} canceló su pedido`,
        cuerpo: `Pedido de ${q(o.subtotal)} · no había pagado. Ya quedó cancelado.`,
        voz: `Aviso. ${nombre} canceló su pedido. No había pagado.`
      });
      res.avisos++;
    }
  }
  // 5a) pedir motorista automáticamente según el tiempo de preparación
  const cm = config.motoristas || {};
  const modo = cm.modo || 'imprimir';
  const llegada = Number(cm.llegadaMin) || 10;
  if (modo !== 'manual') {
    for (const key of Object.keys(pedidos)) {
      const o = pedidos[key]; if (!o || typeof o !== 'object' || entregas[key]) continue;
      if (o.metodo !== 'delivery' && o.metodo !== 'cash') continue;
      const sg = seg[key] || {};
      if (o.estado === 'cancelado' || sg.etapa === 'cancelado') continue;
      if (o.pago && o.pago.estado !== 'pagado') continue;
      const prep = minutosPreparacion(o, config.prep || {});
      let base = null;
      if (modo === 'pago') base = (o.pago && o.pago.pagadoTs) || o.impreso || o.ts;
      else if (modo === 'imprimir') base = o.impreso || null;
      else if (modo === 'listo') base = ['listo', 'en_camino'].includes(sg.etapa) ? Date.now() - 1 : null;
      if (!base) continue;
      const espera = modo === 'listo' ? 0 : Math.max(0, prep - llegada) * 60000;
      if (Date.now() >= base + espera) {
        const e = await crearEntrega(env, key, o, prep);
        if (e) { entregas[key] = e; res.motoristasPedidos = (res.motoristasPedidos || 0) + 1; }
      }
    }
  }

  // 5) motoristas: viaje nuevo → aviso a los que están en línea; aceptado → aviso a cocina
  for (const key of Object.keys(entregas)) {
    const e = entregas[key]; if (!e || typeof e !== 'object') continue;
    const o = pedidos[key] || {};
    const sg = seg[key] || {};
    if ((o.estado === 'cancelado' || sg.etapa === 'cancelado') && ['disponible', 'asignado'].includes(e.estado)) {
      await db(env, `entregas/${key}.json`, { method: 'PATCH', body: JSON.stringify({ estado: 'cancelado' }) });
      continue;
    }
    const lugar = [e.zona, e.colonia].filter(Boolean).join(' · ') || 'Guatemala';
    const gana = Number(e.pago) > 0 ? `Ganas Q${Number(e.pago).toFixed(0)}` : `Cobras Q${Number(e.cobrar || 0).toFixed(0)} en efectivo`;
    const viaje = (titulo) => ({
      tipo: 'viaje', key: 'viaje-' + key, titulo,
      cuerpo: `${lugar}${e.km ? ' · ' + e.km + ' km' : ''} · ${gana}. Abre la app y acéptalo.`,
      voz: `Nuevo viaje disponible en ${e.zona || 'la ciudad'}. ${Number(e.pago) > 0 ? 'Ganas ' + Number(e.pago).toFixed(0) + ' quetzales.' : 'Cobras el envío en efectivo.'}`
    });
    if (e.estado === 'disponible' && !e.avisado && await reclamar(env, `entregas/${key}/avisado`)) {
      if (await enviarPush(env, viaje(`🛵 Nuevo viaje · ${e.zona || 'Guatemala'}`), 'motoristas')) res.avisos++;
    } else if (e.estado === 'disponible' && e.avisado && Date.now() - e.avisado > 5 * 60000 && !e.reavisado && await reclamar(env, `entregas/${key}/reavisado`)) {
      await enviarPush(env, viaje(`⏰ Viaje sin tomar · ${e.zona || 'Guatemala'}`), 'motoristas');
      await enviarPush(env, { tipo: 'info', key: key + '-sinmoto', repetir: '1', titulo: '⏰ Nadie ha tomado el viaje', cuerpo: `Pedido de ${(o.cliente || {}).nombre || 'cliente'} lleva 5 minutos sin motorista.`, voz: 'Atención. Nadie ha tomado el viaje todavía.' });
    }
    if (['asignado', 'recogido'].includes(e.estado) && !e.avisoCocina && await reclamar(env, `entregas/${key}/avisoCocina`)) {
      const nm = (e.motoristaNombre || 'Un motorista').split(' ')[0];
      await enviarPush(env, { tipo: 'info', key: key + '-moto', repetir: '1', titulo: `🛵 ${nm} tomó el pedido de ${(o.cliente || {}).nombre || 'un cliente'}`, cuerpo: `Va en camino a Torrons a recogerlo.`, voz: `${nm} aceptó el viaje y va por el pedido.` });
    }
  }
  return res;
}


// ================= Borrar motorista de raíz (cuenta + datos) =================
const ADMIN_UID = 'Ur4LfdU64YZstI1B8DQOUOZheIv1';
const API_KEY = 'AIzaSyB5NHQqpKBUCiJH3GHfkLEmTd0Q69PPKK8'; // llave pública de la web (no es secreta)
const ORIGENES = ['https://torronsgt.pages.dev', 'https://torronsguatemala.com', 'https://www.torronsguatemala.com'];
function cors(req) {
  const o = req.headers.get('Origin') || '';
  const ok = ORIGENES.includes(o) || /^https:\/\/[a-z0-9-]+\.torronsgt\.pages\.dev$/.test(o);
  return { 'Access-Control-Allow-Origin': ok ? o : ORIGENES[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Vary': 'Origin' };
}
const json = (req, d, status = 200) => new Response(JSON.stringify(d), { status, headers: Object.assign({ 'Content-Type': 'application/json' }, cors(req)) });
async function esAdmin(req) {
  const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok) return false;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: tok })
  });
  if (!r.ok) return false;
  const d = await r.json();
  return !!(d.users && d.users[0] && d.users[0].localId === ADMIN_UID);
}
async function borrarMotorista(req, env) {
  if (!(await esAdmin(req))) return json(req, { ok: false, error: 'Solo el administrador puede hacer esto' }, 403);
  let uid = '';
  try { uid = String((await req.json()).uid || ''); } catch (e) {}
  if (!/^[A-Za-z0-9]{10,40}$/.test(uid) || uid === ADMIN_UID) return json(req, { ok: false, error: 'Usuario no válido' }, 400);
  const t = await tokenGoogle(env);
  const proyecto = JSON.parse(env.FIREBASE_SA).project_id;
  // 1) cuenta de acceso
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${proyecto}/accounts:delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify({ localId: uid })
  });
  let cuenta = r.ok ? 'borrada' : 'no-existia';
  if (!r.ok) { const e = await r.text(); if (!/USER_NOT_FOUND/.test(e)) return json(req, { ok: false, error: 'Google no dejó borrar la cuenta: ' + e.slice(0, 200) }, 500); }
  // 2) datos del motorista (las entregas ya hechas se quedan para tu historial)
  await db(env, 'motoristas/' + uid + '.json', { method: 'DELETE' });
  return json(req, { ok: true, cuenta });
}

// ================= Ayuda: un cliente escribió en el chat de la página =================
async function avisarChat(env, id, c) {
  if (!c || c.ultimoDe !== 'c') return { ok: false, motivo: 'nada' };
  const ultimo = Number(c.ultimo) || 0;
  if (Date.now() - ultimo > 10 * 60000) return { ok: false, motivo: 'viejo' };
  if ((Number(c.avisado) || 0) >= ultimo) return { ok: true, motivo: 'ya' };
  await db(env, 'ayuda/' + id + '.json', { method: 'PATCH', body: JSON.stringify({ avisado: ultimo }) });
  const nombre = String(c.nombre || 'Un cliente').slice(0, 40);
  const ok = await enviarPush(env, { tipo: 'ayuda', key: 'ayuda-' + id, repetir: '1', titulo: '💬 ' + nombre + ' escribió en Ayuda', cuerpo: String(c.ultimoTxt || ''), voz: 'Mensaje de ayuda de ' + nombre + '.' });
  return { ok };
}
async function avisarAyuda(env, id) {
  if (typeof id !== 'string' || id.length < 20 || id.length > 32 || /[^A-Za-z0-9]/.test(id)) return { ok: false, motivo: 'id' };
  const r = await db(env, 'ayuda/' + id + '.json');
  return avisarChat(env, id, await r.json());
}
async function revisarAyuda(env) {
  const r = await db(env, 'ayuda.json?orderBy=%22ultimo%22&startAt=' + (Date.now() - 10 * 60000));
  const chats = (await r.json()) || {};
  for (const id of Object.keys(chats)) { try { await avisarChat(env, id, chats[id]); } catch (e) {} }
}
const txt = (t, status = 200) => new Response(t, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

// ============================================================
//  CUENTAS DE CLIENTES · Puntos (2%) · Máquina de premios
//  Todo lo que vale dinero (puntos, premios, tiros) lo decide y lo
//  escribe este servidor; el navegador del cliente solo lo lee.
// ============================================================
const PUNTOS_PCT = 0.02;            // 2% de cada compra entregada (sin envío)
const PUNTOS_MESES = 6;             // los puntos vencen a los 6 meses
const PUNTOS_MIN_CANJE = 5;         // se canjean desde Q5
const PREMIO_DIAS = 7;              // los premios vencen a los 7 días
const RESERVA_MIN = 20;             // una reserva sin pedido pagado se libera a los 20 min
const DIA = 86400000;

// Tablas por defecto (se pueden cambiar desde el administrador en juegoCfg)
const JUEGO_DEF = {
  diario: [
    { id: 'nada', txt: '¡Casi! Vuelve mañana', emoji: '😅', tipo: 'nada', prob: 50 },
    { id: 'pts3', txt: '+3 puntos (Q3)', emoji: '⭐', tipo: 'puntos', valor: 3, prob: 22 },
    { id: 'd5', txt: '5% de descuento', emoji: '🎟️', tipo: 'pct', valor: 5, minimo: 40, prob: 14 },
    { id: 'd10', txt: '10% de descuento', emoji: '💰', tipo: 'pct', valor: 10, minimo: 50, prob: 7 },
    { id: 'cafe', txt: 'Café gratis', emoji: '☕', tipo: 'producto', prod: 14, minimo: 30, prob: 4 },
    { id: 'papas', txt: 'Papas 100 g gratis', emoji: '🍟', tipo: 'producto', prod: 28, minimo: 30, prob: 2.5 },
    { id: 'hotdog', txt: 'Hot-Dog Completo gratis', emoji: '🌭', tipo: 'producto', prod: 6, minimo: 50, prob: 0.5 }
  ],
  compra: [
    { id: 'pts2', txt: '+2 puntos (Q2)', emoji: '⭐', tipo: 'puntos', valor: 2, prob: 45 },
    { id: 'pts5', txt: '+5 puntos (Q5)', emoji: '🌟', tipo: 'puntos', valor: 5, prob: 22 },
    { id: 'd10', txt: '10% de descuento', emoji: '💰', tipo: 'pct', valor: 10, minimo: 0, prob: 15 },
    { id: 'bebida', txt: 'Café gratis', emoji: '☕', tipo: 'producto', prod: 14, minimo: 0, prob: 10 },
    { id: 'papas200', txt: 'Papas 200 g gratis', emoji: '🍟', tipo: 'producto', prod: 12, minimo: 0, prob: 5 },
    { id: 'churrasco', txt: 'Churrasco con Queso gratis', emoji: '🥩', tipo: 'producto', prod: 1, minimo: 0, prob: 2.5 },
    { id: 'chorrillana', txt: '¡Chorrillana gratis!', emoji: '🎉', tipo: 'producto', prod: 11, minimo: 0, prob: 0.5 }
  ]
};

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const hoyGT = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);
function normTel(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (d.length === 8) d = '502' + d;
  return /^502\d{8}$/.test(d) ? d : '';
}
const correoOk = e => /^[^\s@]{1,64}@[^\s@]+\.[a-z]{2,}$/i.test(String(e || '')) && String(e).length <= 120;
const claveOk = c => /^\d{6,12}$/.test(String(c || ''));
function tapar(e) { const [u, d] = String(e).split('@'); return (u.slice(0, 2) + '•••@' + d); }
async function leer(env, ruta) { const r = await db(env, ruta + '.json'); return r.ok ? r.json() : null; }
async function escribir(env, ruta, v, metodo = 'PUT') { return db(env, ruta + '.json', { method: metodo, body: JSON.stringify(v) }); }

async function firmarSA(env, payload) {
  const sa = JSON.parse(env.FIREBASE_SA);
  const cab = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const cuerpo = b64url(JSON.stringify(payload));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), ch => ch.charCodeAt(0));
  const llave = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const firma = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', llave, new TextEncoder().encode(cab + '.' + cuerpo));
  return cab + '.' + cuerpo + '.' + b64url(firma);
}
async function tokenCliente(env, uid) {
  const sa = JSON.parse(env.FIREBASE_SA);
  const ahora = Math.floor(Date.now() / 1000);
  return firmarSA(env, { iss: sa.client_email, sub: sa.client_email, aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit', iat: ahora, exp: ahora + 3600, uid, claims: { cli: true } });
}
async function idt(env, ruta, cuerpo) {
  const t = await tokenGoogle(env);
  const p = JSON.parse(env.FIREBASE_SA).project_id;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${p}/${ruta}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify(cuerpo) });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, d };
}
async function usuarioDe(req) {
  const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!tok) return null;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: tok }) });
  if (!r.ok) return null;
  const u = ((await r.json()).users || [])[0];
  return u && !u.disabled ? u : null;
}
async function claveCorrecta(email, clave) {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: clave, returnSecureToken: false }) });
  if (r.ok) return { ok: true };
  const e = ((await r.json().catch(() => ({}))).error || {}).message || '';
  return { ok: false, e };
}
// Escritura condicional: solo si el valor actual es `antes` (evita jugar dos veces o pisar un número)
async function siIgual(env, ruta, antes, despues) {
  const r = await db(env, ruta + '.json', { headers: { 'X-Firebase-ETag': 'true' } });
  const etag = r.headers.get('ETag');
  const v = await r.json();
  if (JSON.stringify(v) !== JSON.stringify(antes)) return { ok: false, v };
  const w = await db(env, ruta + '.json', { method: despues === null ? 'DELETE' : 'PUT', headers: { 'if-match': etag }, body: despues === null ? undefined : JSON.stringify(despues) });
  return { ok: w.ok, v };
}

// ---------- Puntos (lotes que vencen a los 6 meses) ----------
function saldoDe(lotes, ahora = Date.now()) {
  return r2(Object.values(lotes || {}).reduce((s, l) => s + (l && l.vence > ahora ? Number(l.resta) || 0 : 0), 0));
}
async function darPuntos(env, uid, pts, motivo, extra = {}) {
  pts = r2(pts); if (pts <= 0) return 0;
  const t = Date.now();
  const id = 'L' + t.toString(36) + Math.random().toString(36).slice(2, 6);
  await escribir(env, `clientes/${uid}/lotes/${id}`, { pts, resta: pts, t, vence: t + PUNTOS_MESES * 30 * DIA, motivo });
  await escribir(env, `clientes/${uid}/movs/${id}`, Object.assign({ tipo: 'gana', pts, t, motivo }, extra));
  return pts;
}
// Descuenta puntos de los lotes que vencen primero. Devuelve lo usado de cada lote (para poder devolverlo).
async function gastarPuntos(env, uid, pts) {
  const lotes = (await leer(env, `clientes/${uid}/lotes`)) || {};
  const ahora = Date.now();
  if (saldoDe(lotes, ahora) + 0.001 < pts) return null;
  const orden = Object.keys(lotes).filter(k => lotes[k].vence > ahora && lotes[k].resta > 0).sort((a, b) => lotes[a].vence - lotes[b].vence);
  let falta = r2(pts); const usados = {}; const cambios = {};
  for (const k of orden) {
    if (falta <= 0) break;
    const u = r2(Math.min(falta, lotes[k].resta));
    usados[k] = u; cambios[`${k}/resta`] = r2(lotes[k].resta - u); falta = r2(falta - u);
  }
  await escribir(env, `clientes/${uid}/lotes`, cambios, 'PATCH');
  return usados;
}
async function devolverPuntos(env, uid, usados) {
  const lotes = (await leer(env, `clientes/${uid}/lotes`)) || {};
  const cambios = {};
  for (const k of Object.keys(usados || {})) if (lotes[k]) cambios[`${k}/resta`] = r2((Number(lotes[k].resta) || 0) + Number(usados[k]));
  if (Object.keys(cambios).length) await escribir(env, `clientes/${uid}/lotes`, cambios, 'PATCH');
}

// ---------- Registro / entrada ----------
async function cuentaRegistro(req, env) {
  const b = await req.json().catch(() => ({}));
  const nombre = String(b.nombre || '').trim().slice(0, 40), apellido = String(b.apellido || '').trim().slice(0, 40), tel = normTel(b.tel), email = String(b.email || '').trim().toLowerCase(), clave = String(b.clave || '');
  if (nombre.length < 2) return { ok: false, error: 'Escribe tu nombre' };
  if (apellido.length < 2) return { ok: false, error: 'Escribe tu apellido' };
  if (!tel) return { ok: false, error: 'Escribe un número de teléfono de Guatemala (8 dígitos)' };
  if (!correoOk(email)) return { ok: false, error: 'Escribe un correo válido: lo necesitas para recuperar tu clave' };
  if (!claveOk(clave)) return { ok: false, error: 'La clave debe tener de 6 a 12 números' };
  if (await leer(env, 'tels/' + tel)) return { ok: false, error: 'Ese número ya está en el Club Torrons. Entra con tu clave o recupérala.' };
  const c = await idt(env, 'accounts', { email, password: clave, displayName: nombre + ' ' + apellido });
  if (!c.ok) {
    const m = (c.d.error || {}).message || '';
    return { ok: false, error: /EMAIL_EXISTS/.test(m) ? 'Ese correo ya está en uso en otra cuenta' : 'No se pudo crear la cuenta (' + m.slice(0, 60) + ')' };
  }
  const uid = c.d.localId;
  const pon = await siIgual(env, 'tels/' + tel, null, uid);
  if (!pon.ok) { await idt(env, 'accounts:delete', { localId: uid }); return { ok: false, error: 'Ese número ya está en el Club Torrons' }; }
  await escribir(env, 'clientes/' + uid, { nombre, apellido, tel, email, creado: Date.now(), juego: { compras: 0 } });
  return { ok: true, token: await tokenCliente(env, uid) };
}
async function cuentaEntrar(req, env) {
  const b = await req.json().catch(() => ({}));
  const tel = normTel(b.tel), clave = String(b.clave || '');
  if (!tel || !clave) return { ok: false, error: 'Escribe tu número y tu clave' };
  const intento = (await leer(env, 'intentos/' + tel)) || {};
  if (intento.hasta > Date.now()) return { ok: false, error: `Demasiados intentos. Prueba en ${Math.ceil((intento.hasta - Date.now()) / 60000)} min o recupera tu clave.` };
  const uid = await leer(env, 'tels/' + tel);
  if (!uid) return { ok: false, error: 'No hay una cuenta con ese número. ¿Quieres crear una?', sinCuenta: true };
  const cli = (await leer(env, 'clientes/' + uid)) || {};
  if (cli.bloqueado) return { ok: false, error: '🔒 Esta cuenta está bloqueada. Escríbenos en 💬 Ayuda para reactivarla.' };
  const u = ((await idt(env, 'accounts:lookup', { localId: [uid] })).d.users || [])[0];
  if (!u || u.disabled) return { ok: false, error: '🔒 Esta cuenta está bloqueada. Escríbenos en 💬 Ayuda.' };
  const v = await claveCorrecta(u.email, clave);
  if (!v.ok) {
    if (/TOO_MANY/.test(v.e)) return { ok: false, error: 'Demasiados intentos. Espera unos minutos o recupera tu clave.' };
    const n = (Number(intento.n) || 0) + 1;
    await escribir(env, 'intentos/' + tel, n >= 5 ? { n: 0, hasta: Date.now() + 15 * 60000 } : { n, t: Date.now() });
    return { ok: false, error: n >= 5 ? 'Clave incorrecta 5 veces. Tu cuenta se pausó 15 minutos.' : `Clave incorrecta (${n} de 5)` };
  }
  if (intento.n) await escribir(env, 'intentos/' + tel, null, 'DELETE');
  return { ok: true, token: await tokenCliente(env, uid) };
}
async function cuentaRecuperar(req, env) {
  const b = await req.json().catch(() => ({}));
  const tel = normTel(b.tel);
  if (!tel) return { ok: false, error: 'Escribe tu número' };
  const lim = (await leer(env, 'intentos/rec' + tel)) || {};
  if (lim.n >= 3 && Date.now() - lim.t < 3600000) return { ok: false, error: 'Ya te enviamos varios correos. Revisa tu bandeja (y spam) o intenta en una hora.' };
  const uid = await leer(env, 'tels/' + tel);
  if (!uid) return { ok: false, error: 'No hay una cuenta con ese número' };
  const cli = (await leer(env, 'clientes/' + uid)) || {};
  if (cli.bloqueado) return { ok: false, error: '🔒 Esta cuenta está bloqueada. Escríbenos en 💬 Ayuda.' };
  const u = ((await idt(env, 'accounts:lookup', { localId: [uid] })).d.users || [])[0];
  if (!u) return { ok: false, error: 'No encontramos la cuenta' };
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Firebase-Locale': 'es' }, body: JSON.stringify({ requestType: 'PASSWORD_RESET', email: u.email, continueUrl: 'https://torronsgt.pages.dev/?cliente=1' }) });
  await escribir(env, 'intentos/rec' + tel, { n: (Date.now() - (lim.t || 0) < 3600000 ? (Number(lim.n) || 0) : 0) + 1, t: Date.now() });
  if (!r.ok) return { ok: false, error: 'No se pudo enviar el correo. Intenta más tarde.' };
  return { ok: true, correo: tapar(u.email) };
}
// Cambiar el número (el cliente entró con su correo). Si el número nuevo ya tiene cuenta, debe elegir.
async function cuentaCambiarTel(req, env, u) {
  const b = await req.json().catch(() => ({}));
  const tel = normTel(b.tel);
  if (!tel) return { ok: false, error: 'Escribe el número nuevo (8 dígitos)' };
  const uid = u.localId;
  const cli = await leer(env, 'clientes/' + uid);
  if (!cli) return { ok: false, error: 'Cuenta no encontrada' };
  if (cli.tel === tel) return { ok: false, error: 'Ese ya es tu número' };
  const otro = await leer(env, 'tels/' + tel);
  if (otro && otro !== uid) {
    if (!b.claveOtra) return { ok: false, conflicto: true, error: 'Ese número ya tiene otra cuenta del Club Torrons.' };
    const u2 = ((await idt(env, 'accounts:lookup', { localId: [otro] })).d.users || [])[0];
    if (!u2 || !(await claveCorrecta(u2.email, String(b.claveOtra))).ok) return { ok: false, conflicto: true, error: 'La clave de la otra cuenta no es correcta' };
    // Se queda con ESTA cuenta: la otra se cierra (bloqueada) y suelta el número
    await idt(env, 'accounts:update', { localId: otro, disableUser: true });
    await escribir(env, `clientes/${otro}`, { bloqueado: { t: Date.now(), motivo: 'Unificada: el cliente eligió quedarse con otra cuenta', por: 'cliente' }, tel: null }, 'PATCH');
    const ok = await siIgual(env, 'tels/' + tel, otro, uid);
    if (!ok.ok) return { ok: false, error: 'No se pudo cambiar el número, intenta de nuevo' };
  } else if (!otro) {
    const ok = await siIgual(env, 'tels/' + tel, null, uid);
    if (!ok.ok) return { ok: false, error: 'Ese número se acaba de registrar en otra cuenta' };
  }
  if (cli.tel && (await leer(env, 'tels/' + cli.tel)) === uid) await escribir(env, 'tels/' + cli.tel, null, 'DELETE');
  await escribir(env, 'clientes/' + uid, { tel, telAnterior: cli.tel || '', telCambio: Date.now() }, 'PATCH');
  return { ok: true, tel };
}

// ---------- Máquina de premios ----------
function elegirPremio(tabla) {
  const total = tabla.reduce((s, p) => s + (Number(p.prob) || 0), 0);
  let x = (crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296) * total;
  for (const p of tabla) { x -= Number(p.prob) || 0; if (x < 0) return p; }
  return tabla[tabla.length - 1];
}
async function cuentaJugar(req, env, u) {
  const b = await req.json().catch(() => ({}));
  const tipo = b.tipo === 'compra' ? 'compra' : 'diario';
  const uid = u.localId;
  const cli = await leer(env, 'clientes/' + uid);
  if (!cli) return { ok: false, error: 'Cuenta no encontrada' };
  if (cli.bloqueado) return { ok: false, error: 'Cuenta bloqueada' };
  if (tipo === 'diario') {
    const hoy = hoyGT();
    const r = await siIgual(env, `clientes/${uid}/juego/dia`, (cli.juego || {}).dia || null, hoy);
    if ((cli.juego || {}).dia === hoy || !r.ok) return { ok: false, error: 'Ya usaste tu tiro de hoy. ¡Vuelve mañana!' };
  } else {
    const n = Number((cli.juego || {}).compras) || 0;
    if (n <= 0) return { ok: false, error: 'No tienes tiros por compra. Cada pedido entregado te da uno.' };
    const r = await siIgual(env, `clientes/${uid}/juego/compras`, (cli.juego || {}).compras, n - 1);
    if (!r.ok) return { ok: false, error: 'Intenta de nuevo' };
  }
  const cfg = (await leer(env, 'config/juego')) || {};
  const tabla = Array.isArray(cfg[tipo]) && cfg[tipo].length ? cfg[tipo] : JUEGO_DEF[tipo];
  const p = elegirPremio(tabla);
  const t = Date.now();
  const res = { ok: true, tipo, premio: { id: p.id, txt: p.txt, emoji: p.emoji, tipo: p.tipo } };
  if (p.tipo === 'puntos') {
    await darPuntos(env, uid, p.valor, 'Premio de la máquina: ' + p.txt);
  } else if (p.tipo !== 'nada') {
    const pid = 'P' + t.toString(36) + Math.random().toString(36).slice(2, 6);
    const premio = { id: p.id, txt: p.txt, emoji: p.emoji || '🎁', tipo: p.tipo, valor: Number(p.valor) || 0, prod: p.prod || null, minimo: Number(p.minimo) || 0, origen: tipo, emitido: t, vence: t + PREMIO_DIAS * DIA };
    await escribir(env, `clientes/${uid}/premios/${pid}`, premio);
    res.premio.key = pid; res.premio.vence = premio.vence;
  }
  await escribir(env, `clientes/${uid}/jugadas/J${t.toString(36)}`, { t, tipo, premio: p.id, txt: p.txt });
  return res;
}

// ---------- Canje en un pedido: se reserva antes de crear el pedido ----------
async function cuentaReservar(req, env, u) {
  const b = await req.json().catch(() => ({}));
  const uid = u.localId, pedido = String(b.pedido || '');
  if (!/^-[A-Za-z0-9_-]{19}$/.test(pedido)) return { ok: false, error: 'Pedido no válido' };
  const cli = await leer(env, 'clientes/' + uid);
  if (!cli || cli.bloqueado) return { ok: false, error: 'Cuenta no disponible' };
  if (await leer(env, 'reservas/' + pedido)) return { ok: false, error: 'Ese pedido ya tiene un canje' };
  const reserva = { uid, t: Date.now() };
  const premioKey = b.premio ? String(b.premio) : '';
  if (premioKey) {
    const p = (cli.premios || {})[premioKey];
    if (!p) return { ok: false, error: 'Ese premio no existe' };
    if (p.usado) return { ok: false, error: 'Ese premio ya se usó' };
    if (p.vence < Date.now()) return { ok: false, error: 'Ese premio ya venció' };
    if (p.reservado && p.reservado.t > Date.now() - RESERVA_MIN * 60000) return { ok: false, error: 'Ese premio está apartado en otro pedido. Espera unos minutos.' };
    await escribir(env, `clientes/${uid}/premios/${premioKey}/reservado`, { pedido, t: Date.now() });
    reserva.premio = premioKey;
  }
  const pts = r2(b.puntos);
  if (pts > 0) {
    if (pts < PUNTOS_MIN_CANJE) { if (premioKey) await escribir(env, `clientes/${uid}/premios/${premioKey}/reservado`, null, 'DELETE'); return { ok: false, error: `Los puntos se canjean desde Q${PUNTOS_MIN_CANJE}` }; }
    const usados = await gastarPuntos(env, uid, pts);
    if (!usados) { if (premioKey) await escribir(env, `clientes/${uid}/premios/${premioKey}/reservado`, null, 'DELETE'); return { ok: false, error: 'No tienes suficientes puntos' }; }
    reserva.puntos = pts; reserva.lotes = usados;
    await escribir(env, `clientes/${uid}/movs/C${pedido}`, { tipo: 'canje', pts: -pts, t: Date.now(), pedido, motivo: 'Canje en pedido #' + pedido.slice(-5).toUpperCase() });
  }
  await escribir(env, 'reservas/' + pedido, reserva);
  return { ok: true };
}
async function liberarReserva(env, key, r, motivo) {
  if (r.premio) await escribir(env, `clientes/${r.uid}/premios/${r.premio}/reservado`, null, 'DELETE');
  if (r.puntos) {
    await devolverPuntos(env, r.uid, r.lotes);
    await escribir(env, `clientes/${r.uid}/movs/C${key}`, null, 'DELETE');
  }
  await escribir(env, 'reservas/' + key, null, 'DELETE');
}

// ---------- Cada minuto: canjes, compras y puntos ----------
async function revisarCuentas(env) {
  const res = { reservas: 0, puntos: 0 };
  const reservas = (await leer(env, 'reservas')) || {};
  for (const key of Object.keys(reservas)) {
    const r = reservas[key]; if (!r || !r.uid) continue;
    const o = await leer(env, 'pedidos/' + key);
    const s = (await leer(env, 'seguimiento/' + key)) || {};
    const pagado = o && o.pago && o.pago.estado === 'pagado';
    const cancelado = o && (o.estado === 'cancelado' || s.etapa === 'cancelado');
    if (r.final) {
      // ya pagado: se guarda hasta que se entregue; si lo cancelan (reembolso), se devuelven puntos y premio
      if (cancelado) {
        if (r.premio) await escribir(env, `clientes/${r.uid}/premios/${r.premio}/usado`, null, 'DELETE');
        await liberarReserva(env, key, r); res.reservas++;
      } else if (s.etapa === 'entregado' || Date.now() - r.t > 3 * DIA) {
        await escribir(env, 'reservas/' + key, null, 'DELETE');
      }
    } else if (pagado && !cancelado) {
      if (r.premio) await escribir(env, `clientes/${r.uid}/premios/${r.premio}`, { usado: { pedido: key, t: Date.now() }, reservado: null }, 'PATCH');
      await escribir(env, `reservas/${key}/final`, Date.now()); res.reservas++;
    } else if (cancelado || (!pagado && Date.now() - r.t > RESERVA_MIN * 60000)) {
      await liberarReserva(env, key, r); res.reservas++;
    }
  }
  // Compras de clientes con cuenta (últimas 48 h): historial + 2% en puntos + 1 tiro al entregarse
  const desde = prefijoLlave(Date.now() - 48 * 3600000);
  const filtro = `orderBy=%22%24key%22&startAt=%22${desde}%22`;
  const [rp, rs] = await Promise.all([db(env, 'pedidos.json?' + filtro), db(env, 'seguimiento.json?' + filtro)]);
  const pedidos = (await rp.json()) || {}, seg = (await rs.json()) || {};
  for (const key of Object.keys(pedidos)) {
    const o = pedidos[key]; if (!o || !o.cuenta || !o.cuenta.uid) continue;
    const uid = String(o.cuenta.uid); if (!/^[A-Za-z0-9]{10,40}$/.test(uid)) continue;
    const s = seg[key] || {};
    const pagado = o.pago ? o.pago.estado === 'pagado' : false;
    const cancelado = o.estado === 'cancelado' || s.etapa === 'cancelado';
    const items = Object.values(o.items || {}).filter(i => !i.extra).map(i => (i.cant > 1 ? i.cant + '× ' : '') + i.nombre).join(', ').slice(0, 200);
    const base = r2((Number(o.subtotal) || 0) - (Number((o.cupon || {}).descuento) || 0) - (Number(o.cuenta.descPremio) || 0) - (Number(o.cuenta.puntos) || 0));
    if ((pagado || cancelado) && o.cuentaVista !== (cancelado ? 'c' : s.etapa || 'p')) {
      await escribir(env, `clientes/${uid}/compras/${key}`, { t: o.ts, codigo: key.slice(-5).toUpperCase(), total: Number((o.pago || {}).monto) || base, items, estado: cancelado ? 'cancelado' : (s.etapa || 'recibido') }, 'PATCH');
      await escribir(env, `pedidos/${key}/cuentaVista`, cancelado ? 'c' : s.etapa || 'p');
    }
    const entregado = s.etapa === 'entregado' || (s.etapa === 'listo' && o.metodo === 'pickup' && Date.now() - (o.ts || 0) > 3 * 3600000);
    if (pagado && !cancelado && entregado && !o.puntosDados && await reclamar(env, `pedidos/${key}/puntosDados`)) {
      const pts = await darPuntos(env, uid, base * PUNTOS_PCT, `2% de tu pedido #${key.slice(-5).toUpperCase()}`, { pedido: key });
      const cli = (await leer(env, `clientes/${uid}/juego`)) || {};
      await escribir(env, `clientes/${uid}/juego/compras`, (Number(cli.compras) || 0) + 1);
      await escribir(env, `clientes/${uid}/compras/${key}`, { puntos: pts, tiro: true, estado: 'entregado' }, 'PATCH');
      res.puntos++;
    }
  }
  return res;
}

// ---------- Administrador ----------
async function cuentaAdmin(req, env) {
  if (!(await esAdmin(req))) return { ok: false, error: 'Solo el administrador' };
  const b = await req.json().catch(() => ({}));
  const uid = String(b.uid || '');
  if (!/^[A-Za-z0-9]{10,40}$/.test(uid)) return { ok: false, error: 'Cliente no válido' };
  if (b.accion === 'bloquear') {
    await idt(env, 'accounts:update', { localId: uid, disableUser: true, validSince: String(Math.floor(Date.now() / 1000)) });
    await escribir(env, `clientes/${uid}/bloqueado`, { t: Date.now(), motivo: String(b.motivo || 'A petición del cliente').slice(0, 120), por: 'admin' });
    return { ok: true };
  }
  if (b.accion === 'desbloquear') {
    const cli = (await leer(env, 'clientes/' + uid)) || {};
    if (!cli.tel) return { ok: false, error: 'Esta cuenta ya no tiene número (se unificó con otra). No se puede reactivar.' };
    await idt(env, 'accounts:update', { localId: uid, disableUser: false });
    await escribir(env, `clientes/${uid}/bloqueado`, null, 'DELETE');
    return { ok: true };
  }
  if (b.accion === 'recuperar') {
    const u = ((await idt(env, 'accounts:lookup', { localId: [uid] })).d.users || [])[0];
    if (!u) return { ok: false, error: 'Cuenta no encontrada' };
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Firebase-Locale': 'es' }, body: JSON.stringify({ requestType: 'PASSWORD_RESET', email: u.email, continueUrl: 'https://torronsgt.pages.dev/?cliente=1' }) });
    return r.ok ? { ok: true, correo: tapar(u.email) } : { ok: false, error: 'No se pudo enviar' };
  }
  if (b.accion === 'cambiar-correo') {
    const email = String(b.email || '').trim().toLowerCase();
    if (!correoOk(email)) return { ok: false, error: 'Correo no válido' };
    const r = await idt(env, 'accounts:update', { localId: uid, email, emailVerified: false });
    if (!r.ok) { const m = (r.d.error || {}).message || ''; return { ok: false, error: /EMAIL_EXISTS/.test(m) ? 'Ese correo ya está en otra cuenta' : 'No se pudo cambiar (' + m.slice(0, 60) + ')' }; }
    const cli = (await leer(env, 'clientes/' + uid)) || {};
    await escribir(env, 'clientes/' + uid, { email, emailAnterior: cli.email || '', emailCambio: Date.now() }, 'PATCH');
    return { ok: true, email };
  }
  if (b.accion === 'cambiar-tel') {
    const tel = normTel(b.tel);
    if (!tel) return { ok: false, error: 'Número no válido (8 dígitos)' };
    const cli = await leer(env, 'clientes/' + uid);
    if (!cli) return { ok: false, error: 'Cliente no encontrado' };
    if (cli.tel === tel) return { ok: false, error: 'Ese ya es su número' };
    const otro = await leer(env, 'tels/' + tel);
    if (otro && otro !== uid) {
      const o = (await leer(env, 'clientes/' + otro)) || {};
      return { ok: false, error: `Ese número ya es de la cuenta de ${o.nombre || ''} ${o.apellido || ''}. Revisa cuál es la correcta antes de cambiarlo.` };
    }
    const ok = await siIgual(env, 'tels/' + tel, otro || null, uid);
    if (!ok.ok) return { ok: false, error: 'Intenta de nuevo' };
    if (cli.tel && (await leer(env, 'tels/' + cli.tel)) === uid) await escribir(env, 'tels/' + cli.tel, null, 'DELETE');
    await escribir(env, 'clientes/' + uid, { tel, telAnterior: cli.tel || '', telCambio: Date.now() }, 'PATCH');
    return { ok: true, tel };
  }
  if (b.accion === 'reactivar-premio') {
    const k = String(b.premio || '');
    const p = await leer(env, `clientes/${uid}/premios/${k}`);
    if (!p) return { ok: false, error: 'Premio no encontrado' };
    const dias = Math.min(30, Math.max(1, Number(b.dias) || PREMIO_DIAS));
    await escribir(env, `clientes/${uid}/premios/${k}`, { usado: null, reservado: null, vence: Date.now() + dias * DIA, reactivado: { t: Date.now(), motivo: String(b.motivo || 'Ayuda al cliente').slice(0, 120) } }, 'PATCH');
    return { ok: true };
  }
  if (b.accion === 'dar-puntos') {
    const pts = r2(b.puntos);
    if (!(pts > 0 && pts <= 500)) return { ok: false, error: 'Puntos entre 0.01 y 500' };
    await darPuntos(env, uid, pts, 'Ajuste de Torrons: ' + String(b.motivo || 'ayuda al cliente').slice(0, 80));
    return { ok: true };
  }
  if (b.accion === 'dar-tiro') {
    const j = (await leer(env, `clientes/${uid}/juego`)) || {};
    if (b.tipo === 'diario') await escribir(env, `clientes/${uid}/juego/dia`, null, 'DELETE');
    else await escribir(env, `clientes/${uid}/juego/compras`, (Number(j.compras) || 0) + 1);
    return { ok: true };
  }
  return { ok: false, error: 'Acción no válida' };
}

// El cliente borra de su lista los premios vencidos o ya usados (los usados, 3 días después de usarse)
async function cuentaBorrarPremio(req, env, u) {
  const b = await req.json().catch(() => ({}));
  const uid = u.localId;
  const premios = (await leer(env, `clientes/${uid}/premios`)) || {};
  const ahora = Date.now();
  const borrable = p => !!p && (p.usado ? (Number(p.usado.t) || 0) < ahora - 3 * DIA
    : (Number(p.vence) < ahora && !(p.reservado && p.reservado.t > ahora - 20 * 60000)));
  const keys = b.todos ? Object.keys(premios).filter(k => borrable(premios[k]))
    : [String(b.key || '')].filter(k => /^[A-Za-z0-9_-]{1,60}$/.test(k) && borrable(premios[k]));
  if (!keys.length) return { ok: false, error: b.todos ? 'No tienes premios vencidos para borrar' : 'Solo se pueden borrar premios vencidos o ya usados' };
  const upd = {}; keys.forEach(k => { upd[k] = null; });
  await escribir(env, `clientes/${uid}/premios`, upd, 'PATCH');
  return { ok: true, borrados: keys.length };
}

async function rutaCuenta(req, env, ruta) {
  if (ruta === 'registro') return cuentaRegistro(req, env);
  if (ruta === 'entrar') return cuentaEntrar(req, env);
  if (ruta === 'recuperar') return cuentaRecuperar(req, env);
  if (ruta === 'admin') return cuentaAdmin(req, env);
  const u = await usuarioDe(req);
  if (!u) return { ok: false, error: 'Tu sesión venció. Vuelve a entrar.', sesion: true };
  if (ruta === 'jugar') return cuentaJugar(req, env, u);
  if (ruta === 'reservar') return cuentaReservar(req, env, u);
  if (ruta === 'cambiar-tel') return cuentaCambiarTel(req, env, u);
  if (ruta === 'borrar-premio') return cuentaBorrarPremio(req, env, u);
  return { ok: false, error: 'Ruta no válida' };
}

export default {
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(revisarAyuda(env).catch(e => console.log('revisarAyuda', e.message)));
    ctx.waitUntil(revisarPedidos(env).catch(e => console.log('revisarPedidos', e.message)));
    ctx.waitUntil(revisarCuentas(env).catch(e => console.log('revisarCuentas', e.message)));
  },

  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!env.FIREBASE_SA) return txt('Falta el secreto FIREBASE_SA', 500);
    if (url.pathname === '/borrar-motorista') {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
      if (req.method !== 'POST') return json(req, { ok: false, error: 'Usa POST' }, 405);
      try { return await borrarMotorista(req, env); } catch (e) { return json(req, { ok: false, error: e.message }, 500); }
    }
    if (url.pathname === '/probar' && url.searchParams.get('app') === 'motoristas') {
      const ok = await enviarPush(env, {
        tipo: 'viaje', key: 'prueba-' + Date.now(),
        titulo: '🧪 Viaje de prueba · Zona 10',
        cuerpo: 'Zona 10 · 5 km · Ganas Q35. Esto es solo una prueba.',
        voz: 'Prueba de Torrons. Nuevo viaje disponible en zona diez. Ganas treinta y cinco quetzales.'
      }, 'motoristas');
      return txt(ok ? '✅ Aviso de prueba enviado a la app de motoristas' : '❌ No se pudo enviar', ok ? 200 : 500);
    }
    if (url.pathname === '/probar') {
      const ok = await enviarPush(env, {
        tipo: 'pedido', key: 'prueba-' + Date.now(),
        titulo: '🧪 Pedido de prueba',
        cuerpo: '🛵 Delivery · 💳 Pagado\n\n1 x Churrasco con Queso\n1 x Café americano',
        voz: '¡Llegó un pedido de prueba! Los avisos de Torrons funcionan.'
      });
      return txt(ok ? '✅ Aviso de prueba enviado a la app' : '❌ No se pudo enviar el aviso', ok ? 200 : 500);
    }
    if (url.pathname.startsWith('/cuenta/')) {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
      if (req.method !== 'POST') return json(req, { ok: false, error: 'Usa POST' }, 405);
      try { return json(req, await rutaCuenta(req, env, url.pathname.slice(8))); } catch (e) { return json(req, { ok: false, error: 'Error del servidor: ' + e.message }, 500); }
    }
    if (url.pathname === '/ayuda') {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
      let id = ''; try { id = String((await req.json()).id || ''); } catch (e) {}
      try { return json(req, await avisarAyuda(env, id)); } catch (e) { return json(req, { ok: false }, 500); }
    }
    if (url.pathname === '/revisar') {
      const r = await revisarPedidos(env);
      return txt('Revisado: ' + JSON.stringify(r));
    }
    return txt('torrons-avisos activo. /probar manda un aviso de prueba a la app.');
  }
};
