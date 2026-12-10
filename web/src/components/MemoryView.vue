<script setup>
import { ref, computed, onMounted, onUnmounted } from "vue";
import { api, qs } from "../api.js";

const idx = ref(null);
const digest = ref(null);
const fp = ref(null);
const cfg = ref(null);
const bank = ref("");
const bankData = ref(null);
const tab = ref("facts");
const typeFilter = ref("");
const q = ref("");
const recallQ = ref("");
const recallRes = ref(null);
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const toast = ref("");

const TYPE_LABEL = { world: "事实", observation: "观察", experience: "经验" };
const TYPE_CLASS = { world: "t-world", observation: "t-obs", experience: "t-exp" };

const banks = computed(() => idx.value?.banks || []);
const current = computed(() => banks.value.find(b => b.bank_id === bank.value) || null);
const digestOf = (id) => digest.value?.banks?.[id] || null;

const facts = computed(() => {
  const list = bankData.value?.memories || [];
  return list.filter(m =>
    (!typeFilter.value || m.fact_type === typeFilter.value) &&
    (!q.value || (m.text || "").toLowerCase().includes(q.value.toLowerCase()) ||
      (m.context || "").toLowerCase().includes(q.value.toLowerCase()))
  );
});

const typeCounts = computed(() => bankData.value?.byType || {});

const graph = computed(() => {
  const g = bankData.value?.graph || { nodes: [], edges: [] };
  return g;
});

// ---- 简易放射布局：提及最多的实体居中，其余按圈层铺开 ----
const layout = computed(() => {
  const nodes = [...(graph.value.nodes || [])].sort((a, b) => b.count - a.count).slice(0, 80);
  const W = 900, H = 560, cx = W / 2, cy = H / 2;
  const pos = new Map();
  const rings = [0, 12, 26, 44];           // 每圈节点数
  let i = 0;
  const maxCount = Math.max(1, ...nodes.map(n => n.count));
  const out = [];
  for (let r = 0; r < rings.length && i < nodes.length; r++) {
    const n = rings[r];
    for (let k = 0; k < n && i < nodes.length; k++, i++) {
      const node = nodes[i];
      const radius = r === 0 ? 0 : 90 + (r - 1) * 105;
      const ang = (k / n) * Math.PI * 2 + r * 0.4;
      const size = 6 + 20 * Math.sqrt(node.count / maxCount);
      const p = { ...node, x: cx + Math.cos(ang) * radius, y: cy + Math.sin(ang) * radius, size };
      pos.set(node.id, p);
      out.push(p);
    }
  }
  const edges = (graph.value.edges || [])
    .filter(e => pos.has(e.source) && pos.has(e.target))
    .map(e => ({ ...e, a: pos.get(e.source), b: pos.get(e.target) }));
  return { W, H, nodes: out, edges };
});

async function loadIndex(force) {
  try {
    idx.value = await api("/api/memory/index" + (force ? "?force=1" : ""));
    if (!bank.value && idx.value.banks?.length) bank.value = idx.value.banks[0].bank_id;
  } catch (e) { error.value = e.message; }
}

async function loadBank(force) {
  if (!bank.value) return;
  loading.value = true;
  try {
    bankData.value = await api("/api/memory/bank?" + qs({ bank: bank.value, force: force ? 1 : undefined }));
  } catch (e) { error.value = e.message; bankData.value = null; }
  finally { loading.value = false; }
}

async function loadDigest() {
  try { digest.value = await api("/api/memory/digest"); } catch {}
}

async function loadConfig() {
  try { cfg.value = await api("/api/memory/config"); } catch {}
}

const MODE_HINT = {
  reflect: "reflect：交给 Hindsight 自主检索＋循环综合，质量最好；但成本随库规模上升（单库可能是多次 LLM 调用）。",
  direct: "direct：自己取该库最近的观察/事实，只调一次 DeepSeek；库再大成本也基本固定，最省钱，但少了自主检索、质量略降。",
};

async function setMode(mode) {
  try {
    cfg.value = await api("/api/memory/config", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ digestMode: mode }),
    });
    toast.value = "已切换到 " + mode + " 模式（下次构建生效）";
    setTimeout(() => (toast.value = ""), 4000);
  } catch (e) { toast.value = "切换失败：" + e.message; }
}

const timeStr = computed(() => {
  const h = cfg.value?.digestHour ?? 12, m = cfg.value?.digestMinute ?? 0;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
});

