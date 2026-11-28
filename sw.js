/* 温故 on the web (2026-11-28): the site's service worker. Two jobs.
   1. The site's own files (the board — 温故 next, the same program as at home —, the simple reader in read/, the fonts) kept
      on the device: the network first, so a new version shows at once; the kept copy when the network fails or takes longer
      than 2.5 s. So the app opens without the network.
   2. The board's "server". At home 温故 next asks the desktop server for its files at /__fs; here this worker answers:
      - the library, read only, from the person's shared repo (GitHub API with the read-only key of his invite): branch main
        (库: the sheets, .blocks.json, .text.json, notes), branch reader (b/: the board data — the cards of each sheet, their
        styles —, and per sheet its tablet pictures). Fetched by git id, kept (Cache Storage), so it works offline.
      - his own files (boards, review records, his notes, what he typed into cards): kept on this device, never touched by
        the owner's updates.
      - what only the owner can do (writing a sheet back, the share panel) says no.
   Updates: looked for when the board asks for the library (opening, coming back, every 30 s), at most every 8 s, with
   conditional requests (an unchanged branch costs nothing). */
const V = "wgr-shell-0e8e35f632";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-any-192.png", "icon-any-512.png", "read/", "read/index.html", "read/reader.js", "read/reader.css"];
const SCOPE = self.registration.scope;                       // e.g. https://544-debug.github.io/wengu-reader/
const SCOPE_PATH = new URL(SCOPE).pathname;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const PICS = /\.(png|jpe?g|webp|gif)$/i;

self.addEventListener("install", e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("wgr-shell-") && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });

self.addEventListener("fetch", e => {
  const q = e.request, u = new URL(q.url);
  if (u.origin !== self.location.origin) return;                      // GitHub's API: straight through
  const p = u.pathname;
  if (p === "/__fs" || p.startsWith("/__fs/") || p.startsWith("/__wengu/")) { e.respondWith(fsAnswer(q, u).catch(err => json({ ok: false, msg: String(err && err.message || err) }, 500))); return; }
  if (p.startsWith("/dev/sheets/assets/")) { e.respondWith(shell(new Request(SCOPE + "fonts/" + p.slice("/dev/sheets/assets/".length)))); return; }
  if (q.method !== "GET" || !p.startsWith(SCOPE_PATH)) return;
  e.respondWith(shell(q));
});

/* ---------- 1. the site's own files ---------- */
function shell(q) {
  return caches.open(V).then(c => new Promise((res, rej) => {
    let done = false;
    const kept = () => c.match(q, { ignoreSearch: true }).then(r => r || (q.mode === "navigate" ? c.match(new URL("index.html", q.url).href).then(x => x || c.match("index.html")) : null));
    const use = r => { if (!done && r) { done = true; res(r); return true; } return false; };
    const t = setTimeout(() => kept().then(use), 2500);
    fetch(q).then(r => { if (r.ok) c.put(q, r.clone()).catch(() => {}); clearTimeout(t); use(r); })
      .catch(() => kept().then(r => { clearTimeout(t); if (!use(r) && !done) { done = true; rej(new Error("offline")); } }));
  }));
}

