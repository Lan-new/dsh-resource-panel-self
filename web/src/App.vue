<script setup>
import { ref, reactive, computed, watch, onMounted } from "vue";
import { api, apiBlob, qs, downloadUrl, fmtSize } from "./api.js";
import { themePref, setThemePref } from "./theme.js";
import DirTree from "./components/DirTree.vue";
import FileList from "./components/FileList.vue";
import PreviewModal from "./components/PreviewModal.vue";
import StatsModal from "./components/StatsModal.vue";
import KnowledgeGraph from "./components/KnowledgeGraph.vue";
import MemoryView from "./components/MemoryView.vue";
import SkillView from "./components/SkillView.vue";

// ---- state ----
const dir = ref("");
const q = ref("");
const category = ref("");
const ext = ref("");
const tag = ref("");
const sort = ref("mtime");
const order = ref("desc");
const page = ref(1);
const pageSize = ref(24);
const view = ref("grid");
const HASH_MODES = { "#graph": "graph", "#memory": "memory", "#skills": "skills" };
const pageMode = ref(HASH_MODES[location.hash] || "browse"); // browse | graph | memory | skills
// 顶栏切页时同步 URL hash，刷新/分享后停留在同一页
watch(pageMode, (mode) => {
  const hash = mode === "browse" ? "" : "#" + mode;
  if (location.hash !== hash) history.replaceState(null, "", location.pathname + location.search + hash);
});

const files = ref([]);
const total = ref(0);
const loading = ref(false);
const error = ref("");

const selected = reactive(new Set());      // file ids
const selectedPaths = reactive(new Map()); // id -> rel_path

const categories = ref([]);
const exts = ref([]);
const tags = ref([]);

const treeKey = ref(0);

const previewFile = ref(null);
const showStats = ref(false);
const tagFile = ref(null);
const moveFile = ref(null);
const newCatOpen = ref(false);

const tagText = ref("");
const moveTarget = ref("");
const moveOptions = ref([]);
const newCatName = ref("");
const busy = ref(false);

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)));
const selCount = computed(() => selected.size);
const breadcrumbs = computed(() => {
  const parts = dir.value ? dir.value.split("/") : [];
  const items = [{ label: "全部资源", path: "" }];
  let acc = "";
  for (const p of parts) {
    acc = acc ? acc + "/" + p : p;
    items.push({ label: p, path: acc });
  }
  return items;
});

// ---- data loading ----
async function loadFiles() {
  loading.value = true;
  error.value = "";
  try {
    const params = { dir: dir.value, q: q.value || undefined, category: category.value || undefined,
      ext: ext.value || undefined, tag: tag.value || undefined,
      sort: sort.value, order: order.value, page: page.value, pageSize: pageSize.value };
    const r = await api("/api/files?" + qs(params));
    files.value = r.files;
    total.value = r.total;
  } catch (e) {
    error.value = e.message;
    files.value = [];
    total.value = 0;
  } finally {
    loading.value = false;
  }
}

async function loadMeta() {
  try {
    const [s, tg] = await Promise.all([api("/api/stats"), api("/api/tags")]);
    categories.value = (s.by_category || []).map(c => c.category);
    exts.value = (s.by_ext || []).map(c => c.ext);
    tags.value = (tg || []).map(t => t.name);
  } catch {}
}

let qTimer = null;
watch([dir, category, ext, tag, sort, order, page, pageSize], loadFiles);
watch(q, () => { clearTimeout(qTimer); qTimer = setTimeout(loadFiles, 350); });
onMounted(() => { loadFiles(); loadMeta(); });

// ---- navigation ----
function goDir(d) { dir.value = d; page.value = 1; selected.clear(); selectedPaths.clear(); }
function goBreadcrumb(path) { goDir(path); }
function changePage(p) { page.value = Math.min(totalPages.value, Math.max(1, p)); }
function toggleSort(col) {
  if (sort.value === col) order.value = order.value === "desc" ? "asc" : "desc";
  else { sort.value = col; order.value = col === "name" ? "asc" : "desc"; }
  page.value = 1;
}

// ---- selection ----
function toggleSel(f) {
  if (selected.has(f.id)) { selected.delete(f.id); selectedPaths.delete(f.id); }
  else { selected.add(f.id); selectedPaths.set(f.id, f.rel_path); }
}
function clearSel() { selected.clear(); selectedPaths.clear(); }

