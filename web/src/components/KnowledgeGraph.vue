<script setup>
import { ref, onMounted, onUnmounted } from "vue";
import { api } from "../api.js";
const canvasRef = ref(null);
const loading = ref(true);
const err = ref("");
const hoverInfo = ref(null);
const nodeCount = ref(0);
const edgeCount = ref(0);
const libStats = ref(null);
const lastFp = ref(null);
const refreshedAt = ref("");
const autoMsg = ref("");
const busy = ref(false);
let pollTimer = null;
let checking = false;

let ctx = null, W = 0, H = 0, dpr = 1, raf = 0;
let nodes = [], edges = [], particles = [];
const mouse = { x: -9999, y: -9999, sx: -9999, sy: -9999 };
let gridLines = [], gridNodes = [];
let running = false, frozen = false, anyGrowing = false, graphT0 = 0, interactT0 = 0;
let idle = false;
/** 是否在跑物理：只有"首次打开 / 文件变更后重算"才为 true；缓存命中时全程不跑。 */
let simulate = false;
/** 本次算出的坐标是否已写入缓存（防止重复 POST）。 */
let didSave = false;
/** 是否直接命中了缓存布局。 */
let fromCache = false;
/** 分支锚点：各一级目录的子树各自成片，而不是被同一个中心吸成圆盘。 */
let branchAnchors = new Map();
/** 布局算法版本：算法一改就 +1，旧缓存自动失效并重算一次。 */
const LAYOUT_VERSION = 2;
/** 摇摆动画的绘制间隔（20fps：摇摆是慢速漂移，这个帧率看着依旧顺，但比 25fps 省约两成）。 */
const DRAW_INTERVAL = 50;
let lastDrawAt = 0;
/** 需要补画一帧（数据/尺寸变化后），即使用户不在画布上也要先画出静态图。 */
let needsDraw = false;
const freezeText = ref("");

// ===== 冻结时间配置（可调） =====
const FREEZE_SECONDS = 10;   // 初始：打开后多少秒，所有球停止计算（引力/碰撞全停）
const REFREEZE_SECONDS = 8;  // 鼠标放大/缩放局部后：又多少秒停止计算（持续交互则不冻结）
// =================================
let frameCount = 0;
const perf = { layout: 0, grow: 0, coll: 0, draw: 0 };
const HOVER_R = 170;
const MAX_GROW = 2.4;   // 文件夹/分类
const MAX_GROW_FILE = 1.7; // 文件小点
const CELL = 20, REP_RANGE = 38, GAP = 4;
const cam = { x: 0, y: 0, z: 1 };
let dragging = false, dragLast = { x: 0, y: 0 };

const C = {
  bg1: "#04070f", bg2: "#081226",
  root: "#ffd76a", dirPpt: "#4da8ff", dirStd: "#ffb35c", dirEmpty: "#5b6472",
  palette: ["#4f8df9","#6c5cf5","#3ec6ff","#7b5cff","#2f9be6","#5ad1ff","#8a6bff","#3fa9f5","#62e0ff","#9b7bff","#4db8e8"],
  leaf: "#ffb35c",
  edge: "rgba(96,140,255,0.10)",
  particle: "rgba(140,190,255,0.5)",
};
function rand(a, b) { return a + Math.random() * (b - a); }
function hexA(hex, a) { const n = parseInt(hex.slice(1), 16); return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")"; }
const mg = (n) => n.kind === "file" ? MAX_GROW_FILE : MAX_GROW;

// 空间网格
const gridMap = new Map();
function gridClear() { gridMap.clear(); }
function gridKey(x, y) { return Math.floor(x / CELL) * 100000 + Math.floor(y / CELL); }
function gridInsert(n) { const k = gridKey(n.x, n.y); let a = gridMap.get(k); if (!a) { a = []; gridMap.set(k, a); } a.push(n); }
function gridNear(n, range) {
  const out = [];
  const c0 = Math.floor((n.x - range) / CELL), c1 = Math.floor((n.x + range) / CELL);
  const r0 = Math.floor((n.y - range) / CELL), r1 = Math.floor((n.y + range) / CELL);
  for (let cx = c0; cx <= c1; cx++) for (let ry = r0; ry <= r1; ry++) { const a = gridMap.get(cx * 100000 + ry); if (a) for (const m of a) out.push(m); }
  return out;
}

// 相机
function fitView() {  if (!nodes.length) return;
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const n of nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
  const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
  cam.z = Math.min(W / bw, H / bh) * 0.82;
  cam.x = (x0 + x1) / 2; cam.y = (y0 + y1) / 2;
}
function toWorld(e) {
  const r = canvasRef.value.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  return { x: cam.x + (sx - W / 2) / cam.z, y: cam.y + (sy - H / 2) / cam.z, sx, sy };
}

async function loadAllFiles(dir) {
  const out = []; let pg = 1;
  for (;;) {
    const r = await api("/api/files?dir=" + encodeURIComponent(dir) + "&pageSize=200&page=" + pg);
    out.push.apply(out, r.files || []);
    if (r.page * r.pageSize >= r.total || !r.files || !r.files.length) break;
    pg++;
  }
  return out;
}

