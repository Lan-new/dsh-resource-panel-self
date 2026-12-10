/**
 * 资源库看板 · 技能管理（数据层）
 *
 * 只做本地文件操作，零外部依赖：
 *  - 用户技能根：<DSH_HOME>/skills（默认 ~/.dsh/skills），可启停 / 编辑 / 卸载 / 安装；
 *  - 其他来源（只读展示）：已装插件自带 skills/、~/.agents/skills、DSH 内置技能目录；
 *  - 可安装货源：<DSH_HOME>/plugins/dsh-skill-mall/catalog/pack（技能商城随包精选）。
 *
 * 启停语义与 dsh-skill-mall 完全一致：改写 SKILL.md 的前置元数据
 * `disable-model-invocation` 与 `user-invocable`，正文与其他字段逐字保留。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

const SKILL_FILE = "SKILL.md";
/** 技能名只允许安全字符，避免路径穿越（目录名 / 扁平 .md 文件名）。 */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
/** 复制技能包时跳过的条目。 */
const COPY_SKIP = new Set([".git", "node_modules", ".DS_Store", "__pycache__", ".venv", ".trash"]);
/** 单次保存上限（SKILL.md 正常只有几十 KB）。 */
const MAX_SAVE_BYTES = 1024 * 1024;
/** 详情最多读取的字节数。 */
const MAX_DETAIL_BYTES = 1024 * 1024;

export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), ".dsh");
}

/** 用户技能根（唯一可写的技能目录）。 */
export function userSkillsRoot() {
  return path.join(dshHome(), "skills");
}

/** 技能商城随包精选货源目录（可能不存在）。 */
function packRoot() {
  return path.join(dshHome(), "plugins", "dsh-skill-mall", "catalog", "pack");
}

export function isSkillName(name) {
  return typeof name === "string" && NAME_RE.test(name);
}

/** 子路径是否位于父路径内（含自身）。 */
function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// 前置元数据（YAML frontmatter）
// ---------------------------------------------------------------------------

function stripQuotes(value) {
  const text = String(value).trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

function scalar(value) {
  const text = stripQuotes(value);
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  return text;
}

/**
 * 解析 SKILL.md 的 YAML 前置元数据。
 * 只支持技能实际会用到的子集：`key: value`、`|` / `>` 块、注释与布尔字面量。
 * 解析失败不抛错，返回 present:false 由上层决定如何提示。
 */
export function parseFrontmatter(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const lines = src.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return { present: false, data: {}, body: src, block: "", bodyOffset: 0 };
  }
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") { end = i; break; }
  }
  if (end < 0) return { present: false, data: {}, body: src, block: "", bodyOffset: 0 };

  const blockLines = lines.slice(1, end);
  const data = {};
  for (let i = 0; i < blockLines.length; i += 1) {
    const line = blockLines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const key = match[1];
    const rest = match[2];
    if (/^[|>][-+]?$/.test(rest.trim())) {
      const chunk = [];
      let j = i + 1;
      for (; j < blockLines.length; j += 1) {
        if (blockLines[j].trim() !== "" && !/^\s/.test(blockLines[j])) break;
        chunk.push(blockLines[j].replace(/^\s{1,2}/, ""));
      }
      i = j - 1;
      data[key] = chunk.join(rest.trim().startsWith(">") ? " " : "\n").trim();
      continue;
    }
    data[key] = scalar(rest);
  }
  const body = lines.slice(end + 1).join("\n").replace(/^\n/, "");
  return { present: true, data, body, block: blockLines.join("\n"), bodyOffset: end + 1 };
}

function invocationOf(data) {
  return {
    modelInvocable: data["disable-model-invocation"] !== true,
    userInvocable: data["user-invocable"] !== false,
  };
}

/**
 * 反转技能调用开关：写入/移除 `disable-model-invocation` 与 `user-invocable`。
 * 其余前置元数据行与正文保持逐字不变（只做行的增删）。
 */
