/**
 * 看板主题：浅色 / 深色 / 跟随系统（与 DSH「设置 → 外观」同一套语义）。
 *
 * 选择存 localStorage（rp-theme）；也支持 URL 覆盖 `?theme=light|dark|system`，
 * 便于在 DSH iframe 之外单独打开看板时对比效果（不写回 localStorage）。
 * 实际生效的模式写到 <html data-theme="light|dark">，样式全部以此为锚；
 * 同时设置 color-scheme，让滚动条、表单控件也跟着明暗。
 */
import { ref, watch } from "vue";

const STORAGE_KEY = "rp-theme";
const MODES = ["light", "dark", "system"];
const media = typeof window !== "undefined" && window.matchMedia
  ? window.matchMedia("(prefers-color-scheme: dark)")
  : null;

function fromLocation() {
  if (typeof location === "undefined") return "";
  const q = new URLSearchParams(location.search).get("theme") || "";
  return MODES.includes(q) ? q : "";
}

function fromStorage() {
  try {
    const v = localStorage.getItem(STORAGE_KEY) || "";
    return MODES.includes(v) ? v : "";
  } catch {
    return "";
  }
}

/** 当前选择：light | dark | system（默认跟随系统）。 */
export const themePref = ref(fromLocation() || fromStorage() || "system");

/** 三态解析成实际明暗。 */
export function resolveTheme(pref = themePref.value) {
  if (pref === "system") return media && media.matches ? "dark" : "light";
  return pref;
}

/** 切换选择并记住（跟随系统时不写死，交给系统）。 */
export function setThemePref(pref) {
  if (!MODES.includes(pref)) return;
  themePref.value = pref;
  try {
    localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    /* 隐私模式等场景忽略 */
  }
}

function apply() {
  const mode = resolveTheme();
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.themePref = themePref.value;
  root.style.colorScheme = mode;
}

/** 安装主题：立即生效，并在系统配色变化（仅在跟随系统时）或用户切换时重算。 */
export function installTheme() {
  apply();
  watch(themePref, apply);
  if (media) {
    const onChange = () => {
      if (themePref.value === "system") apply();
    };
    if (typeof media.addEventListener === "function") media.addEventListener("change", onChange);
    else if (typeof media.addListener === "function") media.addListener(onChange);
  }
}
