// Service worker de Ristemo para aparatos sin conexión (docs/plan-offline-fase2.md, sección 3).
// Solo lo registra un navegador emparejado como aparato, con el modo sin conexión encendido.
//
// - Guarda la pantalla /sin-conexion y los archivos que necesita (/_next/static/…).
// - Navegación: primero la red; si no hay, manda a /sin-conexion.
// - Imágenes de /_next/image (el logo): primero la red; sin conexión, la última que se vio.
// - Nunca guarda /api, acciones del servidor ni otras páginas.

const SHELL_CACHE = "ristemo-shell-v1";
const IMAGE_CACHE = "ristemo-img-v1";
const OFFLINE_URL = "/sin-conexion";
const EXTRA_ASSETS = [
  "/manifest.webmanifest",
  "/icon.png",
  "/apple-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-maskable-192.png",
  "/icons/icon-maskable-512.png",
];

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "precache") event.waitUntil(precache());
});

// Archivos de /_next/static que nombra el HTML (etiquetas y datos de React, que los nombran sin "/_next/").
// Se guardan por ruta, sin "?v=…". Las rutas pueden tener paréntesis: app/(restaurante)/…
const HTML_ASSET_RE = /(?:\/_next\/|["'])(static\/(?:chunks|css|media)\/[^"'\s<>\\?#]+)/g;
// En las hojas de estilo: url(/_next/static/media/…)
const CSS_ASSET_RE = /url\(\s*["']?(\/_next\/static\/[^"')\s?#]+)/g;

function matches(text, re) {
  return [...text.matchAll(re)].map((m) => (m[1].startsWith("/") ? m[1] : `/_next/${m[1]}`));
}

/** Guarda /sin-conexion de la versión actual y lo que carga; borra lo de versiones anteriores. */
async function precache() {
  let page;
  try {
    page = await fetch(OFFLINE_URL, { cache: "no-store", credentials: "same-origin" });
  } catch {
    return; // sin internet: se queda lo que ya había
  }
  if (!page.ok) return;
  const html = await page.clone().text();
  const assets = new Set(matches(html, HTML_ASSET_RE));
  const cache = await caches.open(SHELL_CACHE);
  const cached = new Set((await cache.keys()).map((r) => new URL(r.url).pathname));

  for (const path of [...assets]) {
    if (!path.endsWith(".css")) continue;
    // Las fuentes salen de las hojas de estilo, no del HTML.
    try {
      const css = await (cached.has(path) ? cache.match(path) : fetch(path)).then((r) => (r ? r.text() : ""));
      for (const m of matches(css, CSS_ASSET_RE)) assets.add(m);
    } catch {
      /* se intenta en el siguiente ciclo */
    }
  }

  for (const path of [...assets, ...EXTRA_ASSETS]) {
    if (cached.has(path) && path.startsWith("/_next/static/")) continue; // nombre único por versión
    try {
      const res = await fetch(path, { credentials: "same-origin" });
      if (res.ok) await cache.put(path, res);
    } catch {
      /* se intenta en el siguiente ciclo */
    }
  }
  await cache.put(OFFLINE_URL, page);

  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/_next/static/") && !assets.has(path)) await cache.delete(req);
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(caches.match(url.pathname).then((hit) => hit || fetch(req)));
    return;
  }
  // Logos optimizados por Next (el del PIN, por ejemplo): se guardan al verlos con internet
  // para que sigan saliendo sin conexión. Primero la red, así nunca se queda uno viejo.
  if (url.pathname === "/_next/image") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            void caches.open(IMAGE_CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || Response.error()))
    );
    return;
  }
  if (req.mode === "navigate") {
    event.respondWith(fetch(req).catch(() => offline(url)));
  }
});

async function offline(url) {
  const page = await caches.match(OFFLINE_URL);
  if (!page) {
    return new Response("Sin conexión.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (url.pathname === OFFLINE_URL) return page;
  const target = `${OFFLINE_URL}?desde=${encodeURIComponent(url.pathname + url.search)}`;
  return Response.redirect(target, 302);
}
