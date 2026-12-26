// True Barber — reservas online + panel del anfitrión
// Sin frameworks: Node http + Postgres (DATABASE_URL). Sin DATABASE_URL usa SQLite local para pruebas.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "1234";
const SECRET = process.env.SESSION_SECRET || crypto.createHash("sha256").update("tb:" + ADMIN_PASSWORD).digest("hex");
const TZ = "America/Santiago";
const ACTIVOS = ["pendiente", "llego", "atendido"]; // estados que ocupan la hora

// ---------- Base de datos ----------
let q;
async function initDb() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require("pg");
    const url = process.env.DATABASE_URL;
    const local = /localhost|127\.0\.0\.1|@dpg-[^.]+\//.test(url); // URL interna de Render no usa SSL
    const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max: 5 });
    q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  } else {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.env.SQLITE_FILE || ":memory:");
    q = async (sql, p = []) => {
      const st = db.prepare(sql.replace(/\$\d+/g, "?"));
      if (/^\s*select/i.test(sql) || /returning/i.test(sql)) return st.all(...p);
      st.run(...p);
      return [];
    };
    console.log("Usando SQLite local (sin DATABASE_URL)");
  }
  await q(`CREATE TABLE IF NOT EXISTS ajustes (clave TEXT PRIMARY KEY, valor TEXT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS reservas (
    id TEXT PRIMARY KEY, fecha TEXT NOT NULL, hora TEXT NOT NULL, duracion INTEGER NOT NULL,
    servicio TEXT NOT NULL, precio INTEGER NOT NULL, nombre TEXT NOT NULL, telefono TEXT NOT NULL,
    estado TEXT NOT NULL DEFAULT 'pendiente', nota TEXT NOT NULL DEFAULT '', origen TEXT NOT NULL DEFAULT 'web',
    creado BIGINT NOT NULL)`);
  await q(`CREATE INDEX IF NOT EXISTS reservas_fecha ON reservas (fecha)`);
  await q(`CREATE TABLE IF NOT EXISTS clientes (
    id TEXT PRIMARY KEY, nombre TEXT NOT NULL, email TEXT NOT NULL UNIQUE, telefono TEXT NOT NULL,
    hash TEXT NOT NULL, reset_codigo TEXT, reset_exp BIGINT, creado BIGINT NOT NULL)`);
  for (const col of ["email TEXT NOT NULL DEFAULT ''", "cliente_id TEXT"]) {
    try { await q(`ALTER TABLE reservas ADD COLUMN ${col}`); } catch { /* ya existe */ }
  }
  await q(`CREATE TABLE IF NOT EXISTS avisos (endpoint TEXT PRIMARY KEY, datos TEXT NOT NULL, creado BIGINT NOT NULL)`);
  // Celulares de clientes que activaron los avisos en la web
  await q(`CREATE TABLE IF NOT EXISTS avisos_cliente (endpoint TEXT PRIMARY KEY, datos TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', telefono TEXT NOT NULL DEFAULT '', creado BIGINT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS recordatorios (clave TEXT PRIMARY KEY, creado BIGINT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS bloqueos (
    id TEXT PRIMARY KEY, fecha TEXT NOT NULL, desde TEXT, hasta TEXT, motivo TEXT NOT NULL DEFAULT '')`);
  const r = await q(`SELECT valor FROM ajustes WHERE clave = $1`, ["config"]);
  if (!r.length) await guardarConfig(DEFAULT_CONFIG);
}

const DEFAULT_CONFIG = {
  negocio: {
    nombre: "True Barber",
    lema: "Crafted with pride · Est. 2021",
    whatsapp: "",
    instagram: "",
    direccion: "",
    mapa: "",
  },
  servicios: [
    { id: "corte", nombre: "Corte de pelo con cejas", precio: 10000, duracion: 30, desc: "" },
    { id: "corte-barba", nombre: "Corte + barba y cejas", precio: 15000, duracion: 60, desc: "" },
  ],
  // 0 = domingo ... 6 = sábado. null = cerrado
  horario: {
    0: null,
    1: { abre: "10:00", cierra: "20:00", almuerzo: "14:00-15:00" },
    2: { abre: "10:00", cierra: "20:00", almuerzo: "14:00-15:00" },
    3: { abre: "10:00", cierra: "20:00", almuerzo: "14:00-15:00" },
    4: { abre: "10:00", cierra: "20:00", almuerzo: "14:00-15:00" },
    5: { abre: "10:00", cierra: "20:00", almuerzo: "14:00-15:00" },
    6: { abre: "10:00", cierra: "18:00", almuerzo: "" },
  },
  intervalo: 30, // cada cuántos minutos se ofrece una hora
  anticipacion: 60, // minutos mínimos antes de reservar
  horasFijas: "10:00, 11:00, 12:00, 16:00, 17:00, 18:00, 19:00, 20:00, 21:00", // vacío = cada "intervalo" minutos
  especiales: [], // precios distintos en fechas puntuales: { fecha, servicio, precio }
  sobrecupos: [], // horas extra en una fecha, aunque ya haya alguien: { fecha, hora, servicio ("" = cualquiera), precio (0 = normal) }
  diasAdelante: 30, // hasta cuántos días adelante se puede reservar
  maxPorTelefono: 2, // reservas futuras activas por teléfono
};

let cacheConfig = null;
async function getConfig() {
  if (cacheConfig) return cacheConfig;
  const r = await q(`SELECT valor FROM ajustes WHERE clave = $1`, ["config"]);
  cacheConfig = conHoraFija(r.length ? { ...DEFAULT_CONFIG, ...JSON.parse(r[0].valor) } : DEFAULT_CONFIG);
  return cacheConfig;
}
// Ondulación y visos parten a las 10:00, salvo que en el panel se les ponga otra hora
function conHoraFija(c) {
  return { ...c, servicios: c.servicios.map((s) => {
    const x = !s.solo && /ondula|visos/i.test(s.nombre) ? { ...s, solo: "10:00" } : s;
    // Ondulación parte "Desde $50.000" mientras no se guarde otra cosa en el panel
    return x.desde === undefined && /ondula/i.test(x.nombre) ? { ...x, desde: true, precio: 50000 } : x;
  }) };
}
async function guardarConfig(c) {
  c = conHoraFija(c);
  await q(`INSERT INTO ajustes (clave, valor) VALUES ($1, $2) ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor`, ["config", JSON.stringify(c)]);
  cacheConfig = c;
}

// Precio de un servicio en una fecha (considera los precios especiales)
function precioDe(cfg, s, fecha) {
  const e = (cfg.especiales || []).find((x) => x.fecha === fecha && x.servicio === s.id);
  return e ? e.precio : +s.precio;
}

// "10:00, 11, 16:00" -> ["10:00","11:00","16:00"] (ordenadas y sin repetir)
function listaHoras(s) {
  const out = String(s || "").split(/[,;\s]+/).map((x) => /^([01]?\d|2[0-3])(?::([0-5]\d))?$/.exec(x)).filter(Boolean)
    .map((m) => m[1].padStart(2, "0") + ":" + (m[2] || "00"));
  return [...new Set(out)].sort();
}

