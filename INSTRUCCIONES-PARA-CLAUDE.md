# True Barber · Instrucciones para continuar el proyecto

Este proyecto es la web de reservas de la barbería **True Barber** y el panel del dueño. Está terminado y probado; falta subirlo a GitHub y publicarlo en Render.

## Qué hace
- `/` página para clientes (paso a paso): elige servicio → día (días llenos en rojo) → hora (ocupadas en rojo) → datos. Reserva **como invitado** (nombre, celular, correo) o **con cuenta** (registro, login, recuperar contraseña con código al correo). Ve y cancela sus reservas.
- Correo de confirmación al reservar y al cancelar (Gmail por SMTP). Correo de bienvenida al crear cuenta.
- `/admin` panel del dueño con **pantalla de bloqueo y clave de 4 números**: agenda por día, estados (llegó/atendido/no vino), reservas manuales, pestaña **Mes** (cuánto va a generar, gráfico por día, servicios, clientes frecuentes), bloqueos de días/horas, ajustes (servicios, precios, horario, almuerzo, WhatsApp, Instagram, dirección, correo para avisos) y **notificaciones push** al celular del dueño cuando alguien reserva o cancela.

## Tecnología
- Node 20+, sin frameworks (`server.js`), dependencias: `pg`, `nodemailer`, `web-push`.
- Base de datos Postgres (`DATABASE_URL`). Sin ella usa SQLite en memoria (solo para pruebas locales).
- Archivos en `public/`: `index.html` (clientes), `admin.html` (panel), `sw.js` (avisos), `logo.png`, `manifest.json`.
- `render.yaml`: Blueprint para Render (servicio web + Postgres basic-256mb con 1 GB, región virginia).

## Variables de entorno
| Variable | Qué es |
|---|---|
| `DATABASE_URL` | La pone Render sola (Blueprint) |
| `SESSION_SECRET` | La genera Render sola |
| `ADMIN_PASSWORD` | Clave inicial de 4 números del panel (luego se cambia en Ajustes) |
| `SMTP_USER` | Gmail de la barbería |
| `SMTP_PASS` | Contraseña de aplicación de Gmail (16 letras). La pega el dueño directo en Render, nunca en el chat |

## Pasos pendientes
1. Subir todos los archivos de este .zip (manteniendo la carpeta `public/`) al repositorio **truebarberweb-eng/true-barber** (rama `main`). El repositorio ya existe y está vacío.
2. En Render (cuenta de la barbería): New → Blueprint → elegir `true-barber` → completar `ADMIN_PASSWORD`, `SMTP_USER`, `SMTP_PASS` → Apply.
3. Abrir `https://<servicio>.onrender.com/salud` (debe responder `{"ok":true}`), probar una reserva y el panel en `/admin`.
4. En el panel: cambiar clave, revisar horario, completar contacto y correo para avisos, activar avisos en el celular (en iPhone, antes agregar el panel a la pantalla de inicio).

Precios actuales: 2 servicios — Corte de pelo con cejas $10.000 (30 min) y Corte + barba y cejas $15.000 (60 min).