/** 谷价时段自动更新摘要的总开关 */
async function setAuto(v) {
  try {
    cfg.value = await api("/api/memory/config", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoDigest: !!v }),
    });
    toast.value = v ? "已开启：谷价时段会自动更新摘要" : "已关闭：摘要只在你手动点击时构建";
    await loadDigest();
    setTimeout(() => (toast.value = ""), 4000);
  } catch (e) { toast.value = "切换失败：" + e.message; }
}

/** 改自动构建的时间（北京时间） */
async function setTime(hhmm) {
  const [h, m] = String(hhmm || "").split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return;
  try {
    cfg.value = await api("/api/memory/config", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ digestHour: h, digestMinute: m }),
    });
    toast.value = "自动构建时间已改为 " + hhmm + "（北京时间）";
    await loadDigest();
    setTimeout(() => (toast.value = ""), 4000);
  } catch (e) { toast.value = "设置失败：" + e.message; }
}

async function rebuildDigest(force, only) {
  busy.value = true;
  try {
    const r = await api("/api/memory/digest", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: !!force, banks: only && only.length ? only : undefined }),
    });
    toast.value = r.queued
      ? ("已排队：" + r.message + (r.nextOffPeakAt ? "（谷价开始于 " + new Date(r.nextOffPeakAt).toLocaleString("zh-CN") + "）" : ""))
      : (r.started ? (r.message || "已在后台开始重建") : (r.message || "未执行"));
    await loadDigest();
  } catch (e) { toast.value = "失败：" + e.message; }
  finally { busy.value = false; setTimeout(() => (toast.value = ""), 6000); }
}

async function doRecall() {
  if (!recallQ.value.trim() || !bank.value) return;
  busy.value = true;
  recallRes.value = null;
  try {
    recallRes.value = await api("/api/memory/recall?" + qs({ bank: bank.value, q: recallQ.value }));
  } catch (e) { toast.value = "检索失败：" + e.message; }
  finally { busy.value = false; }
}

async function refreshAll(force) {
  await loadIndex(force);
  await loadBank(force);
  await loadDigest();
  await loadConfig();
}

// ---- 自动同步：复用「指纹」思想，每 20 秒看记忆库有没有变化 ----
let timer = null;
async function poll() {
  try {
    const r = await api("/api/memory/fingerprint");
    fp.value = r;
    if (idx.value && r.fingerprint !== idx.value.fingerprint) {   // 记忆库有更新 → 自动刷新
      await loadIndex(false);
      await loadBank(false);
    }
  } catch {}
}
onMounted(async () => { await refreshAll(false); timer = setInterval(poll, 20000); });
onUnmounted(() => { if (timer) clearInterval(timer); });

function fmtTime(s) { return s ? new Date(s).toLocaleString("zh-CN", { hour12: false }) : "-"; }
</script>

