import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { PORT, ROOT, PREVIEW_DIR, DATA_DIR, SEVENZIP, IMAGE_EXTS, PDF_EXTS, PPT_EXTS, RAR_EXTS, TEXT_EXTS } from "./config.js";
import { db, setMeta, now } from "./db.js";
import { scan } from "./scanner.js";
import { convertPptToPdf } from "./convert.js";
import archiver from "archiver";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import * as memory from "./memory.js";
import * as skills from "./skills.js";
import * as background from "./background.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "2mb" }));

fs.mkdirSync(PREVIEW_DIR, { recursive: true });

// ---- text decoding: BOM + strict UTF-8, then GB18030 (Chinese Windows) fallback ----
function decodeText(buf) {
  if (!buf.length) return { text: "", encoding: "utf-8" };
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
    return { text: buf.subarray(3).toString("utf8"), encoding: "utf-8 (BOM)" };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe)
    return { text: new TextDecoder("utf-16le").decode(buf.subarray(2)), encoding: "utf-16le" };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff)
    return { text: new TextDecoder("utf-16be").decode(buf.subarray(2)), encoding: "utf-16be" };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "utf-8" };
  } catch {
    try {
      return { text: new TextDecoder("gb18030").decode(buf), encoding: "gbk/gb18030" };
    } catch {
      return { text: buf.toString("latin1"), encoding: "latin1" };
    }
  }
}

// ---- graph layout cache（知识图谱坐标：算一次后持久化，打开直接复用） ----
const LAYOUT_FILE = path.join(DATA_DIR, "graph-layout.json");
app.get("/api/graph-layout", (req, res) => {
  try {
    if (!fs.existsSync(LAYOUT_FILE)) return res.json({ fingerprint: null, version: 0, layout: null });
    const raw = JSON.parse(fs.readFileSync(LAYOUT_FILE, "utf8"));
    res.json({ fingerprint: raw.fingerprint || null, version: raw.version || 0, layout: raw.layout || null, savedAt: raw.savedAt || null });
  } catch (e) {
    res.json({ fingerprint: null, version: 0, layout: null });
  }
});
app.post("/api/graph-layout", (req, res) => {
  const { fingerprint, version, layout } = req.body || {};
  if (!fingerprint || typeof version !== "number" || !layout) {
    return res.status(400).json({ error: "fingerprint/version/layout required" });
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LAYOUT_FILE, JSON.stringify({ fingerprint, version, savedAt: Date.now(), layout }));
    res.json({ ok: true, nodes: Object.keys(layout).length });
  } catch (e) {
    res.status(500).json({ error: e && e.message ? e.message : String(e) });
  }
});

// ---- safety: resolve a rel path under ROOT ----
function resolveRel(rel) {
  const target = path.resolve(ROOT, "." + path.sep + rel.split("/").join(path.sep));
  if (!target.startsWith(path.resolve(ROOT) + path.sep) && target !== path.resolve(ROOT)) {
    const err = new Error("Path escapes root");
    err.status = 400;
    throw err;
  }
  return target;
}

// ---- tree: children of a dir ----
app.get("/api/tree", (req, res) => {
  const dir = req.query.dir || "";
  const rows = db.prepare(`
    SELECT rel_path, name, is_dir,
      (SELECT COUNT(*) FROM files f2 WHERE f2.dir = files.rel_path AND f2.is_dir = 1) AS child_count
    FROM files
    WHERE dir = ? AND is_dir = 1
    ORDER BY name
  `).all(dir);
  const out = rows.map(r => {
    const fileCount = db.prepare("SELECT COUNT(*) c FROM files WHERE dir=? AND is_dir=0").get(r.rel_path).c;
    return { rel_path: r.rel_path, name: r.name, is_dir: true, file_count: fileCount, dir_count: r.child_count };
  });
  res.json(out);
});