// ---------- Fechas (hora de Chile) ----------
const toMin = (h) => { const [a, b] = String(h).split(":").map(Number); return a * 60 + b; };
const toHora = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
function ahoraCL() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { fecha: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
const diaSemana = (f) => { const [y, m, d] = f.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const sumarDias = (f, n) => { const [y, m, d] = f.split("-").map(Number); const x = new Date(Date.UTC(y, m - 1, d + n)); return x.toISOString().slice(0, 10); };
const esFecha = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f || "");
const esHora = (h) => /^\d{2}:\d{2}$/.test(h || "");

function rango(s) { // "14:00-15:00" -> [840,900]
  const m = /^(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/.exec(s || "");
  return m ? [toMin(m[1]), toMin(m[2])] : null;
}

// Todas las horas del día con su estado: [{ hora, libre }] (null si cierra ese día)
async function horasDelDia(fecha, duracion, { admin = false, excluir = null, solo = "", servicio = "" } = {}) {
  const cfg = await getConfig();
  const hoy = ahoraCL();
  if (!admin && (fecha < hoy.fecha || fecha > sumarDias(hoy.fecha, cfg.diasAdelante))) return null;
  // Sobrecupo de un servicio elegido, o "cualquiera" (no incluye los de hora fija: ondulación y visos)
  const extras = (cfg.sobrecupos || []).filter((x) => x.fecha === fecha && (admin || (x.servicio ? x.servicio === servicio : !esHora(solo))));
  const h = cfg.horario[diaSemana(fecha)] || (extras.length ? { abre: "00:00", cierra: "00:00", almuerzo: "" } : null);
  if (!h) return null;
  const alm = rango(h.almuerzo);
  const ocupado = [];
  const res = await q(`SELECT id, hora, duracion, estado, origen FROM reservas WHERE fecha = $1`, [fecha]);
  for (const r of res) if (ACTIVOS.includes(r.estado) && r.id !== excluir) ocupado.push([toMin(r.hora), toMin(r.hora) + Number(r.duracion)]);
  const bl = await q(`SELECT desde, hasta FROM bloqueos WHERE fecha = $1`, [fecha]);
  for (const b of bl) {
    if (!b.desde || !b.hasta) return null; // día completo bloqueado = cerrado
    ocupado.push([toMin(b.desde), toMin(b.hasta)]);
  }
  const out = [];
  const ini = toMin(h.abre), fin = toMin(h.cierra), paso = Math.max(5, +cfg.intervalo || 30);
  // Un servicio con hora fija se ofrece solo a esa hora; el resto, cada "paso" minutos
  const inicios = [];
  const cerrado = !cfg.horario[diaSemana(fecha)]; // día cerrado: solo salen los sobrecupos
  const fijas = esHora(solo) || cerrado ? [] : listaHoras(cfg.horasFijas);
  if (esHora(solo)) { if (!cerrado) inicios.push(toMin(solo)); }
  else if (fijas.length) inicios.push(...fijas.map(toMin));
  else for (let t = ini; t + duracion <= fin; t += paso) inicios.push(t);
  for (const t of inicios) {
    // Las horas fijas (generales o de un servicio) se respetan tal cual: no dependen de apertura, cierre ni almuerzo
    const exacta = fijas.length || esHora(solo);
    if (!exacta && (t < ini || t + duracion > fin)) continue;
    if (!exacta && alm && t < alm[1] && t + duracion > alm[0]) continue; // almuerzo: no se muestra
    // Las horas de hoy que ya pasaron (o sin la anticipación mínima) se muestran en rojo
    const tarde = !admin && fecha === hoy.fecha && t < hoy.min + (+cfg.anticipacion || 0);
    out.push({ hora: toHora(t), libre: !tarde && !ocupado.some(([a, b]) => t < b && t + duracion > a) });
  }
  // Sobrecupo: abre un cupo más a esa hora aunque esté ocupada, hasta que alguien lo tome
  const tomados = res.filter((r) => r.origen === "sobrecupo" && r.id !== excluir && ACTIVOS.includes(r.estado));
  for (const e of extras) {
    if (tomados.some((r) => r.hora === e.hora)) continue; // ya lo tomaron: queda en rojo (más abajo)
    const pasado = !admin && fecha === hoy.fecha && toMin(e.hora) <= hoy.min;
    const i = out.findIndex((x) => x.hora === e.hora);
    if (i >= 0 && out[i].libre) continue; // la hora normal sigue libre: se ofrece primero esa
    const x = { hora: e.hora, libre: !pasado, sobrecupo: true, precio: e.precio || 0 };
    if (i >= 0) out[i] = x; else out.push(x);
  }
  // Los sobrecupos ocupados no desaparecen
  if (!esHora(solo)) for (const r of tomados) if (!out.some((x) => x.hora === r.hora)) out.push({ hora: r.hora, libre: false, sobrecupo: true });
  return out.sort((a, b) => a.hora.localeCompare(b.hora));
}
async function horasLibres(fecha, duracion, opts) {
  return ((await horasDelDia(fecha, duracion, opts)) || []).filter((x) => x.libre).map((x) => x.hora);
}

// ---------- Utilidades HTTP ----------
const codigo = () => { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let s = ""; const b = crypto.randomBytes(6); for (const x of b) s += A[x % A.length]; return s; };
const limpiarTel = (t) => String(t || "").replace(/[^\d+]/g, "");
const digitos = (t) => String(t || "").replace(/\D/g, "");
const texto = (s, n) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

function enviar(res, code, data, headers = {}) {
  const body = typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(code, {
    "Content-Type": typeof data === "object" && !Buffer.isBuffer(data) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...headers,
  });
  res.end(body);
}
const error = (res, code, msg) => enviar(res, code, { error: msg });

function leerJson(req) {
  return new Promise((ok, mal) => {
    let s = "";
    req.on("data", (c) => { s += c; if (s.length > 20000) { mal(new Error("muy grande")); req.destroy(); } });
    req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { mal(e); } });
    req.on("error", mal);
  });
}

// Una reserva a la vez, para que nunca se tome dos veces la misma hora
let cola = Promise.resolve();
const enFila = (fn) => { const p = cola.then(fn, fn); cola = p.catch(() => {}); return p; };

// Límite simple por IP
const intentos = new Map();
function limitar(ip, clave, max, ventanaMs) {
  const k = clave + ip, now = Date.now();
  const arr = (intentos.get(k) || []).filter((t) => now - t < ventanaMs);
  arr.push(now); intentos.set(k, arr);
  return arr.length > max;
}
setInterval(() => intentos.clear(), 60 * 60 * 1000).unref();

// ---------- Sesión del anfitrión ----------
const firmar = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("base64url");
function crearToken(datos = { r: "a" }, dias = 30) {
  const p = Buffer.from(JSON.stringify({ ...datos, exp: Date.now() + dias * 864e5 })).toString("base64url");
  return p + "." + firmar(p);
}
function leerToken(req) {
  const t = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const [p, f] = t.split(".");
  if (!p || !f) return null;
  const a = Buffer.from(firmar(p)), b = Buffer.from(f);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const d = JSON.parse(Buffer.from(p, "base64url").toString()); return d.exp > Date.now() ? d : null; } catch { return null; }
}
const tokenValido = (req) => leerToken(req)?.r === "a"; // solo el anfitrión
// La sesión del cliente se guarda además en una cookie: Safari la conserva aunque borre lo demás
const DIAS_SESION = 400; // máximo que aceptan los navegadores; se renueva en cada visita
const cookieSesion = (valor, segundos) => `tb_s=${valor}; Path=/; Max-Age=${segundos}; HttpOnly; Secure; SameSite=Lax`;
function sesionCliente(res, code, cliente) {
  const token = crearToken({ r: "c", id: cliente.id }, DIAS_SESION);
  return enviar(res, code, { token, cliente }, { "Set-Cookie": cookieSesion(token, DIAS_SESION * 86400) });
}
async function clienteDe(req) {
  const galleta = /(?:^|;\s*)tb_s=([^;]+)/.exec(req.headers.cookie || "")?.[1];
  const d = leerToken(req) || (galleta ? leerToken({ headers: { authorization: galleta } }) : null);
  if (d?.r !== "c") return null;
  return (await q(`SELECT id, nombre, email, telefono FROM clientes WHERE id = $1`, [d.id]))[0] || null;
}
// Contraseñas de clientes: scrypt con sal
function hashPass(clave, sal = crypto.randomBytes(16).toString("hex")) {
  return sal + ":" + crypto.scryptSync(String(clave), sal, 32).toString("hex");
}
function passOk(clave, guardado) {
  const [sal, h] = String(guardado).split(":");
  if (!sal || !h) return false;
  const a = Buffer.from(hashPass(clave, sal).split(":")[1], "hex"), b = Buffer.from(h, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const esEmail = (e) => /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e || "");
const limpiarEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 120);

