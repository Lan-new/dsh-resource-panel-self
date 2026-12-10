const BASE = "";

export function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") u.set(k, v);
  }
  return u.toString();
}

export async function api(path, opts) {
  const r = await fetch(BASE + path, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try {
      const j = await r.json();
      if (j && j.error) msg = j.error;
    } catch {}
    throw new Error(msg);
  }
  return r.json();
}

export async function apiBlob(path, opts) {
  const r = await fetch(BASE + path, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try {
      const j = await r.json();
      if (j && j.error) msg = j.error;
    } catch {}
    throw new Error(msg);
  }
  return r.blob();
}

export const previewUrl = (rel) => "/api/preview?path=" + encodeURIComponent(rel);
export const downloadUrl = (rel) => "/api/download?path=" + encodeURIComponent(rel);

export function fmtSize(n) {
  if (n === null || n === undefined) return "-";
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + " GB";
  if (n >= 1048576) return (n / 1048576).toFixed(2) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return n + " B";
}

export function fmtTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico"]);
export const PDF_EXTS = new Set([".pdf"]);
export const PPT_EXTS = new Set([".pptx", ".ppt"]);
export const RAR_EXTS = new Set([".rar"]);
export const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".log", ".json", ".csv", ".tsv",
  ".xml", ".yml", ".yaml", ".ini", ".conf", ".cfg", ".env", ".toml", ".properties",
  ".sh", ".bat", ".cmd", ".ps1", ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".vue",
  ".html", ".htm", ".css", ".scss", ".less", ".py", ".java", ".c", ".h",
  ".cpp", ".hpp", ".cs", ".go", ".rs", ".rb", ".php", ".sql",
]);

export function extIcon(ext) {
  const e = (ext || "").toLowerCase();
  if (PPT_EXTS.has(e)) return "📊";
  if (e === ".pdf") return "📄";
  if (IMAGE_EXTS.has(e)) return "🖼️";
  if (e === ".zip" || e === ".7z" || e === ".tar" || e === ".gz") return "🗜️";
  if (RAR_EXTS.has(e)) return "🗜️";
  if (e === ".md" || e === ".txt") return "📝";
  return "📁";
}