// ---- files: list with filters + pagination ----
app.get("/api/files", (req, res) => {
  const { dir, q, category, ext, tag, page = 1, pageSize = 60, sort = "mtime", order = "desc" } = req.query;
  const where = ["is_dir = 0"];
  const params = [];
  if (dir) { where.push("dir = ?"); params.push(dir); }
  if (category) { where.push("category = ?"); params.push(category); }
  if (q) { where.push("name LIKE ?"); params.push("%" + q + "%"); }
  if (ext) { where.push("ext = ?"); params.push(ext.toLowerCase().startsWith(".") ? ext.toLowerCase() : "." + ext.toLowerCase()); }
  if (tag) {
    where.push("id IN (SELECT file_id FROM file_tags ft JOIN tags t ON t.id=ft.tag_id WHERE t.name=?)");
    params.push(tag);
  }
  const p = Math.max(1, parseInt(page) || 1);
  const ps = Math.min(200, Math.max(1, parseInt(pageSize) || 60));
  const orderCol = ["name","size","mtime"].includes(sort) ? sort : "mtime";
  const orderDir = order === "asc" ? "ASC" : "DESC";
  const total = db.prepare(`SELECT COUNT(*) c FROM files WHERE ${where.join(" AND ")}`).get(...params).c;
  const rows = db.prepare(`
    SELECT id, rel_path, name, dir, category, ext, size, mtime
    FROM files WHERE ${where.join(" AND ")}
    ORDER BY ${orderCol} ${orderDir}
    LIMIT ? OFFSET ?
  `).all(...params, ps, (p-1)*ps);
  const withTags = rows.map(r => ({
    ...r,
    size_mb: +(r.size / 1048576).toFixed(2),
    tags: db.prepare("SELECT t.name FROM tags t JOIN file_tags ft ON ft.tag_id=t.id WHERE ft.file_id=?").all(r.id).map(x => x.name)
  }));
  res.json({ total, page: p, pageSize: ps, files: withTags });
});

// ---- stats ----
app.get("/api/stats", (req, res) => {
  const byCategory = db.prepare("SELECT category, COUNT(*) c, SUM(size) s FROM files WHERE is_dir=0 GROUP BY category ORDER BY c DESC").all();
  const byExt = db.prepare("SELECT ext, COUNT(*) c, SUM(size) s FROM files WHERE is_dir=0 GROUP BY ext ORDER BY c DESC").all();
  const totals = db.prepare("SELECT COUNT(*) c, SUM(size) s FROM files WHERE is_dir=0").get();
  const tags = db.prepare("SELECT t.name, COUNT(ft.file_id) c FROM tags t JOIN file_tags ft ON ft.tag_id=t.id GROUP BY t.name ORDER BY c DESC").all();
  const recent = db.prepare("SELECT name, dir, size, mtime FROM files WHERE is_dir=0 ORDER BY mtime DESC LIMIT 10").all();
  res.json({
    total_files: totals.c,
    total_size: totals.s,
    by_category: byCategory,
    by_ext: byExt,
    tags,
    recent,
    last_scan: db.prepare("SELECT value FROM meta WHERE key='last_scan'").get()?.value
  });
});

// ---- tags ----
app.get("/api/tags", (req, res) => {
  res.json(db.prepare("SELECT id, name FROM tags ORDER BY name").all());
});

app.post("/api/files/:id/tags", (req, res) => {
  const id = parseInt(req.params.id);
  const names = (req.body.tags || []).map(String).filter(Boolean);
  const file = db.prepare("SELECT id FROM files WHERE id=?").get(id);
  if (!file) return res.status(404).json({ error: "not found" });
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM file_tags WHERE file_id=?").run(id);
    for (const name of names) {
      db.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)").run(name);
      const t = db.prepare("SELECT id FROM tags WHERE name=?").get(name);
      db.prepare("INSERT OR IGNORE INTO file_tags (file_id, tag_id) VALUES (?,?)").run(id, t.id);
    }
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  res.json({ ok: true });
});

// ---- 资源指纹：快速检测文件夹变化（递归读目录名+类型哈希，不读文件内容）----
function fingerprint() {
  const h = crypto.createHash("md5");
  let count = 0;
  function walk(dir) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      if (e.name === "_meta" || e.name.startsWith(".")) continue;
      h.update((e.isDirectory() ? "d:" : "f:") + e.name + "\n");
      count++;
      if (e.isDirectory()) walk(path.join(dir, e.name));
    }
  }
  walk(ROOT);
  return { fingerprint: h.digest("hex").slice(0, 16), entries: count };
}
app.get("/api/fingerprint", (req, res) => {
  const t0 = Date.now();
  const r = fingerprint();
  res.json({ fingerprint: r.fingerprint, entries: r.entries, ms: Date.now() - t0 });
});