/* ---------- 2. the board's server ---------- */
const json = (o, code) => new Response(JSON.stringify(o), { status: code || 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", json: "application/json; charset=utf-8", css: "text/css; charset=utf-8", html: "text/html; charset=utf-8", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8" };
const typeOf = p => TYPES[(p.split(".").pop() || "").toLowerCase()] || "application/octet-stream";
const err = (code, more) => Object.assign(new Error(code + (more ? " " + more : "")), { code });

async function cfgGet(k) { try { const r = await (await caches.open("wgr-cfg")).match("/cfg/" + k); return r ? r.json() : null; } catch (e) { return null; } }
async function cfgPut(k, v) { try { await (await caches.open("wgr-cfg")).put("/cfg/" + k, new Response(JSON.stringify(v))); } catch (e) {} }

/* GitHub: the tip of a branch (conditional), a tree, a file by its id */
async function gh(src, path, { hdr = null, as = "json", ms = 30000 } = {}) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), ms);
  try {
    let r;
    try { r = await fetch((src.api || "https://api.github.com").replace(/\/+$/, "") + path, { headers: Object.assign({ Authorization: "Bearer " + src.token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }, hdr || {}), cache: "no-store", signal: ac.signal }); }
    catch (e) { throw err("net"); }
    if (r.status === 304) return { status: 304, headers: r.headers };
    if (r.status === 401) throw err("auth");
    if (r.status === 404 || r.status === 422) throw err("gone");
    if (r.status === 409) throw err("empty");
    if (r.status === 429 || (r.status === 403 && (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("retry-after")))) throw err("rate");
    if (r.status === 403) throw err("perm");
    if (!r.ok) throw err("http", r.status);
    let body; try { body = as === "blob" ? await r.blob() : await r.json(); } catch (e) { throw err("net"); }
    return { status: r.status, headers: r.headers, body };
  } finally { clearTimeout(timer); }
}
async function head(src, branch) {
  const k = "etag/" + src.id + "/" + branch, was = await cfgGet(k);
  let r;
  try { r = await gh(src, "/repos/" + src.repo + "/commits/" + branch, { hdr: was && was.etag ? { "If-None-Match": was.etag } : null }); }
  catch (e) { if (e.code === "gone" && branch !== "main") return null; throw e; }
  if (r.status === 304) { if (was) return { commit: was.commit, tree: was.tree, changed: false }; throw err("http", "304"); }
  const j = r.body || {}, out = { commit: j.sha, tree: j.commit && j.commit.tree && j.commit.tree.sha };
  if (!out.commit || !out.tree) throw err("http", "commit");
  out.changed = !was || was.commit !== out.commit;
  await cfgPut(k, { etag: r.headers.get("etag") || "", commit: out.commit, tree: out.tree });
  return out;
}
async function tree(src, sha) {
  if (sha === EMPTY_TREE) return [];
  let r; try { r = await gh(src, "/repos/" + src.repo + "/git/trees/" + sha + "?recursive=1"); } catch (e) { if (e.code === "gone") return []; throw e; }
  return ((r.body && r.body.tree) || []).filter(e => e.type === "blob").map(e => [e.path, e.sha, e.size || 0]);
}
/* a file by its id: kept for good (an id never changes what it names); shared with the simple reader's store */
const fly = new Map();
async function blob(src, sha) {
  const key = "/b/" + sha, c = await caches.open("wgr-blobs:" + src.id);
  const hit = await c.match(key); if (hit) return hit.blob();
  if (fly.has(sha)) return fly.get(sha);
  const p = (async () => {
    const b = (await gh(src, "/repos/" + src.repo + "/git/blobs/" + sha, { hdr: { Accept: "application/vnd.github.raw+json" }, as: "blob", ms: 120000 })).body;
    try { await c.put(key, new Response(b)); } catch (e) {}
    return b;
  })().finally(() => fly.delete(sha));
  fly.set(sha, p); return p;
}

/* the library as last seen: { id, main: Map(path → [sha, size]), reader: Map, bix: board index, at, status } */
let ST = null, stFor = "", stP = null, syncing = null;
async function source() { return cfgGet("src"); }
/* the library: what was last seen at once (reading a file never waits for GitHub); asked to look (the list of pictures, which
   the board asks for when it opens and comes back, or "sync"), it looks first when it has not for 8 s. (One state for all the
   requests at once: the board asks for several files together, and they must all see the same library.) */
async function ready(look, force) {
  const src = await source();
  if (!src) throw err("nosrc");
  if (!stP || stFor !== src.id) {
    stFor = src.id;
    stP = cfgGet("lib/" + src.id).then(kept => ({ id: src.id, main: new Map((kept && kept.main) || []), reader: new Map((kept && kept.reader) || []), bix: (kept && kept.bix) || null, mc: kept && kept.mc, rc: kept && kept.rc, at: (kept && kept.at) || 0, checked: 0, status: kept ? "kept" : "none" }));
  }
  ST = await stP;
  if (!ST.at || force || (look && Date.now() - ST.checked > 8000)) await sync(src);
  return ST;
}
function sync(src) {
  if (syncing) return syncing;
  syncing = (async () => {
    const st = ST; st.checked = Date.now();
    try {
      const m = await head(src, "main");
      let changed = false;
      if (m.changed || st.mc !== m.commit || !st.main.size) { st.main = new Map((await tree(src, m.tree)).map(([p, s, n]) => [p, [s, n]])); st.mc = m.commit; changed = true; }
      const rd = await head(src, "reader");
      if (rd && (rd.changed || st.rc !== rd.commit)) { st.reader = new Map((await tree(src, rd.tree)).map(([p, s, n]) => [p, [s, n]])); st.rc = rd.commit; changed = true; }
      if (!rd && st.reader.size) { st.reader = new Map(); st.rc = null; changed = true; }
      if (changed || !st.bix) {
        const e = st.reader.get("b/index.json");
        st.bix = null;
        if (e) { try { st.bix = JSON.parse(await (await blob(src, e[0])).text()); } catch (x) {} }
      }
      st.at = Date.now(); st.status = "ok"; st.code = "";
      if (changed) await cfgPut("lib/" + src.id, { main: [...st.main], reader: [...st.reader], bix: st.bix, mc: st.mc, rc: st.rc, at: st.at });
    } catch (e) { st.status = "err"; st.code = e.code || "err"; }
  })().finally(() => { syncing = null; });
  return syncing;
}

