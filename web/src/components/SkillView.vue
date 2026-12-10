<script setup>
import { ref, computed, onMounted } from "vue";
import { api, fmtSize, fmtTime } from "../api.js";

const data = ref(null);
const loading = ref(false);
const error = ref("");
const toast = ref("");
const busy = ref(false);
const q = ref("");
const tab = ref("installed"); // installed | packs
const currentId = ref("");
const detail = ref(null);
const editing = ref(false);
const draft = ref("");

const userSkills = computed(() => data.value?.user || []);
const otherSkills = computed(() => data.value?.sources || []);
const packs = computed(() => data.value?.packs || []);
const counts = computed(() => data.value?.counts || {});
const root = computed(() => data.value?.root || "");

function match(item) {
  const needle = q.value.trim().toLowerCase();
  if (!needle) return true;
  return (item.name + " " + item.id + " " + (item.description || "")).toLowerCase().includes(needle);
}
const filteredUser = computed(() => userSkills.value.filter(match));
const filteredOther = computed(() => otherSkills.value.filter(match));
const filteredPacks = computed(() => packs.value.filter(match));

let toastTimer = null;
function notify(text) {
  toast.value = text;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = ""), 4000);
}

async function load(keepSelection = true) {
  loading.value = true;
  error.value = "";
  try {
    data.value = await api("/api/skills");
    if (keepSelection && currentId.value) {
      const exists = [...userSkills.value, ...otherSkills.value].some((item) => item.id === currentId.value);
      if (exists) await loadDetail(currentId.value);
      else clearSelection();
    }
  } catch (e) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}

function clearSelection() {
  currentId.value = "";
  detail.value = null;
  editing.value = false;
  draft.value = "";
}

async function select(item) {
  await loadDetail(item.id);
}

async function loadDetail(id) {
  currentId.value = id;
  editing.value = false;
  try {
    detail.value = await api("/api/skills/detail?" + new URLSearchParams({ id }).toString());
  } catch (e) {
    detail.value = null;
    notify("读取失败：" + e.message);
  }
}

async function toggle(item) {
  busy.value = true;
  try {
    const r = await api("/api/skills/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: item.id, enabled: !item.enabled }),
    });
    notify((r.enabled ? "已启用 " : "已停用 ") + item.name + "（对模型目录即时生效）");
    await load();
  } catch (e) {
    notify("操作失败：" + e.message);
  } finally {
    busy.value = false;
  }
}

function startEdit() {
  if (!detail.value || detail.value.readOnly) return;
  draft.value = detail.value.content;
  editing.value = true;
}

async function saveEdit() {
  if (!detail.value) return;
  busy.value = true;
  try {
    await api("/api/skills/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: detail.value.id, content: draft.value }),
    });
    notify("已保存 " + detail.value.name);
    editing.value = false;
    await load();
  } catch (e) {
    notify("保存失败：" + e.message);
  } finally {
    busy.value = false;
  }
}

async function uninstall(item) {
  if (!confirm("卸载技能「" + item.name + "」？\n文件会移入 ~/.dsh/skills/.trash，可手工恢复。")) return;
  busy.value = true;
  try {
    await api("/api/skills/uninstall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: item.id }),
    });
    notify("已卸载 " + item.name + "（可在 .trash 找回）");
    if (currentId.value === item.id) clearSelection();
    await load();
  } catch (e) {
    notify("卸载失败：" + e.message);
  } finally {
    busy.value = false;
  }
}

async function install(pack) {
  busy.value = true;
  try {
    await api("/api/skills/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: pack.id }),
    });
    notify("已安装 " + pack.name);
    tab.value = "installed";
    await load();
    await loadDetail(pack.id);
  } catch (e) {
    notify("安装失败：" + e.message);
  } finally {
    busy.value = false;
  }
}

async function reveal(item) {
  try {
    const r = await api("/api/skills/reveal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: item.id }),
    });
    if (!r.ok) notify("打开目录失败：" + (r.error || "未知原因"));
  } catch (e) {
    notify("打开目录失败：" + e.message);
  }
}