// ---- actions ----
function onPreview(f) { previewFile.value = f; }
function onDownload(f) { window.location.href = downloadUrl(f.rel_path); }
function onTags(f) { tagFile.value = f; tagText.value = (f.tags || []).join(", "); }
function onMove(f) {
  moveFile.value = f;
  const top = f.rel_path.split("/")[0];
  moveOptions.value = [{ rel_path: top, name: top }];
  moveTarget.value = f.dir;
  api("/api/tree?" + qs({ dir: top })).then(list => {
    moveOptions.value = [{ rel_path: top, name: top }, ...list];
  }).catch(() => {});
}

async function saveTags() {
  const names = tagText.value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
  await api("/api/files/" + tagFile.value.id + "/tags", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tags: names }),
  });
  tagFile.value = null;
  loadFiles(); loadMeta();
}

async function doMove() {
  busy.value = true;
  try {
    await api("/api/move", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: moveFile.value.rel_path, to: moveTarget.value + "/" + moveFile.value.name }),
    });
    moveFile.value = null;
    clearSel();
    loadFiles(); treeKey.value++;
  } finally { busy.value = false; }
}

async function newCategory() {
  const name = newCatName.value.trim();
  if (!name) return;
  busy.value = true;
  try {
    await api("/api/category", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    newCatName.value = ""; newCatOpen.value = false;
    treeKey.value++;
  } finally { busy.value = false; }
}

async function rescan() {
  busy.value = true;
  try {
    await api("/api/rescan", { method: "POST" });
    loadFiles(); loadMeta(); treeKey.value++;
  } finally { busy.value = false; }
}

async function zipDownload() {
  const paths = [...selectedPaths.values()];
  if (!paths.length) return;
  busy.value = true;
  try {
    const blob = await apiBlob("/api/download/zip", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths }),
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "library_" + Date.now() + ".zip";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } finally { busy.value = false; }
}
</script>