/* ---------- the files, as the board sees them (paths from the 温故 folder) ---------- */
const MINE = /^\.温故\/next\//;                                 // what he keeps here (his boards, reviews, notes, words)
const READONLY = /^(库\/|\.温故\/(index|底稿|locations)\.json$|\.温故\/next\/(sheets|css)\/|\.温故\/缩略图\/)/;
function picsOf(st) { const o = []; for (const [p, [s, n]] of st.main) if (PICS.test(p) && !p.split("/").some(x => x.startsWith("."))) o.push([p, s, n]); return o; }
/* a file of the library: [git id, size] or a made one { text } */
function shared(st, p) {
  if (p.startsWith("库/")) { const e = st.main.get(p.slice(2)); return e ? { sha: e[0], size: e[1] } : null; }
  const bp = (st.bix && st.bix.pics) || {};
  if (p === ".温故/index.json") { const items = {}; for (const [q, e] of Object.entries(bp)) items["库/" + q] = { w: e.w, h: e.h, size: e.size, hash: e.sha }; return { text: JSON.stringify({ v: 1, items }) }; }
  if (p === ".温故/底稿.json") { const o = {}; for (const [q, e] of Object.entries(bp)) if (e.stem) o["库/" + q] = "dev/sheets/" + e.stem + ".html"; return { text: JSON.stringify(o) }; }
  if (p === ".温故/locations.json") { const s = new Set(); for (const [q] of picsOf(st)) { const a = q.split("/"); for (let i = 1; i < a.length; i++) s.add(a.slice(0, i).join("/")); } return { text: JSON.stringify({ folders: [...s].sort(), via: "web" }) }; }
  let m = /^\.温故\/next\/sheets\/(.+\.json)$/.exec(p);
  if (m) { const e = st.reader.get("b/sheets/" + m[1]); return e ? { sha: e[0], size: e[1] } : null; }
  if (p === ".温故/next/css/fonts.css") return { site: "fonts/fonts.css" };
  m = /^\.温故\/next\/css\/(.+\.css)$/.exec(p);
  if (m) { const e = st.reader.get("b/css/" + m[1]); return e ? { sha: e[0], size: e[1] } : null; }
  /* the smaller copies of a sheet (by its git id): its tablet pictures — the 800 px overview for both */
  m = /^\.温故\/缩略图\/([0-9a-f]{40})(\.m2)?\.webp$/.exec(p);
  if (m) { const e = st.reader.get(m[1] + "/ov.webp") || st.reader.get(m[1] + "/t.webp"); return e ? { sha: e[0], size: e[1] } : null; }
  return null;
}
/* his own files, kept on this device */
const mineCache = id => caches.open("wgr-mine:" + id);
const mineKey = p => "/m/" + encodeURIComponent(p);
async function mineList(id) { const c = await mineCache(id); return (await c.keys()).map(r => decodeURIComponent(new URL(r.url).pathname.slice(3))); }

