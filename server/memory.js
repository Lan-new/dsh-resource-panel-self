/**
 * 记忆库接入模块（Hindsight 本地记忆 → 资源库看板）
 *
 * 两层更新策略：
 *   · 数据层（零 LLM 成本）：库列表 / 统计 / 事实 / 实体 / 实体关系图
 *     —— 通过「指纹」判断记忆库是否变化，前端轮询即可自动同步。
 *   · 摘要层（耗 DeepSeek token）：每个库一段 AI 中文摘要
 *     —— 只在**谷价时段**构建；默认每天 12:00 触发（12:00 正是 DeepSeek
 *        高峰 9:00-12:00 结束、谷价开始的时刻）。
 *
 * DeepSeek 谷价规则（北京时间）：高峰 = 9:00-12:00 与 14:00-18:00；
 * 其余时段以及周末、法定节假日全天为谷价（价格约为高峰的一半）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "./config.js";

const API = process.env.HINDSIGHT_API_URL || "http://127.0.0.1:9077";
const INDEX_FILE = path.join(DATA_DIR, "memory-index.json");
const DIGEST_FILE = path.join(DATA_DIR, "memory-digest.json");
const BANK_CACHE_DIR = path.join(DATA_DIR, "memory-banks");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BANK_CACHE_DIR, { recursive: true });

// ---------------------------------------------------------------- 时间 / 谷价

/** 北京时间（不依赖系统时区设置） */
export function bjNow(now = new Date()) {
  return new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60_000);
}

/** 当前是否处于 DeepSeek 谷价时段 */
export function isOffPeak(now = new Date()) {
  const bj = bjNow(now);
  const dow = bj.getDay();
  if (dow === 0 || dow === 6) return true;           // 周末全天谷价
  const h = bj.getHours() + bj.getMinutes() / 60;
  const peak = (h >= 9 && h < 12) || (h >= 14 && h < 18);
  return !peak;
}

/** 下一个谷价开始时间（用于“已排队”提示） */
export function nextOffPeakAt(now = new Date()) {
  const bj = bjNow(now);
  for (let i = 0; i < 60 * 24 * 8; i += 5) {           // 5 分钟粒度，最多看 8 天
    const t = new Date(now.getTime() + i * 60_000);
    if (isOffPeak(t)) return t.toISOString();
  }
  return null;
}

// ---------------------------------------------------------------- 小工具

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function writeJson(file, obj) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj), "utf8");
  fs.renameSync(tmp, file);                            // 原子替换，避免前端读到半成品
}