// ---------- Correos ----------
// Usa SMTP (Gmail con contraseña de aplicación, Brevo, etc.). Sin SMTP_USER solo los muestra en el registro.
let transporte = null;
function correo() {
  if (transporte !== null) return transporte;
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return (transporte = false);
  try {
    const nodemailer = require("nodemailer");
    transporte = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port: +(process.env.SMTP_PORT || 465),
      secure: +(process.env.SMTP_PORT || 465) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  } catch (e) { console.error("nodemailer no disponible", e.message); transporte = false; }
  return transporte;
}
const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const BASE_URL = () => (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
function fechaLarga(f) {
  const [y, m, d] = f.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("es-CL", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  return t.charAt(0).toUpperCase() + t.slice(1);
}
function plantilla(titulo, cuerpo, negocio, boton = "Ver o cancelar mis reservas", pie = "Este correo se envió automáticamente al reservar.") {
  const base = BASE_URL();
  return `<!DOCTYPE html><html><body style="margin:0;background:#f2efea;font-family:Arial,Helvetica,sans-serif;color:#141414">
<div style="max-width:520px;margin:0 auto;padding:24px 16px">
 <div style="background:#0b0b0c;border-radius:18px 18px 0 0;padding:22px;text-align:center">
  ${base ? `<img src="${base}/logo.png" width="90" height="90" alt="" style="border-radius:50%;border:3px solid #d42a2a">` : ""}
  <div style="color:#fff;font-size:24px;font-weight:bold;margin-top:10px">${escH(negocio.nombre || "True Barber")}</div>
 </div>
 <div style="background:#fff;border-radius:0 0 18px 18px;padding:24px">
  <h1 style="font-size:22px;margin:0 0 14px">${titulo}</h1>
  ${cuerpo}
  ${negocio.direccion ? `<p style="color:#555;font-size:14px;margin:18px 0 0">📍 ${escH(negocio.direccion)}</p>` : ""}
  ${base ? `<p style="margin:22px 0 0"><a href="${base}/" style="display:inline-block;background:#d42a2a;color:#fff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:12px">${boton}</a></p>` : ""}
 </div>
 <p style="text-align:center;color:#888;font-size:12px">${pie}</p>
</div></body></html>`;
}
function tablaReserva(r) {
  const f = (a, b) => `<tr><td style="padding:8px 0;color:#666">${a}</td><td style="padding:8px 0;text-align:right;font-weight:bold">${b}</td></tr>`;
  return `<table style="width:100%;border-collapse:collapse;font-size:16px;border-top:1px solid #eee;border-bottom:1px solid #eee">
${f("Servicio", escH(r.servicio))}${f("Día", escH(fechaLarga(r.fecha)))}${f("Hora", escH(r.hora))}${f("Total", (cacheConfig?.servicios.some((s) => s.desde && s.nombre === r.servicio) ? "Desde " : "") + "$" + Number(r.precio).toLocaleString("es-CL"))}${f("Código", escH(r.id))}</table>`;
}
async function enviarCorreo(para, asunto, html) {
  if (!esEmail(para)) return;
  const t = correo();
  if (!t) { console.log(`[correo no configurado] Para: ${para} · ${asunto.replace(/\d{6}/g, "******")}`); return; }
  try {
    await t.sendMail({ from: `"${(await getConfig()).negocio.nombre || "True Barber"}" <${process.env.SMTP_FROM || process.env.SMTP_USER}>`, to: para, subject: asunto, html });
  } catch (e) { console.error("No se pudo enviar correo a", para, e.message); }
}
// ---------- Notificaciones al celular del anfitrión (Web Push) ----------
let webpush = null, clavesPush = null;
async function prepararPush() {
  try { webpush = require("web-push"); } catch { console.log("web-push no instalado: sin notificaciones"); return; }
  let r = await q(`SELECT valor FROM ajustes WHERE clave = $1`, ["vapid"]);
  if (r.length) clavesPush = JSON.parse(r[0].valor);
  else {
    clavesPush = webpush.generateVAPIDKeys();
    await q(`INSERT INTO ajustes (clave, valor) VALUES ($1, $2) ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor`, ["vapid", JSON.stringify(clavesPush)]);
  }
  // Apple rechaza el aviso si este correo viene con espacios
  webpush.setVapidDetails("mailto:" + ((process.env.SMTP_USER || "").replace(/\s/g, "") || "avisos@truebarber.cl"), clavesPush.publicKey, clavesPush.privateKey);
}
// Devuelve cuántos avisos salieron y deja en el registro el motivo de los que fallan
async function avisarAnfitrion(titulo, cuerpo) {
  if (!webpush || !clavesPush) return { total: 0, enviados: 0, error: "Avisos no disponibles en el servidor" };
  const subs = await q(`SELECT endpoint, datos FROM avisos`);
  let enviados = 0, error = "";
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification(JSON.parse(s.datos), JSON.stringify({ titulo, cuerpo, url: "/admin" }), { TTL: 3600, urgency: "high" });
      enviados++;
    } catch (e) {
      error = String(e.statusCode || e.message);
      console.error("No se pudo enviar aviso:", e.statusCode || "", e.body || e.message);
      if (e.statusCode === 404 || e.statusCode === 410) await q(`DELETE FROM avisos WHERE endpoint = $1`, [s.endpoint]);
    }
  }));
  console.log(`Aviso "${titulo.split(":")[0]}": ${enviados} de ${subs.length} equipos`);
  return { total: subs.length, enviados, error };
}

// ---------- Notificaciones al celular del cliente ----------
const fin8 = (t) => String(t || "").replace(/\D/g, "").slice(-8);
async function equiposDe(r) {
  const email = String(r.email || "").toLowerCase(), tel = fin8(r.telefono);
  return q(`SELECT endpoint, datos FROM avisos_cliente WHERE (email <> '' AND email = $1) OR (telefono <> '' AND telefono = $2)`, [email, tel]);
}
async function enviarAviso(s, titulo, cuerpo) {
  if (!webpush || !clavesPush) return;
  try {
    await webpush.sendNotification(JSON.parse(s.datos), JSON.stringify({ titulo, cuerpo, url: "/" }), { TTL: 6 * 3600, urgency: "high" });
  } catch (e) {
    console.error("No se pudo enviar aviso a cliente:", e.statusCode || "", e.body || e.message);
    if (e.statusCode === 404 || e.statusCode === 410) await q(`DELETE FROM avisos_cliente WHERE endpoint = $1`, [s.endpoint]);
  }
}
async function avisarCliente(r, titulo, cuerpo) {
  try { await Promise.all((await equiposDe(r)).map((s) => enviarAviso(s, titulo, cuerpo))); }
  catch (e) { console.error("Aviso a cliente", e); }
}
const textoHora = (r) => `${r.servicio} · ${fechaLarga(r.fecha)} a las ${r.hora}`;
const esFutura = (r) => { const h = ahoraCL(); return r.fecha > h.fecha || (r.fecha === h.fecha && toMin(r.hora) > h.min); };