/** 给每个球分配摇摆参数（只影响绘制，不影响布局）。 */
function applySwayParams() {
  for (const n of nodes) {
    const base = n.kind === "file" ? 1.5 : n.kind === "cat" ? 2.2 : 2.9;
    n.swayAmp = base * rand(0.6, 1.35);
    n.swayPhase = rand(0, Math.PI * 2);
    n.swaySpeed = rand(0.55, 1.6);
    n.px = n.x; n.py = n.y;
  }
}

/** 每个一级分支一个不规则锚点：分支各自成片，整体不再是一个同心圆盘。 */
function buildBranchAnchors() {
  branchAnchors = new Map();
  const span = Math.min(W, H) || 600;
  const tops = nodes.filter((n) => n.kind === "dir");
  tops.forEach((d, i) => {
    const ang = -Math.PI / 2 + i * 2.39996 + rand(-0.5, 0.5);
    const rr = span * rand(0.08, 0.44);
    branchAnchors.set(d.branch, { x: W / 2 + Math.cos(ang) * rr, y: H / 2 + Math.sin(ang) * rr });
  });
}

/** 读取服务端缓存的布局；指纹或算法版本不匹配则返回 null（需要重算）。 */
async function loadLayoutCache(fp) {
  try {
    const r = await api("/api/graph-layout");
    if (!r || !r.layout || r.version !== LAYOUT_VERSION || r.fingerprint !== fp) return null;
    return r.layout;
  } catch { return null; }
}

/** 把缓存坐标套到节点上；只有全部节点都有坐标才算命中。 */
function applyLayout(map) {
  let hit = 0;
  for (const n of nodes) {
    const p = map[n.id];
    if (!Array.isArray(p) || p.length < 2) continue;
    n.x = p[0]; n.y = p[1]; hit++;
  }
  return hit === nodes.length && hit > 0;
}

/** 把本次算出的坐标写回服务端缓存。 */
function saveLayout() {
  const layout = {};
  for (const n of nodes) layout[n.id] = [Math.round(n.x * 10) / 10, Math.round(n.y * 10) / 10];
  api("/api/graph-layout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fingerprint: lastFp.value, version: LAYOUT_VERSION, layout }),
  }).catch(() => {});
}

