<script setup>
import { api, qs, downloadUrl, previewUrl, fmtSize, fmtTime, extIcon } from "../api.js";

const props = defineProps({
  files: { type: Array, default: () => [] },
  view: { type: String, default: "grid" },
  selected: { type: Array, default: () => [] },
});
const emit = defineEmits(["toggle", "preview", "download", "tags", "move"]);

function onToggle(f) { emit("toggle", f); }
function isSel(f) { return props.selected.includes(f.id); }
</script>

<template>
  <div>
    <!-- grid view -->
    <div class="file-grid" v-if="view === 'grid'">
      <div class="card" v-for="f in files" :key="f.id" :class="{ selected: isSel(f) }" @click="onToggle(f)">
        <input type="checkbox" class="chk" :checked="isSel(f)" @click.stop="onToggle(f)" />
        <div class="icon">{{ extIcon(f.ext) }}</div>
        <div class="name" :title="f.name">{{ f.name }}</div>
        <div class="meta"><span>{{ fmtSize(f.size) }}</span><span>{{ f.ext }}</span></div>
        <div class="tags"><span class="tag" v-for="t in f.tags" :key="t">{{ t }}</span></div>
        <div class="actions">
          <button @click.stop="emit('preview', f)">预览</button>
          <button @click.stop="emit('download', f)">下载</button>
          <button @click.stop="emit('tags', f)">标签</button>
          <button @click.stop="emit('move', f)">移动</button>
        </div>
      </div>
    </div>

    <!-- table view -->
    <table class="file-table" v-else>
      <thead>
        <tr>
          <th style="width:30px"></th>
          <th>名称</th>
          <th>分类</th>
          <th>大小</th>
          <th>类型</th>
          <th>修改时间</th>
          <th>标签</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="f in files" :key="f.id">
          <td><input type="checkbox" :checked="isSel(f)" @change="onToggle(f)" /></td>
          <td class="name-cell" :title="f.name">{{ f.name }}</td>
          <td>{{ f.category }}</td>
          <td>{{ fmtSize(f.size) }}</td>
          <td>{{ f.ext }}</td>
          <td>{{ fmtTime(f.mtime) }}</td>
          <td class="tags"><span class="tag" v-for="t in f.tags" :key="t">{{ t }}</span></td>
          <td class="op">
            <button @click="emit('preview', f)">预览</button>
            <button @click="emit('download', f)">下载</button>
            <button @click="emit('tags', f)">标签</button>
            <button @click="emit('move', f)">移动</button>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-if="!files.length" class="empty">没有匹配的文件</div>
  </div>
</template>