onMounted(() => load(false));
</script>

<template>
  <div class="sk-wrap">
    <div class="sk-head">
      <div class="sk-title">
        <h2>🧩 技能管理</h2>
        <span class="sk-root" :title="root">{{ root || "~/.dsh/skills" }}</span>
      </div>
      <div class="sk-stats">
        <span class="sk-badge on">启用 {{ counts.enabled || 0 }}</span>
        <span class="sk-badge off">停用 {{ counts.disabled || 0 }}</span>
        <span class="sk-badge ro">只读 {{ counts.readOnly || 0 }}</span>
        <span class="sk-badge pk">可安装 {{ counts.installable || 0 }}</span>
      </div>
      <input v-model="q" class="sk-search" type="text" placeholder="搜索技能名 / 描述…" />
      <button :disabled="loading" @click="load(false)">🔄 刷新</button>
    </div>

    <div class="sk-tabs">
      <button :class="{ active: tab === 'installed' }" @click="tab = 'installed'">📦 已安装（{{ counts.user || 0 }}）</button>
      <button :class="{ active: tab === 'packs' }" @click="tab = 'packs'">🛒 可安装（{{ counts.installable || 0 }}）</button>
    </div>

    <div v-if="error" class="err-banner">{{ error }}</div>

    <div v-if="tab === 'installed'" class="sk-body">
      <aside class="sk-list">
        <div v-if="loading" class="loading">加载中…</div>

        <div class="sk-group">
          <div class="sk-group-title">用户技能 · 可管理</div>
          <div v-for="item in filteredUser" :key="item.id" class="sk-item" :class="{ active: currentId === item.id, off: !item.enabled }" @click="select(item)">
            <span class="sk-dot" :class="item.enabled ? 'on' : 'off'"></span>
            <div class="sk-item-main">
              <div class="sk-item-name">{{ item.name }}</div>
              <div class="sk-item-desc">{{ item.description || "（无描述）" }}</div>
            </div>
            <span v-if="!item.enabled" class="sk-tag off">停用</span>
          </div>
          <div v-if="!filteredUser.length && !loading" class="sk-empty">没有匹配的用户技能</div>
        </div>

        <div v-if="filteredOther.length" class="sk-group">
          <div class="sk-group-title">插件 / 内置 · 只读</div>
          <div v-for="item in filteredOther" :key="item.id" class="sk-item" :class="{ active: currentId === item.id }" @click="select(item)">
            <span class="sk-dot ro"></span>
            <div class="sk-item-main">
              <div class="sk-item-name">{{ item.name }}</div>
              <div class="sk-item-desc">{{ item.description || "（无描述）" }}</div>
            </div>
            <span class="sk-tag ro">{{ item.source }}</span>
          </div>
        </div>
      </aside>

      <main class="sk-detail">
        <div v-if="!detail" class="sk-placeholder">选择左侧技能查看详情</div>

        <template v-else>
          <div class="sk-detail-head">
            <div>
              <h3>
                {{ detail.name }}
                <span v-if="detail.readOnly" class="sk-tag ro">只读</span>
                <span v-else-if="detail.enabled" class="sk-tag on">已启用</span>
                <span v-else class="sk-tag off">已停用</span>
              </h3>
              <div class="sk-path">{{ detail.file }}</div>
            </div>
            <div class="sk-actions">
              <button v-if="!detail.readOnly" :disabled="busy" @click="toggle(detail)">{{ detail.enabled ? "⏸ 停用" : "▶ 启用" }}</button>
              <button v-if="!detail.readOnly && !editing" :disabled="busy" @click="startEdit">✏️ 编辑</button>
              <template v-if="editing">
                <button class="primary" :disabled="busy" @click="saveEdit">💾 保存</button>
                <button :disabled="busy" @click="editing = false">取消</button>
              </template>
              <button @click="reveal(detail)">📂 打开目录</button>
              <button v-if="!detail.readOnly" class="danger" :disabled="busy" @click="uninstall(detail)">🗑 卸载</button>
            </div>
          </div>

          <div class="sk-meta">
            <span>ID：{{ detail.id }}</span>
            <span>大小：{{ fmtSize(detail.size) }}</span>
            <span>修改：{{ fmtTime(detail.mtime) }}</span>
            <span>来源：{{ detail.source }}</span>
            <span>模型可调用：{{ detail.modelInvocable ? "是" : "否" }}</span>
            <span>用户可调用：{{ detail.userInvocable ? "是" : "否" }}</span>
          </div>

          <div class="sk-files" v-if="detail.files?.length">
            目录：<span v-for="f in detail.files" :key="f.name" class="sk-file" :class="{ dir: f.dir }">{{ f.dir ? "📁" : "📄" }} {{ f.name }}</span>
          </div>

          <textarea v-if="editing" v-model="draft" class="sk-editor" spellcheck="false"></textarea>
          <pre v-else class="sk-content">{{ detail.content }}</pre>
          <div v-if="detail.truncated" class="text-truncated">内容过大，仅显示前 1MB；建议直接编辑磁盘文件。</div>
        </template>
      </main>
    </div>

    <div v-else class="sk-packs">
      <div v-if="loading" class="loading">加载中…</div>
      <div v-else-if="!filteredPacks.length" class="sk-empty">没有可用的精选技能（来源：{{ root }}/../../plugins/dsh-skill-mall/catalog/pack）</div>
      <div v-else class="sk-pack-grid">
        <div v-for="pack in filteredPacks" :key="pack.id" class="sk-pack" :class="{ installed: pack.installed }">
          <div class="sk-pack-head">
            <b>{{ pack.name }}</b>
            <span v-if="pack.category" class="sk-tag cat">{{ pack.category }}</span>
            <span v-if="pack.installed" class="sk-tag on">已安装</span>
          </div>
          <p class="sk-pack-desc">{{ pack.description || "（无描述）" }}</p>
          <div class="sk-pack-tags">
            <span v-for="tag in pack.tags" :key="tag" class="tag">{{ tag }}</span>
          </div>
          <div class="sk-pack-foot">
            <span class="sk-pkg-ver">{{ pack.version ? "v" + pack.version : "随包精选" }}</span>
            <button v-if="!pack.installed" class="primary" :disabled="busy" @click="install(pack)">安装</button>
            <button v-else :disabled="busy" @click="currentId = pack.id; tab = 'installed'; loadDetail(pack.id)">查看</button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="toast" class="sk-toast">{{ toast }}</div>
  </div>
