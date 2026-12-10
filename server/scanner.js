import fs from "node:fs";
import path from "node:path";
import { ROOT, IGNORED_DIRS } from "./config.js";
import { db, upsertFile, clearFiles, setMeta, now } from "./db.js";

function walk(dir) {
  const entries = [];
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return entries; }
  for (const e of list) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    const rel = path.relative(ROOT, full).split(path.sep).join("/");
    const top = rel.split("/")[0] || "";
    if (IGNORED_DIRS.has(top)) continue;
    const isDir = e.isDirectory();
    const stat = isDir ? null : (() => { try { return fs.statSync(full); } catch { return null; } })();
    const parts = rel.split("/");
    const d = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    // category = second path segment for files under 大类/子分类/..., else top segment
    const category = !isDir && parts.length > 1 ? parts[1] : (!isDir ? parts[0] : "");
    entries.push({
      rel_path: rel,
      name: e.name,
      dir: d,
      category,
      ext: isDir ? "" : (path.extname(e.name) || "").toLowerCase(),
      size: stat ? stat.size : 0,
      mtime: stat ? Math.floor(stat.mtimeMs) : 0,
      is_dir: isDir
    });
    if (isDir) entries.push(...walk(full));
  }
  return entries;
}

export function scan() {
  const t0 = now();
  clearFiles();
  const entries = walk(ROOT);
  db.exec("BEGIN");
  try {
    for (const r of entries) upsertFile(r);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  setMeta("last_scan", t0);
  const files = entries.filter(e => !e.is_dir);
  setMeta("file_count", files.length);
  return { scanned: entries.length, files: files.length, dirs: entries.length - files.length, ms: now() - t0 };
}

// CLI entry
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const r = scan();
  console.log(JSON.stringify(r, null, 2));
}