async function hj(pathname, init) {
  const r = await fetch(API + pathname, { ...(init || {}), signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(pathname + " -> HTTP " + r.status);
  return r.json();
}
const bankPath = (bank) => "/v1/default/banks/" + encodeURIComponent(bank);

// ---------------------------------------------------------------- 指纹

/** 记忆库指纹：只看库级计数与写入时间，零 LLM 成本，用于判断是否需要刷新 */
export async function fingerprint() {
  const banks = (await hj("/v1/default/banks")).banks || [];
  const sig = banks
    .map((b) => [b.bank_id, b.fact_count, b.last_write_at, b.last_document_at, b.updated_at].join(":"))
    .join("|");
  return {
    fingerprint: crypto.createHash("md5").update(sig).digest("hex").slice(0, 16),
    banks: banks.length,
    at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- 数据层

/** 库概览（含每库 stats），写入 memory-index.json */
export async function buildIndex({ force = false } = {}) {
  const fp = await fingerprint();
  const old = readJson(INDEX_FILE);
  if (!force && old && old.fingerprint === fp.fingerprint) {
    return { ...old, cached: true, offpeak: isOffPeak(), nextOffPeakAt: isOffPeak() ? null : nextOffPeakAt() };
  }

  const banks = (await hj("/v1/default/banks")).banks || [];
  const out = [];
  for (const b of banks) {
    let stats = null;
    try { stats = await hj(bankPath(b.bank_id) + "/stats"); } catch { /* 单库失败不影响整体 */ }
    out.push({
      bank_id: b.bank_id,
      name: b.name,
      mission: b.mission || "",
      created_at: b.created_at,
      last_write_at: b.last_write_at,
      last_document_at: b.last_document_at,
      fact_count: b.fact_count,
      stats: stats
        ? {
            total_nodes: stats.total_nodes,
            total_documents: stats.total_documents,
            total_links: stats.total_links,
            total_observations: stats.total_observations,
            nodes_by_fact_type: stats.nodes_by_fact_type || {},
            links_by_link_type: stats.links_by_link_type || {},
            last_consolidated_at: stats.last_consolidated_at,
            pending_operations: stats.pending_operations,
          }
        : null,
    });
  }
  out.sort((a, b2) => (b2.stats?.total_nodes || 0) - (a.stats?.total_nodes || 0));

  const data = {
    generatedAt: new Date().toISOString(),
    fingerprint: fp.fingerprint,
    banks: out,
    totals: {
      banks: out.length,
      nodes: out.reduce((s, x) => s + (x.stats?.total_nodes || 0), 0),
      documents: out.reduce((s, x) => s + (x.stats?.total_documents || 0), 0),
      observations: out.reduce((s, x) => s + (x.stats?.total_observations || 0), 0),
      links: out.reduce((s, x) => s + (x.stats?.total_links || 0), 0),
    },
    cached: false,
  };
  writeJson(INDEX_FILE, data);
  return { ...data, offpeak: isOffPeak(), nextOffPeakAt: isOffPeak() ? null : nextOffPeakAt() };
}

export function readIndex() { return readJson(INDEX_FILE); }

/** 单库明细（事实 / 实体 / 实体关系图），按库缓存，指纹变化才重建 */
export async function buildBank(bank, { force = false, limit = 300 } = {}) {
  const safe = crypto.createHash("md5").update(bank).digest("hex");
  const file = path.join(BANK_CACHE_DIR, safe + ".json");
  const old = readJson(file);
  const stamp = (await fingerprint()).fingerprint;
  if (!force && old && old.stamp === stamp) return old;

  const [mem, ent, graph] = await Promise.all([
    hj(bankPath(bank) + "/memories/list?limit=" + limit).catch(() => ({ items: [] })),
    hj(bankPath(bank) + "/entities?limit=" + limit).catch(() => ({ items: [] })),
    hj(bankPath(bank) + "/entities/graph?limit=" + Math.min(limit, 120)).catch(() => ({ nodes: [], edges: [] })),
  ]);

  const items = (mem.items || []).map((m) => ({
    id: m.id,
    text: m.text,
    context: m.context,
    date: m.date,
    fact_type: m.fact_type,
    document_id: m.document_id,
    entities: m.entities ? String(m.entities).split(",").map((s) => s.trim()).filter(Boolean) : [],
    tags: m.tags || [],
    state: m.state,
    proof_count: m.proof_count,
  }));

  const data = {
    bank,
    stamp,
    at: new Date().toISOString(),
    memories: items,
    byType: items.reduce((acc, m) => { acc[m.fact_type] = (acc[m.fact_type] || 0) + 1; return acc; }, {}),
    entities: (ent.items || []).map((e) => ({
      id: e.id, name: e.canonical_name, mention_count: e.mention_count, last_seen: e.last_seen,
    })),
    graph: {
      nodes: (graph.nodes || []).map((n) => ({
        id: n.data?.id, label: n.data?.label, count: n.data?.mentionCount ?? 0, color: n.data?.color,
      })),
      edges: (graph.edges || []).map((e) => ({
        id: e.data?.id, source: e.data?.source, target: e.data?.target,
        type: e.data?.linkType, weight: e.data?.weight ?? 0,
      })),
      total_entities: graph.total_entities ?? null,
      total_edges: graph.total_edges ?? null,
    },
  };
  writeJson(file, data);
  return data;
}

// ---------------------------------------------------------------- 摘要层（LLM）

// ---------------------------------------------------------------- 摘要模式与 LLM 配置

const CONFIG_FILE = path.join(DATA_DIR, "memory-config.json");
const DEFAULT_CONFIG = {
  /**
   * reflect：调 Hindsight 的 /reflect —— 自主检索 + 循环综合，质量最好，
   *          但它是「工具调用循环」，成本随库规模上升，单库可能是多次 LLM 调用。
   * direct ：自己取该库最近的观察/事实，直接调一次 DeepSeek 出摘要 ——
   *          库再大也基本是固定 1 次调用，最省钱，但失去自主检索、质量略降。
   */
  digestMode: process.env.HINDSIGHT_DIGEST_MODE || "reflect",
  autoDigest: true,                                        // 谷价时段自动更新摘要的总开关（关掉后只能手动构建）
  digestHour: 12,                                          // 每天几点（北京时间）尝试自动构建
  digestMinute: 0,
  directModel: process.env.HINDSIGHT_DIGEST_MODEL || "",   // 空 = 跟随 profile 的 HINDSIGHT_API_LLM_MODEL
  directMaxChars: 14000,                                   // 喂给模型的记忆文本字符预算
  directMaxTokens: 4000,                                   // 摘要输出上限（含推理 token，太小会导致正文为空）
};

export function readConfig() {
  const f = readJson(CONFIG_FILE) || {};
  const merged = { ...DEFAULT_CONFIG, ...f };
  if (!["reflect", "direct"].includes(merged.digestMode)) merged.digestMode = "reflect";
  return merged;
}

export function writeConfig(patch = {}) {
  const next = { ...readConfig(), ...patch };
  if (!["reflect", "direct"].includes(next.digestMode)) {
    const e = new Error("digestMode 只能是 reflect 或 direct");
    e.status = 400;
    throw e;
  }
  writeJson(CONFIG_FILE, next);
  return next;
}

/** 读取 Hindsight profile 里的 LLM 配置（key / model / base url）——每次现读，换 key 不用重启 */
export function llmInfo() {
  const file = process.env.HINDSIGHT_PROFILE_ENV ||
    path.join(process.env.USERPROFILE || "", ".hindsight", "profiles", "coding-agent.env");
  const p = {};
  try {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (m) p[m[1]] = m[2].trim();
    }
  } catch { /* 读不到就退回环境变量 */ }
  return {
    key: process.env.HINDSIGHT_API_LLM_API_KEY || p.HINDSIGHT_API_LLM_API_KEY || process.env.DEEPSEEK_API_KEY || "",
    model: readConfig().directModel || process.env.HINDSIGHT_API_LLM_MODEL || p.HINDSIGHT_API_LLM_MODEL || "deepseek-flash",
    baseUrl: process.env.HINDSIGHT_API_LLM_BASE_URL || p.HINDSIGHT_API_LLM_BASE_URL || "https://api.deepseek.com",
    provider: process.env.HINDSIGHT_API_LLM_PROVIDER || p.HINDSIGHT_API_LLM_PROVIDER || "deepseek",
    profileFile: file,
  };
}

/** direct 模式：取该库最近的观察/事实，直接调一次 DeepSeek */
async function summarizeDirect(bankId) {
  const info = llmInfo();
  if (!info.key) throw new Error("找不到 DeepSeek API key（profile 文件里没有 HINDSIGHT_API_LLM_API_KEY）");
  const cfg = readConfig();
  const bd = await buildBank(bankId, { limit: 400 });
  const pick = (t, n) => (bd.memories || []).filter((m) => m.fact_type === t).slice(0, n);
  const picked = [...pick("observation", 45), ...pick("world", 35), ...pick("experience", 25)];

  const lines = [];
  let used = 0;
  for (const m of picked) {
    const line = "[" + (m.fact_type || "?") + "] " + String(m.text || "").slice(0, 400);
    if (used + line.length > cfg.directMaxChars) break;
    lines.push(line);
    used += line.length;
  }
  const ents = (bd.entities || []).slice(0, 25).map((e) => e.name).join("、");

  const prompt = [
    "以下是某个项目记忆库里最近的事实与观察（按类型标注），以及常出现的实体。",
    "请用简体中文、300 字以内概述：这个记忆库主要记录了什么工作、有哪些关键决定或结论、目前还有哪些未完成事项。",
    "直接给结论，分点写，不要罗列过程，也不要复述原始条目。",
    "",
    "常出现的实体：" + (ents || "（无）"),
    "",
    "记忆条目：",
    ...lines,
  ].join("\n");

  const r = await fetch(info.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + info.key },
    body: JSON.stringify({
      model: info.model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: cfg.directMaxTokens,
      temperature: 0.3,
    }),
    signal: AbortSignal.timeout(240_000),
  });
  if (!r.ok) throw new Error("DeepSeek HTTP " + r.status + " " + (await r.text()).slice(0, 180));
  const j = await r.json();
  const msg = j.choices?.[0]?.message || {};
  const text = String(msg.content || "").trim();
  if (!text) {
    // 这个模型会产出推理 token；预算太小时推理会把输出吃光，正文为空。
    const hasReasoning = !!String(msg.reasoning_content || "").trim();
    throw new Error(
      "模型没有返回正文（finish_reason=" + (j.choices?.[0]?.finish_reason) +
      "，completion_tokens=" + (j.usage?.completion_tokens ?? "?") +
      (hasReasoning ? "，只返回了推理内容" : "") +
      "）；请调大 directMaxTokens（当前 " + cfg.directMaxTokens + "）"
    );
  }
  return {
    text,
    tokens: j.usage?.total_tokens ?? null,
    model: info.model,
    items: lines.length,
  };
}

const DIGEST_QUERY =
  "请用简体中文、300 字以内概述这个记忆库：主要记录了什么工作、有哪些关键决定或结论、" +
  "目前还有哪些未完成事项。直接给结论，不要罗列过程。";

export function readDigest() {
  return readJson(DIGEST_FILE) || { at: null, priceWindow: null, banks: {} };
}

let digestRunning = false;
let pendingRequest = null;   // { reason, at }

/**
 * 重建 AI 摘要（会调用 LLM）。
 *   · 默认只在谷价时段执行（force=true 可强制）
 *   · 默认**只重建自上次摘要后有过新写入的库**（forceAll=true 才全部重建）
 *   · only=[bankId...] 可只针对指定库
 * 记忆库会越长越大，每次全量重建既慢又费钱，所以"没变化就沿用旧摘要"是默认行为。
 */
export async function buildDigest({ force = false, forceAll = false, only = null, reason = "scheduled" } = {}) {
  if (digestRunning) return { ok: false, running: true, message: "摘要构建正在进行中" };
  if (!force && !isOffPeak()) {
    pendingRequest = { reason, at: new Date().toISOString(), forceAll, only };
    return {
      ok: false, queued: true, offpeak: false, nextOffPeakAt: nextOffPeakAt(),
      message: "当前是 DeepSeek 高峰时段，已排队；将在谷价时段自动执行",
    };
  }

  digestRunning = true;
  pendingRequest = null;
  const started = new Date().toISOString();
  const idx = readIndex() || (await buildIndex());
  const prev = readDigest();
  const cfg = readConfig();
  const banks = { ...(prev.banks || {}) };   // 先继承旧摘要，只覆盖本次真正重建的库
  const detail = [];
  let rebuilt = 0, skipped = 0, failed = 0, runTokens = 0;

  const isNewer = (a, b2) => {
    const ta = Date.parse(a || ""), tb = Date.parse(b2 || "");
    return Number.isFinite(ta) && Number.isFinite(tb) ? ta > tb : true;  // 解析不了就当作有变化
  };

  try {
    for (const b of idx.banks || []) {
      const id = b.bank_id;
      if (only && !only.includes(id)) { detail.push({ bank_id: id, action: "out-of-scope" }); continue; }

      const prevEntry = prev.banks?.[id];
      const explicit = !!(only && only.includes(id));   // 用户点名要这个库 → 无条件重建
      const changed = explicit || !prevEntry || !prevEntry.at || isNewer(b.last_write_at, prevEntry.at);

      if (changed === false && !forceAll) {              // 没变化 → 沿用，不花钱
        banks[id] = { ...prevEntry, skipped: true, skippedAt: started, skipReason: "自上次摘要后无新写入" };
        skipped++;
        detail.push({ bank_id: id, action: "skipped", nodes: b.stats?.total_nodes ?? null });
        continue;
      }

      try {
        const mode = cfg.digestMode;
        let entry;
        if (mode === "direct") {
          // 固定 1 次 DeepSeek 调用，库再大成本也基本不变
          const d = await summarizeDirect(id);
          entry = { text: d.text, at: new Date().toISOString(), ok: true, skipped: false, mode, tokens: d.tokens, model: d.model, items: d.items };
          runTokens += d.tokens || 0;
        } else {
          // Hindsight 的 reflect：自主检索 + 循环综合，质量更好
          const r = await hj(bankPath(id) + "/reflect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: DIGEST_QUERY, budget: "low" }),
          });
          const text = typeof r === "string" ? r : (r.text || r.answer || r.result || "");
          const tk = r && r.usage ? (r.usage.total_tokens ?? null) : null;
          entry = { text: String(text || "").trim(), at: new Date().toISOString(), ok: true, skipped: false, mode: "reflect", tokens: tk };
          if (tk) runTokens += tk;
        }
        banks[id] = entry;
        rebuilt++;
        detail.push({ bank_id: id, action: "rebuilt", mode, nodes: b.stats?.total_nodes ?? null, tokens: entry.tokens ?? null });
      } catch (e) {
        banks[id] = prevEntry
          ? { ...prevEntry, stale: true, error: String(e.message || e), skipped: false }
          : { text: "", at: null, ok: false, error: String(e.message || e), skipped: false };
        failed++;
        detail.push({ bank_id: id, action: "failed", error: String(e.message || e) });
      }
    }
    // 已经消失的库，清掉它的旧摘要
    for (const k of Object.keys(banks)) {
      if (!(idx.banks || []).some((b) => b.bank_id === k)) delete banks[k];
    }
  } finally {
    digestRunning = false;
  }

  const data = {
    at: new Date().toISOString(),
    startedAt: started,
    reason,
    offpeak: isOffPeak(),
    priceWindow: { peak: "北京时间 9:00-12:00 与 14:00-18:00", note: "周末与法定节假日全天谷价" },
    summary: {
      rebuilt, skipped, failed, total: (idx.banks || []).length,
      forceAll: !!forceAll, only: only || null,
      mode: cfg.digestMode, tokens: runTokens,
    },
    detail,
    banks,
  };
  writeJson(DIGEST_FILE, data);
  return { ok: true, ...data };
}