</template>

<style scoped>
.sk-wrap { flex: 1; display: flex; flex-direction: column; min-height: 0; background: var(--bg); }
.sk-head { display: flex; align-items: center; gap: 10px; padding: 10px 16px; background: var(--panel); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.sk-title { display: flex; align-items: baseline; gap: 10px; }
.sk-title h2 { margin: 0; font-size: 16px; }
.sk-root { color: var(--muted); font-size: 11.5px; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sk-stats { display: flex; gap: 6px; margin-left: auto; }
.sk-badge { border-radius: 999px; padding: 2px 10px; font-size: 12px; border: 1px solid transparent; }
.sk-badge.on { background: #e7f6ec; color: #15803d; border-color: #c9ecd4; }
.sk-badge.off { background: #fef2f2; color: #b91c1c; border-color: #f6d5d5; }
.sk-badge.ro { background: #eef2ff; color: #4338ca; border-color: #d9defc; }
.sk-badge.pk { background: #fff7e6; color: #b45309; border-color: #fde3b3; }
.sk-search { flex: 1; min-width: 180px; max-width: 320px; padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; font-size: 13px; outline: none; }

.sk-tabs { display: flex; gap: 6px; padding: 8px 16px 0; }
.sk-tabs button { border: 1px solid var(--border); background: var(--panel); }
.sk-tabs button.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); font-weight: 600; }

.sk-body { flex: 1; display: flex; min-height: 0; }
.sk-list { width: 340px; min-width: 340px; overflow: auto; padding: 10px; border-right: 1px solid var(--border); background: var(--panel); }
.sk-group { margin-bottom: 14px; }
.sk-group-title { font-size: 11.5px; color: var(--muted); letter-spacing: .5px; margin: 4px 6px 6px; }
.sk-item { display: flex; gap: 8px; align-items: flex-start; padding: 8px 10px; border-radius: 8px; cursor: pointer; border: 1px solid transparent; }
.sk-item:hover { background: #f4f7fc; }
.sk-item.active { border-color: var(--accent); background: var(--accent-soft); }
.sk-item.off .sk-item-name { color: var(--muted); }
.sk-dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 6px; flex: 0 0 auto; background: #cbd5e1; }
.sk-dot.on { background: #22c55e; }
.sk-dot.off { background: #cbd5e1; }
.sk-dot.ro { background: #818cf8; }
.sk-item-main { flex: 1; min-width: 0; }
.sk-item-name { font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sk-item-desc { font-size: 12px; color: var(--muted); margin-top: 2px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

.sk-detail { flex: 1; overflow: auto; padding: 14px 18px; }
.sk-placeholder, .sk-empty { color: var(--muted); text-align: center; padding: 40px 0; }
.sk-detail-head { display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.sk-detail-head h3 { margin: 0 0 4px; font-size: 16px; display: flex; align-items: center; gap: 8px; }
.sk-path { color: var(--muted); font-size: 11.5px; font-family: Consolas, monospace; word-break: break-all; }
.sk-actions { margin-left: auto; display: flex; gap: 6px; flex-wrap: wrap; }
.sk-meta { display: flex; gap: 16px; flex-wrap: wrap; margin: 10px 0; color: var(--muted); font-size: 12px; }
.sk-files { font-size: 12px; color: var(--muted); margin-bottom: 10px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.sk-file { background: #f1f5f9; border-radius: 6px; padding: 2px 8px; font-family: Consolas, monospace; }
.sk-file.dir { background: #eef2ff; color: #4338ca; }
.sk-content { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; font-family: Consolas, "Microsoft YaHei", monospace; font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; max-height: 62vh; overflow: auto; }
.sk-editor { width: 100%; min-height: 52vh; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; font-family: Consolas, monospace; font-size: 12.5px; line-height: 1.6; resize: vertical; outline: none; }
.sk-editor:focus { border-color: var(--accent); }

.sk-tag { font-size: 11px; border-radius: 999px; padding: 1px 8px; border: 1px solid transparent; white-space: nowrap; }
.sk-tag.on { background: #e7f6ec; color: #15803d; border-color: #c9ecd4; }
.sk-tag.off { background: #fef2f2; color: #b91c1c; border-color: #f6d5d5; }
.sk-tag.ro { background: #eef2ff; color: #4338ca; border-color: #d9defc; max-width: 140px; overflow: hidden; text-overflow: ellipsis; }
.sk-tag.cat { background: #fff7e6; color: #b45309; border-color: #fde3b3; }

.sk-packs { flex: 1; overflow: auto; padding: 14px 18px; }
.sk-pack-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.sk-pack { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
.sk-pack.installed { border-color: #c9ecd4; }
.sk-pack-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sk-pack-desc { margin: 0; color: var(--muted); font-size: 12.5px; line-height: 1.5; min-height: 38px; }
.sk-pack-tags { display: flex; gap: 4px; flex-wrap: wrap; }
.sk-pack-foot { display: flex; align-items: center; justify-content: space-between; margin-top: auto; }
.sk-pkg-ver { color: var(--muted); font-size: 11.5px; }

.sk-toast { position: fixed; right: 20px; bottom: 20px; background: rgba(15, 23, 42, .92); color: #fff; padding: 10px 16px; border-radius: 10px; font-size: 13px; z-index: 99; box-shadow: 0 10px 30px rgba(0, 0, 0, .25); }
</style>