export function writeInvocation(text, invocation) {
  const parsed = parseFrontmatter(text);
  if (!parsed.present) throw new Error("该技能没有 YAML 前置元数据，无法启用/停用");
  const lines = parsed.block.split("\n");
  const wanted = [];
  if (!invocation.modelInvocable) wanted.push("disable-model-invocation: true");
  if (!invocation.userInvocable) wanted.push("user-invocable: false");
  const drops = new Set(["disable-model-invocation", "user-invocable"]);
  const kept = lines.filter((line) => {
    const match = /^([A-Za-z0-9_.-]+)\s*:/.exec(line);
    return !(match !== null && drops.has(match[1]));
  });
  const head = kept.join("\n").replace(/\n+$/, "");
  const block = [head, ...wanted].filter((part) => part !== "").join("\n");
  const original = String(text).replace(/^\uFEFF/, "");
  const rest = original.split(/\r?\n/).slice(parsed.bodyOffset).join("\n");
  return `---\n${block}\n---\n${rest}`;
}

// ---------------------------------------------------------------------------
// 读取条目
// ---------------------------------------------------------------------------

function safeListDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * 读取一个技能条目（目录内的 SKILL.md 或扁平 <name>.md）。
 * @param {string} target 目录或 .md 文件绝对路径。
 * @param {string} [sourceLabel] 来源说明。
 * @returns {object|null} 条目；无法读取时返回 null。
 */
function readSkillEntry(target, sourceLabel = "用户技能") {
  let isDir = false;
  try {
    isDir = fs.statSync(target).isDirectory();
  } catch {
    return null;
  }
  const file = isDir ? path.join(target, SKILL_FILE) : target;
  let text;
  let stat;
  try {
    stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const parsed = parseFrontmatter(text);
  const dirName = isDir ? path.basename(target) : path.basename(target, path.extname(target));
  const fmName = typeof parsed.data.name === "string" ? parsed.data.name.trim() : "";
  const inv = invocationOf(parsed.data);
  return {
    id: dirName,
    name: fmName !== "" ? fmName : dirName,
    description: typeof parsed.data.description === "string" ? parsed.data.description.replace(/\s+/g, " ").trim() : "",
    file,
    dir: isDir ? target : path.dirname(target),
    size: stat.size,
    mtime: stat.mtimeMs,
    flat: !isDir,
    source: sourceLabel,
    modelInvocable: inv.modelInvocable,
    userInvocable: inv.userInvocable,
    enabled: inv.modelInvocable || inv.userInvocable,
  };
}

/** 扫描一个技能根目录（扁平 .md 与目录都收）。 */
function scanRootInto(root, sourceLabel, out, seenFiles, skipIds) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const target = path.join(root, entry.name);
    try {
      if (entry.isDirectory()) {
        if (!fs.existsSync(path.join(target, SKILL_FILE))) continue;
      } else if (!(entry.isFile() && entry.name.toLowerCase().endsWith(".md"))) {
        continue;
      }
      const item = readSkillEntry(target, sourceLabel);
      if (item === null) continue;
      if (skipIds !== undefined && skipIds.has(item.id)) continue;
      const key = item.file.toLowerCase();
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      out.push(item);
    } catch {
      /* 单个条目失败不影响其它条目 */
    }
  }
}