// ---------------------------------------------------------------- 请求入口（不阻塞）

/** 请求重建摘要：立即返回，后台执行（多库 × 每次 reflect 可达数十秒，不能阻塞 HTTP） */
export function requestDigest({ force = false, forceAll = false, only = null, reason = "manual" } = {}) {
  if (digestRunning) return { ok: false, running: true, message: "摘要构建正在进行中", ...status() };
  if (!force && !isOffPeak()) {
    pendingRequest = { reason, at: new Date().toISOString(), forceAll, only };
    return {
      ok: false, queued: true, offpeak: false, nextOffPeakAt: nextOffPeakAt(),
      message: "当前是 DeepSeek 高峰时段，已排队；将在谷价时段自动执行", ...status(),
    };
  }
  buildDigest({ force: true, forceAll, only, reason }).catch((e) =>
    console.error("[memory] 摘要构建失败：" + (e && e.message ? e.message : e)));
  const what = forceAll ? "全部库" : (only && only.length ? "指定库" : "有变化的库");
  return { ok: true, started: true, message: "已在后台开始重建（" + what + "），本页会自动刷新", ...status() };
}

// ---------------------------------------------------------------- 语义检索代理

export async function recall(bank, query, budget = "low") {
  if (!bank || !query) throw new Error("bank 与 query 必填");
  const r = await hj(bankPath(bank) + "/memories/recall", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, budget }),
  });
  return {
    results: (r.results || []).map((x) => ({
      id: x.id, text: x.text, type: x.type, score: x.score, entities: x.entities || [],
    })),
    count: (r.results || []).length,
  };
}