async function correosReserva(r, tipo) {
  const corto = `${fechaLarga(r.fecha)} · ${r.hora}`;
  const sc = r.origen === "sobrecupo";
  if (tipo === "nueva") avisarAnfitrion(`${sc ? "Nuevo sobrecupo" : "Nueva reserva"}: ${r.nombre}`, `${r.servicio} · ${corto}`);
  if (tipo === "cancelada") avisarAnfitrion(`Canceló: ${r.nombre}`, `${r.servicio} · ${corto}`);
  if (tipo === "nueva") avisarCliente(r, "Hora agendada ✅", textoHora(r));
  if (tipo === "cancelada") avisarCliente(r, "Hora cancelada", textoHora(r));
  const cfg = await getConfig(), n = cfg.negocio;
  if (tipo === "nueva") {
    enviarCorreo(r.email, `${sc ? "Sobrecupo reservado" : "Hora reservada"}: ${fechaLarga(r.fecha)} a las ${r.hora}`,
      plantilla(`¡Te esperamos, ${escH(r.nombre.split(" ")[0])}!`, `<p style="margin:0 0 14px">Tu ${sc ? "sobrecupo" : "hora"} quedó ${sc ? "reservado" : "reservada"}:</p>${tablaReserva(r)}<p style="color:#555;font-size:14px">Si no puedes venir, cancela desde la página con tu código para liberar la hora.</p>`, n));
    if (n.email) enviarCorreo(n.email, `${sc ? "Nuevo sobrecupo" : "Nueva reserva"}: ${r.nombre} · ${fechaLarga(r.fecha)} ${r.hora}`,
      plantilla(sc ? "Nuevo sobrecupo" : "Nueva reserva", `${tablaReserva(r)}<p>Cliente: <b>${escH(r.nombre)}</b><br>Teléfono: ${escH(r.telefono)}<br>Correo: ${escH(r.email)}</p>`, n));
  } else if (tipo === "cancelada") {
    enviarCorreo(r.email, `Reserva cancelada: ${fechaLarga(r.fecha)} ${r.hora}`, plantilla("Tu reserva fue cancelada", `${tablaReserva(r)}<p>Puedes reservar otra hora cuando quieras.</p>`, n));
    if (n.email) enviarCorreo(n.email, `Cancelación: ${r.nombre} · ${fechaLarga(r.fecha)} ${r.hora}`, plantilla("Un cliente canceló", `${tablaReserva(r)}<p>${escH(r.nombre)} · ${escH(r.telefono)}</p>`, n));
  }
}
// Cancelación hecha desde el panel: avisa solo si era una hora pendiente que aún no pasaba
function avisarCancelacionPanel(r, negocio) {
  const hoy = ahoraCL();
  if (r && ["pendiente", "llego"].includes(r.estado) && esFutura(r)) avisarCliente(r, "La barbería canceló tu hora", textoHora(r));
  const avisar = !!r && ["pendiente", "llego"].includes(r.estado) && esEmail(r.email) && (r.fecha > hoy.fecha || (r.fecha === hoy.fecha && toMin(r.hora) > hoy.min));
  if (avisar) enviarCorreo(r.email, `Reserva cancelada: ${fechaLarga(r.fecha)} ${r.hora}`,
    plantilla("La barbería canceló tu reserva", `${tablaReserva(r)}<p>Disculpa las molestias. Puedes reservar otra hora cuando quieras.</p>`, negocio));
  return avisar;
}
const hashClave = (c) => crypto.createHash("sha256").update("tb-clave:" + String(c || "")).digest();
async function claveOk(c) {
  const r = await q(`SELECT valor FROM ajustes WHERE clave = $1`, ["clave"]);
  const guardada = r.length ? Buffer.from(r[0].valor, "hex") : hashClave(ADMIN_PASSWORD);
  return crypto.timingSafeEqual(hashClave(c), guardada);
}

const fila = (r) => ({ ...r, duracion: Number(r.duracion), precio: Number(r.precio), creado: Number(r.creado) });