async function fsAnswer(q, u) {
  const p = u.pathname;
  if (p.startsWith("/__wengu/")) {
    if (p === "/__wengu/ping") return json({ app: "wengu", web: true });
    if (p === "/__wengu/sheet-save" || p === "/__wengu/sheet-undo") return json({ ok: false, why: "web", msg: "网页版不能改原图（只有他的电脑能）" });
    return json({ ok: false, why: "web" }, 404);
  }
  let st, op = "";
  if (p === "/__fs" && q.method === "POST") { try { op = (await q.clone().json()).op || ""; } catch (e) {} }
  try { st = await ready(op === "pics" || p === "/__fs/status", p === "/__fs/sync"); }
  catch (e) { if (e.code === "nosrc") return json({ ok: false, why: "nosrc", msg: "还没有打开邀请链接" }, 503); throw e; }
  const src = await source();
  if (p === "/__fs/sync" || p === "/__fs/status") return json({ ok: st.status !== "err", status: st.status, code: st.code || "", at: st.at, name: src.name, exp: src.exp || null, sheets: picsOf(st).length });
  if (p === "/__fs/read") {
    const f = u.searchParams.get("p") || "";
    if (MINE.test(f) && !READONLY.test(f)) { const r = await (await mineCache(st.id)).match(mineKey(f)); if (r) return r; }
    const s = shared(st, f);
    if (!s) return new Response("", { status: 404 });
    if (s.text != null) return new Response(s.text, { headers: { "Content-Type": typeOf(f), "x-mtime": String(st.at) } });
    if (s.site) return shell(new Request(SCOPE + s.site));
    try { const b = await blob(src, s.sha); return new Response(b, { headers: { "Content-Type": typeOf(f), "x-mtime": String(st.at), "Cache-Control": "no-store" } }); }
    catch (e) { return new Response("", { status: e.code === "net" ? 504 : 502 }); }
  }
  if (p === "/__fs/write") {
    const f = u.searchParams.get("p") || "";
    if (!MINE.test(f) || READONLY.test(f)) return json({ ok: false, msg: "网页版里这个只能看" }, 403);
    const body = await q.blob(), now = Date.now();
    await (await mineCache(st.id)).put(mineKey(f), new Response(body, { headers: { "Content-Type": typeOf(f), "x-mtime": String(now), "x-size": String(body.size) } }));
    return json({ ok: true, mtime: now });
  }
  if (p === "/__fs" && q.method === "POST") {
    const j = await q.json().catch(() => ({})), f = String(j.p || "").replace(/^\/+|\/+$/g, "");
    const mine = await mineList(st.id);
    const allShared = () => {
      const o = [];
      for (const k of st.main.keys()) o.push("库/" + k);
      for (const k of st.reader.keys()) { let m = /^b\/sheets\/(.+)$/.exec(k); if (m) o.push(".温故/next/sheets/" + m[1]); m = /^b\/css\/(.+)$/.exec(k); if (m) o.push(".温故/next/css/" + m[1]); }
      o.push(".温故/index.json", ".温故/底稿.json", ".温故/locations.json", ".温故/next/css/fonts.css");
      return o;
    };
    switch (j.op) {
      case "stat": {
        if (MINE.test(f)) { const r = await (await mineCache(st.id)).match(mineKey(f)); if (r) return json({ kind: "file", size: +(r.headers.get("x-size") || 0), mtime: +(r.headers.get("x-mtime") || 0) }); }
        const s = shared(st, f);
        if (s) return json({ kind: "file", size: s.size || (s.text ? s.text.length : 0), mtime: st.at });
        const pre = f + "/";
        if (f === "库" || f === ".温故" || allShared().some(x => x.startsWith(pre)) || mine.some(x => x.startsWith(pre))) return json({ kind: "directory" });
        return json(null);
      }
      case "list": {
        const pre = f ? f + "/" : "", out = new Map();
        const add = async (x, isMine) => {
          if (!x.startsWith(pre)) return;
          const rest = x.slice(pre.length), i = rest.indexOf("/");
          if (i >= 0) { const d = rest.slice(0, i); if (!out.has(d)) out.set(d, [d, "directory", 0, 0]); return; }
          if (isMine) { const r = await (await mineCache(st.id)).match(mineKey(x)); out.set(rest, [rest, "file", r ? +(r.headers.get("x-size") || 0) : 0, r ? +(r.headers.get("x-mtime") || 0) : 0]); }
          else { const s = shared(st, x); out.set(rest, [rest, "file", (s && s.size) || 0, st.at]); }
        };
        for (const x of allShared()) await add(x, false);
        for (const x of mine) await add(x, true);
        return json([...out.values()]);
      }
      case "pics": { const base = f === "库" || !f ? "" : f.replace(/^库\/?/, "") + "/"; return json(picsOf(st).filter(([q]) => q.startsWith(base)).map(([q, s, n]) => ["库/" + q, n, st.at])); }
      case "mkdir": return json(true);
      case "rm": {
        if (!MINE.test(f) || READONLY.test(f)) return json({ ok: false, msg: "网页版里这个只能看" }, 403);
        const c = await mineCache(st.id); let n = 0;
        for (const x of mine) if (x === f || x.startsWith(f + "/")) { await c.delete(mineKey(x)); n++; }
        return json(n ? true : "nf");
      }
    }
    return json({ ok: false, msg: "op" }, 400);
  }
  return new Response("", { status: 404 });
}