// ---------------------------------------------------------------- 调度

let lastDigestDay = null;
let timer = null;

/** 下一个「北京时间 H:M」的时刻（用于界面提示） */
export function nextDailyAt(hour, minute, now = new Date()) {
  for (let i = 1; i < 60 * 24 * 8; i++) {
    const t = new Date(now.getTime() + i * 60_000);
    const bj = bjNow(t);
    if (bj.getHours() === hour && bj.getMinutes() === minute) return t.toISOString();
  }
  return null;
}

export function status() {
  const d = readDigest();
  const cfg = readConfig();
  return {
    offpeak: isOffPeak(),
    bjTime: bjNow().toLocaleString("zh-CN", { hour12: false }),
    nextOffPeakAt: isOffPeak() ? null : nextOffPeakAt(),
    digestAt: d.at || null,
    digestRunning,
    pendingRequest,
    lastDigestDay,
    autoDigest: cfg.autoDigest,
    digestHour: cfg.digestHour,
    digestMinute: cfg.digestMinute,
    nextDailyAt: cfg.autoDigest ? nextDailyAt(cfg.digestHour, cfg.digestMinute) : null,
  };
}

/**
 * 每分钟检查一次：到点就跑摘要构建。
 * 时间与开关都从配置读（digestHour / digestMinute / autoDigest），改配置立即生效。
 * 定时点若正好落在高峰时段，转成排队，等谷价一开始立刻执行。
 */