// ---- download single file ----
app.get("/api/download", (req, res) => {
  const rel = req.query.path;
  const abs = resolveRel(rel);
  if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return res.status(404).json({ error: "not found" });
  res.download(abs, path.basename(abs));
});

// ---- download multiple as zip ----
app.post("/api/download/zip", (req, res) => {
  const paths = (req.body.paths || []).slice(0, 500);
  if (!paths.length) return res.status(400).json({ error: "no paths" });
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", "attachment; filename=library_" + Date.now() + ".zip");
  const archive = archiver("zip", { zlib: { level: 6 } });
  archive.on("error", () => res.end());
  archive.pipe(res);
  for (const rel of paths) {
    const abs = resolveRel(rel);
    if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) archive.file(abs, { name: path.basename(abs) });
  }
  archive.finalize();
});

// ---- preview ----
app.get("/api/preview", async (req, res) => {
  const rel = req.query.path;
  const abs = resolveRel(rel);
  if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return res.status(404).json({ error: "not found" });
  const ext = path.extname(abs).toLowerCase();
  if (IMAGE_EXTS.has(ext) || PDF_EXTS.has(ext)) {
    return res.sendFile(abs);
  }
  if (PPT_EXTS.has(ext)) {
    // 缓存键含大小与 mtime：同名文件被替换后不会命中旧 PDF。
    const st = fs.statSync(abs);
    const hash = crypto.createHash("md5").update(abs + "|" + st.size + "|" + st.mtimeMs).digest("hex");
    const pdf = path.join(PREVIEW_DIR, hash + ".pdf");
    if (!fs.existsSync(pdf)) {
      const tmp = path.join(PREVIEW_DIR, hash + ".tmp-" + process.pid + ".pdf");
      try {
        const r = await convertPptToPdf(abs, tmp);
        fs.renameSync(tmp, pdf); // 先转临时文件再改名，避免半成品 PDF 被当作缓存
        console.log("[preview] ppt→pdf via " + r.engine + (r.exe ? " (" + r.exe + ")" : "") + ": " + path.basename(abs));
      } catch (e) {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        console.error("[preview] ppt→pdf 失败 " + path.basename(abs) + ": " + (e && e.message ? e.message : String(e)));
        return res.status(500).json({ error: "PPT 转 PDF 失败: " + (e && e.message ? e.message : String(e)) });
      }
    }
    if (fs.existsSync(pdf)) return res.sendFile(pdf);
    return res.status(500).json({ error: "conversion failed" });
  }
  if (RAR_EXTS.has(ext)) {
    return new Promise((resolvePromise) => {
      execFile(SEVENZIP, ["l", "-slt", abs], { timeout: 60000, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" },
        (err, stdout) => {
          const text = new TextDecoder("gbk").decode(stdout || Buffer.alloc(0));
          const lines = text.split(/\r?\n/);
          const entries = [];
          let cur = null;
          for (const line of lines) {
            const m = line.match(/^Path = (.+)$/);
            if (m) { cur = { path: m[1] }; entries.push(cur); }
            else if (cur) {
              const s = line.match(/^Size = (.+)$/);
              if (s) cur.size = parseInt(s[1]);
              const t = line.match(/^Type = (.+)$/);
              if (t) cur.type = t[1];
            }
          }
          const header = text.split(/\r?\n/).slice(0, 8);
          res.json({ type: "rar", header, entries: entries.slice(0, 500), total: entries.length });
          resolvePromise();
        });
    });
  }
  if (TEXT_EXTS.has(ext)) {
    // 仅读取前 1MB，避免大文件打爆内存；编码自动探测。
    const MAX_TEXT = 1024 * 1024;
    const size = fs.statSync(abs).size;
    const toRead = Math.min(size, MAX_TEXT);
    const buf = Buffer.alloc(toRead);
    const fd = fs.openSync(abs, "r");
    fs.readSync(fd, buf, 0, toRead, 0);
    fs.closeSync(fd);
    const truncated = size > MAX_TEXT;
    const decoded = decodeText(buf);
    const content = decoded.text;
    const totalLines = content.split(/\r?\n/).length;
    return res.json({ type: "text", encoding: decoded.encoding, content, totalLines, truncated, size });
  }
  res.status(415).json({ error: "unsupported preview for " + ext });
});

// ---- move / rename (file or dir) ----
app.post("/api/move", (req, res) => {
  const { from, to } = req.body;
  if (!from || !to) return res.status(400).json({ error: "from/to required" });
  const fromAbs = resolveRel(from);
  const toAbs = resolveRel(to);
  if (!fs.existsSync(fromAbs)) return res.status(404).json({ error: "source not found" });
  if (fs.existsSync(toAbs)) return res.status(409).json({ error: "target exists" });
  fs.mkdirSync(path.dirname(toAbs), { recursive: true });
  fs.renameSync(fromAbs, toAbs);
  // update index for this path and all descendants
  const isDir = fs.statSync(toAbs).isDirectory();
  if (isDir) {
    const prefix = from.replace(/\/$/, "") + "/";
    const rows = db.prepare("SELECT rel_path FROM files WHERE rel_path=? OR rel_path LIKE ?").all(from, prefix + "%");
    db.exec("BEGIN");
    try {
      for (const r of rows) {
        const newRel = r.rel_path === from ? to : to + "/" + r.rel_path.slice(prefix.length);
        db.prepare("UPDATE files SET rel_path=?, name=?, dir=?, category=? WHERE rel_path=?").run(
          newRel, newRel.split("/").pop(), newRel.includes("/") ? newRel.slice(0, newRel.lastIndexOf("/")) : "", newRel.split("/")[0] || "", r.rel_path);
      }
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  } else {
    const newRel = to;
    db.prepare("UPDATE files SET rel_path=?, name=?, dir=?, category=? WHERE rel_path=?").run(
      newRel, newRel.split("/").pop(), newRel.includes("/") ? newRel.slice(0, newRel.lastIndexOf("/")) : "", newRel.split("/")[0] || "", from);
  }
  res.json({ ok: true, from, to });
});

// ---- new category dir ----
app.post("/api/category", (req, res) => {
  const { name } = req.body;
  if (!name || /[\\/:*?"<>|]/.test(name)) return res.status(400).json({ error: "invalid name" });
  const abs = path.join(ROOT, name);
  if (fs.existsSync(abs)) return res.status(409).json({ error: "exists" });
  fs.mkdirSync(abs, { recursive: true });
  const rel = name;
  db.prepare("INSERT OR IGNORE INTO files (rel_path, name, dir, category, ext, size, mtime, is_dir) VALUES (?,?,?,?,?,?,?,1)").run(
    rel, name, "", "", "", 0, now(), 1);
  res.json({ ok: true, rel_path: rel });
});

// ---- rescan ----
app.post("/api/rescan", (req, res) => {
  const r = scan();
  res.json(r);
});

// ---- 记忆库（Hindsight 本地记忆接入：http://127.0.0.1:9077）----
// 数据层零 LLM 成本、可高频轮询；摘要层耗 token，只在 DeepSeek 谷价时段构建。
// 服务存活检查：零成本，供 DSH 侧边栏「资源库」行上的记忆库状态灯使用。
app.get("/api/memory/health", async (req, res, next) => {
  try { res.json(await memory.health()); } catch (e) { next(e); }
});
app.get("/api/memory/index", async (req, res, next) => {
  try { res.json(await memory.buildIndex({ force: req.query.force === "1" })); } catch (e) { next(e); }
});
app.get("/api/memory/fingerprint", async (req, res, next) => {
  try { res.json({ ...(await memory.fingerprint()), ...memory.status() }); } catch (e) { next(e); }
});
app.get("/api/memory/bank", async (req, res, next) => {
  try {
    res.json(await memory.buildBank(req.query.bank, {
      force: req.query.force === "1",
      limit: Math.min(500, parseInt(req.query.limit) || 300),
    }));
  } catch (e) { next(e); }
});
app.get("/api/memory/digest", (req, res) => res.json({ ...memory.readDigest(), ...memory.status() }));
app.post("/api/memory/digest", (req, res, next) => {
  try {
    // 后台执行、立即返回：构建多个库的摘要可能要几分钟，不能让浏览器干等。
    // 默认只重建「自上次摘要后有新写入」的库；forceAll=true 才全部重建；banks=[id] 只重建指定库。
    res.json(memory.requestDigest({
      force: !!(req.body && req.body.force),
      forceAll: !!(req.body && req.body.forceAll),
      only: Array.isArray(req.body && req.body.banks) ? req.body.banks : null,
      reason: "manual",
    }));
  } catch (e) { next(e); }
});
app.get("/api/memory/recall", async (req, res, next) => {
  try { res.json(await memory.recall(req.query.bank, req.query.q, req.query.budget || "low")); } catch (e) { next(e); }
});
// 摘要模式配置：reflect（Hindsight 自主检索，质量好）| direct（自己取记忆直调一次 DeepSeek，最省钱）
app.get("/api/memory/config", (req, res) => {
  const c = memory.readConfig();
  const l = memory.llmInfo();
  res.json({
    ...c,
    llm: { provider: l.provider, model: l.model, baseUrl: l.baseUrl, keyConfigured: !!l.key, profileFile: l.profileFile },
  });
});
app.post("/api/memory/config", (req, res, next) => {
  try { res.json(memory.writeConfig(req.body || {})); } catch (e) { next(e); }
});

// ---- 技能管理（~/.dsh/skills：浏览/启停/编辑/卸载/安装）----
// 数据层在 server/skills.js；启停语义与 dsh-skill-mall 一致（改写 frontmatter 调用开关）。
app.get("/api/skills", (req, res, next) => {
  try { res.json(skills.listSkills()); } catch (e) { next(e); }
});
app.get("/api/skills/detail", (req, res, next) => {
  try { res.json(skills.skillDetail(String(req.query.id || req.query.name || ""))); } catch (e) { next(e); }
});
app.post("/api/skills/toggle", (req, res, next) => {
  try {
    const { id, enabled } = req.body || {};
    res.json(skills.toggleSkill(String(id || ""), enabled !== false));
  } catch (e) { next(e); }
});
app.post("/api/skills/save", (req, res, next) => {
  try {
    const { id, content } = req.body || {};
    res.json(skills.saveSkill(String(id || ""), content));
  } catch (e) { next(e); }
});
app.post("/api/skills/install", (req, res, next) => {
  try {
    const { id, overwrite } = req.body || {};
    res.json(skills.installPack(String(id || ""), overwrite === true));
  } catch (e) { next(e); }
});
app.post("/api/skills/uninstall", (req, res, next) => {
  try {
    res.json(skills.uninstallSkill(String((req.body || {}).id || "")));
  } catch (e) { next(e); }
});
app.post("/api/skills/reveal", async (req, res, next) => {
  try { res.json(await skills.revealSkill(String((req.body || {}).id || ""))); } catch (e) { next(e); }
});

// ---- 壁纸联动（DSH 背景插件 → 看板，跨源 iframe 的唯一可行路径）----
// 看板页面自己读状态、自己画壁纸层；父页面（DSH）无法跨源给 iframe 注入样式。
app.get("/api/bg/state", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await background.readState());
  } catch (e) { next(e); }
});
app.get("/api/bg/image", async (req, res, next) => {
  try {
    const img = await background.readImage();
    if (!img) return res.status(404).json({ error: "no-wallpaper" });
    res.writeHead(200, {
      "content-type": img.contentType,
      "content-length": String(img.buffer.length),
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    res.end(img.buffer);
  } catch (e) { next(e); }
});
app.get("/api/bg/diag", async (req, res, next) => {
  try { res.json(await background.diagnostics()); } catch (e) { next(e); }
});

// ---- static web (built) ----
const webDist = path.join(__dirname, "..", "web", "dist");
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(webDist, "index.html")));
}

app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.message || "server error" });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log("Resource Library Panel listening on http://127.0.0.1:" + PORT);
  // 记忆库摘要定时构建：时间与开关都从配置读（默认每天北京时间 12:00，谷价时段执行）
  memory.startScheduler();
});
