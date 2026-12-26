// Service worker: muestra los avisos del panel y de los clientes
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data.json(); } catch { d = { titulo: "True Barber", cuerpo: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.titulo || "True Barber", {
    body: d.cuerpo || "", icon: "/icono-app.png", badge: "/logo.png", data: { url: d.url || "/admin" }, tag: "reserva-" + Date.now(),
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/admin";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
    for (const c of cs) if (c.url.includes("/admin") === url.startsWith("/admin") && "focus" in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