async function loadData(withRescan) {
  loading.value = true; err.value = "";
  try {
    if (withRescan) await api("/api/rescan", { method: "POST" });
    const fp = (await api("/api/fingerprint")).fingerprint;
    lastFp.value = fp;
    const [stats, tree] = await Promise.all([api("/api/stats"), api("/api/tree")]);
    libStats.value = stats;
    const nds = [{ id: "root", label: "资源库", full: "", kind: "root", color: C.root, size: 32, parent: null }];
    const eds = [];
    /** 子节点 id → 连接父节点的静止长度（初始布点据此把每个簇排成不规则花瓣）。 */
    const restOf = new Map();
    let catIdx = 0;
        for (const top of tree) {
      const dirId = "d:" + top.rel_path;
      const kids = await api("/api/tree?dir=" + encodeURIComponent(top.rel_path));
      // 结构判断：无子目录但有直接文件 → 文件库（如 02_规范文件）；01_PPT模板 → 分类库
      const isLeafLib = !kids.length && top.file_count > 0;
      const kind = top.rel_path === "01_PPT模板" ? "ppt" : (isLeafLib ? "std" : "empty");
      const color = kind === "ppt" ? C.dirPpt : kind === "std" ? C.dirStd : C.dirEmpty;
      const size = kind === "ppt" ? 28 : kind === "std" ? 26 : 18;
      nds.push({ id: dirId, label: top.name, full: top.rel_path, kind: "dir", subkind: kind, color, size, parent: "root", branch: top.rel_path });
      // 每个一级目录给不同臂长：整体轮廓不再是等距圆环
      const dirRest = rand(150, 340);
      eds.push({ s: "root", t: dirId, rest: dirRest });
      restOf.set(dirId, dirRest);
      if (isLeafLib) {
        const fl = await loadAllFiles(top.rel_path);
        for (const f of fl) {
          const id = "f:" + f.rel_path;
          nds.push({ id, label: "", full: f.rel_path, kind: "file", color: C.leaf, size: Math.min(5.5, 2.6 + Math.log10((f.size || 1) + 1) * 0.4), count: 1, bytes: f.size || 0, parent: dirId, branch: top.rel_path });
          // 每个文件独立的静止半径 → 子球散落成不规则云团，而非同心圆环
          const rest = Math.min(330, 70 + Math.sqrt(fl.length) * 5.5) * rand(0.55, 1.55);
          eds.push({ s: dirId, t: id, rest });
          restOf.set(id, rest);
        }
        continue;
      }
      for (const k of kids) {
        if (!k.is_dir) continue;
        const w = (stats.by_category || []).find(c => c.category === k.name);
        const cnt = w ? w.c : (k.file_count || 0);
        const sz = w ? w.s : 0;
        const catColor = C.palette[catIdx % C.palette.length];
        catIdx++;
        const catId = "c:" + k.rel_path;
        nds.push({ id: catId, label: k.name, full: k.rel_path, kind: "cat", color: catColor, size: Math.min(36, 14 + Math.sqrt(cnt || 0) * 0.6), count: cnt, bytes: sz, parent: dirId, branch: top.rel_path });
        const catRest = Math.min(270, 60 + Math.sqrt(cnt || 0) * 6) * rand(0.8, 1.45);
        const catEdgeRest = catRest + rand(40, 110);
        eds.push({ s: dirId, t: catId, rest: catEdgeRest });
        restOf.set(catId, catEdgeRest);
        const fl = await loadAllFiles(k.rel_path);
        for (const f of fl) {
          const id = "p:" + f.rel_path;
          nds.push({ id, label: "", full: f.rel_path, kind: "file", color: catColor, size: Math.min(5, 2.2 + Math.log10((f.size || 1) + 1) * 0.4), count: 1, bytes: f.size || 0, parent: catId, branch: top.rel_path });
          const rest = catRest * rand(0.5, 1.6);
          eds.push({ s: catId, t: id, rest });
          restOf.set(id, rest);
        }
      }
    }
    nodes = nds; edges = eds; buildAdj();
    byId.clear(); for (const n of nodes) byId.set(n.id, n);
    nodeCount.value = nds.length; edgeCount.value = eds.length;
    // 缓存命中 → 直接用上次算好的坐标，完全不跑物理；否则本次计算一次并写回缓存
    const cached = await loadLayoutCache(fp);
    fromCache = cached !== null && applyLayout(cached);
    if (fromCache) {
      simulate = false; didSave = true; frozen = true;
    } else {
      simulate = true; didSave = false; frozen = false;
      buildBranchAnchors();
    }
    const adj = new Map();
    for (const e of eds) { if (!adj.has(e.s)) adj.set(e.s, []); adj.get(e.s).push(e.t); }
    const pos = new Map();
    const nodeById = new Map(nodes.map(n => [n.id, n]));
    pos.set("root", { x: W * 0.5, y: H * 0.5 });
    let frontier = fromCache ? [] : ["root"], d = 0;
    while (frontier.length) {
      const next = [];
      for (const id of frontier) {
        const pnt = pos.get(id);
        const kids = adj.get(id) || [];
        if (!kids.length) continue;
        if (d === 0) {
          // 一级目录：黄金角散开（避免初期重叠）+ 随机半径（不同臂长），刻意不成圆环
          const span = Math.min(W, H);
          kids.forEach((k, i) => {
            const ang = -Math.PI / 2 + i * 2.39996 + rand(-0.4, 0.4);
            const rr = span * rand(0.10, 0.34);
            pos.set(k, { x: pnt.x + Math.cos(ang) * rr, y: pnt.y + Math.sin(ang) * rr });
            next.push(k);
          });
        } else {
          // 子节点只占一个随机扇区（花瓣），而不是绕父节点的完整圆环：
          // 扇区宽度 100°~300° 随机、朝向随机，半径按各自 rest 比例错落 → 不规则
          const first = nodeById.get(kids[0]);
          const cell = first && first.kind === "cat" ? first.size * 2 + 10 : 12;
          const R = Math.sqrt(kids.length * cell * cell * 0.87 / Math.PI);
          const baseAng = rand(0, Math.PI * 2);
          const wedge = rand(0.55, 1.65) * Math.PI;
          const n = kids.length;
          kids.forEach((k, i) => {
            const t = n === 1 ? 0.5 : i / (n - 1);
            const ang = baseAng + (t - 0.5) * wedge + rand(-0.06, 0.06);
            const ratio = (restOf.get(k) || R) / R;          // 该子节点的相对伸展
            const rr = R * Math.max(0.35, Math.min(1.7, ratio * 0.5 + 0.5)) * rand(0.85, 1.15);
            pos.set(k, { x: pnt.x + Math.cos(ang) * rr, y: pnt.y + Math.sin(ang) * rr });
            next.push(k);
          });
        }
      }
      frontier = next; d++;
    }
    if (!fromCache) {
      for (const n of nodes) { const pt = pos.get(n.id) || { x: W * 0.5, y: H * 0.5 }; n.x = pt.x; n.y = pt.y; }
    }
    for (const n of nodes) { n.vx = 0; n.vy = 0; n.r = n.size; n.grow = 1; }
    applySwayParams();
    particles = [];
    const nP = Math.min(80, Math.max(40, Math.floor((W * H) / 20000)));
    for (let i = 0; i < nP; i++) particles.push({ x: rand(0, W), y: rand(0, H), vx: rand(-0.3, 0.3), vy: rand(-0.3, 0.3), r: rand(0.6, 1.6), a: rand(0.12, 0.5) });
    if (simulate) { graphT0 = performance.now(); interactT0 = graphT0; }
    running = true;
    needsDraw = true;
    wakeLoop();
  } catch (e) { err.value = e.message; }
  finally { loading.value = false; }
}

