<script setup>
import { ref, computed, watch } from "vue";
import { api, previewUrl, downloadUrl, IMAGE_EXTS, PDF_EXTS, PPT_EXTS, RAR_EXTS, TEXT_EXTS, fmtSize } from "../api.js";

const props = defineProps({ file: { type: Object, default: null } });
const emit = defineEmits(["close"]);

const rarInfo = ref(null);
const rarLoading = ref(false);
const rarErr = ref("");

const textInfo = ref(null);
const textLoading = ref(false);
const textErr = ref("");
const copied = ref(false);
const copyErr = ref("");

watch(() => props.file, async (f) => {
  rarInfo.value = null; rarErr.value = "";
  textInfo.value = null; textErr.value = ""; copied.value = false; copyErr.value = "";
  if (!f) return;
  const ext = (f.ext || "").toLowerCase();
  if (RAR_EXTS.has(ext)) {
    rarLoading.value = true;
    try {
      rarInfo.value = await api("/api/preview?path=" + encodeURIComponent(f.rel_path));
    } catch (e) { rarErr.value = e.message; }
    finally { rarLoading.value = false; }
  } else if (TEXT_EXTS.has(ext)) {
    textLoading.value = true;
    try {
      textInfo.value = await api("/api/preview?path=" + encodeURIComponent(f.rel_path));
    } catch (e) { textErr.value = e.message; }
    finally { textLoading.value = false; }
  }
}, { immediate: true });

function isImage(f) { return f && IMAGE_EXTS.has((f.ext || "").toLowerCase()); }
function isPdf(f) { return f && PDF_EXTS.has((f.ext || "").toLowerCase()); }
function isPpt(f) { return f && PPT_EXTS.has((f.ext || "").toLowerCase()); }
function isRar(f) { return f && RAR_EXTS.has((f.ext || "").toLowerCase()); }
function isText(f) { return f && TEXT_EXTS.has((f.ext || "").toLowerCase()); }

const textLines = computed(() => {
  if (!textInfo.value) return "";
  const n = Math.max(1, textInfo.value.totalLines || 1);
  return Array.from({ length: n }, (_, i) => i + 1).join("\n");
});

/**
 * 兜底复制：看板作为跨源 iframe 嵌在 DSH 界面里，若外层 iframe 未授予
 * clipboard-write（默认允许列表是 'self'），navigator.clipboard.writeText 会
 * 直接抛 NotAllowedError；同步的 execCommand('copy') 不受该策略限制，
 * 在真实用户点击下仍能写入剪贴板。
 * @param {string} text 要复制的文本
 * @returns {boolean} 是否复制成功
 */
function execCommandCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
  document.body.appendChild(ta);
  const selection = document.getSelection();
  const saved = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  ta.remove();
  if (saved && selection) { selection.removeAllRanges(); selection.addRange(saved); }
  return ok;
}

async function copyText() {
  if (!textInfo.value) return;
  copyErr.value = "";
  const text = textInfo.value.content ?? "";
  let ok = false;
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch { ok = false; }
  }
  if (!ok) ok = execCommandCopy(text);
  if (ok) {
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1500);
  } else {
    copyErr.value = "复制失败：浏览器拒绝了剪贴板访问，请手动选中文本后按 Ctrl+C 复制。";
  }
}
</script>

<template>
  <div v-if="file" class="modal-mask" @click.self="emit('close')">
    <div class="modal">
      <div class="m-head">
        <h3>{{ file.name }}</h3>
        <span style="color:var(--muted);font-size:12px">{{ fmtSize(file.size) }}</span>
        <button @click="emit('close')">✕</button>
      </div>
      <div class="m-body">
        <img v-if="isImage(file)" :src="previewUrl(file.rel_path)" style="max-width:100%;border-radius:8px" />
        <iframe v-else-if="isPdf(file) || isPpt(file)" class="preview-frame" :src="previewUrl(file.rel_path)"></iframe>
        <template v-else-if="isRar(file)">
          <div v-if="rarLoading" class="loading">正在读取压缩包内容…</div>
          <div v-else-if="rarErr" class="err-banner">读取失败：{{ rarErr }}</div>
          <ul v-else-if="rarInfo" class="rar-list">
            <li v-for="(e, i) in rarInfo.entries" :key="i">
              <span>{{ e.path }}</span>
              <span v-if="e.size">{{ fmtSize(e.size) }}</span>
            </li>
            <li v-if="rarInfo.total > rarInfo.entries.length">… 共 {{ rarInfo.total }} 项，仅显示前 {{ rarInfo.entries.length }} 项</li>
          </ul>
          <div v-else class="loading">加载中…</div>
        </template>
        <template v-else-if="isText(file)">
          <div v-if="textLoading" class="loading">正在读取文本…</div>
          <div v-else-if="textErr" class="err-banner">读取失败：{{ textErr }}</div>
          <template v-else-if="textInfo">
            <div class="text-toolbar">
              <span class="meta">{{ textInfo.encoding }} · {{ fmtSize(textInfo.size) }} · {{ textInfo.totalLines }} 行</span>
              <button @click="copyText">{{ copied ? "已复制 ✓" : "复制全文" }}</button>
            </div>
            <div v-if="copyErr" class="err-banner">{{ copyErr }}</div>
            <div class="text-body">
              <div class="text-row">
                <pre class="gut" v-text="textLines"></pre>
                <pre class="text-pre">{{ textInfo.content }}</pre>
              </div>
            </div>
            <div v-if="textInfo.truncated" class="text-truncated">文件较大（{{ fmtSize(textInfo.size) }}），在线预览仅显示前 1MB 内容；完整内容请下载查看。</div>
          </template>
          <div v-else class="loading">加载中…</div>
        </template>
        <div v-else class="empty">此类型暂不支持在线预览，请下载后查看</div>
      </div>
      <div class="m-foot">
        <a :href="downloadUrl(file.rel_path)" class="left"><button class="primary">下载</button></a>
        <button @click="emit('close')">关闭</button>
      </div>
    </div>
  </div>
</template>
