import path from "node:path";
import os from "node:os";

/**
 * 资源库数据根目录（看板扫描的文件夹）。
 * 优先取环境变量 RESOURCE_ROOT，未设置则回退到本机默认 F:\资源库。
 * 在别的机器上指向自己的数据目录即可：setx RESOURCE_ROOT "D:\我的资源库"
 */
export const ROOT = process.env.RESOURCE_ROOT || "F:\\资源库";
export const DATA_DIR = path.join(ROOT, "_meta", "app", "data");
export const PREVIEW_DIR = path.join(ROOT, "_meta", "app", "preview");
export const DB_PATH = path.join(DATA_DIR, "library.db");
export const PORT = process.env.PORT || 3310;
export const IGNORED_DIRS = new Set(["_meta", "$RECYCLE.BIN", "System Volume Information"]);
/** 7-Zip 路径（用于 RAR 内容列表）；可用环境变量 SEVENZIP_PATH 覆盖。 */
export const SEVENZIP = process.env.SEVENZIP_PATH || "C:\\Program Files\\7-Zip\\7z.exe";
// PPT/PPTX → PDF 的引擎探测在 server/convert.js：LibreOffice 与 WPS/PowerPoint
// COM 自动化自动二选一，可用环境变量 SOFFICE_PATH 指定 soffice.exe。
export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico"]);
export const PDF_EXTS = new Set([".pdf"]);
export const PPT_EXTS = new Set([".pptx", ".ppt"]);
export const RAR_EXTS = new Set([".rar"]);
export const ARCHIVE_EXTS = new Set([".zip", ".rar", ".7z", ".tar", ".gz"]);

/** 可直接在浏览器中以文本形式查看的扩展名（编码自动探测：UTF-8 / GBK / GB18030 等）。 */
export const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".log", ".json", ".csv", ".tsv",
  ".xml", ".yml", ".yaml", ".ini", ".conf", ".cfg", ".env", ".toml", ".properties",
  ".sh", ".bat", ".cmd", ".ps1", ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".vue",
  ".html", ".htm", ".css", ".scss", ".less", ".py", ".java", ".c", ".h",
  ".cpp", ".hpp", ".cs", ".go", ".rs", ".rb", ".php", ".sql",
]);
