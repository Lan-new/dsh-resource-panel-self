/**
 * 壁纸联动：把 DSH 背景插件（deepseek-harness-background）的壁纸同步到资源库看板。
 *
 * 为什么需要这一层：看板是跨源 iframe（DSH 127.0.0.1:3080 → 看板 127.0.0.1:3310），
 * 父页面的壁纸层是 DSH 文档里的元素，管不到 iframe 内部的文档；iframe 页面又是另一个
 * 源，浏览器也不允许父页面给它注入样式。唯一可行路径是看板自己读 DSH 的壁纸配置：
 *   - 设置：DSH 背景插件的宿主路由 GET /api/bg-wallpaper/settings（服务端直连，无 CORS）
 *   - 图片：同插件 GET /api/bg-wallpaper/image/<uploadId>（服务端代理字节，页面同源取图）
 * 两者都由本模块代理到 /api/bg/state 与 /api/bg/image，页面侧只认看板自己的源。
 *
 * 设计约束：
 *   - 零依赖（只用 node: 内置 + 全局 fetch），与 server/skills.js 一致。
 *   - 上游不可用（插件未装、DSH 未启动、端口不同）时安静降级：state 返回 ok:false，
 *     页面保持原样，绝不因为壁纸没配好而让看板白屏。
 *   - 上传图按 uploadId 内容寻址、不可变，可放心做进程内缓存与长缓存头。
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";

/** DSH Web 默认基址；可用环境变量 DSH_WEB_URL 或 <数据目录>/background.json 覆盖。 */
const DEFAULT_DSH_URL = "http://127.0.0.1:3080";
const SETTINGS_TTL_MS = 1500;
const FETCH_TIMEOUT_MS = 2500;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const IMAGE_CACHE_ENTRIES = 3;

const CONFIG_FILE = path.join(DATA_DIR, "background.json");

/** 读取可选配置：允许用户把 dshUrl 指到非默认端口。读不到就用环境变量/默认值。 */
function configuredDshUrl() {
  if (process.env.DSH_WEB_URL) return String(process.env.DSH_WEB_URL).replace(/\/+$/, "");
  try {
    // Windows 记事本/PowerShell 写出的 UTF-8 常带 BOM，直接 JSON.parse 会抛错，先剥掉。
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (raw && typeof raw.dshUrl === "string" && raw.dshUrl.trim()) return raw.dshUrl.trim().replace(/\/+$/, "");
  } catch {
    /* 没有配置文件是正常情况 */
  }
  return DEFAULT_DSH_URL;
}

/** 数值收敛到区间，非数字回落到默认值（上游值不直接相信）。 */
function num(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 状态缓存：settings 路由是高频读取，1.5s 内复用一次，避免看板轮询打爆 DSH。 */
let cache = { at: 0, state: null };
/** 上传图字节缓存（内容寻址，id 变了自然失效）。 */
const imageCache = new Map();

/** 空状态：上游不可用时的保守返回值。 */
function inactiveState(error, extra = {}) {
  return {
    ok: error === null,
    enabled: false,
    source: "",
    src: "",
    ...(error === null ? {} : { error }),
    ...extra,
  };
}

/**
 * 读 DSH 背景插件的当前配置并换算成看板可直接消费的状态。
 * @returns {Promise<object>} 状态对象：enabled/src/各滑杆参数/dsBase。
 */
export async function readState() {
  const now = Date.now();
  if (cache.state !== null && now - cache.at < SETTINGS_TTL_MS) return cache.state;
  const base = configuredDshUrl();
  let state;
  try {
    const res = await fetch(base + "/api/bg-wallpaper/settings", {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error("DSH 返回 HTTP " + res.status + "（背景插件可能未启用）");
    const body = await res.json();
    const v = body && typeof body.value === "object" && body.value !== null ? body.value : body;
    const uploadId = typeof v.uploadId === "string" ? v.uploadId : "";
    const url = typeof v.url === "string" ? v.url.trim() : "";
    // 图片链接只放行 http(s)，避免把其它协议塞进 <img src>。
    const urlOk = /^https?:\/\//i.test(url);
    const source = uploadId ? "upload" : urlOk ? "url" : "";
    const enabled = v.enabled === true && source !== "";
    state = enabled
      ? {
          ok: true,
          enabled: true,
          source,
          src: source === "upload"
            ? "/api/bg/image?v=" + encodeURIComponent(uploadId)
            : url,
          uploadId,
          opacity: num(v.opacity, 0, 1, 1),
          scrim: num(v.scrim, 0, 1, 0.25),
          panelOpacity: num(v.panelOpacity, 0, 1, 0.15),
          blur: num(v.blur, 0, 40, 16),
          wallpaperBlur: num(v.wallpaperBlur, 0, 60, 0),
          fit: v.fit === "contain" ? "contain" : "cover",
          offsetX: num(v.offsetX, 0, 1, 0.5),
          offsetY: num(v.offsetY, 0, 1, 0.5),
          dsBase: base,
        }
      : inactiveState(null, { dsBase: base, source: "", reason: v.enabled === true ? "no-source" : "disabled" });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    state = inactiveState(message, { dsBase: base });
  }
  cache = { at: now, state };
  return state;
}

/** 上游图片 URL（仅 upload 源走这段；url 源由页面直接加载）。 */
function upstreamImageUrl(uploadId) {
  return configuredDshUrl() + "/api/bg-wallpaper/image/" + encodeURIComponent(uploadId);
}

/** 简单的条目上限淘汰（保留最近 IMAGE_CACHE_ENTRIES 张）。 */
function rememberImage(id, entry) {
  imageCache.delete(id);
  imageCache.set(id, entry);
  while (imageCache.size > IMAGE_CACHE_ENTRIES) {
    imageCache.delete(imageCache.keys().next().value);
  }
}

/**
 * 代理当前上传壁纸的字节。
 * @returns {Promise<{buffer: Buffer, contentType: string} | null>} 无壁纸/取不到时返回 null。
 */
export async function readImage() {
  const state = await readState();
  if (!state.ok || !state.enabled || state.source !== "upload" || !state.uploadId) return null;
  const id = state.uploadId;
  const hit = imageCache.get(id);
  if (hit && typeof hit.buffer === "object" && hit.buffer.length > 0) {
    // 命中后移到队尾，保持 LRU 语义。
    rememberImage(id, hit);
    return { buffer: hit.buffer, contentType: hit.contentType };
  }
  try {
    const res = await fetch(upstreamImageUrl(id), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return null;
    const length = Number(res.headers.get("content-length") || "0");
    if (length > MAX_IMAGE_BYTES) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return null;
    const contentType = res.headers.get("content-type") || "application/octet-stream";
    const entry = { buffer, contentType };
    rememberImage(id, entry);
    return entry;
  } catch {
    return null;
  }
}

/** 诊断信息：面板排查「为什么不生效」时直接看这个。 */
export async function diagnostics() {
  const state = await readState();
  return {
    dsBase: state.dsBase || configuredDshUrl(),
    cacheEntries: imageCache.size,
    lastState: state,
  };
}