const byId = new Map();
const adjList = new Map();
function buildAdj() {
  adjList.clear();
  for (const e of edges) {
    if (!adjList.has(e.s)) adjList.set(e.s, []);
    if (!adjList.has(e.t)) adjList.set(e.t, []);
    adjList.get(e.s).push({ other: e.t, rest: e.rest });
    adjList.get(e.t).push({ other: e.s, rest: e.rest });
  }
}
function layoutStep(dt) {
  if (frozen) {
    // 冻结 = 引力/弹簧/碰撞参数全部归零：仅保留阻尼，球自然停下（不再推挤、不抖动）
    for (const a of nodes) {
      a.vx *= 0.9; a.vy *= 0.9;
      a.x += a.vx; a.y += a.vy;
      if (Math.abs(a.vx) < 0.02 && Math.abs(a.vy) < 0.02) { a.vx = 0; a.vy = 0; }
    }
    return;
  }
  const now = performance.now();
  if (now - graphT0 > FREEZE_SECONDS * 1000 && now - interactT0 > REFREEZE_SECONDS * 1000) {
    frozen = true; // 触发冻结：参数归零后由阻尼自然停下，不做收敛推挤
    return;
  }
  const damp = performance.now() - graphT0 > 4000 ? 0.88 : 0.93;
  byId.clear(); for (const n of nodes) byId.set(n.id, n);
  gridClear(); for (const n of nodes) gridInsert(n);
  let kin = 0;
  for (const a of nodes) {
    let fx = 0, fy = 0;
    const nb = gridNear(a, REP_RANGE);
    for (const b of nb) {
      if (a === b) continue;
      let dx = a.x - b.x, dy = a.y - b.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 1) { dx = rand(-1, 1); dy = rand(-1, 1); d2 = 1; }
      if (d2 > REP_RANGE * REP_RANGE) continue;
      const d = Math.sqrt(d2);
      let f = 320 * (a.size + b.size) / (d2 + 40);
      // 重叠软斥力：越重叠推得越狠（趋向不重叠，不做硬校正）
      const sumR = a.r * a.grow + b.r * b.grow;
      if (d < sumR) f *= 1 + 14 * (1 - d / sumR);
      const nx = dx / d, ny = dy / d;
      fx += nx * f; fy += ny * f;
      b.vx -= nx * f * 0.5; b.vy -= ny * f * 0.5;
    }
    const links = adjList.get(a.id);
    if (links) for (const l of links) {
      const other = byId.get(l.other);
      if (!other) continue;
      let dx = other.x - a.x, dy = other.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - l.rest) * 0.012;
      fx += (dx / d) * f; fy += (dy / d) * f;
    }
    const anchor = a.branch ? branchAnchors.get(a.branch) : undefined;
    const cx = anchor ? anchor.x : W / 2;
    const cy = anchor ? anchor.y : H / 2;
    fx += (cx - a.x) * 0.00022;
    fy += (cy - a.y) * 0.00022;
    const M = 30;
    if (a.x < M) fx += (M - a.x) * 0.05;
    if (a.x > W - M) fx -= (a.x - (W - M)) * 0.05;
    if (a.y < M) fy += (M - a.y) * 0.05;
    if (a.y > H - M) fy -= (a.y - (H - M)) * 0.05;
    const md = Math.hypot(mouse.x - a.x, mouse.y - a.y);
    if (md < HOVER_R && md > 0.001) {
      const pull = (1 - md / HOVER_R) * 0.05;
      fx += ((mouse.x - a.x) / md) * pull;
      fy += ((mouse.y - a.y) / md) * pull;
    }
    const invMass = 1 / (0.6 + a.size * 0.04); // 大球质量大 → 惯性大
    a.vx = (a.vx + fx * dt * invMass) * damp;
    a.vy = (a.vy + fy * dt * invMass) * damp;
    a.x += a.vx * dt * 2.2;
    a.y += a.vy * dt * 2.2;
    kin += a.vx * a.vx + a.vy * a.vy;
  }
  if (kin < 0.05 && !anyGrowing) frozen = true;
}

function updateGrow() {
  anyGrowing = false;
  for (const a of nodes) {
    const mdd = Math.hypot(mouse.x - a.x, mouse.y - a.y);
    const g = mg(a);
    const target = mdd < HOVER_R ? 1 + g * (1 - mdd / HOVER_R) : 1;
    a.grow += (target - a.grow) * 0.08;
    if (Math.abs(target - a.grow) > 0.01) anyGrowing = true;
  }
}

function resolveCollisions() {
  gridClear(); for (const n of nodes) gridInsert(n);
  let moved = 0;
  for (let pass = 0; pass < 3; pass++) {
    moved = 0;
    for (const a of nodes) {
      const aMax = a.size * mg(a);
      const range = a.kind === "file" ? aMax + 16 : aMax + 110;
      const nb = gridNear(a, range);
      for (const b of nb) {
        if (a === b) continue;
        let dx = b.x - a.x, dy = b.y - a.y;
        const d2 = dx * dx + dy * dy;
        const minD = a.r * a.grow + b.r * b.grow + GAP;
        if (d2 < minD * minD && d2 > 0.0001) {
          const d = Math.sqrt(d2);
          const push = (minD - d) / 2 + 0.5;
          dx /= d; dy /= d;
          a.x -= dx * push; a.y -= dy * push;
          b.x += dx * push; b.y += dy * push;
          moved++;
        }
      }
    }
    if (!moved) break;
  }
  return moved;
}

/** 光晕精灵缓存：径向渐变每帧重建很贵，按（颜色,透明度）预渲染一次后直接贴图。 */
const glowCache = new Map();
function glowSprite(hex, alpha) {
  const key = hex + "|" + alpha;
  let sprite = glowCache.get(key);
  if (!sprite) {
    const R = 64;
    sprite = document.createElement("canvas");
    sprite.width = R * 2; sprite.height = R * 2;
    const g2 = sprite.getContext("2d");
    const g = g2.createRadialGradient(R, R, 0, R, R, R);
    g.addColorStop(0, hexA(hex, alpha));
    g.addColorStop(0.4, hexA(hex, alpha * 0.45));
    g.addColorStop(1, "rgba(0,0,0,0)");
    g2.fillStyle = g; g2.fillRect(0, 0, R * 2, R * 2);
    glowCache.set(key, sprite);
  }
  return sprite;
}

