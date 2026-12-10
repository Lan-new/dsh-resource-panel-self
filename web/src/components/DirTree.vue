<script setup>
import { ref, onMounted } from "vue";
import { api, qs } from "../api.js";

const props = defineProps({
  activeDir: { type: String, default: "" },
});
const emit = defineEmits(["select"]);

const root = ref(null);
const loading = ref(false);

async function loadRoot() {
  loading.value = true;
  try {
    root.value = await api("/api/tree?" + qs({ dir: "" }));
  } finally {
    loading.value = false;
  }
}
onMounted(loadRoot);

async function toggle(node) {
  if (!node.children) {
    node.loading = true;
    try {
      node.children = await api("/api/tree?" + qs({ dir: node.rel_path }));
    } finally {
      node.loading = false;
    }
  } else {
    node.children = null;
  }
}

function select(node) {
  if (node.is_dir) emit("select", node.rel_path);
}
</script>

<template>
  <div class="tree">
    <div v-if="loading" class="loading">加载中…</div>
    <template v-else-if="root && root.length">
      <div class="tree-node" v-for="n in root" :key="n.rel_path">
        <div class="tree-row" :class="{ active: activeDir === n.rel_path }" @click="select(n)">
          <span class="arrow" @click.stop="toggle(n)">{{ n.loading ? "⏳" : (n.children ? "▾" : (n.dir_count ? "▸" : "·")) }}</span>
          <span>📂</span>
          <span>{{ n.name }}</span>
          <span class="count">{{ n.file_count }}+{{ n.dir_count }}</span>
        </div>
        <div class="tree-children" v-if="n.children && n.children.length">
          <div class="tree-node" v-for="c in n.children" :key="c.rel_path">
            <div class="tree-row" :class="{ active: activeDir === c.rel_path }" @click="select(c)">
              <span class="arrow" @click.stop="toggle(c)">{{ c.loading ? "⏳" : (c.children ? "▾" : (c.dir_count ? "▸" : "·")) }}</span>
              <span>📂</span>
              <span>{{ c.name }}</span>
              <span class="count">{{ c.file_count }}+{{ c.dir_count }}</span>
            </div>
          </div>
        </div>
      </div>
    </template>
    <div v-else class="empty">暂无目录，可点击「新建分类」</div>
  </div>
</template>
