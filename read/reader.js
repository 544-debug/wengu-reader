/* 温故 · 阅读 (2026-11-28): what the owner shares, read on a tablet, a phone or another computer.
   Data: the target's private repo, read with its read-only key (GitHub REST: commits → trees → blobs): branch "main" holds the
   sheets (same paths as 温故\库, with .blocks.json for the parts and .text.json for the words), branch "reader" what a tablet
   needs per sheet (by its blob id): a thumbnail, an overview and the picture in strips (a whole 3200×16000 picture would take
   ≈200 MB to decode and Android kills the page).
   Only what changed is fetched (by blob id), what was fetched is kept (Cache Storage) and readable offline. Updates are looked
   for on opening, on coming back to the page, and every 20 s while it is shown: conditional requests, a "not changed" (304)
   costs GitHub nothing. The invite link carries {repo, key, name, expiry} after "#i=" (the part after # is never sent to a
   server); it is kept on this device only and wiped from the address bar at once. */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const LS = {
    get(k, d) { try { const v = localStorage.getItem("wgr:" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem("wgr:" + k, JSON.stringify(v)); } catch (e) {} },
    del(k) { try { localStorage.removeItem("wgr:" + k); } catch (e) {} },
  };
  const PICS = /\.(png|jpe?g|webp)$/i;
  const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const SYNC_MS = Math.max(1000, Number(LS.get("sync_ms", 20000)) || 20000);
  const typeOf = p => /\.webp$/i.test(p) ? "image/webp" : /\.json$/i.test(p) ? "application/json" : /\.png$/i.test(p) ? "image/png" : /\.jpe?g$/i.test(p) ? "image/jpeg" : "application/octet-stream";
  const MB = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + " MB";
  const daysTo = d => { const t = new Date(); return Math.round((new Date(d + "T00:00:00") - new Date(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5); };
  const err = (code, more) => Object.assign(new Error(code + (more ? " " + more : "")), { code });

  /* ---------- where the sheets come from ---------- */
  function b64urlDecode(s) { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; const bin = atob(s); return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))); }
  function takeInvite() {
    const m = /[#&]i=([A-Za-z0-9_-]+)/.exec(location.hash); if (!m) return null;
    history.replaceState(null, "", location.pathname + location.search + "#/");     // the key leaves the address bar (and the history) at once
    try {
      const j = JSON.parse(b64urlDecode(m[1]));
      if (!j.r || !j.t || !/^[\w.-]+\/[\w.-]+$/.test(j.r)) throw new Error("x");
      return { id: j.r, name: String(j.n || j.r).slice(0, 40), repo: j.r, token: String(j.t), api: /^https?:\/\//.test(j.a || "") ? j.a : "", exp: /^\d{4}-\d{2}-\d{2}$/.test(j.e || "") ? j.e : null };
    } catch (e) { setTimeout(() => toast("这个邀请链接不完整，请让他重新发一个", 6000), 0); return null; }
  }
  const sources = () => LS.get("sources", []);
  function addSource(s) { LS.set("sources", [s].concat(sources().filter(x => x.id !== s.id))); LS.set("cur", s.id); }
  const curSource = () => { const all = sources(); return all.find(s => s.id === LS.get("cur")) || all[0] || null; };

  class GitHub {
    constructor(c) { this.c = c; this.api = (c.api || "https://api.github.com").replace(/\/+$/, ""); }
    /* one call; the body is read inside the time limit too (a stalled download must not hang the page) */
    async req(path, { hdr = null, ms = 20000, as = "json" } = {}) {
      const ac = new AbortController(), timer = setTimeout(() => ac.abort(), ms);
      try {
        let r;
        try { r = await fetch(this.api + path, { headers: Object.assign({ Authorization: "Bearer " + this.c.token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }, hdr || {}), cache: "no-store", signal: ac.signal }); }
        catch (e) { throw err("net"); }
        if (r.status === 304) return { status: 304, headers: r.headers };
        if (r.status === 401) throw err("auth");
        if (r.status === 404 || r.status === 422) throw err("gone");     // (422: "No commit found" for a branch that is not there)
        if (r.status === 409) throw err("empty");                         // a repo with nothing in it yet
        if (r.status === 429 || (r.status === 403 && (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("retry-after")))) throw err("rate");
        if (r.status === 403) throw err("perm");
        if (!r.ok) throw err("http", r.status);
        let body;
        try { body = as === "blob" ? await r.blob() : await r.json(); } catch (e) { throw err("net"); }
        return { status: r.status, headers: r.headers, body };
      } finally { clearTimeout(timer); }
    }
    /* the tip of a branch: { commit, tree, changed } (an unchanged one comes back as 304 and costs nothing) */
    async head(branch) {
      const k = "etag:" + this.c.id + ":" + branch, was = LS.get(k, null);
      let r;
      try { r = await this.req("/repos/" + this.c.repo + "/commits/" + branch, { hdr: was && was.etag ? { "If-None-Match": was.etag } : null }); }
      catch (e) { if (e.code === "gone" && branch !== "main") return null; throw e; }
      if (r.status === 304) { if (was) return { commit: was.commit, tree: was.tree, changed: false }; throw err("http", "304"); }
      const j = r.body || {}, out = { commit: j.sha, tree: j.commit && j.commit.tree && j.commit.tree.sha, changed: !was || was.commit !== j.sha };
      if (!out.commit || !out.tree) throw err("http", "commit");
      LS.set(k, { etag: r.headers.get("etag") || "", commit: out.commit, tree: out.tree });
      return out;
    }
    async tree(sha) {
      if (sha === EMPTY_TREE) return [];
      let r;
      try { r = await this.req("/repos/" + this.c.repo + "/git/trees/" + sha + "?recursive=1", { ms: 30000 }); }
      catch (e) { if (e.code === "gone") return []; throw e; }
      return ((r.body && r.body.tree) || []).filter(e => e.type === "blob").map(e => ({ p: e.path, s: e.sha, n: e.size || 0 }));
    }
    async raw(sha) { return (await this.req("/repos/" + this.c.repo + "/git/blobs/" + sha, { hdr: { Accept: "application/vnd.github.raw+json" }, ms: 90000, as: "blob" })).body; }
  }

  /* ---------- what was fetched, kept (by blob id: never stale) ---------- */
  const Store = {
    mem: new Map(), fly: new Map(),
    name() { return "wgr-blobs:" + (App.src ? App.src.c.id : ""); },
    async open() { try { return window.caches ? await caches.open(this.name()) : null; } catch (e) { return null; } },
    async has(sha) { if (this.mem.has(sha)) return true; const c = await this.open(); try { return !!(c && await c.match("/b/" + sha)); } catch (e) { return false; } },
    get(sha, type, keepMem = true) {
      if (this.mem.has(sha)) return Promise.resolve(this.mem.get(sha));
      if (this.fly.has(sha)) return this.fly.get(sha);
      const p = this._get(sha, type, keepMem).finally(() => this.fly.delete(sha));
      this.fly.set(sha, p); return p;
    },
    async _get(sha, type, keepMem) {
      const c = await this.open(), key = "/b/" + sha;
      let blob = null;
      if (c) { try { const r = await c.match(key); if (r) blob = await r.blob(); } catch (e) {} }
      if (!blob) {
        const got = await App.src.raw(sha);
        blob = type && got.type !== type ? new Blob([got], { type }) : got;
        if (c) { try { await c.put(key, new Response(blob, { headers: { "Content-Type": type || "application/octet-stream" } })); } catch (e) {} }
      }
      if (keepMem && blob.size < 400000) this.mem.set(sha, blob);
      return blob;
    },
    async text(sha) { return (await this.get(sha, "application/json")).text(); },
    async clear() { this.mem.clear(); try { if (window.caches) await caches.delete(this.name()); } catch (e) {} },
  };
  const urls = new Map();
  async function urlOf(sha, type, keepMem) {
    if (urls.has(sha)) return urls.get(sha);
    const b = await Store.get(sha, type, !!keepMem);
    if (urls.has(sha)) return urls.get(sha);
    const u = URL.createObjectURL(b); urls.set(sha, u); return u;
  }
  function dropUrls(keep) { for (const [k, u] of urls) if (!keep || !keep.has(k)) { URL.revokeObjectURL(u); urls.delete(k); } }

  /* ---------- the library ---------- */
  const App = { src: null, main: null, reader: null, sheets: [], files: new Map(), rfiles: new Map(), bySha: new Map(), syncing: false, lastOk: 0, authBad: false, cur: null, view: "", renderN: 0, shelfY: 0, soonN: 0, soonT: 0 };
  let textCache = null;
  function index() {
    App.files = new Map(((App.main && App.main.entries) || []).map(e => [e.p, e]));
    App.rfiles = new Map(); App.bySha = new Map();
    for (const e of (App.reader && App.reader.entries) || []) {
      App.rfiles.set(e.p, e);
      const i = e.p.indexOf("/"); if (i < 0) continue;
      const k = e.p.slice(0, i); if (!App.bySha.has(k)) App.bySha.set(k, []); App.bySha.get(k).push(e);
    }
    App.sheets = [...App.files.values()].filter(e => PICS.test(e.p) && !e.p.split("/").some(x => x.startsWith("."))).map(e => {
      const i = e.p.lastIndexOf("/"), folder = i < 0 ? "" : e.p.slice(0, i), file = e.p.slice(i + 1);
      return { path: e.p, sha: e.s, size: e.n, folder, file, name: file.replace(PICS, "").replace(/^\d+_/, ""), order: parseInt(file, 10) || 0 };
    }).sort((a, b) => a.folder.localeCompare(b.folder, "zh-Hans-CN", { numeric: true }) || a.order - b.order || a.file.localeCompare(b.file, "zh-Hans-CN"));
  }
  const rf = (sheet, f) => App.rfiles.get(sheet.sha + "/" + f);
  async function metaOf(sheet) { const m = rf(sheet, "meta.json"); if (!m) return null; try { return JSON.parse(await Store.text(m.s)); } catch (e) { return null; } }
  async function sideJson(folder, name) {
    const e = App.files.get((folder ? folder + "/" : "") + name); if (!e) return null;
    try { return JSON.parse(await Store.text(e.s)); } catch (x) { return null; }
  }
  async function partsOf(sheet) { const j = await sideJson(sheet.folder, ".blocks.json"); const l = j && j[sheet.file]; return Array.isArray(l) ? l.filter(b => Array.isArray(b.r) && b.r.length === 4) : []; }
  /* new and changed since they were last opened here (the very first time everything counts as seen) */
  function marks() {
    const k = "seen:" + App.src.c.id, seen = LS.get(k, null);
    if (!seen) { const s = {}; for (const x of App.sheets) s[x.path] = x.sha; LS.set(k, s); return {}; }
    const out = {}; for (const x of App.sheets) out[x.path] = !(x.path in seen) ? "new" : seen[x.path] !== x.sha ? "chg" : "";
    return out;
  }
  function markSeen(sheet) { const k = "seen:" + App.src.c.id, s = LS.get(k, {}); s[sheet.path] = sheet.sha; LS.set(k, s); }

  /* ---------- keeping up with him ---------- */
  async function sync(manual) {
    if (!App.src || App.syncing) return;
    if (App.authBad && !manual) return;          // a dead key is not tried again and again (only when asked)
    App.syncing = true;
    const src = App.src, id = src.c.id;
    if (manual) status("正在检查更新…");
    try {
      const before = new Map(App.sheets.map(s => [s.path, s.sha])), had = App.sheets.length;
      const m = await src.head("main");
      let main = App.main, reader = App.reader, changed = false;
      if (m.changed || !main) { main = { commit: m.commit, entries: await src.tree(m.tree) }; changed = true; }
      const rd = await src.head("reader");
      if (rd && (rd.changed || !reader)) { reader = { commit: rd.commit, entries: await src.tree(rd.tree) }; changed = true; }
      if (!rd && reader) { reader = null; changed = true; }
      if (App.src !== src) return;                 // switched to someone else meanwhile
      App.lastOk = Date.now(); App.authBad = false;
      if (changed) {
        App.main = main; App.reader = reader; index();
        if (!App.sheets.length) {
          if (had) { await revoked(); return; }
          LS.set("lib:" + id, { main: App.main, reader: App.reader }); render(true);
          status("", 0); return;
        }
        LS.del("gone:" + id);
        LS.set("lib:" + id, { main: App.main, reader: App.reader });
        const added = App.sheets.filter(s => !before.has(s.path)), upd = App.sheets.filter(s => before.has(s.path) && before.get(s.path) !== s.sha);
        textCache = null;
        refresh(had ? added.concat(upd) : []);
        prefetch(added.concat(upd));
        try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
      }
      /* a sheet whose pictures are not there yet (they normally go up with it): looked for again soon */
      clearTimeout(App.soonT);
      if (App.sheets.some(s => !rf(s, "meta.json")) && App.soonN < 6) { App.soonN++; App.soonT = setTimeout(() => sync(), 8000); } else App.soonN = 0;
      const exp = src.c.exp, d = exp ? daysTo(exp) : null;
      if (d != null && d <= 7) status(d < 0 ? "钥匙已经过期，请让他发一个新的邀请链接。" : "钥匙" + (d === 0 ? "今天" : " " + d + " 天后") + "到期（" + exp + "）。到期前请他发一个新的邀请链接。", 0, true);
      else status(manual ? "已经是最新的" : "", manual ? 1800 : 0);
    } catch (e) {
      if (App.src !== src) return;
      if (e.code === "auth" || e.code === "perm") App.authBad = true;
      const have = App.sheets.length ? "先显示上次下载的内容。" : "";
      const msg = {
        net: "连不上 GitHub（国内可能要开代理）。" + have,
        auth: "邀请失效了（钥匙过期或被他收回）。请让他发一个新的邀请链接。" + have,
        perm: "这把钥匙读不了他的共享（权限不对）。请让他重新发一个邀请链接。" + have,
        gone: "找不到他共享的内容（可能被收回了）。" + have,
        rate: "GitHub 暂时不让查（太频繁），过一会儿自己会再试。" + have,
        empty: "他还没有共享任何东西。",
      }[e.code] || ("出错了：" + e.message + "。" + have);
      status(msg, 0, e.code !== "empty");
      if (e.code === "empty" && !App.main) { App.main = { commit: "", entries: [] }; index(); render(true); }
    } finally { App.syncing = false; }
  }
  /* what changed is shown without pulling the page from under the reader: the shelf is redrawn where it was, a sheet being read
     only asks */
  function refresh(changed) {
    const h = location.hash || "#/", n = changed.length;
    const say = () => { if (n) toast("更新了 " + n + " 张：" + changed.slice(0, 3).map(s => s.name).join("、") + (n > 3 ? "…" : ""), 9000, n === 1 ? "打开" : "去看看", () => { if (n === 1) go("#/s/" + encodeURIComponent(changed[0].path)); else { App.shelfY = 0; go("#/"); } }); };
    if (h.startsWith("#/s/")) {
      const cur = App.cur && App.sheets.find(x => x.path === App.cur.path);
      if (!cur || !App.cur.meta) { render(true); return say(); }   // gone, or its pictures just arrived
      if (cur.sha !== App.cur.sha) return toast("这张图他刚更新了", 12000, "看新的", () => render(true));
      return say();
    }
    if (h.startsWith("#/find") || h.startsWith("#/set")) return say();
    const y = window.scrollY; render(true); window.scrollTo(0, y); say();
  }
  async function revoked() {
    const id = App.src.c.id;
    await Store.clear(); dropUrls();
    for (const k of ["seen:", "pos:"]) LS.del(k + id);
    LS.set("gone:" + id, true);
    App.main = { commit: "", entries: [] }; App.reader = null; index(); App.cur = null; textCache = null;
    LS.set("lib:" + id, { main: App.main, reader: null });
    status(""); render(true);
  }
  /* small things first (every thumbnail), then — when he wants it offline — the whole of what changed */
  let preT = 0;
  function prefetch(changed) {
    clearTimeout(preT);
    const src = App.src, work = App.sheets.map(s => rf(s, "t.webp")).filter(Boolean);
    if (changed && changed.length && LS.get("auto:" + src.c.id, false)) for (const s of changed) work.push(...(App.bySha.get(s.sha) || []));
    let i = 0;
    const step = () => { if (i >= work.length || App.src !== src) return; const e = work[i++]; Store.get(e.s, typeOf(e.p), /t\.webp$/.test(e.p)).catch(() => {}).finally(() => { preT = setTimeout(step, 15); }); };
    preT = setTimeout(step, 300);
  }
  /* many files: three at a time, at most about ten a second (GitHub stops more than ~900 calls a minute for a while); told
     to wait, it waits and goes on */
  async function fetchAll(entries, prog) {
    let i = 0, done = 0, bytes = 0, fail = 0;
    const src = App.src, wait = ms => new Promise(r => setTimeout(r, ms));
    const worker = async () => {
      while (i < entries.length && App.src === src) {
        const e = entries[i++];
        for (let k = 0; ; k++) {
          const t0 = Date.now(), had = await Store.has(e.s);
          try { await Store.get(e.s, typeOf(e.p), false); bytes += e.n || 0; break; }
          catch (x) { if (x.code === "rate" && k < 3) { await wait(30000); continue; } fail++; break; }
          finally { if (!had) await wait(Math.max(0, 300 - (Date.now() - t0))); }
        }
        done++; if (prog) prog(done, entries.length, bytes, fail);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return { done, fail, bytes };
  }
  function everything() {
    const out = []; for (const s of App.sheets) out.push(...(App.bySha.get(s.sha) || []));
    for (const [p, e] of App.files) if (/(^|\/)\.(blocks|text)\.json$/.test(p)) out.push(e);
    return out;
  }

  /* ---------- small UI helpers ---------- */
  let toastT = 0;
  function toast(msg, ms, btn, fn) {
    const t = $("#toast"); t.innerHTML = "<span>" + esc(msg) + "</span>" + (btn ? "<button>" + esc(btn) + "</button>" : "");
    if (btn) t.querySelector("button").onclick = () => { t.classList.remove("show"); if (fn) fn(); };
    t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), ms || 3000);
  }
  let statT = 0;
  function status(msg, ms, warn) {
    const s = $("#status"); s.textContent = msg || ""; s.classList.toggle("show", !!msg); s.classList.toggle("warn", !!(msg && warn));
    clearTimeout(statT); if (msg && ms) statT = setTimeout(() => status(""), ms);
  }
  const go = h => { if (location.hash === h) render(); else location.hash = h; };
  function bar({ title, sub, back, toc, mode, find = true }) {
    $("#ttl").textContent = title || "温故"; $("#sub").textContent = sub || "";
    $("#back").hidden = !back; $("#tocBtn").hidden = !toc; $("#modeBtn").hidden = !mode; $("#findBtn").hidden = !find;
    if (mode) $("#modeBtn").textContent = mode;
    $("#toc").hidden = true;
  }
  /* pictures come in a little before they are on screen, and go again when far away (memory: a tablet has little) */
  const lazy = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { const el = e.target; lazy.unobserve(el); if (el.__load) { el.__load(); el.__on = true; far.observe(el); } } }, { rootMargin: "120% 0px" });
  const far = new IntersectionObserver(es => { for (const e of es) { const el = e.target; if (!e.isIntersecting && el.__on) { el.__on = false; far.unobserve(el); if (el.__off) el.__off(); lazy.observe(el); } } }, { rootMargin: "400% 0px" });
  function watch(el, load, off) { el.__load = load; el.__off = off; lazy.observe(el); }

  /* ---------- views ---------- */
  function render(soft) {
    const h = location.hash || "#/", my = ++App.renderN;
    if (App.view === "shelf") App.shelfY = window.scrollY;
    lazy.disconnect(); far.disconnect();
    if (!App.src) { App.view = "setup"; return viewSetup(); }
    if (h.startsWith("#/s/")) { App.view = "sheet"; return viewSheet(decodeURIComponent(h.slice(4).split("?")[0]), soft, new URLSearchParams(h.split("?")[1] || ""), my); }
    App.cur = null;
    if (h.startsWith("#/find")) { App.view = "find"; return viewFind(new URLSearchParams(h.split("?")[1] || "").get("q") || ""); }
    if (h.startsWith("#/set")) { App.view = "set"; return viewSettings(); }
    App.view = "shelf"; return viewShelf(soft);
  }

  function viewSetup() {
    bar({ title: "温故 · 阅读", find: false });
    $("#view").innerHTML = '<div class="page"><h2>打开他发给你的邀请链接</h2><p>第一次用：点一下他发给你的链接（或者用相机扫他给的二维码），这里就会出现他共享给你的图，以后有更新会自己跟上。</p>' +
      '<p class="dim">也可以把链接粘贴到这里：</p><input class="inp" id="inv" placeholder="https://…#i=…" autocomplete="off" autocapitalize="off" spellcheck="false"><button class="btn pri" id="invGo">打开</button>' +
      '<p class="dim" style="margin-top:18px">链接里带着一把只读的钥匙，只存在这台设备上，只能读他给你的那部分。</p></div>';
    $("#invGo").onclick = () => paste($("#inv").value);
  }
  function paste(v) { v = String(v || "").trim(); const i = v.indexOf("#i="); if (i < 0) return toast("这不像邀请链接（应该带着 #i=…）"); location.hash = v.slice(i); start(); }

  function tile(s, mk, sub) {
    return '<button class="tile" data-go="' + esc(s.path) + '"><div class="th" data-th="' + esc(s.path) + '">' + (mk === "new" ? '<span class="tag new">新</span>' : mk === "chg" ? '<span class="tag chg">更新</span>' : "") + "</div>" +
      '<div class="nm">' + esc(s.name) + (sub ? "<small>" + esc(sub) + "</small>" : "") + "</div></button>";
  }
  function viewShelf(soft) {
    const id = App.src.c.id;
    bar({ title: App.src.c.name || "温故", sub: App.sheets.length ? App.sheets.length + " 张图" : "", find: App.sheets.length > 0 });
    if (!App.sheets.length) {
      $("#view").innerHTML = '<div class="empty">' + (LS.get("gone:" + id, false) ? "他收回了共享，这台设备上的图已经清掉。<br>以后他再共享给你，这里会自己出现。" : App.main ? "他还没有共享图给你。共享了这里会自己出现。" : "正在第一次下载目录…") + "</div>";
      return;
    }
    const mk = marks(), upd = App.sheets.filter(s => mk[s.path]), byTop = new Map();
    for (const s of App.sheets) {
      const segs = s.folder.split("/"), top = segs[0] || "库", rest = segs.slice(1).join(" › ") || "";
      if (!byTop.has(top)) byTop.set(top, new Map()); const m = byTop.get(top); if (!m.has(rest)) m.set(rest, []); m.get(rest).push(s);
    }
    let h = '<div class="shelf">';
    if (upd.length) h += '<section class="subj upd"><h2>有更新<small>' + upd.length + ' 张 · 打开看过就不再标</small></h2><div class="grid">' + upd.slice(0, 12).map(s => tile(s, mk[s.path], s.folder.split("/").slice(1).join(" › "))).join("") + "</div></section>";
    for (const [top, chaps] of byTop) {
      const n = [...chaps.values()].reduce((a, l) => a + l.length, 0);
      h += '<section class="subj"><h2>' + esc(top) + "<small>" + n + " 张</small></h2>";
      for (const [ch, list] of chaps) h += '<div class="chap">' + (ch ? "<h3>" + esc(ch) + "</h3>" : "") + '<div class="grid">' + list.map(s => tile(s, mk[s.path])).join("") + "</div></div>";
      h += "</section>";
    }
    $("#view").innerHTML = h + "</div>";
    for (const el of $$("[data-th]")) {
      const s = App.sheets.find(x => x.path === el.dataset.th), t = s && rf(s, "t.webp");
      if (!t) { el.classList.add("wait"); continue; }
      watch(el, async () => { try { el.style.backgroundImage = "url(" + await urlOf(t.s, "image/webp", true) + ")"; } catch (e) {} });
    }
    window.scrollTo(0, soft ? window.scrollY : App.shelfY || 0);
  }

  async function viewSheet(path, soft, q, my) {
    const s = App.sheets.find(x => x.path === path);
    if (!s) { App.cur = null; bar({ title: "找不到这张图", back: true }); $("#view").innerHTML = '<div class="empty">这张图不在了（他收回了或者改了名字）。</div>'; return; }
    const [parts, meta] = await Promise.all([partsOf(s), metaOf(s)]);
    if (my !== App.renderN) return;                // went elsewhere meanwhile
    const mode = parts.length && LS.get("mode", "cards") === "cards" ? "cards" : "whole";
    App.cur = { path: s.path, sha: s.sha, meta, parts, mode };
    bar({ title: s.name, sub: s.folder.split("/").slice(-1)[0], back: true, toc: parts.length > 0, mode: meta ? (mode === "cards" ? "整张" : parts.length ? "一块块" : "") : "" });
    markSeen(s);
    $("#toc").innerHTML = parts.map((b, i) => '<button data-part="' + i + '"><i>' + esc(b.no || i + 1) + "</i><span>" + esc(b.t || "") + "</span></button>").join("");
    if (!meta) {
      if (s.size && s.size < 4e6) {          // no pictures made for it (yet): a small one is shown as it is
        $("#view").innerHTML = '<div class="sheet-whole plain"><img class="orig" id="orig" alt="" decoding="async"></div>';
        urlOf(s.sha, typeOf(s.path)).then(u => { const im = $("#orig"); if (im) im.src = u; }).catch(() => { $("#view").innerHTML = '<div class="empty">没下载下来，等能上网了再看。</div>'; });
      } else $("#view").innerHTML = '<div class="empty">这张图的平板版还在做，过一会儿会自己出现。</div>';
      return;
    }
    const W = meta.w, H = meta.h, SH = meta.sh, N = meta.n, keep = new Set();
    const strip = k => rf(s, "s" + k + ".webp");
    const loader = (im, k) => { const f = strip(k); if (!f) return null; keep.add(f.s); return async () => { try { im.src = await urlOf(f.s, "image/webp"); } catch (e) { im.alt = "没下载下来"; } }; };
    let h = "";
    if (mode === "whole") {
      /* (on a wide computer screen: never wider than the sheet's own size, the pictures are made at 2×) */
      h += '<div class="sheet-whole" id="whole" style="max-width:' + Math.round(W >= 2000 ? W / 2 : W) + "px;aspect-ratio:" + W + "/" + H + '">' + (rf(s, "ov.webp") ? '<img class="ov" id="ov" alt="" decoding="async">' : "");
      for (let k = 0; k < N; k++) h += '<img class="strip" data-k="' + k + '" decoding="async" style="top:' + (k * SH / H * 100) + "%;height:" + (Math.min(SH, H - k * SH) / H * 100) + '%" alt="">';
      h += "</div>";
    } else {
      /* each part as it is on the sheet (its own title is in it), as wide as the screen allows but never past its own size:
         the pictures are made at 2×, so on a 2× screen that is one pixel for one, beyond it would blur */
      const natW = W >= 2000 ? W / 2 : W;
      h += '<div class="cards">' + parts.map((b, i) => {
        const [x, y, w, hh] = b.r, ph = hh * H, pw = w * W, k0 = Math.max(0, Math.floor(y * H / SH)), k1 = Math.min(N - 1, Math.floor((y * H + ph - 1) / SH));
        let imgs = "";
        for (let k = k0; k <= k1; k++) imgs += '<img data-k="' + k + '" decoding="async" style="left:' + (-x / w * 100) + "%;width:" + (100 / w) + "%;top:" + ((k * SH - y * H) / ph * 100) + "%;height:" + (Math.min(SH, H - k * SH) / ph * 100) + '%" alt="">';
        return '<section class="card" id="c' + i + '" aria-label="' + esc(((b.no || i + 1) + " " + (b.t || "")).trim()) + '"><div class="card-pic" style="width:min(100%,' + Math.round(w * natW) + "px);aspect-ratio:" + pw.toFixed(1) + "/" + ph.toFixed(1) + '">' + imgs + "</div></section>";
      }).join("") + "</div>";
    }
    $("#view").innerHTML = h;
    if (mode === "whole") {
      const ov = $("#ov"), o = rf(s, "ov.webp");
      if (ov && o) { keep.add(o.s); urlOf(o.s, "image/webp").then(u => { ov.src = u; }).catch(() => {}); }
      for (const el of $$(".strip")) { const f = loader(el, +el.dataset.k); if (f) watch(el, f, () => el.removeAttribute("src")); }
    } else {
      for (const pic of $$(".card-pic")) {
        const imgs = $$("img", pic), fs = imgs.map(im => loader(im, +im.dataset.k)).filter(Boolean);
        watch(pic, () => fs.forEach(f => f()), () => imgs.forEach(im => im.removeAttribute("src")));
      }
    }
    dropUrls(keep);
    /* from a search or the contents: to that place, marked; otherwise where he was the last time */
    const at = q.get("y"), part = q.get("p");
    if (at != null || part != null) requestAnimationFrame(() => jump(part != null ? +part : null, at != null ? JSON.parse(at) : null));
    else if (!soft) { const pos = (LS.get("pos:" + App.src.c.id, {}) || {})[s.path]; requestAnimationFrame(() => window.scrollTo(0, pos && pos.m === mode ? pos.y * document.documentElement.scrollHeight : 0)); }
  }
  function jump(pi, box) {
    const c = App.cur; if (!c) return;
    for (const d of $$(".hl")) d.remove();
    if (c.mode === "cards") {
      let i = pi; if (i == null && box) i = c.parts.findIndex(b => box[1] + box[3] / 2 >= b.r[1] && box[1] + box[3] / 2 <= b.r[1] + b.r[3]);
      const el = i != null && i >= 0 && $("#c" + i); if (!el) return;
      el.scrollIntoView({ block: "start" });
      if (box) { const b = c.parts[i].r, d = document.createElement("div"); d.className = "hl"; d.style.cssText = "left:" + ((box[0] - b[0]) / b[2] * 100) + "%;top:" + ((box[1] - b[1]) / b[3] * 100) + "%;width:" + (box[2] / b[2] * 100) + "%;height:" + (box[3] / b[3] * 100) + "%"; el.querySelector(".card-pic").appendChild(d); }
    } else {
      const wh = $("#whole"); if (!wh) return;
      const r = wh.getBoundingClientRect(), y = pi != null && c.parts[pi] ? c.parts[pi].r[1] : box ? box[1] : 0;
      window.scrollTo(0, Math.max(0, window.scrollY + r.top + y * r.height - (box ? window.innerHeight / 3 : 64)));
      if (box) { const d = document.createElement("div"); d.className = "hl"; d.style.cssText = "left:" + box[0] * 100 + "%;top:" + box[1] * 100 + "%;width:" + box[2] * 100 + "%;height:" + box[3] * 100 + "%"; wh.appendChild(d); }
    }
  }
  let posT = 0;
  function savePos() {
    if (App.view !== "sheet" || !App.cur || !App.src) return;
    const k = "pos:" + App.src.c.id, all = LS.get(k, {}) || {}, H = document.documentElement.scrollHeight;
    delete all[App.cur.path]; all[App.cur.path] = { m: App.cur.mode, y: H ? +(window.scrollY / H).toFixed(4) : 0 };
    const ks = Object.keys(all); if (ks.length > 300) delete all[ks[0]];
    LS.set(k, all);
  }

  /* search: the names of the sheets and of their parts, and every word on them (their text layers) */
  async function allText() {
    const folders = [...new Set(App.sheets.map(s => s.folder))], out = [];
    for (const f of folders) {
      const [bl, tx] = await Promise.all([sideJson(f, ".blocks.json"), sideJson(f, ".text.json")]);
      for (const s of App.sheets.filter(x => x.folder === f)) {
        const parts = ((bl && bl[s.file]) || []).filter(b => Array.isArray(b.r)), t = tx && tx[s.file];
        out.push({ s, parts, W: t ? t.W : 0, H: t ? t.H : 0, runs: (t && t.runs) || [] });
      }
    }
    return out;
  }
  function viewFind(qs) {
    bar({ title: "搜索", back: true, find: false });
    $("#view").innerHTML = '<div class="page"><input class="inp" id="q" type="search" enterkeyhint="search" placeholder="搜图名、小标题、图里的字" value="' + esc(qs) + '" autocomplete="off"><div id="rs"></div></div>';
    const inp = $("#q"); if (!qs) inp.focus();
    const run = async () => {
      const q = inp.value.trim(); history.replaceState(null, "", "#/find?q=" + encodeURIComponent(q));
      if (!q) { $("#rs").innerHTML = ""; return; }
      if (!textCache) { $("#rs").innerHTML = '<p class="dim">第一次搜要先下载图里的字…</p>'; try { textCache = await allText(); } catch (e) { textCache = null; } }
      if (inp.value.trim() !== q || App.view !== "find") return;
      const ql = q.toLowerCase(), res = [], data = textCache || App.sheets.map(s => ({ s, parts: [], runs: [] }));
      const mark = t => { t = String(t || ""); const i = t.toLowerCase().indexOf(ql); if (i < 0) return esc(t); const a = Math.max(0, i - 24); return (a ? "…" : "") + esc(t.slice(a, i)) + "<mark>" + esc(t.slice(i, i + q.length)) + "</mark>" + esc(t.slice(i + q.length, i + q.length + 40)); };
      const href = (s, extra) => "#/s/" + encodeURIComponent(s.path) + (extra ? "?" + extra : "");
      outer: for (const d of data) {
        if (d.s.name.toLowerCase().includes(ql)) res.push({ t: mark(d.s.name), sub: d.s.folder.split("/").join(" › "), href: href(d.s) });
        d.parts.forEach((b, i) => { if ((b.t || "").toLowerCase().includes(ql)) res.push({ t: (b.no ? esc(b.no) + " " : "") + mark(b.t), sub: d.s.name, href: href(d.s, "p=" + i) }); });
        for (const r of d.runs) {
          const txt = String(r[6] || ""), at = txt.toLowerCase().indexOf(ql); if (!d.W || at < 0) continue;
          /* a run is a whole line: the mark goes on the words found (by width: a CJK character counts 1, a Latin one about half) */
          const wt = ch => /[⺀-￿]/.test(ch) ? 1 : 0.55, sum = s => [...s].reduce((a, c) => a + wt(c), 0), all = sum(txt) || 1;
          const fx = sum(txt.slice(0, at)) / all, fw = sum(txt.slice(at, at + q.length)) / all;
          const box = [(r[0] + r[2] * fx - 2) / d.W, r[1] / d.H, (r[2] * fw + 4) / d.W, r[3] / d.H].map(v => +v.toFixed(5)), cy = box[1] + box[3] / 2;
          const pi = d.parts.findIndex(b => cy >= b.r[1] && cy <= b.r[1] + b.r[3]);
          res.push({ t: mark(txt), sub: d.s.name + (pi >= 0 ? " › " + ((d.parts[pi].no || "") + " " + (d.parts[pi].t || "")).trim() : ""), href: href(d.s, "y=" + encodeURIComponent(JSON.stringify(box)) + (pi >= 0 ? "&p=" + pi : "")) });
          if (res.length >= 150) break outer;
        }
      }
      $("#rs").innerHTML = (textCache ? "" : '<p class="dim">图里的字没下载下来（没网？），只搜了图名。</p>') + (res.length ? '<p class="dim">' + (res.length >= 150 ? "很多，先列 150 条" : res.length + " 条") + "</p>" + res.map(r => '<button class="res" data-href="' + esc(r.href) + '"><b>' + r.t + "</b><span>" + esc(r.sub) + "</span></button>").join("") : '<p class="dim">没找到「' + esc(q) + "」</p>");
    };
    let tm = 0; inp.oninput = () => { clearTimeout(tm); tm = setTimeout(run, 200); };
    inp.onkeydown = e => { if (e.key === "Enter") { clearTimeout(tm); run(); inp.blur(); } };
    if (qs) run();
  }

  function viewSettings() {
    const c = App.src.c, all = sources(), id = c.id;
    bar({ title: "设置", back: true, find: false });
    const total = everything().reduce((a, e) => a + (e.n || 0), 0);
    $("#view").innerHTML = '<div class="page"><h2>' + esc(c.name) + "</h2>" +
      '<div class="kv"><b>内容</b><span>' + App.sheets.length + " 张图</span><b>上次检查</b><span>" + (App.lastOk ? new Date(App.lastOk).toLocaleTimeString() : "还没有成功过") + "</span>" +
      "<b>钥匙到期</b><span>" + (c.exp ? esc(c.exp) + (daysTo(c.exp) >= 0 ? "（还有 " + daysTo(c.exp) + " 天）" : "（已过期）") : "不知道") + '</span><b>这台设备上</b><span id="used">…</span></div>' +
      '<button class="btn pri" id="chk">现在检查更新</button><button class="btn" id="inst" hidden>装到桌面</button>' +
      '<h2 class="gap">没网也能看</h2><p class="dim">看过的图会留在这台设备上。也可以一次全部下载下来（约 ' + MB(total) + "）。</p>" +
      '<button class="btn" id="dlAll">全部下载</button><span class="prog" id="prog"></span>' +
      '<label class="chk"><input type="checkbox" id="auto"' + (LS.get("auto:" + id, false) ? " checked" : "") + "> 以后有更新，也自动下载下来</label>" +
      (all.length > 1 ? '<h2 class="gap">切换</h2>' + all.map(s => '<button class="btn" data-src="' + esc(s.id) + '">' + esc(s.name) + (s.id === id ? "（当前）" : "") + "</button>").join("") : "") +
      '<h2 class="gap">再加一个</h2><p class="dim">换了新的邀请链接、或者别人也给你发了一个：粘贴到这里。</p><input class="inp" id="inv" placeholder="https://…#i=…" autocomplete="off" autocapitalize="off" spellcheck="false"><button class="btn" id="invGo">加上</button>' +
      '<h2 class="gap">清理</h2><button class="btn" id="clr">清掉下载的图（要看时再下载）</button><button class="btn danger" id="rm">从这台设备移除「' + esc(c.name) + "」</button></div>";
    const used = () => { if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(e => { const u = $("#used"); if (u) u.textContent = MB(e.usage || 0); }).catch(() => {}); };
    used();
    $("#chk").onclick = () => sync(true);
    $("#dlAll").onclick = async () => {
      const b = $("#dlAll"); b.disabled = true;
      const r = await fetchAll(everything(), (d, n, bytes, f) => { const p = $("#prog"); if (p) p.textContent = "下载了 " + d + " / " + n + " 个（" + MB(bytes) + "）" + (f ? "，" + f + " 个没成功" : ""); });
      if ($("#prog")) $("#prog").textContent = r.fail ? "有 " + r.fail + " 个没下载下来，再点一次接着下" : "下载好了，没网也能看";
      b.disabled = false; used();
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
    };
    $("#auto").onchange = e => LS.set("auto:" + id, e.target.checked);
    $("#clr").onclick = async () => { await Store.clear(); dropUrls(); toast("清掉了"); viewSettings(); };
    $("#rm").onclick = async () => {
      if (!confirm("从这台设备移除「" + c.name + "」？下载的图会一起删掉；以后要看还得用邀请链接。")) return;
      await Store.clear(); dropUrls();
      LS.set("sources", sources().filter(s => s.id !== id));
      for (const k of ["lib:", "seen:", "pos:", "auto:", "gone:"]) LS.del(k + id);
      LS.del("etag:" + id + ":main"); LS.del("etag:" + id + ":reader"); LS.del("cur");
      location.hash = "#/"; start();
    };
    $("#invGo").onclick = () => paste($("#inv").value);
    for (const b of $$("[data-src]")) b.onclick = () => { LS.set("cur", b.dataset.src); location.hash = "#/"; start(); };
    if (installEvt) { $("#inst").hidden = false; $("#inst").onclick = () => { installEvt.prompt(); installEvt = null; $("#inst").hidden = true; }; }
  }

  /* ---------- events ---------- */
  document.addEventListener("click", e => {
    const t = e.target.closest("[data-go],[data-href],[data-part]"); if (!t) return;
    if (t.dataset.go) go("#/s/" + encodeURIComponent(t.dataset.go));
    else if (t.dataset.href) go(t.dataset.href);
    else if (t.dataset.part != null) { $("#toc").hidden = true; jump(+t.dataset.part, null); }
  });
  $("#back").onclick = () => { if (history.length > 1) history.back(); else go("#/"); };
  $("#findBtn").onclick = () => go("#/find");
  $("#menuBtn").onclick = () => go("#/set");
  $("#tocBtn").onclick = () => { $("#toc").hidden = !$("#toc").hidden; };
  $("#modeBtn").onclick = () => { savePos(); LS.set("mode", LS.get("mode", "cards") === "cards" ? "whole" : "cards"); render(); };
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("#toc").hidden) $("#toc").hidden = true; });
  window.addEventListener("hashchange", () => render());
  window.addEventListener("scroll", () => { if (App.view !== "sheet") return; clearTimeout(posT); posT = setTimeout(savePos, 300); }, { passive: true });
  window.addEventListener("pagehide", savePos);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); else savePos(); });
  window.addEventListener("online", () => sync());
  setInterval(() => { if (document.visibilityState === "visible") sync(); }, SYNC_MS);
  let installEvt = null; window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); installEvt = e; });

  /* ---------- start ---------- */
  function start() {
    const inv = takeInvite();
    if (inv) { addSource(inv); LS.del("gone:" + inv.id); setTimeout(() => toast("记住了「" + inv.name + "」。以后直接打开这个网页就能看。", 5000), 0); }
    const c = curSource();
    clearTimeout(App.soonT); clearTimeout(preT);
    App.src = c ? new GitHub(c) : null; App.main = App.reader = null; App.sheets = []; App.cur = null; App.authBad = false; App.lastOk = 0; App.soonN = 0;
    dropUrls(); Store.mem.clear(); textCache = null; index();
    if (c) { const lib = LS.get("lib:" + c.id, null); if (lib && lib.main) { App.main = lib.main; App.reader = lib.reader; index(); } }
    $("#app").classList.remove("loading");
    render();
    if (App.src) { status(""); sync(); }
  }
  if ("serviceWorker" in navigator && (location.protocol === "https:" || LS.get("sw", false))) navigator.serviceWorker.register("../sw.js", { scope: "../" }).catch(() => {});
  window.__wgr = { App, sync, Store };     // (for the tests)
  start();
})();
