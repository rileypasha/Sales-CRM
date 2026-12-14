// Sales CRM headless sync harness (patch_evt1, Riley 12-14).
// Runs a CRM page's own sync code in headless Chromium with a stand-in window.claude:
//   db   = the page's database as dumped by db_list (as_file), held in memory; writes are recorded
//   mcp  = Maton calls answered from earlier tool results; a call not answered yet is listed as NEED
//   user = owner with edit rights (the worker acts for the artifact owner)
// Usage: node harness.js <run.json>
//   run.json: {page, dump, sources:[...], work, results}
//     page    = saved index.html of the CRM copy
//     dump    = folder of <collection>.jsonl files from db_list as_file
//     work    = this page's work folder (cache.json, needs.json, out/)
//     results = folder(s) where Claude Code keeps large tool results (default /tmp/claude-tool-results)
// Prints one line: NEED <n> | WRITE <n> | NOCHANGE | ERROR <msg>, then details in work/result.json.
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const { chromium } = require("playwright");

const run = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const WORK = run.work; fs.mkdirSync(WORK, { recursive: true });
if (process.argv[3] === "mark") {               // node harness.js run.json mark <key>: a mail the worker sent
  const cf = path.join(WORK, "cache.json"), c = fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, "utf8")) : {};
  c[process.argv[4]] = { payload: [{}], isError: false }; fs.writeFileSync(cf, JSON.stringify(c)); console.log("MARKED", process.argv[4]); process.exit(0) }
const OUT = path.join(WORK, "out");
const RESULTS = [].concat(run.results || "/tmp/claude-tool-results");
const PAD = 120000;                       // pads every Maton answer past the size Claude Code saves to a file
const WRITABLE = [/^leads\/[^/]+$/, /^activity\/\d{4}-\d{2}$/, /^snapshots\/[^/]+$/, /^config\/(bids|booked|drydock|yard)$/];
const MAIL_OK = /^\/outlook\/v1\.0\/me\/sendMail$/;

function canon(v) { if (Array.isArray(v)) return v.map(canon); if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v).sort()) o[k] = canon(v[k]); return o } return v }
const keyOf = a => crypto.createHash("sha256").update(JSON.stringify(canon(a))).digest("hex").slice(0, 16);

// ---------- db dump ----------
const docs = {};                                   // path -> {data, version}
for (const f of fs.readdirSync(run.dump)) {
  if (!f.endsWith(".jsonl")) continue;
  const coll = f.slice(0, -6);
  for (const line of fs.readFileSync(path.join(run.dump, f), "utf8").split("\n")) {
    const i = line.indexOf("{"); if (i < 0) continue;
    let o; try { o = JSON.parse(line.slice(i)) } catch (_) { continue }
    if (!o || o.id == null || !o.data) continue;
    docs[coll + "/" + o.id] = { data: o.data, version: o.version };
  }
}

// ---------- Maton answers ----------
const cacheFile = path.join(WORK, "cache.json");
const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {};
const needsFile = path.join(WORK, "needs.json");
const asked = fs.existsSync(needsFile) ? JSON.parse(fs.readFileSync(needsFile, "utf8")) : [];
function walk(d, out) { if (!fs.existsSync(d)) return out; for (const f of fs.readdirSync(d)) { const p = path.join(d, f); const st = fs.statSync(p); if (st.isDirectory()) walk(p, out); else if (st.size > 1000) out.push(p) } return out }
if (asked.length) {
  const files = RESULTS.flatMap(d => walk(d, []));
  for (const n of asked) {
    if (cache[n.key]) continue;
    const tag = "REQ:" + n.key;
    for (const f of files) {
      const raw = fs.readFileSync(f, "utf8"); if (!raw.includes(tag)) continue;
      // saved tool result = [{type:"text", text:"<json of the jq outputs>"}] (or the bare text)
      let text = raw; try { const j = JSON.parse(raw); if (Array.isArray(j) && j[0] && typeof j[0].text === "string") text = j.map(x => x.text || "").join("") } catch (_) {}
      let outs; try { outs = JSON.parse(text) } catch (_) { continue }
      const hit = Array.isArray(outs) && outs.find(x => Array.isArray(x) && x[1] === tag);
      if (!hit) continue;
      cache[n.key] = { payload: [hit[0]] };      // the page sees what Maton returns without the padding: [<jq output>]
      break;
    }
  }
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
}

