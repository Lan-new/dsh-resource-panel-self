/**
 * 记忆库状态桥：把「Hindsight 服务是否在跑」推给宿主页面（DSH）。
 *
 * 看板在 DSH 里是常驻挂载的 iframe（只被 CSS 隐藏），所以即使面板没打开，
 * 本模块的轮询与 postMessage 依然在跑；宿主侧（插件客户端）据此在侧边栏
 * 「资源库」行上渲染红/绿状态灯。
 *
 * 不用跨源 fetch：状态取自同源的 /api/memory/health（面板服务代理 Hindsight）。
 */
const MESSAGE_TYPE = "dsh-resource-panel:memory";
const POLL_MS = 10_000;

let timer = null;

async function push() {
  let up = false;
  let detail = "";
  try {
    const r = await fetch("/api/memory/health", { cache: "no-store" });
    const j = await r.json();
    up = !!j.up;
    detail = up ? "运行中" : "未启动";
    if (!up && j.error) detail += "（" + String(j.error).slice(0, 80) + "）";
  } catch (e) {
    up = false;
    detail = "面板服务异常";
  }
  try {
    window.parent?.postMessage(
      { type: MESSAGE_TYPE, up, detail, api: "http://127.0.0.1:9077", at: Date.now() },
      "*",
    );
  } catch {
    /* 不是 iframe（直接打开看板）时忽略 */
  }
}

/** 启动轮询（幂等）。 */
export function startMemoryStatusBridge() {
  if (timer !== null) return;
  void push();
  timer = setInterval(() => { void push(); }, POLL_MS);
}
