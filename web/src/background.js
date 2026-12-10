/**
 * 看板侧壁纸联动：把 DSH 的壁纸画到资源库页面里。
 *
 * 背景插件（deepseek-harness-background）运行在 DSH 页面；看板是另一个源的 iframe，
 * 父页面无法跨源注入样式，因此由看板自己向本机看板服务要状态（/api/bg/state，
 * 服务端再代理 DSH 的设置与图片，见 server/background.js），在这里重建同样的三层：
 *   壁纸层（z-index:-2）→ 遮罩层（-1）→ 玻璃化界面。
 *
 * 变量口径与 DSH 插件保持一致，避免两个界面观感对不上：
 *   - 遮罩：浅色 = 白色蒙版（抬亮画面保住深色字），浓度取 scrim；
 *   - 玻璃：alpha = (0.05 + panelOpacity*0.85) * 0.8（DSH 的 glassBaseAlpha 曲线）；
 *   - 模糊：blur=玻璃模糊，wallpaperBlur=壁纸自身模糊（放大一点点遮掉毛边）。
 */
const POLL_MS = 3000;

export function installBackground() {
  if (document.querySelector(".rp-bg-layer")) return;

  const layer = document.createElement("div");
  layer.className = "rp-bg-layer";
  const img = document.createElement("img");
  img.className = "rp-bg-image";
  img.alt = "";
  img.decoding = "async";
  layer.appendChild(img);

  const scrim = document.createElement("div");
  scrim.className = "rp-bg-scrim";

  document.body.append(layer, scrim);
  const root = document.documentElement;

  let lastKey = "";
  let failure = "";

  function disable() {
    document.body.classList.remove("has-bg");
    img.removeAttribute("src");
  }

  function apply(s) {
    if (!s || !s.enabled || !s.src) {
      disable();
      return;
    }
    const wBlur = Math.max(0, Number(s.wallpaperBlur) || 0);

    root.style.setProperty("--rp-bg-opacity", String(Number(s.opacity) || 0));
    root.style.setProperty("--rp-bg-scrim", String(Number(s.scrim) || 0));
    root.style.setProperty("--rp-bg-fit", s.fit === "contain" ? "contain" : "cover");
    root.style.setProperty("--rp-bg-offset-x", String(Number(s.offsetX ?? 0.5)));
    root.style.setProperty("--rp-bg-offset-y", String(Number(s.offsetY ?? 0.5)));
    root.style.setProperty("--rp-bg-wall-blur", wBlur + "px");
    root.style.setProperty("--rp-bg-wall-scale", (1 + wBlur * 0.006).toFixed(4));
    // 玻璃 alpha 的明暗曲线在 style.css 里按 --rp-panel-opacity 计算，这里只给原始参数。
    root.style.setProperty("--rp-panel-opacity", String(Number(s.panelOpacity) || 0));
    root.style.setProperty("--rp-blur", Math.max(0, Number(s.blur) || 0) + "px");

    if (img.getAttribute("src") !== s.src) img.src = s.src;
    document.body.classList.add("has-bg");
  }

  async function sync(force = false) {
    try {
      const res = await fetch("/api/bg/state", { cache: "no-store" });
      if (!res.ok) throw new Error("state HTTP " + res.status);
      const s = await res.json();
      const key = JSON.stringify([
        s && s.enabled, s && s.src, s && s.opacity, s && s.scrim, s && s.panelOpacity,
        s && s.blur, s && s.wallpaperBlur, s && s.fit, s && s.offsetX, s && s.offsetY,
      ]);
      if (!force && key === lastKey) return;
      lastKey = key;
      failure = "";
      apply(s);
    } catch (error) {
      // 看板服务自己出问题时安静降级：保留当前画面，不闪白。
      failure = error && error.message ? error.message : String(error);
      if (force) disable();
    }
  }

  // 调试入口：页面控制台里 __rpBg.sync() 可强制刷新一次
  window.__rpBg = { sync: () => sync(true), get error() { return failure; }, get active() { return document.body.classList.contains("has-bg"); } };

  sync(true);
  setInterval(sync, POLL_MS);
  window.addEventListener("focus", () => sync(true));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) sync(true);
  });
}