<template>
  <div class="memory">
    <div class="mem-bar">
      <select v-model="bank" @change="loadBank(false)">
        <option v-for="b in banks" :key="b.bank_id" :value="b.bank_id">
          {{ b.bank_id }}（{{ b.stats?.total_nodes ?? b.fact_count ?? 0 }} 节点）
        </option>
      </select>
      <button @click="refreshAll(true)" :disabled="loading || busy">🔄 刷新数据</button>
      <button class="primary" @click="rebuildDigest(false)" :disabled="busy" title="只重建自上次摘要后有新写入的库；高峰时段会自动排队到谷价">🧠 重建 AI 摘要（仅变化库）</button>
      <button v-if="fp && !fp.offpeak" @click="rebuildDigest(true)" :disabled="busy" title="当前是 DeepSeek 高峰时段，强制重建会按高峰价计费">
        ⚡ 强制立即构建（高峰价）
      </button>
      <span class="pill" :class="fp?.offpeak ? 'ok' : 'warn'">
        {{ fp?.offpeak ? '谷价时段' : '高峰时段' }} · 北京 {{ fp?.bjTime || '-' }}
      </span>
      <span class="muted" v-if="fp && !fp.offpeak && fp.nextOffPeakAt && fp.autoDigest !== false">
        摘要将在谷价开始（{{ fmtTime(fp.nextOffPeakAt) }}）后自动构建
      </span>
      <span class="muted" v-if="fp && fp.autoDigest === false">自动更新已关闭（仅手动构建）</span>
      <span class="muted" v-if="digest?.at">摘要更新于 {{ fmtTime(digest.at) }}</span>
    </div>

    <div class="mem-cards" v-if="idx">
      <div class="card"><b>{{ idx.totals.banks }}</b><span>记忆库</span></div>
      <div class="card"><b>{{ idx.totals.nodes }}</b><span>事实节点</span></div>
      <div class="card"><b>{{ idx.totals.observations }}</b><span>观察</span></div>
      <div class="card"><b>{{ idx.totals.documents }}</b><span>文档</span></div>
      <div class="card"><b>{{ idx.totals.links }}</b><span>关联</span></div>
      <div class="card" v-if="current?.stats">
        <b>{{ current.stats.total_nodes }}</b><span>当前库节点</span>
      </div>
    </div>

    <div v-if="error" class="err-banner">{{ error }}</div>
    <div v-if="toast" class="toast">{{ toast }}</div>

    <div class="tabs">
      <button :class="{ on: tab === 'facts' }" @click="tab = 'facts'">📌 事实 / 观察</button>
      <button :class="{ on: tab === 'entities' }" @click="tab = 'entities'">🏷 实体</button>
      <button :class="{ on: tab === 'graph' }" @click="tab = 'graph'">🕸 实体关系图</button>
      <button :class="{ on: tab === 'digest' }" @click="tab = 'digest'">🧠 AI 摘要</button>
      <button :class="{ on: tab === 'recall' }" @click="tab = 'recall'">🔍 语义检索</button>
    </div>

    <!-- 事实 / 观察 -->
    <div v-if="tab === 'facts'" class="pane">
      <div class="filters">
        <button :class="{ on: !typeFilter }" @click="typeFilter = ''">全部 {{ bankData?.memories?.length ?? 0 }}</button>
        <button v-for="(c, t) in typeCounts" :key="t" :class="{ on: typeFilter === t }" @click="typeFilter = t">
          {{ TYPE_LABEL[t] || t }} {{ c }}
        </button>
        <input class="search" v-model="q" placeholder="在事实文本里搜索…" />
      </div>
      <div v-if="loading" class="loading">加载中…</div>
      <div v-else class="facts">
        <div v-for="m in facts" :key="m.id" class="fact">
          <span class="badge" :class="TYPE_CLASS[m.fact_type]">{{ TYPE_LABEL[m.fact_type] || m.fact_type }}</span>
          <div class="txt">{{ m.text }}</div>
          <div class="meta">
            <span v-if="m.date">{{ fmtTime(m.date) }}</span>
            <span v-if="m.entities?.length" class="ents">{{ m.entities.slice(0, 6).join(" · ") }}</span>
            <span v-if="m.tags?.length" class="tags">{{ m.tags.join(" ") }}</span>
          </div>
        </div>
        <div v-if="!facts.length" class="muted" style="padding:14px">没有匹配的记忆</div>
      </div>
    </div>

    <!-- 实体 -->
    <div v-else-if="tab === 'entities'" class="pane">
      <table class="tbl">
        <thead><tr><th>实体</th><th>提及次数</th><th>最近出现</th></tr></thead>
        <tbody>
          <tr v-for="e in bankData?.entities || []" :key="e.id">
            <td>{{ e.name }}</td><td>{{ e.mention_count }}</td><td class="muted">{{ fmtTime(e.last_seen) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="!(bankData?.entities || []).length" class="muted" style="padding:14px">没有实体</div>
    </div>

    <!-- 实体关系图 -->
    <div v-else-if="tab === 'graph'" class="pane">
      <div class="muted" style="margin-bottom:6px">
        共 {{ graph.total_entities ?? layout.nodes.length }} 个实体 / {{ graph.total_edges ?? layout.edges.length }} 条关联；
        下图为提及最多的 {{ layout.nodes.length }} 个实体（越靠中心、圆越大＝提及越多）
      </div>
      <svg :viewBox="`0 0 ${layout.W} ${layout.H}`" class="graph">
        <line v-for="e in layout.edges" :key="e.id"
              :x1="e.a.x" :y1="e.a.y" :x2="e.b.x" :y2="e.b.y"
              :stroke-width="Math.max(0.4, Math.min(3, e.weight / 6))" stroke="rgba(70,110,180,0.35)" />
        <g v-for="n in layout.nodes" :key="n.id">
          <circle :cx="n.x" :cy="n.y" :r="n.size" :fill="n.color || '#42a5f5'" fill-opacity="0.85" />
          <text :x="n.x" :y="n.y + n.size + 11" text-anchor="middle" class="gl">{{ n.label }}</text>
          <title>{{ n.label }} · 提及 {{ n.count }}</title>
        </g>
      </svg>
    </div>

    <!-- AI 摘要 -->
    <div v-else-if="tab === 'digest'" class="pane">
      <div class="muted" style="margin-bottom:8px">
        摘要由 DeepSeek 生成，只在谷价时段自动构建；<b>默认只重建"自上次摘要后有新写入"的库</b>，没变化的沿用旧摘要（省钱）。
        数据是实时的，摘要有自己的更新时间。
      </div>
      <div class="dsum" v-if="digest?.summary">
        上次构建（{{ fmtTime(digest.at) }}）：重建 <b>{{ digest.summary.rebuilt }}</b> 个 ·
        沿用 <b>{{ digest.summary.skipped }}</b> 个
        <span v-if="digest.summary.failed"> · 失败 {{ digest.summary.failed }} 个</span>
        <span class="muted">（共 {{ digest.summary.total }} 个库）</span>
        <span class="pill" v-if="digest.summary.mode">模式 {{ digest.summary.mode }}</span>
        <span class="muted" v-if="digest.summary.tokens">· 本次消耗 {{ digest.summary.tokens }} tokens</span>
      </div>

      <div class="modebox">
        <b>摘要模式</b>
        <label><input type="radio" value="reflect" :checked="cfg?.digestMode === 'reflect'" @change="setMode('reflect')" /> reflect（质量优先）</label>
        <label><input type="radio" value="direct" :checked="cfg?.digestMode === 'direct'" @change="setMode('direct')" /> direct（省钱优先）</label>
        <span class="muted">{{ MODE_HINT[cfg?.digestMode] || '' }}</span>
        <span class="muted" v-if="cfg?.llm">· 模型 {{ cfg.llm.model }} · key {{ cfg.llm.keyConfigured ? '已配置' : '❌未找到' }}</span>
        <span class="sep2"></span>
        <label class="sw"><input type="checkbox" :checked="cfg?.autoDigest !== false" @change="setAuto($event.target.checked)" /> 谷价时段自动更新</label>
        <input class="time" type="time" :value="timeStr" :disabled="cfg?.autoDigest === false" @change="setTime($event.target.value)" title="每天几点尝试自动构建（北京时间）" />
        <span class="muted" v-if="cfg?.autoDigest === false">已关闭 · 只能手动构建</span>
        <span class="muted" v-else-if="digest?.nextDailyAt">下次自动：{{ fmtTime(digest.nextDailyAt) }}</span>
      </div>
      <div v-for="b in banks" :key="b.bank_id" class="digest">
        <div class="dhead">
          <b>{{ b.bank_id }}</b>
          <span v-if="digestOf(b.bank_id)?.at" class="muted">{{ digestOf(b.bank_id).skipped ? '未变化，沿用 ' : '已重建 ' }}{{ fmtTime(digestOf(b.bank_id).at) }}</span>
          <span v-else class="muted">尚未生成</span>
          <span v-if="digestOf(b.bank_id)?.stale" class="pill warn">本次失败，显示旧摘要</span>
          <span v-else-if="digestOf(b.bank_id)?.skipped" class="pill ok">未变化</span>
          <span class="pill" v-if="digestOf(b.bank_id)?.mode && !digestOf(b.bank_id).skipped">{{ digestOf(b.bank_id).mode }}<template v-if="digestOf(b.bank_id).tokens"> · {{ digestOf(b.bank_id).tokens }}tk</template></span>
          <button class="mini" @click="rebuildDigest(true, [b.bank_id])" :disabled="busy" title="只重新生成这个库的摘要（会消耗 token）">↻ 重新生成</button>
        </div>
        <div class="dtext">{{ digestOf(b.bank_id)?.text || '（暂无摘要，可点上方「重建 AI 摘要」）' }}</div>
      </div>
    </div>

    <!-- 语义检索 -->
    <div v-else class="pane">
      <div class="filters">
        <input class="search" v-model="recallQ" placeholder="用自然语言检索当前记忆库，如：本地记忆库是怎么配置的？" @keyup.enter="doRecall" />
        <button class="primary" @click="doRecall" :disabled="busy">检索</button>
      </div>
      <div v-if="busy" class="loading">检索中…</div>
      <div v-else-if="recallRes">
        <div class="muted" style="margin:6px 0">命中 {{ recallRes.count }} 条</div>
        <div v-for="r in recallRes.results" :key="r.id" class="fact">
          <span class="badge t-world">{{ TYPE_LABEL[r.type] || r.type }}</span>
          <div class="txt">{{ r.text }}</div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 配色一律跟随面板主题变量（style.css 的 :root），避免"深底 + 继承来的深字"看不清 */
.memory { padding: 12px 16px 32px; overflow: auto; height: 100%; color: var(--text, #1f2733); }
.mem-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
.mem-bar select { max-width: 420px; padding: 7px 10px; border: 1px solid var(--border, #e3e8f0); border-radius: 8px; background: var(--panel, #fff); color: var(--text, #1f2733); font-size: 13px; }
.pill { padding: 2px 8px; border-radius: 10px; font-size: 12px; background: var(--accent-soft, #e8f0fe); color: var(--accent, #2563eb); }
.pill.ok { background: #e7f7ec; color: #16794a; }
.pill.warn { background: #fff4e5; color: #b45309; }
.muted { color: var(--muted, #6b7684); font-size: 12px; }
.mem-cards { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.card { background: var(--panel, #fff); border: 1px solid var(--border, #e3e8f0); border-radius: 10px; padding: 8px 14px; min-width: 92px; text-align: center; }
.card b { display: block; font-size: 20px; color: var(--accent, #2563eb); }
.card span { font-size: 12px; color: var(--muted, #6b7684); }
.tabs { display: flex; gap: 6px; margin: 6px 0 10px; flex-wrap: wrap; }
.tabs button.on { background: var(--accent, #2563eb); color: #fff; border-color: var(--accent, #2563eb); }
.filters { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
.filters button.on { background: var(--accent, #2563eb); color: #fff; border-color: var(--accent, #2563eb); }
.filters .search { min-width: 260px; padding: 7px 10px; border: 1px solid var(--border, #e3e8f0); border-radius: 8px; background: var(--panel, #fff); color: var(--text, #1f2733); font-size: 13px; }
.facts { display: flex; flex-direction: column; gap: 8px; }
.fact { background: var(--panel, #fff); border: 1px solid var(--border, #e3e8f0); border-radius: 8px; padding: 8px 10px; }
.fact .txt { margin: 4px 0; line-height: 1.55; white-space: pre-wrap; word-break: break-word; color: var(--text, #1f2733); }
.fact .meta { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: var(--muted, #6b7684); }
.badge { font-size: 11px; padding: 1px 7px; border-radius: 8px; background: #eef2f8; color: #46586f; }
.t-world { background: #e8f0fe; color: #1d4ed8; }
.t-obs { background: #e7f7ec; color: #16794a; }
.t-exp { background: #fff4e5; color: #b45309; }
.tbl { width: 100%; border-collapse: collapse; background: var(--panel, #fff); border-radius: 8px; overflow: hidden; }
.tbl th, .tbl td { text-align: left; padding: 7px 9px; border-bottom: 1px solid var(--border, #e3e8f0); font-size: 13px; color: var(--text, #1f2733); }
.tbl th { background: #f8fafd; color: var(--muted, #6b7684); font-size: 12px; }
.graph { width: 100%; height: 560px; background: #fbfcfe; border: 1px solid var(--border, #e3e8f0); border-radius: 10px; }
.gl { fill: #33415a; font-size: 11px; }
.digest { background: var(--panel, #fff); border: 1px solid var(--border, #e3e8f0); border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
.dhead { display: flex; gap: 10px; align-items: center; margin-bottom: 6px; }
.dtext { white-space: pre-wrap; line-height: 1.65; color: var(--text, #1f2733); }
.toast { background: #e7f7ec; color: #14532d; border: 1px solid #bfe6cd; padding: 6px 10px; border-radius: 6px; margin: 6px 0; }
.pane { padding-bottom: 20px; }
.dsum { background: #f8fafd; border: 1px solid var(--border, #e3e8f0); border-radius: 8px; padding: 8px 12px; margin-bottom: 10px; font-size: 13px; color: var(--text, #1f2733); }
.modebox { background: #f8fafd; border: 1px solid var(--border, #e3e8f0); border-radius: 8px; padding: 8px 12px; margin-bottom: 10px; display: flex; gap: 14px; align-items: center; flex-wrap: wrap; font-size: 13px; color: var(--text, #1f2733); }
.modebox label { display: inline-flex; gap: 4px; align-items: center; cursor: pointer; }
.modebox .sep2 { width: 1px; height: 18px; background: var(--border, #e3e8f0); }
.modebox .sw { font-weight: 600; }
.modebox .time { background: var(--panel, #fff); color: var(--text, #1f2733); border: 1px solid var(--border, #e3e8f0); border-radius: 6px; padding: 2px 6px; }
button.mini { padding: 1px 8px; font-size: 12px; border-radius: 6px; }
</style>