export function listUserSkills() {
  const out = [];
  const seen = new Set();
  scanRootInto(userSkillsRoot(), "用户技能", out, seen);
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/**
 * 其他技能来源（只读）：插件自带 skills/、~/.agents/skills、DSH 内置目录。
 * 与用户技能同名（同 id）或同文件的条目跳过：用户技能目录优先，避免重复展示。
 * @param {object[]} [userEntries] 已列出的用户技能条目。
 */
export function listOtherSources(userEntries) {
  const entries = Array.isArray(userEntries) ? userEntries : [];
  const out = [];
  const seenFiles = new Set(entries.map((entry) => entry.file.toLowerCase()));
  const seenIds = new Set(entries.map((entry) => entry.id));
  const seen = {
    has: (key) => seenFiles.has(key),
    add: (key) => seenFiles.add(key),
  };
  const home = dshHome();

  // 1) 已安装插件自带的 skills/（例如 archify）
  for (const plugin of safeListDirs(path.join(home, "plugins"))) {
    scanRootInto(path.join(plugin, "skills"), "插件：" + path.basename(plugin), out, seen, seenIds);
  }

  // 2) profile 内 node_modules 里的插件包（含 @scope/pkg）
  for (const profile of safeListDirs(path.join(home, "profiles"))) {
    const nm = path.join(profile, "node_modules");
    for (const child of safeListDirs(nm)) {
      const pkgs = path.basename(child).startsWith("@") ? safeListDirs(child) : [child];
      for (const pkg of pkgs) {
        scanRootInto(path.join(pkg, "skills"), "插件：" + path.basename(pkg), out, seen, seenIds);
      }
    }
  }

  // 3) ~/.agents/skills（DSH 的用户级 agents 根，可能不存在）
  const agentsHome = process.env.DSH_AGENTS_HOME || path.join(os.homedir(), ".agents");
  scanRootInto(path.join(agentsHome, "skills"), "本机技能根", out, seen, seenIds);

  // 4) DSH 内置技能目录（宿主注入的环境变量，可能不存在）
  const bundled = process.env.DSH_BUNDLED_SKILL_DIR;
  if (typeof bundled === "string" && bundled.trim() !== "") {
    scanRootInto(bundled.trim(), "DSH 内置", out, seen, seenIds);
  }

  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** 技能商城随包精选（可安装）。 */
export function listPacks(installedIds) {
  const root = packRoot();
  const installed = installedIds instanceof Set ? installedIds : new Set(installedIds || []);
  const out = [];
  const seen = new Set();
  scanRootInto(
    root,
    "精选",
    out,
    seen,
  );
  return out.map((entry) => {
    const meta = readJson(path.join(root, entry.id, "mall.json"), {});
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      category: typeof meta.category === "string" ? meta.category : "",
      tags: Array.isArray(meta.tags) ? meta.tags.filter((tag) => typeof tag === "string") : [],
      author: typeof meta.author === "string" ? meta.author : "",
      version: typeof meta.version === "string" ? meta.version : "",
      installed: installed.has(entry.id),
    };
  });
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

/** 技能总览：用户技能 + 只读来源 + 可安装精选 + 计数。 */
export function listSkills() {
  const user = listUserSkills();
  const sources = listOtherSources(user);
  const packs = listPacks(new Set(user.map((item) => item.id)));
  const enabled = user.filter((item) => item.enabled).length;
  return {
    root: userSkillsRoot(),
    user,
    sources,
    packs,
    counts: {
      user: user.length,
      enabled,
      disabled: user.length - enabled,
      readOnly: sources.length,
      packs: packs.length,
      installable: packs.filter((pack) => !pack.installed).length,
    },
  };
}

/** 按 id 查找条目：用户技能优先，其次只读来源。 */
export function findSkill(id) {
  if (!isSkillName(id)) throw new Error("非法技能名：" + String(id));
  const user = listUserSkills().find((item) => item.id === id);
  if (user !== undefined) return { ...user, readOnly: false };
  const other = listOtherSources(listUserSkills()).find((item) => item.id === id);
  if (other !== undefined) return { ...other, readOnly: true };
  throw new Error("技能不存在：" + id);
}

/** 技能详情：正文、前置元数据、目录内文件清单。 */
export function skillDetail(id) {
  const entry = findSkill(id);
  const readLimit = Math.min(MAX_DETAIL_BYTES, Math.max(0, entry.size));
  let content = "";
  try {
    const fd = fs.openSync(entry.file, "r");
    try {
      const buf = Buffer.alloc(readLimit);
      const read = fs.readSync(fd, buf, 0, readLimit, 0);
      content = buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    throw new Error("读取 SKILL.md 失败：" + (error && error.message ? error.message : String(error)));
  }
  const parsed = parseFrontmatter(content);
  let files = [];
  try {
    if (fs.statSync(entry.dir).isDirectory()) {
      files = fs
        .readdirSync(entry.dir, { withFileTypes: true })
        .filter((child) => !child.name.startsWith("."))
        .slice(0, 200)
        .map((child) => ({ name: child.name, dir: child.isDirectory() }));
    }
  } catch {
    /* 目录不可读时忽略文件清单 */
  }
  return {
    ...entry,
    content,
    truncated: entry.size > readLimit,
    frontmatter: parsed.data,
    body: parsed.body,
    files,
  };
}

/** 启用/停用用户技能（改写前置元数据）。 */
export function toggleSkill(id, enabled) {
  const entry = findSkill(id);
  if (entry.readOnly) throw new Error("这是插件/内置技能，属于只读来源；如需改动请复制到用户技能目录");
  const text = fs.readFileSync(entry.file, "utf8");
  const next = writeInvocation(
    text,
    enabled ? { modelInvocable: true, userInvocable: true } : { modelInvocable: false, userInvocable: false },
  );
  fs.writeFileSync(entry.file, next, "utf8");
  return { ok: true, id, enabled, file: entry.file };
}

/** 保存 SKILL.md 全文（仅用户技能）。 */
export function saveSkill(id, content) {
  if (typeof content !== "string" || content.trim() === "") throw new Error("内容为空");
  if (Buffer.byteLength(content, "utf8") > MAX_SAVE_BYTES) {
    throw new Error("内容超出上限（1MB）");
  }
  const entry = findSkill(id);
  if (entry.readOnly) throw new Error("这是插件/内置技能，属于只读来源；不能直接改写");
  const parsed = parseFrontmatter(content);
  if (!parsed.present) throw new Error("缺少 YAML 前置元数据（文件必须以 --- 开头）");
  const fmName = typeof parsed.data.name === "string" ? parsed.data.name.trim() : "";
  if (fmName !== "" && fmName !== entry.name) {
    throw new Error(`前置元数据 name 必须保持为 "${entry.name}"`);
  }
  const description = typeof parsed.data.description === "string" ? parsed.data.description.trim() : "";
  if (description === "") throw new Error("前置元数据缺少 description");
  fs.writeFileSync(entry.file, content, "utf8");
  return { ok: true, id, file: entry.file, size: Buffer.byteLength(content, "utf8") };
}

/** 卸载用户技能：移入 <skills>/.trash/<时间戳>-<id>，可手工恢复。 */
export function uninstallSkill(id) {
  const entry = findSkill(id);
  if (entry.readOnly) throw new Error("这是插件/内置技能，属于只读来源；不能在这里卸载");
  const root = userSkillsRoot();
  const trash = path.join(root, ".trash");
  fs.mkdirSync(trash, { recursive: true });
  const stamp = Date.now();
  const base = path.join(trash, stamp + "-" + entry.id);
  let target = base;
  for (let n = 1; fs.existsSync(target); n += 1) target = base + "-" + n;
  if (entry.flat) {
    fs.renameSync(entry.file, target + ".md");
    return { ok: true, id, trashed: target + ".md" };
  }
  fs.renameSync(entry.dir, target);
  return { ok: true, id, trashed: target };
}

/** 从技能商城随包精选安装一个技能。 */
export function installPack(id, overwrite = false) {
  if (!isSkillName(id)) throw new Error("非法技能名：" + String(id));
  const source = path.join(packRoot(), id);
  if (!fs.existsSync(path.join(source, SKILL_FILE))) throw new Error("精选条目不存在：" + id);
  const root = userSkillsRoot();
  fs.mkdirSync(root, { recursive: true });
  const targetDir = path.join(root, id);
  const targetFlat = path.join(root, id + ".md");
  if (fs.existsSync(targetDir) || fs.existsSync(targetFlat)) {
    if (!overwrite) throw new Error(`技能 "${id}" 已安装；如需覆盖请先卸载`);
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    if (fs.existsSync(targetFlat)) fs.rmSync(targetFlat, { force: true });
  }
  copyTree(source, targetDir);
  return { ok: true, id, file: path.join(targetDir, SKILL_FILE) };
}

/**
 * 递归复制（不使用 fs.cpSync：Windows + Node 22 在 ~/.dsh/skills 下会 EIO）。
 */
function copyTree(source, target) {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    const resolved = fs.statSync(source);
    if (resolved.isDirectory()) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    return;
  }
  if (!stat.isDirectory()) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    return;
  }
  fs.mkdirSync(target, { recursive: true });
  for (const child of fs.readdirSync(source, { withFileTypes: true })) {
    if (COPY_SKIP.has(child.name)) continue;
    copyTree(path.join(source, child.name), path.join(target, child.name));
  }
}

/** 在资源管理器中打开技能所在目录。 */
export function revealSkill(id) {
  const entry = findSkill(id);
  return new Promise((resolve) => {
    try {
      // explorer.exe 打开目录后常以退出码 1 结束，用 exit code 判定会误报失败；
      // 因此 detached 启动、只关心 spawn 本身是否成功。
      const child = spawn("explorer.exe", [entry.dir], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", (error) => resolve({ ok: false, error: error.message }));
      child.unref();
      resolve({ ok: true, dir: entry.dir });
    } catch (error) {
      resolve({ ok: false, error: error && error.message ? error.message : String(error) });
    }
  });
}