// ---------- Rutas ----------
const ESTATICOS = {
  "/": ["index.html", "text/html; charset=utf-8", "no-cache"],
  "/admin": ["admin.html", "text/html; charset=utf-8", "no-cache"],
  "/logo.png": ["logo.png", "image/png", "public, max-age=86400"],
  "/compartir.jpg": ["compartir.jpg", "image/jpeg", "public, max-age=86400"],
  "/icono-app.png": ["icono-app.png", "image/png", "public, max-age=86400"],
  "/robots.txt": ["robots.txt", "text/plain", "public, max-age=86400"],
  "/manifest.json": ["manifest.json", "application/manifest+json", "public, max-age=86400"],
  "/manifest-cliente.json": ["manifest-cliente.json", "application/manifest+json", "public, max-age=86400"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8", "no-cache"],
};

async function manejar(req, res) {
  const url = new URL(req.url, "http://x");
  const ruta = url.pathname.replace(/\/+$/, "") || "/";
  // Baja de las invitaciones (con botón, para que un antivirus que abra el enlace no dé de baja solo)
  if (ruta === "/baja") {
    const email = String(url.searchParams.get("e") || "").toLowerCase(), t = url.searchParams.get("t") || "";
    const valido = esEmail(email) && t === firmaBaja(email);
    let texto = "El enlace no es válido.";
    if (valido && req.method === "POST") {
      await marcar(`baja:${email}`);
      texto = "Listo, no te enviaremos más invitaciones. Los correos de tus reservas seguirán llegando.";
    } else if (valido) texto = `¿Dejar de recibir invitaciones para volver?</p><form method="post"><button style="padding:14px 22px;border:0;border-radius:12px;background:#d42a2a;color:#fff;font-size:16px">Sí, darme de baja</button></form><p>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>True Barber</title><body style="background:#0b0b0c;color:#fff;font-family:sans-serif;text-align:center;padding:48px 20px"><p>${texto}</p></body>`);
  }
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const m = req.method;

  if (m === "GET" && ESTATICOS[ruta]) {
    const [f, tipo, cache] = ESTATICOS[ruta];
    return fs.readFile(path.join(__dirname, "public", f), (e, d) => e ? error(res, 404, "No encontrado") : enviar(res, 200, d, { "Content-Type": tipo, "Cache-Control": cache }));
  }
  if (ruta === "/salud") return enviar(res, 200, { ok: true });

  // ----- Público -----
  if (m === "GET" && ruta === "/api/info") {
    const cfg = await getConfig();
    const hoy = ahoraCL();
    const dias = [];
    const bl = await q(`SELECT fecha FROM bloqueos WHERE desde IS NULL AND fecha >= $1`, [hoy.fecha]);
    const cerrados = new Set(bl.map((b) => b.fecha));
    for (let i = 0; i <= cfg.diasAdelante; i++) {
      const f = sumarDias(hoy.fecha, i);
      dias.push({ fecha: f, abierto: !!cfg.horario[diaSemana(f)] && !cerrados.has(f) });
    }
    const { email: _privado, ...negocioPublico } = cfg.negocio;
    return enviar(res, 200, { negocio: negocioPublico, servicios: cfg.servicios, especiales: (cfg.especiales || []).filter((x) => x.fecha >= hoy.fecha), horario: cfg.horario, hoy: hoy.fecha, dias });
  }

  if (m === "GET" && ruta === "/api/horas") {
    const cfg = await getConfig();
    const fecha = url.searchParams.get("fecha");
    const s = cfg.servicios.find((x) => x.id === url.searchParams.get("servicio"));
    if (!esFecha(fecha) || !s) return error(res, 400, "Datos inválidos");
    const todas = (await horasDelDia(fecha, +s.duracion, { solo: s.solo, servicio: s.id })) || [];
    return enviar(res, 200, { horas: todas.filter((x) => x.libre).map((x) => x.hora), todas });
  }

  if (m === "GET" && ruta === "/api/dias") {
    const cfg = await getConfig();
    const s = cfg.servicios.find((x) => x.id === url.searchParams.get("servicio"));
    if (!s) return error(res, 400, "Datos inválidos");
    const hoy = ahoraCL().fecha, dias = [];
    for (let i = 0; i <= cfg.diasAdelante; i++) {
      const f = sumarDias(hoy, i);
      const t = await horasDelDia(f, +s.duracion, { solo: s.solo, servicio: s.id });
      dias.push({ fecha: f, estado: !t || !t.length ? "cerrado" : t.some((x) => x.libre) ? "libre" : "lleno" });
    }
    return enviar(res, 200, { hoy, dias });
  }

  if (m === "POST" && ruta === "/api/reservar") {
    if (limitar(ip, "res", 8, 15 * 60e3)) return error(res, 429, "Demasiados intentos. Espera unos minutos.");
    const b = await leerJson(req);
    if (b.web) return enviar(res, 200, { ok: true, reserva: { id: "OK" } }); // trampa para bots
    const cfg = await getConfig();
    const s = cfg.servicios.find((x) => x.id === b.servicio);
    const cli = await clienteDe(req);
    const nombre = cli ? cli.nombre : texto(b.nombre, 60), tel = cli ? cli.telefono : limpiarTel(b.telefono).slice(0, 16);
    const email = cli ? cli.email : limpiarEmail(b.email);
    if (!s) return error(res, 400, "Elige un servicio.");
    if (!esFecha(b.fecha) || !esHora(b.hora)) return error(res, 400, "Elige día y hora.");
    if (nombre.length < 2) return error(res, 400, "Escribe tu nombre.");
    if (digitos(tel).length < 8) return error(res, 400, "Escribe un teléfono válido.");
    if (!esEmail(email)) return error(res, 400, "Escribe un correo válido para enviarte la confirmación.");
    return enFila(async () => {
      const cupo = ((await horasDelDia(b.fecha, +s.duracion, { solo: s.solo, servicio: s.id })) || []).find((x) => x.libre && x.hora === b.hora);
      if (!cupo) return error(res, 409, "Esa hora se acaba de ocupar. Elige otra.");
      const hoy = ahoraCL().fecha;
      const fin9 = digitos(tel).slice(-9);
      const prev = await q(`SELECT telefono, estado FROM reservas WHERE fecha >= $1`, [hoy]);
      const activas = prev.filter((r) => r.estado === "pendiente" && digitos(r.telefono).slice(-9) === fin9).length;
      if (activas >= (+cfg.maxPorTelefono || 2)) return error(res, 409, "Ya tienes reservas pendientes con este teléfono. Escríbenos para cambiarlas.");
      const r = { id: codigo(), fecha: b.fecha, hora: b.hora, duracion: +s.duracion, servicio: s.nombre, precio: cupo.precio || precioDe(cfg, s, b.fecha), nombre, telefono: tel, email, cliente_id: cli ? cli.id : null, estado: "pendiente", nota: "", origen: cupo.sobrecupo ? "sobrecupo" : "web", creado: Date.now() };
      await q(`INSERT INTO reservas (id, fecha, hora, duracion, servicio, precio, nombre, telefono, email, cliente_id, estado, nota, origen, creado) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [r.id, r.fecha, r.hora, r.duracion, r.servicio, r.precio, r.nombre, r.telefono, r.email, r.cliente_id, r.estado, r.nota, r.origen, r.creado]);
      correosReserva(r, "nueva");
      return enviar(res, 201, { ok: true, reserva: r });
    });
  }

  if (m === "POST" && ruta === "/api/cancelar") {
    if (limitar(ip, "can", 10, 15 * 60e3)) return error(res, 429, "Demasiados intentos. Espera unos minutos.");
    const b = await leerJson(req);
    const id = texto(b.codigo, 12).toUpperCase();
    const r = (await q(`SELECT * FROM reservas WHERE id = $1`, [id]))[0];
    const cli = await clienteDe(req);
    const esDueno = r && ((cli && (r.cliente_id === cli.id || r.email === cli.email)) || (digitos(b.telefono).length >= 8 && digitos(r.telefono).slice(-8) === digitos(b.telefono).slice(-8)));
    if (!esDueno) return error(res, 404, "No encontramos una reserva con ese código y teléfono.");
    if (r.estado !== "pendiente") return error(res, 409, "Esta reserva ya no se puede cancelar.");
    await q(`UPDATE reservas SET estado = $1 WHERE id = $2`, ["cancelada", id]);
    const can = fila({ ...r, estado: "cancelada" });
    correosReserva(can, "cancelada");
    return enviar(res, 200, { ok: true, reserva: can });
  }

  // ----- Avisos en el celular del cliente -----
  if (m === "GET" && ruta === "/api/avisos/clave") return enviar(res, 200, { clave: clavesPush ? clavesPush.publicKey : null });
  if (m === "POST" && ruta === "/api/avisos") {
    if (limitar(ip, "avc", 40, 15 * 60e3)) return error(res, 429, "Demasiados intentos. Espera unos minutos.");
    const b = await leerJson(req);
    if (!b.sub || typeof b.sub.endpoint !== "string" || !/^https:\/\//.test(b.sub.endpoint)) return error(res, 400, "Suscripción inválida");
    // Solo se vincula a quien demuestra ser: su sesión, o el código de reserva junto a su celular
    const cli = await clienteDe(req);
    let propia = null;
    if (b.codigo) {
      const r = (await q(`SELECT * FROM reservas WHERE id = $1`, [texto(b.codigo, 12).toUpperCase()]))[0];
      if (r && fin8(r.telefono) === fin8(b.telefono)) propia = fila(r);
    }
    if (!cli && !propia) return error(res, 400, "Primero reserva o inicia sesión.");
    const email = String(cli?.email || propia?.email || "").toLowerCase(), tel = propia ? fin8(propia.telefono) : "";
    await q(`INSERT INTO avisos_cliente (endpoint, datos, email, telefono, creado) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (endpoint) DO UPDATE SET
      datos = EXCLUDED.datos, email = CASE WHEN EXCLUDED.email <> '' THEN EXCLUDED.email ELSE avisos_cliente.email END,
      telefono = CASE WHEN EXCLUDED.telefono <> '' THEN EXCLUDED.telefono ELSE avisos_cliente.telefono END`,
      [b.sub.endpoint, JSON.stringify(b.sub), email, tel, Date.now()]);
    // Al activar, confirma de inmediato la hora que acaba de tomar
    if (b.confirmar) {
      const s = { endpoint: b.sub.endpoint, datos: JSON.stringify(b.sub) };
      if (propia && propia.estado === "pendiente" && esFutura(propia)) enviarAviso(s, "Hora agendada ✅", textoHora(propia));
      else enviarAviso(s, "Avisos activados ✅", "Te avisaremos de tus horas en True Barber.");
    }
    return enviar(res, 200, { ok: true });
  }
  if (m === "POST" && ruta === "/api/avisos/borrar") {
    const b = await leerJson(req);
    await q(`DELETE FROM avisos_cliente WHERE endpoint = $1`, [String(b.endpoint || "")]);
    return enviar(res, 200, { ok: true });
  }

  if (m === "POST" && ruta === "/api/mis-reservas") {
    if (limitar(ip, "mis", 60, 15 * 60e3)) return error(res, 429, "Demasiados intentos. Espera unos minutos.");
    const b = await leerJson(req);
    const items = Array.isArray(b.items) ? b.items.slice(0, 20) : [];
    const out = [];
    for (const it of items) {
      const r = (await q(`SELECT * FROM reservas WHERE id = $1`, [texto(it.codigo, 12).toUpperCase()]))[0];
      if (r && digitos(r.telefono).slice(-8) === digitos(it.telefono).slice(-8)) out.push(fila(r));
    }
    out.sort((a, z) => (a.fecha + a.hora).localeCompare(z.fecha + z.hora));
    return enviar(res, 200, { reservas: out, hoy: ahoraCL().fecha });
  }

  // ----- Cuentas de clientes -----
  if (m === "POST" && ruta === "/api/cuenta/registro") {
    if (limitar(ip, "reg", 10, 60 * 60e3)) return error(res, 429, "Demasiados intentos. Espera unos minutos.");
    const b = await leerJson(req);
    const nombre = texto(b.nombre, 60), email = limpiarEmail(b.email), tel = limpiarTel(b.telefono).slice(0, 16);
    if (nombre.length < 2) return error(res, 400, "Escribe tu nombre.");
    if (!esEmail(email)) return error(res, 400, "Escribe un correo válido.");
    if (digitos(tel).length < 8) return error(res, 400, "Escribe tu celular.");
    if (String(b.clave || "").length < 6) return error(res, 400, "La contraseña debe tener al menos 6 caracteres.");
    if ((await q(`SELECT id FROM clientes WHERE email = $1`, [email])).length) return error(res, 409, "Ya existe una cuenta con ese correo. Ingresa con tu contraseña.");
    const c = { id: codigo() + codigo(), nombre, email, telefono: tel };
    await q(`INSERT INTO clientes (id, nombre, email, telefono, hash, creado) VALUES ($1,$2,$3,$4,$5,$6)`, [c.id, nombre, email, tel, hashPass(b.clave), Date.now()]);
    const n = (await getConfig()).negocio;
    enviarCorreo(email, `Bienvenido a ${n.nombre || "True Barber"}`, plantilla(`¡Hola, ${escH(nombre.split(" ")[0])}!`, `<p>Tu cuenta quedó creada. Ahora puedes reservar en segundos y ver tus horas en un solo lugar.</p>`, n));
    return sesionCliente(res, 201, c);
  }
  if (m === "POST" && ruta === "/api/cuenta/login") {
    if (limitar(ip, "clog", 12, 15 * 60e3)) return error(res, 429, "Demasiados intentos. Espera 15 minutos.");
    const b = await leerJson(req);
    const c = (await q(`SELECT * FROM clientes WHERE email = $1`, [limpiarEmail(b.email)]))[0];
    if (!c || !passOk(b.clave, c.hash)) return error(res, 401, "Correo o contraseña incorrectos.");
    return sesionCliente(res, 200, { id: c.id, nombre: c.nombre, email: c.email, telefono: c.telefono });
  }
  if (m === "POST" && ruta === "/api/cuenta/recuperar") {
    if (limitar(ip, "rec", 5, 60 * 60e3)) return error(res, 429, "Demasiados intentos. Espera un rato.");
    const b = await leerJson(req);
    const c = (await q(`SELECT * FROM clientes WHERE email = $1`, [limpiarEmail(b.email)]))[0];
    if (c) {
      const cod = String(crypto.randomInt(100000, 1000000));
      await q(`UPDATE clientes SET reset_codigo = $1, reset_exp = $2 WHERE id = $3`, [hashPass(cod), Date.now() + 15 * 60e3, c.id]);
      enviarCorreo(c.email, `Tu código: ${cod}`, plantilla("Recupera tu contraseña", `<p>Tu código es:</p><p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:8px 0">${cod}</p><p style="color:#555">Vence en 15 minutos. Si no lo pediste, ignora este correo.</p>`, (await getConfig()).negocio));
    }
    return enviar(res, 200, { ok: true }); // misma respuesta exista o no la cuenta
  }
  if (m === "POST" && ruta === "/api/cuenta/restablecer") {
    if (limitar(ip, "rst", 10, 15 * 60e3)) return error(res, 429, "Demasiados intentos. Espera unos minutos.");
    const b = await leerJson(req);
    const c = (await q(`SELECT * FROM clientes WHERE email = $1`, [limpiarEmail(b.email)]))[0];
    if (!c || !c.reset_codigo || Number(c.reset_exp) < Date.now() || !passOk(String(b.codigo || "").trim(), c.reset_codigo)) return error(res, 400, "El código no es válido o ya venció.");
    if (String(b.clave || "").length < 6) return error(res, 400, "La contraseña debe tener al menos 6 caracteres.");
    await q(`UPDATE clientes SET hash = $1, reset_codigo = NULL, reset_exp = NULL WHERE id = $2`, [hashPass(b.clave), c.id]);
    return sesionCliente(res, 200, { id: c.id, nombre: c.nombre, email: c.email, telefono: c.telefono });
  }
  if (m === "POST" && ruta === "/api/cuenta/salir") return enviar(res, 200, { ok: true }, { "Set-Cookie": cookieSesion("", 0) });
  if (ruta === "/api/cuenta" || ruta === "/api/cuenta/reservas") {
    const cli = await clienteDe(req);
    if (!cli) return error(res, 401, "Ingresa a tu cuenta.");
    if (m === "GET" && ruta === "/api/cuenta") return sesionCliente(res, 200, cli);
    if (m === "PUT" && ruta === "/api/cuenta") {
      const b = await leerJson(req);
      const nombre = texto(b.nombre, 60) || cli.nombre, tel = digitos(b.telefono).length >= 8 ? limpiarTel(b.telefono).slice(0, 16) : cli.telefono;
      await q(`UPDATE clientes SET nombre = $1, telefono = $2 WHERE id = $3`, [nombre, tel, cli.id]);
      return enviar(res, 200, { cliente: { ...cli, nombre, telefono: tel } });
    }
    if (m === "GET" && ruta === "/api/cuenta/reservas") {
      const r = await q(`SELECT * FROM reservas WHERE cliente_id = $1 OR email = $2 ORDER BY fecha DESC, hora DESC LIMIT 50`, [cli.id, cli.email]);
      return enviar(res, 200, { reservas: r.map(fila), hoy: ahoraCL().fecha });
    }
  }

  // ----- Anfitrión -----
  if (m === "POST" && ruta === "/api/admin/login") {
    if (limitar(ip, "log", 10, 15 * 60e3)) return error(res, 429, "Demasiados intentos. Espera 15 minutos.");
    const b = await leerJson(req);
    if (!(await claveOk(b.clave))) return error(res, 401, "Clave incorrecta.");
    return enviar(res, 200, { token: crearToken() });
  }

  if (ruta.startsWith("/api/admin/")) {
    if (!tokenValido(req)) return error(res, 401, "Sesión vencida. Ingresa tu clave.");
    const cfg = await getConfig();

    if (m === "GET" && ruta === "/api/admin/reservas") {
      const desde = url.searchParams.get("desde"), hasta = url.searchParams.get("hasta");
      if (!esFecha(desde) || !esFecha(hasta)) return error(res, 400, "Fechas inválidas");
      const r = await q(`SELECT * FROM reservas WHERE fecha >= $1 AND fecha <= $2 ORDER BY fecha, hora`, [desde, hasta]);
      return enviar(res, 200, { reservas: r.map(fila), hoy: ahoraCL().fecha });
    }

    if (m === "GET" && ruta === "/api/admin/buscar") {
      const t = texto(url.searchParams.get("q"), 40).toLowerCase();
      if (t.length < 2) return enviar(res, 200, { reservas: [] });
      const r = await q(`SELECT * FROM reservas ORDER BY fecha DESC, hora DESC LIMIT 2000`);
      const d = digitos(t);
      return enviar(res, 200, { reservas: r.filter((x) => x.nombre.toLowerCase().includes(t) || (x.email || "").includes(t) || x.id.toLowerCase() === t || (d.length >= 4 && digitos(x.telefono).includes(d))).slice(0, 100).map(fila) });
    }

    if (m === "GET" && ruta === "/api/admin/horas") {
      const fecha = url.searchParams.get("fecha"), dur = Math.max(5, Math.min(480, +url.searchParams.get("duracion") || 30));
      if (!esFecha(fecha)) return error(res, 400, "Fecha inválida");
      return enviar(res, 200, { horas: await horasLibres(fecha, dur, { admin: true, excluir: url.searchParams.get("excluir") }) });
    }

    if (m === "POST" && ruta === "/api/admin/reservas") {
      const b = await leerJson(req);
      const r = {
        id: codigo(), fecha: b.fecha, hora: b.hora, duracion: Math.max(5, Math.min(480, +b.duracion || 30)),
        servicio: texto(b.servicio, 60) || "Servicio", precio: Math.max(0, Math.round(+b.precio || 0)),
        nombre: texto(b.nombre, 60), telefono: limpiarTel(b.telefono).slice(0, 16), email: esEmail(limpiarEmail(b.email)) ? limpiarEmail(b.email) : "", estado: "pendiente",
        nota: texto(b.nota, 300), origen: "panel", creado: Date.now(),
      };
      if (!esFecha(r.fecha) || !esHora(r.hora) || r.nombre.length < 1) return error(res, 400, "Falta nombre, día u hora.");
      const cupo = ((await horasDelDia(r.fecha, r.duracion, { admin: true })) || []).find((x) => x.hora === r.hora);
      if (b.sobrecupo || cupo?.sobrecupo) r.origen = "sobrecupo";
      await q(`INSERT INTO reservas (id, fecha, hora, duracion, servicio, precio, nombre, telefono, email, estado, nota, origen, creado) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [r.id, r.fecha, r.hora, r.duracion, r.servicio, r.precio, r.nombre, r.telefono, r.email, r.estado, r.nota, r.origen, r.creado]);
      if (b.sobrecupo || (r.email && b.avisar)) correosReserva(r, "nueva"); // el sobrecupo avisa siempre al panel y al cliente
      else if (esFutura(r)) avisarCliente(r, "Hora agendada ✅", textoHora(r));
      return enviar(res, 201, { reserva: r });
    }

    const mr = /^\/api\/admin\/reservas\/([A-Z0-9]+)$/.exec(ruta);
    if (mr && m === "PATCH") {
      const b = await leerJson(req);
      const r = (await q(`SELECT * FROM reservas WHERE id = $1`, [mr[1]]))[0];
      if (!r) return error(res, 404, "No existe");
      const n = { ...fila(r) };
      if (b.estado && ["pendiente", "llego", "atendido", "novino", "cancelada"].includes(b.estado)) n.estado = b.estado;
      if (b.nota !== undefined) n.nota = texto(b.nota, 300);
      if (b.nombre !== undefined) n.nombre = texto(b.nombre, 60) || n.nombre;
      if (b.telefono !== undefined) n.telefono = limpiarTel(b.telefono).slice(0, 16);
      if (b.email !== undefined) n.email = esEmail(limpiarEmail(b.email)) ? limpiarEmail(b.email) : "";
      if (b.servicio !== undefined) n.servicio = texto(b.servicio, 60) || n.servicio;
      if (b.precio !== undefined) n.precio = Math.max(0, Math.round(+b.precio || 0));
      if (b.duracion !== undefined) n.duracion = Math.max(5, Math.min(480, +b.duracion || 30));
      if (esFecha(b.fecha)) n.fecha = b.fecha;
      if (esHora(b.hora)) n.hora = b.hora;
      await q(`UPDATE reservas SET estado=$1, nota=$2, nombre=$3, telefono=$4, servicio=$5, precio=$6, duracion=$7, fecha=$8, hora=$9, email=$10 WHERE id=$11`,
        [n.estado, n.nota, n.nombre, n.telefono, n.servicio, n.precio, n.duracion, n.fecha, n.hora, n.email || "", n.id]);
      const avisado = n.estado === "cancelada" && avisarCancelacionPanel(fila(r), cfg.negocio);
      return enviar(res, 200, { reserva: n, avisado });
    }
    if (mr && m === "DELETE") {
      const r = (await q(`SELECT * FROM reservas WHERE id = $1`, [mr[1]]))[0];
      await q(`DELETE FROM reservas WHERE id = $1`, [mr[1]]);
      const avisado = avisarCancelacionPanel(r, cfg.negocio);
      return enviar(res, 200, { ok: true, avisado });
    }

    if (m === "GET" && ruta === "/api/admin/bloqueos") {
      const r = await q(`SELECT * FROM bloqueos WHERE fecha >= $1 ORDER BY fecha, desde`, [sumarDias(ahoraCL().fecha, -1)]);
      return enviar(res, 200, { bloqueos: r });
    }
    if (m === "POST" && ruta === "/api/admin/bloqueos") {
      const b = await leerJson(req);
      if (!esFecha(b.fecha)) return error(res, 400, "Elige un día.");
      const todo = !b.desde && !b.hasta;
      if (!todo && (!esHora(b.desde) || !esHora(b.hasta) || b.desde >= b.hasta)) return error(res, 400, "Revisa las horas del bloqueo.");
      const hastaF = esFecha(b.hastaFecha) && b.hastaFecha >= b.fecha ? b.hastaFecha : b.fecha;
      let f = b.fecha, n = 0;
      while (f <= hastaF && n < 62) {
        await q(`INSERT INTO bloqueos (id, fecha, desde, hasta, motivo) VALUES ($1,$2,$3,$4,$5)`, [codigo(), f, todo ? null : b.desde, todo ? null : b.hasta, texto(b.motivo, 80)]);
        f = sumarDias(f, 1); n++;
      }
      return enviar(res, 201, { ok: true, dias: n });
    }
    const mb = /^\/api\/admin\/bloqueos\/([A-Z0-9]+)$/.exec(ruta);
    if (mb && m === "DELETE") {
      await q(`DELETE FROM bloqueos WHERE id = $1`, [mb[1]]);
      return enviar(res, 200, { ok: true });
    }

    if (m === "PUT" && ruta === "/api/admin/clave") {
      const b = await leerJson(req);
      if (!(await claveOk(b.actual))) return error(res, 400, "La clave actual no es correcta.");
      if (!/^\d{4}$/.test(String(b.nueva || ""))) return error(res, 400, "La clave nueva debe tener 4 números.");
      await q(`INSERT INTO ajustes (clave, valor) VALUES ($1, $2) ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor`, ["clave", hashClave(b.nueva).toString("hex")]);
      return enviar(res, 200, { ok: true });
    }

    if (m === "GET" && ruta === "/api/admin/avisos/clave") return enviar(res, 200, { clave: clavesPush ? clavesPush.publicKey : null });
    if (m === "POST" && ruta === "/api/admin/avisos") {
      const b = await leerJson(req);
      if (!b.sub || typeof b.sub.endpoint !== "string" || !/^https:\/\//.test(b.sub.endpoint)) return error(res, 400, "Suscripción inválida");
      await q(`INSERT INTO avisos (endpoint, datos, creado) VALUES ($1, $2, $3) ON CONFLICT (endpoint) DO UPDATE SET datos = EXCLUDED.datos`, [b.sub.endpoint, JSON.stringify(b.sub), Date.now()]);
      return enviar(res, 201, { ok: true });
    }
    if (m === "POST" && ruta === "/api/admin/avisos/borrar") {
      const b = await leerJson(req);
      await q(`DELETE FROM avisos WHERE endpoint = $1`, [String(b.endpoint || "")]);
      return enviar(res, 200, { ok: true });
    }
    if (m === "POST" && ruta === "/api/admin/avisos/prueba") {
      const aviso = await avisarAnfitrion("¡Avisos activados!", "Así te llegará cada reserva nueva 💈");
      return enviar(res, 200, { ok: true, ...aviso });
    }

    if (m === "GET" && ruta === "/api/admin/clientes") {
      // Nunca se envía la contraseña (hash) ni los códigos de recuperación
      const r = await q(`SELECT nombre, email, telefono, creado FROM clientes ORDER BY creado DESC`);
      return enviar(res, 200, { clientes: r.map((c) => ({ ...c, creado: Number(c.creado) })) });
    }

    if (m === "GET" && ruta === "/api/admin/frecuentes") {
      // Todos los clientes (con o sin cuenta), ordenados por las veces que han venido
      const cuentas = await q(`SELECT nombre, email, telefono FROM clientes`);
      const todas = await q(`SELECT nombre, telefono, email, fecha, estado, precio FROM reservas ORDER BY fecha, hora`);
      const lista = [], porTel = new Map(), porCorreo = new Map(), porNombre = new Map();
      const ficha = (p) => {
        const tel = String(p.telefono || "").replace(/\D/g, "").slice(-8);
        const correo = String(p.email || "").toLowerCase();
        const nombre = String(p.nombre || "").trim().toLowerCase();
        let c = (tel && porTel.get(tel)) || (correo && porCorreo.get(correo)) || (!tel && !correo && porNombre.get(nombre));
        if (!c) lista.push((c = { nombre: p.nombre, telefono: p.telefono || "", visitas: 0, total: 0, ultima: "" }));
        if (!c.telefono) c.telefono = p.telefono || "";
        if (tel) porTel.set(tel, c);
        if (correo) porCorreo.set(correo, c);
        if (!porNombre.has(nombre)) porNombre.set(nombre, c);
        return c;
      };
      cuentas.forEach(ficha);
      for (const r of todas) {
        const c = ficha(r);
        if (r.estado !== "atendido" && r.estado !== "llego") continue;
        c.visitas++;
        c.total += Number(r.precio) || 0;
        c.ultima = r.fecha;
      }
      lista.sort((a, b) => b.visitas - a.visitas || b.total - a.total || String(a.nombre).localeCompare(String(b.nombre)));
      return enviar(res, 200, { clientes: lista });
    }

    if (m === "GET" && ruta === "/api/admin/ajustes") return enviar(res, 200, cfg);
    if (m === "PUT" && ruta === "/api/admin/ajustes") {
      const b = await leerJson(req);
      const n = { ...cfg };
      if (b.negocio) n.negocio = Object.fromEntries(["nombre", "lema", "whatsapp", "instagram", "direccion", "mapa", "email"].map((k) => [k, texto(b.negocio[k], 120)]));
      if (Array.isArray(b.servicios)) {
        n.servicios = b.servicios.slice(0, 30).map((s, i) => ({
          id: texto(s.id, 40).replace(/[^a-z0-9-]/gi, "") || "s" + i + Date.now().toString(36),
          nombre: texto(s.nombre, 60) || "Servicio", precio: Math.max(0, Math.round(+s.precio || 0)),
          duracion: Math.max(5, Math.min(480, Math.round(+s.duracion || 30))), desc: texto(s.desc, 160), solo: esHora(s.solo) ? s.solo : "", desde: s.desde === undefined ? undefined : !!s.desde,
        }));
      }
      if (b.horasFijas !== undefined) n.horasFijas = listaHoras(texto(b.horasFijas, 400)).join(", ");
      if (Array.isArray(b.especiales)) {
        n.especiales = b.especiales.slice(0, 100)
          .filter((e) => esFecha(e.fecha) && n.servicios.some((s) => s.id === e.servicio) && +e.precio > 0)
          .map((e) => ({ fecha: e.fecha, servicio: e.servicio, precio: Math.round(+e.precio), motivo: texto(e.motivo, 40) }));
      }
      if (Array.isArray(b.sobrecupos)) {
        const vistos = new Set();
        n.sobrecupos = b.sobrecupos.slice(0, 200)
          .filter((e) => esFecha(e.fecha) && esHora(e.hora) && e.hora < "24:00" && !vistos.has(e.fecha + e.hora) && vistos.add(e.fecha + e.hora))
          .map((e) => ({ fecha: e.fecha, hora: e.hora, servicio: n.servicios.some((s) => s.id === e.servicio) ? e.servicio : "", precio: Math.max(0, Math.round(+e.precio || 0)) }));
      }
      if (b.horario) {
        n.horario = {};
        for (let d = 0; d < 7; d++) {
          const h = b.horario[d];
          n.horario[d] = h && esHora(h.abre) && esHora(h.cierra) && h.abre < h.cierra ? { abre: h.abre, cierra: h.cierra, almuerzo: rango(h.almuerzo) ? h.almuerzo.replace(/\s/g, "") : "" } : null;
        }
      }
      for (const [k, lo, hi] of [["intervalo", 5, 120], ["anticipacion", 0, 1440], ["diasAdelante", 1, 120], ["maxPorTelefono", 1, 10]])
        if (b[k] !== undefined) n[k] = Math.max(lo, Math.min(hi, Math.round(+b[k] || lo)));
      await guardarConfig(n);
      return enviar(res, 200, await getConfig());
    }
    return error(res, 404, "No encontrado");
  }

  return error(res, 404, "No encontrado");
}

// ---------- Recordatorios automáticos ----------
const SEMANAS_SIN_VENIR = 14; // días desde la última hora para invitar a volver
const firmaBaja = (email) => firmar("baja:" + email);
// true solo la primera vez: así ningún correo se envía dos veces, aunque se reinicie el servidor
async function marcar(clave) {
  const r = await q(`INSERT INTO recordatorios (clave, creado) VALUES ($1, $2) ON CONFLICT (clave) DO NOTHING RETURNING clave`, [clave, Date.now()]);
  return r.length > 0;
}
const fechaCL = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(ms));

async function recordarHoy(hoy, negocio) {
  if (hoy.min < 8 * 60) return; // desde las 08:00
  const filas = await q(`SELECT * FROM reservas WHERE fecha = $1 AND estado = 'pendiente'`, [hoy.fecha]);
  for (const r of filas) {
    // Quien reservó hoy mismo ya recibió la confirmación
    if (toMin(r.hora) <= hoy.min || fechaCL(Number(r.creado)) >= hoy.fecha) continue;
    if ((await equiposDe(r)).length && (await marcar(`pushhoy:${r.id}:${r.fecha}`))) await avisarCliente(r, "¡Hoy te toca corte! ✂️", `Tu hora es hoy a las ${r.hora} · ${r.servicio}`);
    if (!esEmail(r.email) || !(await marcar(`hoy:${r.id}:${r.fecha}`))) continue;
    await enviarCorreo(r.email, `Hoy tienes hora a las ${r.hora} ✂️`,
      plantilla("¡Hoy te toca corte!", `<p>Hola ${escH(r.nombre)}, te recordamos tu hora de hoy.</p>${tablaReserva(r)}<p>Si no puedes venir, cancélala para liberar el espacio.</p>`,
        negocio, "Ver o cancelar mi hora", "Recordatorio automático de tu reserva."));
  }
}

async function invitarAVolver(hoy, negocio) {
  if (hoy.min < 11 * 60 || hoy.min >= 20 * 60) return; // en horario prudente
  const filas = await q(`SELECT email, nombre, fecha FROM reservas WHERE email <> '' AND estado <> 'cancelada' ORDER BY fecha`);
  const ultima = new Map(); // queda la hora más reciente (o futura) de cada correo
  for (const r of filas) ultima.set(r.email.toLowerCase(), r);
  // Tope de 30 días para no escribir de golpe a clientes muy antiguos
  const desde = sumarDias(hoy.fecha, -30), hasta = sumarDias(hoy.fecha, -SEMANAS_SIN_VENIR);
  const base = BASE_URL();
  for (const [email, r] of ultima) {
    if (!base || !esEmail(email) || r.fecha < desde || r.fecha > hasta) continue;
    if ((await q(`SELECT clave FROM recordatorios WHERE clave = $1`, [`baja:${email}`])).length) continue;
    if (!(await marcar(`vuelve:${email}:${r.fecha}`))) continue;
    const baja = `${base}/baja?e=${encodeURIComponent(email)}&t=${firmaBaja(email)}`;
    await enviarCorreo(email, "¿Ya toca corte? ✂️",
      plantilla("Tu mejor versión está a un corte de distancia 💈", `<p>Hola ${escH(r.nombre)}, ya van un par de semanas desde tu última visita. Ese corte está pidiendo un repaso: elige tu hora cuando quieras.</p>`,
        negocio, "Reservar mi hora", `<a href="${baja}" style="color:#888">No quiero recibir más estas invitaciones</a>`));
  }
}

async function invitarAVolverPush(hoy) {
  if (hoy.min < 11 * 60 || hoy.min >= 20 * 60) return;
  const equipos = await q(`SELECT endpoint, datos, email, telefono FROM avisos_cliente`);
  if (!equipos.length) return;
  const filas = await q(`SELECT email, nombre, telefono, fecha FROM reservas WHERE estado <> 'cancelada' ORDER BY fecha`);
  const desde = sumarDias(hoy.fecha, -30), hasta = sumarDias(hoy.fecha, -SEMANAS_SIN_VENIR);
  for (const s of equipos) {
    const suya = filas.filter((r) => (s.email && String(r.email).toLowerCase() === s.email) || (s.telefono && fin8(r.telefono) === s.telefono)).pop();
    if (!suya || suya.fecha < desde || suya.fecha > hasta) continue;
    if (await marcar(`pushvuelve:${s.endpoint}:${suya.fecha}`)) // Mismo mensaje que el correo de invitación
      await enviarAviso(s, "Tu mejor versión está a un corte de distancia 💈", `Hola ${suya.nombre}, ya van un par de semanas desde tu última visita. Ese corte está pidiendo un repaso: elige tu hora cuando quieras.`);
  }
}

let enviandoRecordatorios = false;
async function revisarRecordatorios() {
  if (enviandoRecordatorios) return;
  enviandoRecordatorios = true;
  try {
    const hoy = ahoraCL(), { negocio } = await getConfig();
    await recordarHoy(hoy, negocio);
    await invitarAVolver(hoy, negocio);
    await invitarAVolverPush(hoy);
  } catch (e) { console.error("Error en recordatorios", e); }
  enviandoRecordatorios = false;
}

initDb().then(prepararPush).then(() => {
  setTimeout(revisarRecordatorios, 30 * 1000);
  setInterval(revisarRecordatorios, 10 * 60 * 1000);
  http.createServer((req, res) => {
    manejar(req, res).catch((e) => { console.error(e); if (!res.headersSent) error(res, 500, "Error del servidor. Intenta de nuevo."); });
  }).listen(PORT, () => console.log("True Barber escuchando en puerto " + PORT));
}).catch((e) => { console.error("No se pudo iniciar la base de datos", e); process.exit(1); });