export function startScheduler({ hour, minute } = {}) {
  if (timer) return;
  const tick = async () => {
    try {
      const cfg = readConfig();
      const H = Number.isFinite(hour) ? hour : cfg.digestHour;
      const M = Number.isFinite(minute) ? minute : cfg.digestMinute;
      const bj = bjNow();
      const day = bj.toISOString().slice(0, 10);
      const atTime = bj.getHours() === H && bj.getMinutes() === M;
      let needDaily = atTime && lastDigestDay !== day;

      if (needDaily && !cfg.autoDigest) {          // 自动更新已关闭 → 只记账，不构建
        lastDigestDay = day;
        needDaily = false;
        console.log("[memory] 自动摘要已关闭（autoDigest=false），跳过 " + H + ":" + String(M).padStart(2, "0") + " 的定时构建");
      }

      if (!isOffPeak()) {
        if (needDaily) {                            // 定时点撞上高峰 → 排队等谷价
          pendingRequest = { reason: "daily-deferred", at: new Date().toISOString() };
          lastDigestDay = day;
          console.log("[memory] 定时点落在 DeepSeek 高峰时段，已排队，将在谷价开始后执行");
        }
        return;
      }

      if (needDaily || pendingRequest) {
        lastDigestDay = day;
        console.log("[memory] 开始构建摘要（谷价时段 · " + (pendingRequest ? "排队请求" : "每日定时") + "）");
        await buildDigest({ force: false, reason: needDaily ? "daily" : "queued" });
      }
    } catch (e) {
      console.error("[memory] 调度出错：" + (e && e.message ? e.message : e));
    }
  };
  timer = setInterval(tick, 60_000);
  if (timer.unref) timer.unref();
  const cfg = readConfig();
  console.log("[memory] 摘要调度已启动：每天北京时间 " + cfg.digestHour + ":" + String(cfg.digestMinute).padStart(2, "0") +
    "（谷价时段执行；autoDigest=" + cfg.autoDigest + "）");
  return status();
}

// ---- 服务健康（给 DSH 侧边栏的状态灯用；零 LLM 成本）----
/**
 * 本机 Hindsight 服务是否活着。超时 2 秒，任何异常都视为未启动，
 * 让调用方（面板 / 侧边栏状态灯）能稳定显示「红/绿」而不是抛错。
 */
export async function health() {
  const checkedAt = new Date().toISOString();
  try {
    const r = await fetch(API + "/health", { signal: AbortSignal.timeout(2000) });
    const j = await r.json();
    return {
      up: r.ok && j.status === "healthy",
      status: j.status ?? null,
      database: j.database ?? null,
      api: API,
      checkedAt,
    };
  } catch (e) {
    return {
      up: false,
      status: null,
      database: null,
      api: API,
      error: String((e && e.message) || e),
      checkedAt,
    };
  }
}
