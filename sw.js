/* 温故 · 阅读: the app itself kept on the device, so it opens without the network (github.io may be slow or out of reach).
   Its own files only: the network first, so a new version shows at once; the kept copy when the network fails or takes
   longer than 2.5 s. GitHub's API (the sheets) never goes through here: the page keeps those itself, by their ids. */
const V = "wgr-shell-b4fdc673ed";
const SHELL = ["./", "index.html", "reader.js", "reader.css", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-any-192.png", "icon-any-512.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("wgr-shell-") && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const q = e.request, u = new URL(q.url);
  if (q.method !== "GET" || u.origin !== self.location.origin) return;
  e.respondWith(caches.open(V).then(c => new Promise((res, rej) => {
    let done = false;
    const kept = () => c.match(q, { ignoreSearch: true }).then(r => r || (q.mode === "navigate" ? c.match("index.html") : null));
    const use = r => { if (!done && r) { done = true; res(r); return true; } return false; };
    const t = setTimeout(() => kept().then(use), 2500);
    fetch(q).then(r => { if (r.ok) c.put(q, r.clone()).catch(() => {}); clearTimeout(t); if (!use(r)) {} })
      .catch(() => kept().then(r => { clearTimeout(t); if (!use(r) && !done) { done = true; rej(new Error("offline")); } }));
  })));
});
