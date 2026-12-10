<script setup>
import { ref, onMounted } from "vue";
import { api, fmtSize, fmtTime } from "../api.js";

const props = defineProps({ open: { type: Boolean, default: false } });
const emit = defineEmits(["close"]);

const stats = ref(null);
const err = ref("");
const maxCat = ref(1);
const maxExt = ref(1);

async function load() {
  err.value = "";
  try {
    stats.value = await api("/api/stats");
    maxCat.value = Math.max(1, ...(stats.value.by_category || []).map(c => c.c));
    maxExt.value = Math.max(1, ...(stats.value.by_ext || []).map(c => c.c));
  } catch (e) { err.value = e.message; }
}
onMounted(load);
</script>

<template>
  <div v-if="open" class="modal-mask" @click.self="emit('close')">
    <div class="modal">
      <div class="m-head"><h3>统计看板</h3><button @click="emit('close')">✕</button></div>
      <div class="m-body">
        <div v-if="err" class="err-banner">{{ err }}</div>
        <template v-else-if="stats">
          <div class="stat-cards">
            <div class="stat-card"><div class="v">{{ stats.total_files }}</div><div class="k">文件总数</div></div>
            <div class="stat-card"><div class="v">{{ fmtSize(stats.total_size) }}</div><div class="k">总容量</div></div>
            <div class="stat-card"><div class="v">{{ stats.by_category.length }}</div><div class="k">分类数</div></div>
            <div class="stat-card"><div class="v">{{ stats.by_ext.length }}</div><div class="k">文件类型数</div></div>
            <div class="stat-card"><div class="v">{{ stats.tags.length }}</div><div class="k">标签数</div></div>
          </div>
          <div class="stat-row">
            <div class="stat-col">
              <h4>分类分布</h4>
              <div class="bar-row" v-for="c in stats.by_category" :key="c.category">
                <span class="label" :title="c.category">{{ c.category }}</span>
                <span class="bar"><i :style="{ width: (100 * c.c / maxCat) + '%' }"></i></span>
                <span class="val">{{ c.c }} · {{ fmtSize(c.s) }}</span>
              </div>
            </div>
            <div class="stat-col">
              <h4>格式分布</h4>
              <div class="bar-row" v-for="c in stats.by_ext" :key="c.ext">
                <span class="label">{{ c.ext }}</span>
                <span class="bar"><i :style="{ width: (100 * c.c / maxExt) + '%' }"></i></span>
                <span class="val">{{ c.c }} · {{ fmtSize(c.s) }}</span>
              </div>
              <h4 style="margin-top:18px">最近新增</h4>
              <table class="file-table">
                <tbody>
                  <tr v-for="r in stats.recent" :key="r.name">
                    <td class="name-cell" style="max-width:280px" :title="r.dir + '/' + r.name">{{ r.name }}</td>
                    <td>{{ fmtTime(r.mtime) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </template>
        <div v-else class="loading">加载中…</div>
      </div>
      <div class="m-foot"><button @click="emit('close')">关闭</button></div>
    </div>
  </div>
</template>