<template>
  <div class="topbar">
    <h1>📚 资源库</h1>
    <input v-if="pageMode !== 'skills'" type="text" class="search" v-model="q" placeholder="搜索文件名…" />
    <select v-if="pageMode !== 'skills'" v-model="ext"><option value="">全部类型</option><option v-for="e in exts" :key="e" :value="e">{{ e }}</option></select>
    <select v-if="pageMode !== 'skills'" v-model="category"><option value="">全部分类</option><option v-for="c in categories" :key="c" :value="c">{{ c }}</option></select>
    <select v-if="pageMode !== 'skills'" v-model="tag"><option value="">全部标签</option><option v-for="t in tags" :key="t" :value="t">{{ t }}</option></select>
    <template v-if="pageMode === 'browse'">
      <button @click="pageMode = 'graph'">🌐 知识图谱</button>
      <button @click="pageMode = 'memory'">🧠 记忆库</button>
      <button @click="pageMode = 'skills'">🧩 技能管理</button>
    </template>
    <button v-else @click="pageMode = 'browse'">🗂 返回资源库</button>
    <button v-if="pageMode !== 'skills'" @click="showStats = true">📊 统计</button>
    <button v-if="pageMode !== 'skills'" @click="newCatOpen = true">➕ 新建分类</button>
    <button v-if="pageMode !== 'skills'" @click="rescan" :disabled="busy">🔄 重建索引</button>
    <div class="theme-switch" role="group" aria-label="主题">
      <button :class="{ active: themePref === 'light' }" title="浅色" @click="setThemePref('light')">☀️</button>
      <button :class="{ active: themePref === 'dark' }" title="深色" @click="setThemePref('dark')">🌙</button>
      <button :class="{ active: themePref === 'system' }" title="跟随系统" @click="setThemePref('system')">🖥️</button>
    </div>
  </div>

  <div class="layout" v-if="pageMode === 'graph'">
    <KnowledgeGraph />
  </div>

  <div class="layout" v-else-if="pageMode === 'memory'" style="display:block">
    <MemoryView />
  </div>

  <div class="layout" v-else-if="pageMode === 'skills'">
    <SkillView />
  </div>

  <div class="layout" v-else>
    <aside class="sidebar">
      <h2>目录结构（文件夹=分类）</h2>
      <DirTree :key="treeKey" :active-dir="dir" @select="goDir" />
    </aside>

    <main class="main">
      <div class="breadcrumb">
        <template v-for="(b, i) in breadcrumbs" :key="b.path">
          <a v-if="i < breadcrumbs.length - 1" @click="goBreadcrumb(b.path)">{{ b.label }}</a>
          <span v-else class="current">{{ b.label }}</span>
          <span v-if="i < breadcrumbs.length - 1" class="sep">/</span>
        </template>
      </div>

      <div v-if="error" class="err-banner">{{ error }}</div>

      <div class="toolbar">
        <button @click="view = view === 'grid' ? 'table' : 'grid'">{{ view === 'grid' ? '☰ 列表视图' : '▦ 卡片视图' }}</button>
        <select v-model="sort" @change="page = 1">
          <option value="mtime">按修改时间</option>
          <option value="name">按名称</option>
          <option value="size">按大小</option>
        </select>
        <select v-model="order" @change="page = 1"><option value="desc">降序</option><option value="asc">升序</option></select>
        <select v-model="pageSize" @change="page = 1">
          <option :value="24">24 / 页</option><option :value="60">60 / 页</option><option :value="120">120 / 页</option>
        </select>
        <span class="sel">共 {{ total }} 个文件 · 已选 {{ selCount }}</span>
        <button class="primary" @click="zipDownload" :disabled="!selCount || busy">📦 打包下载所选</button>
        <button v-if="selCount" @click="clearSel">取消选择</button>
      </div>

      <div v-if="loading" class="loading">加载中…</div>
      <FileList v-else :files="files" :view="view" :selected="[...selected]"
        @toggle="toggleSel" @preview="onPreview" @download="onDownload" @tags="onTags" @move="onMove" />

      <div class="pager" v-if="total > 0">
        <button :disabled="page <= 1" @click="changePage(page - 1)">‹</button>
        <span class="info">{{ page }} / {{ totalPages }}</span>
        <button :disabled="page >= totalPages" @click="changePage(page + 1)">›</button>
      </div>
    </main>
  </div>

  <PreviewModal :file="previewFile" @close="previewFile = null" />
  <StatsModal :open="showStats" @close="showStats = false" />

  <!-- tag dialog -->
  <div v-if="tagFile" class="modal-mask" @click.self="tagFile = null">
    <div class="modal small">
      <div class="m-head"><h3>编辑标签</h3><button @click="tagFile = null">✕</button></div>
      <div class="m-body">
        <p style="margin:0 0 8px;color:var(--muted)">{{ tagFile.name }}</p>
        <input type="text" v-model="tagText" placeholder="逗号分隔，如：党政, 红色, 简约" style="width:100%" />
      </div>
      <div class="m-foot"><button @click="tagFile = null">取消</button><button class="primary" @click="saveTags">保存</button></div>
    </div>
  </div>

  <!-- move dialog -->
  <div v-if="moveFile" class="modal-mask" @click.self="moveFile = null">
    <div class="modal small">
      <div class="m-head"><h3>移动文件</h3><button @click="moveFile = null">✕</button></div>
      <div class="m-body">
        <p style="margin:0 0 8px;color:var(--muted)">{{ moveFile.name }}</p>
        <select v-model="moveTarget" style="width:100%">
          <option v-for="o in moveOptions" :key="o.rel_path" :value="o.rel_path">{{ o.name }}</option>
        </select>
      </div>
      <div class="m-foot"><button @click="moveFile = null">取消</button><button class="primary" :disabled="busy" @click="doMove">移动</button></div>
    </div>
  </div>

  <!-- new category dialog -->
  <div v-if="newCatOpen" class="modal-mask" @click.self="newCatOpen = false">
    <div class="modal small">
      <div class="m-head"><h3>新建分类文件夹</h3><button @click="newCatOpen = false">✕</button></div>
      <div class="m-body">
        <input type="text" v-model="newCatName" placeholder="如：04_商务职场（建议带编号）" style="width:100%" @keyup.enter="newCategory" />
      </div>
      <div class="m-foot"><button @click="newCatOpen = false">取消</button><button class="primary" :disabled="busy || !newCatName.trim()" @click="newCategory">创建</button></div>
    </div>
  </div>
</template>
