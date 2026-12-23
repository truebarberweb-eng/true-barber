# True Barber · Reservas

- `/` página para clientes: servicio, día, hora libre; reservan como invitado o con cuenta y reciben confirmación por correo.
- `/admin` panel con clave de 4 números: agenda, resumen del mes, bloqueos, ajustes y avisos al celular.

## Instalar en Render
New → Blueprint → elegir este repositorio. Render crea la página y la base de datos (render.yaml).
Al crear, pide:
- `ADMIN_PASSWORD`: clave inicial de 4 números del panel (después se cambia en Ajustes).
- `SMTP_USER`: correo Gmail de la barbería.
- `SMTP_PASS`: contraseña de aplicación de ese Gmail (16 letras).