(async () => {
  const html = fs.readFileSync(run.page, "utf8");
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ timezoneId: "America/Los_Angeles", locale: "en-US" });
  const page = await ctx.newPage();
  await page.route("**/*", r => r.request().url().startsWith("http://crm.local/") ? r.continue() : r.abort());
  await page.route("http://crm.local/", r => r.fulfill({ status: 200, contentType: "text/html", body: html }));
  const logs = []; page.on("console", m => logs.push(m.type() + ": " + m.text())); page.on("pageerror", e => logs.push("pageerror: " + e.message));
  const needs = [];
  await page.exposeFunction("__hlMcp", (server, tool, args) => {
    const k = keyOf({ server, tool, args });
    if (cache[k]) return { ok: true, r: cache[k] };
    if (server === "Maton" && tool === "api") {
      const get = String(args.method || "GET").toUpperCase() === "GET", mail = !get && MAIL_OK.test(args.path || "");
      if (get || mail) { if (!needs.some(n => n.key === k)) needs.push({ key: k, kind: get ? "get" : "mail", args }); return { ok: false, code: "upstream_error" } }
    }
    return { ok: false, code: "not_granted" };       // anything else is not allowed from a headless run
  });
  await page.addInitScript(({ docs, sources }) => {
    if (sources) window.__crmHeadless = { sources };
    const store = new Map(Object.entries(docs).map(([p, d]) => [p, d.data]));
    const writes = []; window.__hlWrites = writes; window.__hlLast = Date.now();
    const listeners = [];
    const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));
    const deepMerge = (a, b) => { const o = { ...(a || {}) }; for (const [k, v] of Object.entries(b)) o[k] = v && typeof v === "object" && !Array.isArray(v) && o[k] && typeof o[k] === "object" && !Array.isArray(o[k]) ? deepMerge(o[k], v) : v; return o };
    const dsnap = (p) => { const d = store.get(p); const id = p.split("/").pop(); return { id, exists: d !== undefined, data: () => clone(d), metadata: { fromCache: false, hasPendingWrites: false } } };
    const inColl = (c, p) => p.startsWith(c + "/") && p.slice(c.length + 1).split("/").length === 1;
    const qrun = q => { let ds = [...store.keys()].filter(p => inColl(q.c, p)).sort().map(dsnap);
      for (const [f, op, v] of q.w) ds = ds.filter(d => { const x = d.data()[f]; switch (op) { case "==": return x === v; case "!=": return x !== v; case "<": return x < v; case "<=": return x <= v; case ">": return x > v; case ">=": return x >= v; case "in": return v.includes(x); case "not-in": return !v.includes(x); case "array-contains": return Array.isArray(x) && x.includes(v) } return true });
      if (q.o) ds.sort((a, b) => { const x = a.data()[q.o[0]], y = b.data()[q.o[0]]; const r = x === y ? 0 : x === undefined ? 1 : y === undefined ? -1 : x < y ? -1 : 1; return q.o[1] === "desc" ? -r : r });
      if (q.l) ds = ds.slice(0, q.l);
      return { docs: ds, size: ds.length, empty: !ds.length, docChanges: () => ds.map((d, i) => ({ type: "added", doc: d, oldIndex: -1, newIndex: i })), metadata: { fromCache: false, hasPendingWrites: false } } };
    const notify = p => { for (const L of listeners) if (L.doc ? L.doc === p : inColl(L.q.c, p)) setTimeout(() => L.cb(L.doc ? dsnap(L.doc) : qrun(L.q)), 0) };
    const write = (op, p, data) => { window.__hlLast = Date.now();
      if (op === "set") store.set(p, clone(data)); else if (op === "update") { if (!store.has(p)) return Promise.reject({ code: "invalid_argument", message: "no doc" }); store.set(p, deepMerge(store.get(p), clone(data))) } else if (op === "delete") store.delete(p);
      writes.push({ op, path: p }); notify(p); return Promise.resolve() };
    const dref = p => ({ id: p.split("/").pop(), path: p, get: async () => dsnap(p), set: d => write("set", p, d), update: d => write("update", p, d), delete: () => write("delete", p),
      acquire: async () => ({ acquired: true, version: 1 }), collection: c => cref(p + "/" + c),
      onSnapshot(cb, err) { const L = { doc: p, cb }; listeners.push(L); setTimeout(() => cb(dsnap(p)), 0); return () => { const i = listeners.indexOf(L); if (i >= 0) listeners.splice(i, 1) } } });
    const query = q => ({ where: (f, op, v) => query({ ...q, w: [...q.w, [f, op, v]] }), orderBy: (f, d) => query({ ...q, o: [f, d || "asc"] }), limit: n => query({ ...q, l: n }), get: async () => qrun(q),
      onSnapshot(cb, err) { const L = { q, cb }; listeners.push(L); setTimeout(() => cb(qrun(q)), 0); return () => { const i = listeners.indexOf(L); if (i >= 0) listeners.splice(i, 1) } } });
    const cref = c => ({ ...query({ c, w: [] }), path: c, doc: id => dref(c + "/" + (id || Math.random().toString(36).slice(2, 12))), add: async d => { const r = dref(c + "/" + Math.random().toString(36).slice(2, 12)); await r.set(d); return r } });
    const db = Object.freeze({ doc: dref, collection: cref });
    const user = Object.freeze({ canEdit: async () => true, isOwner: async () => true, can: async () => true, id: async () => null, me: async () => ({ name: "Sales CRM sync" }), profiles: async () => ({}) });
    const mcp = Object.freeze({ callTool: async (server, tool, args) => { const a = await window.__hlMcp(server, tool, args); if (a.ok) return a.r; throw { code: a.code, message: "headless: " + a.code, retryable: false } } });
    const caps = { db, user, mcp };
    window.claude = Object.freeze({ use: async n => caps[n] || null });
    window.__hlStore = store;
  }, { docs, sources: run.browser ? null : run.sources });

  let done = null, err = null;
  try {
    await page.goto("http://crm.local/", { waitUntil: "domcontentloaded", timeout: 60000 });
    if (run.browser) { await page.waitForTimeout(run.browser); await page.evaluate(() => { window.__crmHeadlessDone = { err: {}, browser: true } }) }
    else await page.waitForFunction(() => window.__crmHeadlessDone, null, { timeout: 120000 });
    // let debounced writes (history snapshot, 4 s) land: wait for 6 s with no db write
    for (let i = 0; i < 40; i++) { const idle = await page.evaluate(() => Date.now() - window.__hlLast); if (idle > 6000) break; await page.waitForTimeout(1000) }
    done = await page.evaluate(() => window.__crmHeadlessDone);
  } catch (e) { err = String(e && e.message || e).split("\n")[0] }
  const hasHook = html.includes("window.__crmHeadless");
  const final = await page.evaluate(() => Object.fromEntries(window.__hlStore || [])).catch(() => ({}));
  const wl = await page.evaluate(() => window.__hlWrites || []).catch(() => []);
  await browser.close();

  const result = { at: new Date().toISOString(), sources: run.sources, done, err, hook: hasHook, logs: logs.filter(l => /error/i.test(l)).slice(0, 20) };
  if (!hasHook) { result.status = "NOHOOK" }
  else if (err) { result.status = "ERROR" }
  else if (needs.length) {
    // padded jq: the answer comes back as [<original jq output>, "REQ:<key>", <padding>] so Claude Code saves it to a file
    const list = needs.map(n => ({ key: n.key, kind: n.kind, call: { ...n.args, jq: n.kind === "get" ? `(${n.args.jq || "."}) as $r | [$r, "REQ:${n.key}", ("~" * ${PAD})]` : n.args.jq } }));
    fs.writeFileSync(needsFile, JSON.stringify([...asked.filter(a => !list.some(b => b.key === a.key)), ...list]));
    result.status = "NEED"; result.needs = list;
  } else {
    fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
    const touched = [...new Set(wl.map(w => w.path))], files = [], skipped = [], deletes = [];
    for (const p of touched) {
      const before = docs[p], after = final[p];
      if (JSON.stringify(before && before.data) === JSON.stringify(after)) continue;
      if (!WRITABLE.some(re => re.test(p))) { skipped.push(p); continue }
      if (after === undefined) { deletes.push({ path: p, ifVersion: before && before.version }); continue }
      const f = path.join(OUT, p.replace(/\//g, "__") + ".json"); fs.writeFileSync(f, JSON.stringify(after));
      files.push({ op: "set", path: p, file_path: path.resolve(f), ...(before ? { ifVersion: before.version } : {}) });
    }
    result.status = files.length || deletes.length ? "WRITE" : "NOCHANGE";
    result.db_write_files = files; result.deletes = deletes; result.skipped = skipped;
  }
  fs.writeFileSync(path.join(WORK, "result.json"), JSON.stringify(result, null, 1));
  const n = result.status === "NEED" ? result.needs.length : result.status === "WRITE" ? result.db_write_files.length + result.deletes.length : "";
  console.log(result.status, n, err || (done && Object.keys(done.err || {}).length ? JSON.stringify(done.err) : ""));
})().catch(e => { console.log("ERROR", String(e && e.message || e).split("\n")[0]); process.exit(1) });
