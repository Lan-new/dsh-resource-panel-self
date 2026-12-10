/**
 * PPT/PPTX → PDF 转换引擎探测与调用。
 *
 * 依次尝试（任一成功即返回）：
 *   1. LibreOffice：soffice.exe --headless --convert-to pdf（环境变量 SOFFICE_PATH 优先）
 *   2. PowerPoint 兼容 COM 自动化：WPS Office / Microsoft PowerPoint 均注册
 *      PowerPoint.Application；WPS 另有原生 KWPP.Application。
 *
 * 之所以要探测：原实现硬编码 LibreOffice 路径，机器上没装时，
 * execFile 直接抛 `spawn ... soffice.exe ENOENT`，PPT 预览整条链路失效。
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** COM 转换脚本（由本模块通过 PowerShell 调用）。 */
const COM_SCRIPT = path.join(__dirname, "ppt2pdf-com.ps1");

/** LibreOffice 常见安装位置；SOFFICE_PATH 环境变量优先级最高。 */
const SOFFICE_CANDIDATES = [
  process.env.SOFFICE_PATH,
  "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
  "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
  "D:\\Program Files\\LibreOffice\\program\\soffice.exe",
  "D:\\LibreOffice\\program\\soffice.exe",
  "C:\\LibreOffice\\program\\soffice.exe",
];

/** Windows PowerShell 绝对路径（COM 自动化必须走 Windows 内置的 powershell.exe）。 */
function powershellPath() {
  const root = process.env.SystemRoot || "C:\\Windows";
  const full = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return fs.existsSync(full) ? full : "powershell.exe";
}

/** 探测可用的 LibreOffice，返回可执行文件路径或 null。 */
export function findSoffice() {
  for (const candidate of SOFFICE_CANDIDATES) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

/** 运行一个子进程，失败时带上 stderr 关键行。 */
function run(exe, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const lines = String(stderr || "").trim().split(/\r?\n/).filter(Boolean);
          const detail = lines.slice(-8).join(" | ").slice(0, 1200);
          const e = new Error((err.message || String(err)) + (detail ? " :: " + detail : ""));
          e.stderr = stderr;
          e.stdout = stdout;
          return reject(e);
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      });
  });
}

/** LibreOffice 路径：转换到临时目录后取回产物。 */
async function convertWithSoffice(soffice, src, dst, timeoutMs) {
  const jobDir = path.join(path.dirname(dst), "jobs");
  fs.mkdirSync(jobDir, { recursive: true });
  const profile = path.join(path.dirname(dst), "profile");
  fs.mkdirSync(profile, { recursive: true });
  const profileUrl = "file:///" + profile.replace(/\\/g, "/").replace(/ /g, "%20");
  await run(soffice, ["--headless", "-env:UserInstallation=" + profileUrl, "--convert-to", "pdf", "--outdir", jobDir, src], timeoutMs);
  const generated = path.join(jobDir, path.basename(src).replace(/\.(pptx|ppt)$/i, "") + ".pdf");
  if (!fs.existsSync(generated)) throw new Error("LibreOffice 未生成 PDF：" + generated);
  fs.renameSync(generated, dst);
}

/**
 * 准备可安全执行的 PowerShell 脚本路径。
 *
 * Windows PowerShell 5.1 读取 .ps1 时：有 UTF-8 BOM → 按 UTF-8 解码；无 BOM →
 * 按系统 ANSI 代码页（本机 936/GBK）解码。若脚本含中文且无 BOM，中文字节会被错解，
 * 甚至吃掉后一行的换行符，使 `$deck = ...Open(...)` 整行变成上一行注释的一部分，
 * 表现为“Open 返回 null、SaveAs 报 null 引用”。脚本本体已改为纯 ASCII；
 * 这里再做一道保险：万一以后又被写成非 ASCII 无 BOM，就把内容补上 BOM 另存执行。
 */
function scriptForExecution() {
  const buf = fs.readFileSync(COM_SCRIPT);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let asciiOnly = true;
  for (const byte of buf) { if (byte >= 0x80) { asciiOnly = false; break; } }
  if (hasBom || asciiOnly) return COM_SCRIPT;
  const safePath = COM_SCRIPT.replace(/\.ps1$/, ".bom.ps1");
  fs.writeFileSync(safePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]));
  return safePath;
}

/** COM 路径：WPS Office / Microsoft PowerPoint 的演示文稿自动化。 */
async function convertWithCom(src, dst, timeoutMs) {
  if (!fs.existsSync(COM_SCRIPT)) throw new Error("缺少转换脚本 " + COM_SCRIPT);
  const script = scriptForExecution();
  await run(powershellPath(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Src", src, "-Dst", dst], timeoutMs);
  if (!fs.existsSync(dst)) throw new Error("COM 自动化未生成 PDF：" + dst);
}

/**
 * 判断 COM 失败是否值得重试：自动化实例刚启动/正在退出时的偶发错误
 * （实测首次调用偶发 "NonInteractive mode ... Read and Prompt" / RPC 忙）。
 */
function isRetryableComError(message) {
  return /NonInteractive|Read and Prompt|Call was rejected|被调用方拒绝|Server execution failed|RPC_E_|0x8001010A|0x80010001|0x80010108|0x800706BA|0x800706BE/i.test(message);
}

/**
 * 转换队列：同一时刻只跑一次（COM 自动化实例不适合并发），
 * 后来的请求排队等待，避免并发时互相打断。
 */
let queue = Promise.resolve();

/**
 * 把 PPT/PPTX 转成 PDF（会真实写出 dst 文件）。
 * @param {string} src 源文件绝对路径
 * @param {string} dst 目标 PDF 绝对路径
 * @param {{timeoutMs?: number, retries?: number}} [options] 单个引擎的超时（默认 180s）与 COM 重试次数
 * @returns {Promise<{engine: string, exe?: string}>} 实际生效的引擎
 */
export function convertPptToPdf(src, dst, options = {}) {
  const task = queue.then(() => convertPptToPdfInner(src, dst, options), () => convertPptToPdfInner(src, dst, options));
  // 队列自身不能因为单次失败而中断
  queue = task.then(() => undefined, () => undefined);
  return task;
}

async function convertPptToPdfInner(src, dst, options = {}) {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const retries = options.retries ?? 1;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const failures = [];

  const soffice = findSoffice();
  if (soffice !== null) {
    try {
      await convertWithSoffice(soffice, src, dst, timeoutMs);
      return { engine: "libreoffice", exe: soffice };
    } catch (e) {
      failures.push("LibreOffice(" + soffice + "): " + (e && e.message ? e.message : String(e)));
    }
  } else {
    failures.push("LibreOffice: 未安装（可安装 LibreOffice，或用环境变量 SOFFICE_PATH 指定 soffice.exe）");
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      await convertWithCom(src, dst, timeoutMs);
      return { engine: "powerpoint-com" };
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      failures.push("WPS/PowerPoint COM 自动化" + (attempt > 0 ? "（第 " + (attempt + 1) + " 次尝试）" : "") + ": " + message);
      if (attempt >= retries || !isRetryableComError(message)) break;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  throw new Error("PPT 转 PDF 失败，已尝试所有引擎：\n  - " + failures.join("\n  - "));
}