function glowCircle(x, y, r, hex, alpha, core) {
  const rr = r * 2.1;
  ctx.drawImage(glowSprite(hex, alpha), x - rr, y - rr, rr * 2, rr * 2);
  ctx.fillStyle = hexA(hex, alpha);
  ctx.beginPath(); ctx.arc(x, y, r * (core || 1), 0, Math.PI * 2); ctx.fill();
}

function drawFrame(t) {
  if (!ctx) return;
  let tp = performance.now();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, C.bg1); bg.addColorStop(1, C.bg2);
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  const neb = [
    [W * 0.22, H * 0.3, Math.max(W, H) * 0.34, "rgba(38,90,220,0.10)"],
    [W * 0.8, H * 0.68, Math.max(W, H) * 0.4, "rgba(120,60,220,0.08)"],
    [W * 0.62, H * 0.18, Math.max(W, H) * 0.26, "rgba(0,190,200,0.06)"],
  ];
  for (const [nx, ny, nr, col] of neb) { const g = ctx.createRadialGradient(nx, ny, 0, nx, ny, nr); g.addColorStop(0, col); g.addColorStop(1, "rgba(0,0,0,0)"); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); }
  perf.pBg = performance.now() - tp; tp = performance.now();
  // 时空弯曲空间网格（背景，独立于节点）
  ctx.strokeStyle = "rgba(96,168,255,0.10)";
  drawGridCached(t);
  perf.pGrid = performance.now() - tp; tp = performance.now();
  for (const p of particles) { p.x += p.vx; p.y += p.vy; if (p.x < 0 || p.x > W) p.vx *= -1; if (p.y < 0 || p.y > H) p.vy *= -1; }
  ctx.lineWidth = 0.6;
  for (let i = 0; i < particles.length; i++) {
    const a = particles[i];
    ctx.fillStyle = C.particle; ctx.globalAlpha = a.a;
    ctx.beginPath(); ctx.arc(a.x, a.y, a.r, 0, Math.PI * 2); ctx.fill();
    for (let j = i + 1; j < particles.length; j++) {
      const b = particles[j];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < 90) { ctx.strokeStyle = "rgba(110,160,255,0.13)"; ctx.globalAlpha = (1 - d / 90) * 0.4; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
  }
  perf.pPart = performance.now() - tp; tp = performance.now();
  // 摇摆特效：每个球绕自身位置做小幅、异相位的漂移（纯绘制层，不改布局坐标）
  const sw = t * 0.0011;
  for (const n of nodes) {
    const amp = n.swayAmp || 1.5, ph = n.swayPhase || 0, sp = n.swaySpeed || 1;
    n.px = n.x + Math.sin(sw * sp + ph) * amp;
    n.py = n.y + Math.cos(sw * sp * 0.83 + ph * 1.7) * amp * 0.85;
  }
  perf.pSway = performance.now() - tp; tp = performance.now();
  // 世界坐标渲染
  ctx.setTransform(dpr * cam.z, 0, 0, dpr * cam.z, dpr * (W / 2 - cam.x * cam.z), dpr * (H / 2 - cam.y * cam.z));
  ctx.strokeStyle = C.edge; ctx.lineWidth = 0.8 / cam.z; ctx.globalAlpha = 0.9;
  ctx.beginPath();
  for (const e of edges) { const a = byId.get(e.s), b = byId.get(e.t); if (a && b) { ctx.moveTo(a.px, a.py); ctx.lineTo(b.px, b.py); } }
  ctx.stroke();
  ctx.globalAlpha = 1;
  perf.pEdge = performance.now() - tp; tp = performance.now();
  const groups = new Map();
  for (const n of nodes) {
    if (n.kind !== "file") continue;
    if (n.size * n.grow > 7) continue;
    let arr = groups.get(n.color);
    if (!arr) { arr = []; groups.set(n.color, arr); }
    arr.push(n);
  }
  for (const [col, arr] of groups) {
    ctx.fillStyle = col;
    ctx.beginPath();
    for (const n of arr) { const r = n.size * n.grow; ctx.moveTo(n.px + r, n.py); ctx.arc(n.px, n.py, r, 0, Math.PI * 2); }
    ctx.fill();
  }
  const hovered = hoverInfo.value;
  for (const n of nodes) {
    const r = n.size * n.grow;
    if (n.kind === "file" && r <= 7) continue;
    glowCircle(n.px, n.py, r, n.color, 0.5, 1);
    ctx.strokeStyle = hexA(n.color, 0.9);
    ctx.lineWidth = (n.kind === "root" ? 2 : 1) / cam.z;
    ctx.beginPath(); ctx.arc(n.px, n.py, r, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.beginPath(); ctx.arc(n.px, n.py, Math.max(1, r * 0.15), 0, Math.PI * 2); ctx.fill();
    if (hovered && hovered.id === n.id) {
      ctx.strokeStyle = "rgba(255,255,255,0.95)"; ctx.lineWidth = 2.5 / cam.z;
      ctx.beginPath(); ctx.arc(n.px, n.py, r + 7 + Math.sin(t / 150) * 3, 0, Math.PI * 2); ctx.stroke();
    }
  }
  if (hovered) {
    const hn = byId.get(hovered.id);
    if (hn) for (let i = 0; i < 6; i++) {
      const ang = t / 2600 + (i * Math.PI * 2) / 6;
      const len = hn.size * hn.grow * (5 + Math.sin(t / 300 + i) * 1.5);
      const bx = hn.px + Math.cos(ang) * len, by2 = hn.py + Math.sin(ang) * len;
      const g = ctx.createLinearGradient(hn.px, hn.py, bx, by2);
      g.addColorStop(0, hexA(hovered.color, 0.45)); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.strokeStyle = g; ctx.lineWidth = 2 / cam.z;
      ctx.beginPath(); ctx.moveTo(hn.px, hn.py); ctx.lineTo(bx, by2); ctx.stroke();
    }
  }
  perf.pNode = performance.now() - tp; tp = performance.now();
  // 屏幕空间：感应圈 + 恒定大小标签（不随缩放变化）
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (mouse.sx > -100) {
    ctx.strokeStyle = "rgba(140,200,255,0.22)"; ctx.setLineDash([3, 7]);
    ctx.beginPath(); ctx.arc(mouse.sx, mouse.sy, HOVER_R * cam.z, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  for (const n of nodes) {
    if (n.kind === "file") continue;
    const hoveredNow = hovered && hovered.id === n.id;
    const sx = (n.px - cam.x) * cam.z + W / 2;
    const sy = (n.py - cam.y) * cam.z + H / 2;
    const r = Math.max(6, n.size * n.grow * cam.z);
    const label = n.label.length > 18 ? n.label.slice(0, 17) + "…" : n.label;
    ctx.font = (hoveredNow ? "600 " : "400 ") + (n.kind === "root" ? 3.75 : n.kind === "dir" ? 3.25 : 2.9) + "px 'Segoe UI','Microsoft YaHei',sans-serif";
    if (hoveredNow) {
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = "rgba(8,14,32,0.82)";
      ctx.beginPath(); ctx.roundRect(sx - tw / 2 - 5, sy + r + 2, tw + 10, 9, 3); ctx.fill();
      ctx.strokeStyle = hexA(n.color, 0.7); ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = "#fff"; ctx.fillText(label, sx, sy + r + 6);
    } else {
      ctx.fillStyle = hexA("#cfe0ff", 0.92);
      ctx.fillText(label, sx, sy + r + 4);
    }
  }
  perf.pLabel = performance.now() - tp;
}

function frame() {
  if (running) {
    if (document.hidden) { raf = requestAnimationFrame(frame); return; }
    frameCount++;
    const now = performance.now();
    let t0 = now;
    // 物理只在"本次需要计算布局"时运行；缓存命中后一帧都不跑
    if (simulate && !frozen) {
      updateGrow();
      layoutStep(0.016); perf.layout = performance.now() - t0; t0 = performance.now();
      if (anyGrowing) resolveCollisions();
      else if (frameCount % 2 === 0) resolveCollisions();
      perf.coll = performance.now() - t0;
      if (frozen && !didSave) { didSave = true; saveLayout(); }
    }
    // 绘制节流：摇摆在鼠标移到画布上时才进行；这里同时处理"数据变了补画一帧"
    if (now - lastDrawAt >= DRAW_INTERVAL || needsDraw) {
      lastDrawAt = now;
      needsDraw = false;
      if (!simulate || frozen) { const g0 = performance.now(); updateGrow(); perf.grow = performance.now() - g0; }
      const d0 = performance.now();
      drawFrame(now);
      perf.draw = performance.now() - d0;
    }
    if (simulate) {
      if (frozen) freezeText.value = "✦ 布局已缓存";
      else {
        const remain = Math.max(graphT0 + FREEZE_SECONDS * 1000, interactT0 + REFREEZE_SECONDS * 1000) - now;
        freezeText.value = Math.max(0, Math.ceil(remain / 1000)) + "s 后冻结";
      }
    } else {
      freezeText.value = "✦ 布局已缓存";
    }
    // 鼠标不在画布上（且没有悬停、无需补画）→ 彻底停帧：不摇摆也不重绘，CPU 归零
    if (!(simulate && !frozen) && mouse.sx < -100 && hoverInfo.value === null && !needsDraw) {
      idle = true;
      freezeText.value = "✦ 布局已缓存 · 鼠标移入摇摆";
      cancelAnimationFrame(raf);
      return;
    }
  }
  raf = requestAnimationFrame(frame);
}

// 交互唤醒停帧的循环
function wakeLoop() {
  if (idle) {
    idle = false;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(frame);
  }
}

async function refreshGraph(force) {
  if (busy.value) return;
  busy.value = true;
  try {
    autoMsg.value = force ? "正在重建索引并更新图谱…" : "检测到资源变化，正在自动更新…";
    await loadData(true);
    refreshedAt.value = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    setTimeout(fitView, 300);
  } catch (e) { autoMsg.value = "刷新失败：" + e.message; }
  finally {
    busy.value = false;
    setTimeout(() => { autoMsg.value = ""; }, 4000);
  }
}

async function checkFingerprint() {
  if (checking || busy.value) return;
  checking = true;
  try {
    const r = await api("/api/fingerprint");
    if (lastFp.value && lastFp.value !== r.fingerprint) {
      await refreshGraph(false);
    } else {
      lastFp.value = r.fingerprint;
    }
  } catch {}
  finally { checking = false; }
}

function onMouseMove(e) {
  const w = toWorld(e);
  mouse.sx = w.sx; mouse.sy = w.sy;
  if (dragging) {
    cam.x -= (w.sx - dragLast.x) / cam.z;
    cam.y -= (w.sy - dragLast.y) / cam.z;
    dragLast.x = w.sx; dragLast.y = w.sy;
    return;
  }
  mouse.x = w.x; mouse.y = w.y;
  frozen = false; interactT0 = performance.now(); wakeLoop();
  let best = null, bestD = 1e9;
  for (const n of nodes) {
    const d = Math.hypot(n.x - mouse.x, n.y - mouse.y);
    if (d < Math.max(12, n.size * n.grow + 5) && d < bestD) { bestD = d; best = n; }
  }
  hoverInfo.value = best;
}
function onMouseDown(e) { if (e.button === 0) { dragging = true; const w = toWorld(e); dragLast.x = w.sx; dragLast.y = w.sy; } }
function onMouseUp() { dragging = false; }
function onLeave() { mouse.x = -9999; mouse.y = -9999; mouse.sx = -9999; mouse.sy = -9999; hoverInfo.value = null; dragging = false; wakeLoop(); }
function onWheel(e) {
  e.preventDefault();
  frozen = false; interactT0 = performance.now(); wakeLoop();
  const w = toWorld(e);
  const f = e.deltaY < 0 ? 1.12 : 1 / 1.12;
  cam.z = Math.max(0.05, Math.min(10, cam.z * f));
  cam.x = w.x - (w.sx - W / 2) / cam.z;
  cam.y = w.y - (w.sy - H / 2) / cam.z;
}

// 全画布正交空间网格：横竖线铺满整个画面（屏幕空间，纯背景）
function buildGrid() {
  gridLines = [];
  const SP = 46;
  // 竖线
  for (let x = SP / 2; x < W; x += SP) {
    const pts = [];
    for (let y = -20; y <= H + 20; y += 22) pts.push([x, y]);
    gridLines.push(pts);
  }
  // 横线
  for (let y = SP / 2; y < H; y += SP) {
    const pts = [];
    for (let x = -20; x <= W + 20; x += 22) pts.push([x, y]);
    gridLines.push(pts);
  }
  // 交叉节点（装饰粒子锚点）
  gridNodes = [];
  for (let y = SP / 2; y < H; y += SP) {
    for (let x = SP / 2; x < W; x += SP) {
      gridNodes.push({ x, y, phase: rand(0, Math.PI * 2) });
    }
  }
}

// 时空弯曲网格：网格线向鼠标"引力井"凹陷（鼠标 = 质量点）
/** 鼠标不在画布上时网格是静态的：预渲染成位图，每帧只贴图，省掉重描上千条线段。 */
let gridCache = null;
function buildGridCache() {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(W * dpr));
  c.height = Math.max(1, Math.round(H * dpr));
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.strokeStyle = "rgba(96,168,255,0.10)";
  g.lineWidth = 1;
  for (const line of gridLines) {
    g.beginPath();
    for (let i = 0; i < line.length; i++) { if (i === 0) g.moveTo(line[i][0], line[i][1]); else g.lineTo(line[i][0], line[i][1]); }
    g.stroke();
  }
  for (const n of gridNodes) {
    g.fillStyle = "rgba(150,205,255,0.55)";
    g.beginPath(); g.arc(n.x, n.y, 1.5, 0, Math.PI * 2); g.fill();
  }
  gridCache = c;
}
function drawGridCached(t) {
  if (mouse.sx > -100) { drawGrid(t); return; } // 鼠标在画布上：引力井弯曲需要实时重描
  if (gridCache === null) buildGridCache();
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(gridCache, 0, 0);
  ctx.restore();
}

function drawGrid(t) {
  const R = 250, STR = 34;
  const mx = mouse.sx, my = mouse.sy;
  ctx.lineWidth = 1;
  for (const line of gridLines) {
    ctx.beginPath();
    for (let i = 0; i < line.length; i++) {
      const px = line[i][0], py = line[i][1];
      const dx = px - mx, dy = py - my;
      const d2 = dx * dx + dy * dy;
      let x = px, y = py;
      if (d2 < R * R && d2 > 0.01) {
        const d = Math.sqrt(d2);
        const pull = 1 - d / R;
        const bend = pull * pull * STR;
        x = px - (dx / d) * bend;
        y = py - (dy / d) * bend;
      }
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  // 引力透镜光晕 + 事件视界环
  if (mx > -100) {
    const g = ctx.createRadialGradient(mx, my, 0, mx, my, R);
    g.addColorStop(0, "rgba(2,12,34,0.30)");
    g.addColorStop(0.65, "rgba(2,12,34,0.12)");
    g.addColorStop(1, "rgba(2,12,34,0)");
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(mx, my, R, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "rgba(120,200,255,0.28)";
    ctx.beginPath(); ctx.arc(mx, my, 20, 0, Math.PI * 2); ctx.stroke();
  }
  // 交叉节点装饰粒子：锚在网格交叉点，随弯曲移动，微光闪烁
  for (const n of gridNodes) {
    const dx = n.x - mx, dy = n.y - my;
    const d2 = dx * dx + dy * dy;
    let x = n.x, y = n.y, boost = 0;
    if (d2 < R * R && d2 > 0.01) {
      const d = Math.sqrt(d2);
      const pull = 1 - d / R;
      const bend = pull * pull * STR;
      x -= (dx / d) * bend;
      y -= (dy / d) * bend;
      boost = pull * pull * 2.6;
    }
    const tw = 0.5 + 0.5 * Math.sin(t * 0.0022 + n.phase);
    ctx.fillStyle = "rgba(150,205,255," + (0.4 + 0.3 * tw).toFixed(2) + ")";
    ctx.beginPath(); ctx.arc(x, y, 1.5 + boost, 0, Math.PI * 2); ctx.fill();
  }
}

function resize() {
  const c = canvasRef.value;
  if (!c) return;
  dpr = Math.min(2, window.devicePixelRatio || 1);
  W = c.clientWidth; H = c.clientHeight;
  c.width = W * dpr; c.height = H * dpr;
  ctx = c.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  buildGrid();
  gridCache = null;
  needsDraw = true;
  wakeLoop();
}
function resetLayout() {
  for (const n of nodes) { n.x = W * 0.5 + rand(-W * 0.4, W * 0.4); n.y = H * 0.5 + rand(-H * 0.4, H * 0.4); n.vx = 0; n.vy = 0; }
  simulate = true; didSave = false; fromCache = false;
  frozen = false; graphT0 = performance.now(); interactT0 = graphT0;
  setTimeout(fitView, 50);
}

onMounted(() => {
  resize();
  window.addEventListener("resize", resize);
  loadData(true).then(() => {
    setTimeout(fitView, 300);
    checkFingerprint(); // 建立指纹基线
  });
  graphT0 = performance.now();
  raf = requestAnimationFrame(frame);
  pollTimer = setInterval(checkFingerprint, 20000);
  window.__KG = () => ({
    nodes: nodes.map(n => ({ id: n.id, label: n.label, kind: n.kind, x: +n.x.toFixed(2), y: +n.y.toFixed(2), size: n.size, grow: +n.grow.toFixed(3) })),
    mouse: { x: Math.round(mouse.x), y: Math.round(mouse.y) },
    frozen,
    simulate,
    fromCache,
    saved: didSave,
    version: LAYOUT_VERSION,
    frames: frameCount,
    perf: { layout: +perf.layout.toFixed(1), grow: +perf.grow.toFixed(1), coll: +perf.coll.toFixed(1), draw: +perf.draw.toFixed(1),
      bg: +(perf.pBg || 0).toFixed(2), grid: +(perf.pGrid || 0).toFixed(2), part: +(perf.pPart || 0).toFixed(2),
      sway: +(perf.pSway || 0).toFixed(2), edge: +(perf.pEdge || 0).toFixed(2), node: +(perf.pNode || 0).toFixed(2),
      label: +(perf.pLabel || 0).toFixed(2) },
    cam: { x: +cam.x.toFixed(0), y: +cam.y.toFixed(0), z: +cam.z.toFixed(3) },
  });
});
onUnmounted(() => { running = false; cancelAnimationFrame(raf); window.removeEventListener("resize", resize); clearInterval(pollTimer); });
</script>

<template>
  <div class="graph-wrap">
    <div v-if="loading" class="loading" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center">图谱构建中（加载 {{ nodeCount }} 个节点）…</div>
    <div v-else-if="err" class="err-banner" style="position:absolute;top:16px;left:50%;transform:translateX(-50%)">{{ err }}</div>
    <canvas ref="canvasRef" class="graph-canvas"
      @mousemove="onMouseMove" @mouseleave="onLeave" @mousedown="onMouseDown" @mouseup="onMouseUp" @wheel.prevent="onWheel"
    ></canvas>
    <div class="graph-hud">
      <span class="hud-num">{{ nodeCount }}</span>
      <span class="hud-unit">节点</span>
      <div class="hud-freeze">{{ freezeText }}</div>
    </div>
  </div>
</template>

<style scoped>
.graph-wrap { position: relative; flex: 1; min-height: 0; overflow: hidden; background: #04070f; }
.graph-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; cursor: crosshair; }
.graph-hud {
  position: absolute; top: 14px; right: 14px;
  display: flex; align-items: baseline; gap: 6px;
  padding: 8px 14px; border-radius: 999px;
  background: rgba(8, 16, 34, 0.55);
  border: 1px solid rgba(90, 140, 255, 0.22);
  backdrop-filter: blur(4px);
  color: #cfe0ff; font-size: 13px; user-select: none;
  box-shadow: 0 0 16px rgba(60, 120, 255, 0.10);
}
.hud-num { font-size: 17px; font-weight: 700; color: #6ee7ff; font-variant-numeric: tabular-nums; }
.hud-unit { color: #9fb4dd; font-size: 12px; }
.hud-freeze { font-size: 11px; color: #7fd4ff; margin-top: 2px; }
.hud-tip { margin-top: 10px; font-size: 11px; color: #6b7fae; }
</style>