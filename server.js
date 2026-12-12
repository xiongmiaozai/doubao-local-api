'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

// Packaged as a single executable with Node's Single Executable Application
// (SEA) support. Inside a SEA there is no script file on disk, so assets and
// the writable data directory have to be resolved differently.
let sea = null;
try {
  const candidate = require('node:sea');
  if (candidate && typeof candidate.isSea === 'function' && candidate.isSea()) sea = candidate;
} catch {
  sea = null;
}
const IS_SEA = Boolean(sea);
const BASE_DIR = IS_SEA ? path.dirname(process.execPath) : __dirname;

const PORT = Number.parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '127.0.0.1';
// PUBLIC_MODE=1 hardens the service for exposure through a public HTTPS proxy.
// Local-only usage stays exactly the same when it is not set.
const PUBLIC_MODE = process.env.PUBLIC_MODE === '1';
// 鉴权策略：
//   public       → PUBLIC_MODE，一律校验
//   always       → DOUBAO_REQUIRE_AUTH=1，连本机也校验
//   local-bypass → 默认，本机 127.0.0.1 免鉴权，局域网/外网来源必须带 key
const AUTH_MODE = PUBLIC_MODE
  ? 'public'
  : (process.env.DOUBAO_REQUIRE_AUTH === '1' ? 'always' : 'local-bypass');
// 兼容旧语义：是否对所有请求强制校验（不含「本机放行」策略）
const REQUIRE_AUTH = AUTH_MODE !== 'local-bypass';
const TRUST_PROXY = process.env.DOUBAO_TRUST_PROXY === '1';
const PUBLIC_RPM = Number.parseInt(process.env.DOUBAO_PUBLIC_RPM || '20', 10);
const ENV_API_KEY = process.env.DOUBAO_LOCAL_API_KEY || '';
const NO_BROWSER = process.env.NO_BROWSER === '1' || PUBLIC_MODE;
const DEFAULT_MODEL = process.env.DOUBAO_MODEL || '';
const DEFAULT_EFFORT = process.env.DOUBAO_EFFORT || '';
const PERMISSION_MODE = process.env.DOUBAO_PERMISSION_MODE || 'ask_risky';
// 超时默认全部关闭（0 = 不限制），请求会一直跑到上游自己结束。
// 代价：CLI 卡死时会一直占着该 provider 的队列，只能靠控制台「重启」清理。
// 需要时可以用环境变量重新打开：
//   DOUBAO_TIMEOUT_MS=600000        单次对话总上限
//   DOUBAO_SIMPLE_TIMEOUT_MS=45000  列模型/查登录态这类轻量命令上限
//   DOUBAO_STREAM_IDLE_MS=120000    流式请求连续无输出多久算卡死
const TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_TIMEOUT_MS || '0', 10);
// 没有这一层的话，一个挂住的 CLI 会一直占着队列直到进程被重启。
const SIMPLE_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_SIMPLE_TIMEOUT_MS || '0', 10);
const STREAM_IDLE_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_STREAM_IDLE_MS || '0', 10);
const DEFAULT_CWD = path.resolve(process.env.DOUBAO_WORKDIR || process.cwd());
const DATA_DIR = path.join(BASE_DIR, 'data');
// 密钥库固定在用户目录下，源码运行与打包 exe 共用同一份。
// 之前它跟着 BASE_DIR 走，换个启动方式就等于换了一套密钥（401 的根源）。
const KEY_HOME = process.env.DOUBAO_DATA_DIR || path.join(os.homedir(), '.doubao-local-api');
const KEYS_FILE = path.join(KEY_HOME, 'keys.json');
const LEGACY_KEY_FILE = path.join(KEY_HOME, 'api-key.txt');
// 历史密钥文件位置：exe 同目录 data/、仓库根 data/。首次启动合并迁移一次。
const LEGACY_KEYS_FILES = [
  path.join(DATA_DIR, 'keys.json'),
  path.join(BASE_DIR, '..', 'data', 'keys.json'),
];
const INDEX_FILE = path.join(BASE_DIR, 'public', 'index.html');
const INDEX_ASSET = 'public/index.html';
// 新版控制台（/v2）。同样要进 SEA assets，否则打包后 exe 里读不到文件、只能回落旧控制台。
const CONSOLE_V2_FILE = path.join(BASE_DIR, 'public', 'console-v2.html');
const CONSOLE_V2_ASSET = 'public/console-v2.html';

const VERSION = '1.10.0';
const STARTED_AT = Date.now();
// 请求体上限与 /api/info 共用同一个值，避免文档/展示与实际行为漂移。
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

// 服务运行开关。控制台的「停止服务」是软停止：进程保留、页面继续可用，
// 只是 /v1/* 拒绝新请求——否则进程一退出，网页就再也发不出「启动」请求了。
let serviceRunning = true;
let shuttingDown = false;

// 控制台展示用的运行指标与最近请求。
const stats = {
  requests: 0,
  chats: 0,
  modelLists: 0,
  errors: 0,
  inflight: 0,
  recent: [],
  lastError: null,
};

function recordRequest(entry) {
  stats.recent.unshift(entry);
  if (stats.recent.length > 50) stats.recent.length = 50;
}

// 内存日志：控制台「日志」页直接读它，不用去翻控制台窗口。
const LOG_LIMIT = 500;
const logBuffer = [];
let logSeq = 0;

function toLogText(part) {
  if (typeof part === 'string') return part;
  if (part instanceof Error) return part.stack || part.message;
  try {
    return JSON.stringify(part);
  } catch {
    return String(part);
  }
}

function recordLog(level, parts) {
  const message = parts.map(toLogText).join(' ').replace(/\u001b\[[0-9;]*m/g, '');
  logBuffer.push({ id: ++logSeq, ts: Date.now(), level, message });
  if (logBuffer.length > LOG_LIMIT) logBuffer.splice(0, logBuffer.length - LOG_LIMIT);
}

for (const [level, method] of [['info', 'log'], ['warn', 'warn'], ['error', 'error']]) {
  const original = console[method].bind(console);
  console[method] = (...parts) => {
    recordLog(level, parts);
    original(...parts);
  };
}

// The console page ships as a SEA asset inside the packaged exe, and as a
// plain file when running from source.
// /v2 控制台。源码运行读磁盘文件，SEA 打包后从内嵌 asset 取——
// 与 readIndexHtml 同一套回落顺序，保证 exe 与服务里看到的是同一份页面。
function readConsoleV2Html() {
  try {
    return fs.readFileSync(CONSOLE_V2_FILE, 'utf8');
  } catch (error) {
    if (sea) {
      try {
        return sea.getAsset(CONSOLE_V2_ASSET, 'utf8');
      } catch {
        // fall through
      }
    }
    return null;
  }
}

function readIndexHtml() {
  try {
    return fs.readFileSync(INDEX_FILE, 'utf8');
  } catch (error) {
    if (sea) {
      try {
        return sea.getAsset(INDEX_ASSET, 'utf8');
      } catch {
        // fall through to the message below
      }
    }
    return `<!doctype html><meta charset="utf-8"><title>doubao-local-api</title>
<body style="font-family:system-ui;padding:32px;line-height:1.7">
<h1>控制台页面缺失</h1>
<p>找不到 public/index.html，API 仍可用：<code>http://127.0.0.1:${PORT}/v1</code></p>
</body>`;
  }
}

// Multiple API keys live in one local file. "active" is the one the console
// uses for quick tests; every enabled key is accepted by /v1/*.
let keyStore = { keys: [], activeId: '' };

function makeKeyEntry(key, label) {
  return {
    id: `kid_${crypto.randomBytes(8).toString('hex')}`,
    key,
    label: typeof label === 'string' ? label.trim().slice(0, 80) : '',
    createdAt: new Date().toISOString(),
    enabled: true,
  };
}

function normalizeKeyEntry(raw) {
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `kid_${crypto.randomBytes(8).toString('hex')}`,
    key: String(raw.key || ''),
    label: typeof raw.label === 'string' ? raw.label.slice(0, 80) : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    enabled: raw.enabled !== false,
  };
}

function publicKeyEntry(entry) {
  return { ...entry };
}

// 密钥文件的外部修改时间。手工改过 keys.json 后，靠它触发重新加载，
// 否则下一次「生成/删除密钥」会用内存快照把外部改动整份覆盖掉。
let keysFileMtime = 0;

function keysFileStamp() {
  try {
    return fs.statSync(KEYS_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

function readKeyStoreFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.keys)) {
      return {
        keys: parsed.keys.filter((k) => k && typeof k.key === 'string' && k.key).map(normalizeKeyEntry),
        activeId: typeof parsed.activeId === 'string' ? parsed.activeId : '',
      };
    }
  } catch {
    // 文件缺失或不是合法 JSON：当作没有
  }
  return null;
}

// 本进程内被显式删除的密钥值。写盘时的合并逻辑要跳过它们，
// 否则「删掉的密钥」会被磁盘上的旧副本又加回来。
const deletedKeyValues = new Set();

// 写盘。默认会先把磁盘上已有、内存里没有的密钥合并进来：
// 多个实例同时运行（或手工编辑 keys.json）时，避免用内存快照整份覆盖，
// 导致其它实例新增的密钥凭空消失。清空全部密钥才传 { skipMerge: true }。
function saveKeyStore(options = {}) {
  fs.mkdirSync(path.dirname(KEYS_FILE), { recursive: true });
  if (!options.skipMerge) {
    const disk = readKeyStoreFile(KEYS_FILE);
    if (disk) {
      for (const entry of disk.keys) {
        if (deletedKeyValues.has(entry.key)) continue;
        if (keyStore.keys.some((k) => k.key === entry.key || k.id === entry.id)) continue;
        keyStore.keys.push(entry);
      }
    }
  }
  keyStore.keys = keyStore.keys.filter((k) => !deletedKeyValues.has(k.key));
  fs.writeFileSync(KEYS_FILE, JSON.stringify(keyStore, null, 2), { encoding: 'utf8', mode: 0o600 });
  keysFileMtime = keysFileStamp();
}

function loadKeyStore() {
  try {
    fs.mkdirSync(path.dirname(KEYS_FILE), { recursive: true });
    const current = readKeyStoreFile(KEYS_FILE);
    if (current) {
      keyStore = current;
    } else {
      // 新位置还没有密钥库：把历史目录里的密钥一次性合并过来，避免“密钥消失”。
      const merged = { keys: [], activeId: '' };
      for (const legacyFile of LEGACY_KEYS_FILES) {
        if (path.resolve(legacyFile) === path.resolve(KEYS_FILE)) continue;
        const old = readKeyStoreFile(legacyFile);
        if (!old) continue;
        for (const entry of old.keys) {
          if (!merged.keys.some((k) => k.key === entry.key)) merged.keys.push(entry);
        }
        if (!merged.activeId) merged.activeId = old.activeId;
      }
      if (merged.keys.length) {
        keyStore = merged;
        saveKeyStore();
        console.log(`已合并历史密钥到 ${KEYS_FILE}（共 ${merged.keys.length} 个）`);
      }
    }
    // One-time migration from the old single-key file.
    if (fs.existsSync(LEGACY_KEY_FILE)) {
      const legacy = fs.readFileSync(LEGACY_KEY_FILE, 'utf8').trim();
      if (legacy && !keyStore.keys.some((k) => k.key === legacy)) {
        const entry = makeKeyEntry(legacy, '迁移密钥');
        keyStore.keys.push(entry);
        if (!keyStore.activeId) keyStore.activeId = entry.id;
        saveKeyStore();
      }
      try { fs.rmSync(LEGACY_KEY_FILE, { force: true }); } catch { /* keep going */ }
    }
    // activeId 指向已删除/已禁用的密钥时自动纠正，避免 currentApiKey() 静默变空。
    if (keyStore.activeId) {
      const active = keyStore.keys.find((k) => k.id === keyStore.activeId);
      if (!active || !active.enabled) {
        const fallback = keyStore.keys.find((k) => k.enabled);
        keyStore.activeId = fallback ? fallback.id : '';
      }
    }
    if (!keyStore.activeId && keyStore.keys.length) {
      const fallback = keyStore.keys.find((k) => k.enabled);
      if (fallback) keyStore.activeId = fallback.id;
    }
  } catch (error) {
    console.error(`读取密钥存储失败：${error.message}`);
    keyStore = { keys: [], activeId: '' };
  }
  keysFileMtime = keysFileStamp();
}

// 外部（编辑器 / 脚本 / 另一个实例）改过 keys.json 时重新加载。
function reloadKeyStoreIfChanged() {
  const stamp = keysFileStamp();
  if (stamp && stamp !== keysFileMtime) loadKeyStore();
}

loadKeyStore();

function validKeys() {
  const list = keyStore.keys.filter((k) => k.enabled).map((k) => k.key);
  if (ENV_API_KEY) list.push(ENV_API_KEY);
  return list;
}

function activeKey() {
  const active = keyStore.keys.find((k) => k.id === keyStore.activeId && k.enabled);
  return active ? active.key : '';
}

function currentApiKey() {
  return ENV_API_KEY || activeKey() || '';
}

function apiKeySource() {
  if (ENV_API_KEY) return 'env';
  if (keyStore.keys.length) return 'file';
  return 'none';
}

// A publicly reachable instance must never run without authentication.
if (PUBLIC_MODE && !currentApiKey()) {
  console.error('PUBLIC_MODE=1 时必须先配置 API Key（DOUBAO_LOCAL_API_KEY 或 data/keys.json），服务拒绝启动。');
  process.exit(1);
}

const rateBuckets = new Map();
function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function rateLimited(req) {
  if (!PUBLIC_MODE || !Number.isFinite(PUBLIC_RPM) || PUBLIC_RPM <= 0) return false;
  const ip = clientIp(req);
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start >= 60_000) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
    if (rateBuckets.size > 1000) rateBuckets.clear();
  }
  bucket.count += 1;
  return bucket.count > PUBLIC_RPM;
}

// 每个 provider 一条串行队列：同一个 CLI 的账号一般只有一个活跃实例，
// 但不同 provider 是各自独立的子进程，不该互相堵住。
const queues = new Map();
// 超时全部关掉之后，这里是唯一能看出「有请求卡了多久」的地方。
// /api/stats 会把它暴露出来，控制台据此判断要不要手动重启。
const runningTasks = new Map();

function enqueueFor(key, task, label = '') {
  const queuedAt = Date.now();
  const prev = queues.get(key) || Promise.resolve();
  const wrapped = () => {
    const waited = Date.now() - queuedAt;
    // 排队超过 5 秒说明上游正忙（或卡住），打一条日志，否则前端只看到「没反应」。
    if (waited > 5000) console.warn(`上游 ${key} 排队 ${Math.round(waited / 1000)} 秒后才开始执行`);
    runningTasks.set(key, { label, startedAt: Date.now(), waitedMs: waited });
    return Promise.resolve()
      .then(task)
      .finally(() => runningTasks.delete(key));
  };
  const run = prev.then(wrapped, wrapped);
  queues.set(key, run.catch(() => {}));
  return run;
}

// 正在执行/排队的任务快照。elapsedMs 很大就说明这个上游卡住了。
function runningSnapshot() {
  return [...runningTasks.entries()].map(([providerId, item]) => ({
    provider: providerId,
    label: item.label,
    elapsedMs: Date.now() - item.startedAt,
    waitedMs: item.waitedMs,
  }));
}

// In a packaged build process.execPath is our own exe, which cannot host
// another script, so locate the real node.exe used by the global npm install.
function resolveNodeBinary() {
  if (process.env.DOUBAO_NODE) return process.env.DOUBAO_NODE;
  if (!IS_SEA) return process.execPath;
  const { execFileSync } = require('node:child_process');
  try {
    const out = execFileSync('where.exe', ['node.exe'], { encoding: 'utf8', windowsHide: true });
    const found = out.split(/\r?\n/).map((line) => line.trim()).find((line) => line && fs.existsSync(line));
    if (found) return found;
  } catch {
    // `where` unavailable or node not on PATH, try the default install path.
  }
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const fallback = path.join(programFiles, 'nodejs', 'node.exe');
  return fs.existsSync(fallback) ? fallback : null;
}

function quoteShellArg(value) {
  return /[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

// A missing CLI must read as a setup problem, not as a raw "spawn EINVAL".
function cliLaunchError(provider, error) {
  const code = error && error.code;
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EINVAL') {
    return Object.assign(new Error(provider.installHint), { status: 503, cause: error });
  }
  return Object.assign(error, { status: error.status || 502 });
}

// On Windows spawn() throws synchronously for an unusable command path, so the
// async 'error' handler alone never sees a missing CLI.
function spawnCli(provider, args, options) {
  const bin = provider.bin();
  if (!bin) throw Object.assign(new Error(provider.installHint), { status: 503 });
  const full = bin.prefixArgs && bin.prefixArgs.length ? [...bin.prefixArgs, ...args] : args;
  try {
    return spawn(bin.command, bin.quoteArgs ? full.map(quoteShellArg) : full, {
      ...options,
      shell: bin.shell,
    });
  } catch (error) {
    throw cliLaunchError(provider, error);
  }
}

// ===========================================================================
// Provider 抽象层
//
// 服务本体（/v1 路由、SSE 封装、鉴权、密钥库、限流、日志、生命周期）跟具体
// 是哪个 CLI 无关。凡是强绑定某个 CLI 的东西，全部收敛成下面的一个对象：
//
//   id / label / installHint     路由前缀与展示信息
//   bin()                        → { command, prefixArgs, shell, quoteArgs }
//   available()                  → CLI 是否已安装
//   chatArgs(ctx)                → 对话参数（prompt 走 stdin）
//   parseLine(line)              → 单行 JSON 帧，非 JSON 返回 null
//   deltaText(frame)             → 流式增量文本
//   frameText(frame)             → 结果帧正文
//   frameSessionId(frame)        → 会话 id（多轮 --resume 用）
//   modelsArgs() / parseModels() → 列模型
//   authArgs()                   → 检查登录态
//
// 新增一个 CLI = 往 PROVIDERS 里加一项，上层代码一行不用改。
// 刻意保持单文件：SEA 单可执行文件不支持 require 相对模块。
// ===========================================================================

// 每个 provider 只探测一次可执行路径，进程内缓存（改环境变量需重启）。
function doubaoBin() {
  const override = process.env.DOUBAO_CLI;
  if (override) return { command: override, prefixArgs: [], shell: false };
  if (process.platform !== 'win32') return { command: 'doubao', prefixArgs: [], shell: false };

  // npm global installs put a .cmd shim in %APPDATA%\npm. Spawning node with
  // the launcher directly avoids cmd.exe quoting problems.
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const launcher = path.join(base, 'npm', 'node_modules', '@bytedance', 'doubao-cli', 'scripts', 'run.cjs');
  if (fs.existsSync(launcher)) {
    const nodeBin = resolveNodeBinary();
    if (nodeBin) return { command: nodeBin, prefixArgs: [launcher], shell: false };
    // No node.exe visible: fall back to running the shim through the shell.
    return { command: launcher, prefixArgs: [], shell: false };
  }
  return { command: 'doubao.cmd', prefixArgs: [], shell: true, quoteArgs: true };
}

function doubaoAvailable(bin) {
  try {
    if (!bin) return false;
    if (bin.shell) {
      const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      return fs.existsSync(path.join(base, 'npm', 'doubao.cmd'))
        || fs.existsSync(path.join(base, 'npm', 'doubao.ps1'));
    }
    return path.isAbsolute(bin.command) ? fs.existsSync(bin.command) : true;
  } catch {
    return false;
  }
}

// ===========================================================================
// CLI 检测与一键安装
//
// 控制台只需要回答两件事：本机到底有没有豆包 CLI？没有能不能直接装好？
//
// 检测刻意分两层，因为它们的失败原因完全不同：
//   1) npm 包（launcher）→ %APPDATA%\npm\node_modules\@bytedance\doubao-cli
//   2) 原生运行时        → %LOCALAPPDATA%\doubao_cli\app\current\doubao.exe
// 包里的 postinstall 负责下载运行时。断网时会出现「包装上、运行时没下来」，
// 这时如果只报「已安装」，用户会对着一个必然报错的网关排查半天。
//
// 安装是长任务（要下载几十 MB 的运行时），所以不占用请求：
// POST 开任务拿 id，前端轮询任务状态读日志。
// ===========================================================================
const CLI_PACKAGE = '@bytedance/doubao-cli';
const CLI_INSTALL_LOG_MAX = 600;

function safeExists(target) {
  try {
    return Boolean(target) && fs.existsSync(target);
  } catch {
    return false;
  }
}

function readJsonVersion(file) {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return pkg && pkg.version ? String(pkg.version) : '';
  } catch {
    return '';
  }
}

function appDataDir(kind) {
  if (kind === 'local') {
    return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  }
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
}

// 只做路径拼接，不碰文件系统：调用方自己用 safeExists 判断。
function cliPaths() {
  const win = process.platform === 'win32';
  const manifests = [];
  const shims = [];
  let binary = '';

  if (win) {
    const npmDir = path.join(appDataDir('roaming'), 'npm');
    manifests.push(path.join(npmDir, 'node_modules', CLI_PACKAGE, 'package.json'));
    shims.push(path.join(npmDir, 'doubao.cmd'), path.join(npmDir, 'doubao.ps1'));
    binary = path.join(appDataDir('local'), 'doubao_cli', 'app', 'current', 'doubao.exe');
  } else if (process.platform === 'darwin') {
    for (const root of ['/usr/local/lib', '/opt/homebrew/lib']) {
      manifests.push(path.join(root, 'node_modules', CLI_PACKAGE, 'package.json'));
    }
    shims.push('/usr/local/bin/doubao', '/opt/homebrew/bin/doubao');
    binary = path.join(os.homedir(), 'Library', 'Application Support', 'doubao_cli', 'app', 'current', 'doubao');
  } else {
    for (const root of ['/usr/local/lib', '/usr/lib', path.join(os.homedir(), '.local', 'lib')]) {
      manifests.push(path.join(root, 'node_modules', CLI_PACKAGE, 'package.json'));
    }
    shims.push('/usr/local/bin/doubao');
    binary = path.join(
      process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
      'doubao_cli', 'app', 'current', 'doubao',
    );
  }
  return { manifests, shims, binary };
}

// npm 的启动方式跟 doubao 一样要挑：Windows 上直接 spawn('npm') 会 EINVAL。
// 优先 node + npm-cli.js（没有 cmd.exe 的引号问题），退而用 .cmd shim 走 shell。
let npmRuntimeCache = null;
function npmRuntime() {
  if (npmRuntimeCache) return npmRuntimeCache;

  const nodeBin = resolveNodeBinary();
  const win = process.platform === 'win32';
  const scripts = [];
  const shims = [];

  if (win) {
    const programFiles = [
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    ];
    for (const base of programFiles) {
      scripts.push(path.join(base, 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    }
    const npmDir = path.join(appDataDir('roaming'), 'npm');
    scripts.push(path.join(npmDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    shims.push(path.join(npmDir, 'npm.cmd'));
  } else {
    scripts.push('/usr/local/lib/node_modules/npm/bin/npm-cli.js');
    scripts.push('/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js');
    shims.push('/usr/local/bin/npm', '/opt/homebrew/bin/npm');
  }

  const script = nodeBin ? scripts.find(safeExists) : null;
  const shim = shims.find(safeExists);

  let runtime = null;
  if (script) runtime = { command: nodeBin, prefixArgs: [script], shell: false, source: 'npm-cli.js' };
  else if (shim) runtime = { command: shim, prefixArgs: [], shell: true, quoteArgs: true, source: 'shim' };
  else if (!win) runtime = { command: 'npm', prefixArgs: [], shell: false, source: 'path' };

  // npm 自己的版本藏在包元数据里，读文件比跑子进程快得多。
  const versionFiles = [];
  if (script) versionFiles.push(path.join(path.dirname(script), '..', 'package.json'));
  versionFiles.push(path.join(appDataDir('roaming'), 'npm', 'node_modules', 'npm', 'package.json'));
  const version = versionFiles.map(readJsonVersion).find(Boolean) || '';

  npmRuntimeCache = runtime ? { ...runtime, missing: false, version } : { missing: true, version: '' };
  return npmRuntimeCache;
}

function resetCliCaches() {
  for (const provider of Object.values(PROVIDERS)) provider._bin = null;
  npmRuntimeCache = null;
}

function cliDetect() {
  const provider = defaultProvider();
  const paths = cliPaths();
  const override = process.env.DOUBAO_CLI || '';

  const manifest = paths.manifests.find(safeExists) || '';
  const packageVersion = manifest ? readJsonVersion(manifest) : '';
  const shim = paths.shims.find(safeExists) || '';
  const runtimePresent = safeExists(paths.binary);
  const installed = provider.available();
  const npm = npmRuntime();
  const nodeBin = resolveNodeBinary();

  // ready   → 网关能把请求交出去
  // broken  → npm 包在，但原生运行时没下来，调用必然失败
  // missing → 两样都没有
  let state = 'missing';
  if (installed) state = override || runtimePresent ? 'ready' : 'broken';

  const blocked = override
    ? '已用 DOUBAO_CLI 指定 CLI 路径，安装不会覆盖它。要重装请先去掉该环境变量。'
    : npm.missing
      ? '未找到 npm：请先安装 Node.js（自带 npm）后重试。'
      : '';

  return {
    ok: true,
    provider: provider.id,
    label: provider.label,
    package: CLI_PACKAGE,
    state,
    installed,
    version: packageVersion,
    command: (provider.bin() || {}).command || '',
    command_line: (() => {
      const bin = provider.bin() || {};
      if (!bin.command) return '';
      const args = bin.prefixArgs || [];
      return args.length ? `${bin.command} ${args.join(' ')}` : bin.command;
    })(),
    manifest,
    shim,
    runtime: { expected: paths.binary, present: runtimePresent },
    override,
    npm: npm.missing
      ? { available: false }
      : { available: true, version: npm.version, command: npm.command, source: npm.source },
    node: { path: nodeBin || '', version: process.version },
    can_install: !blocked,
    blocked_reason: blocked,
    install_command: `npm install -g "${CLI_PACKAGE}"`,
    login_command: 'doubao login',
    install: cliInstallJob ? cliInstallSnapshot(cliInstallJob) : { state: 'idle' },
  };
}

let cliInstallJob = null;

function appendCliLog(job, text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    job.lines.push(line.length > 800 ? `${line.slice(0, 800)}…` : line);
  }
  if (job.lines.length > CLI_INSTALL_LOG_MAX) {
    job.dropped += job.lines.length - CLI_INSTALL_LOG_MAX;
    job.lines.splice(0, job.lines.length - CLI_INSTALL_LOG_MAX);
  }
}

function cliInstallSnapshot(job) {
  return {
    id: job.id,
    state: job.state,
    package: CLI_PACKAGE,
    target: job.target,
    command: job.display,
    started_at: new Date(job.startedAt).toISOString(),
    elapsed_ms: Date.now() - job.startedAt,
    finished_at: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
    code: job.code,
    error: job.error,
    dropped_lines: job.dropped,
    log: job.lines.join('\n'),
  };
}

function cliRequestError(message, status) {
  return Object.assign(new Error(message), { status });
}

// 安装子进程的环境：从服务进程继承，但必须摘掉 NODE_OPTIONS。
// 它经常被宿主注入 --require（各类运行时 shim），一路传给 npm 会让
// node 在启动阶段就退出（表现为「npm 退出码 5、没有任何输出」），
// 用户看到的是「点了安装没反应」。证书路径则保留，它不影响执行。
function npmInstallEnv() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  env.npm_config_loglevel = 'info';
  env.npm_config_fund = 'false';
  env.npm_config_audit = 'false';
  env.npm_config_progress = 'false';
  return env;
}

function startCliInstall(options = {}) {
  if (cliInstallJob && cliInstallJob.state === 'running') {
    throw cliRequestError('已经有一个安装任务在跑，等它结束或先取消。', 409);
  }
  if (process.env.DOUBAO_CLI) {
    throw cliRequestError('已用 DOUBAO_CLI 指定 CLI 路径，安装不会覆盖它。要重装请先去掉该环境变量。', 400);
  }
  const npm = npmRuntime();
  if (npm.missing) throw cliRequestError('未找到 npm：请先安装 Node.js（自带 npm）后再试。', 503);

  const targetVersion = typeof options.version === 'string' ? options.version.trim() : '';
  if (targetVersion && !/^[0-9A-Za-z.\-]{1,32}$/.test(targetVersion)) {
    throw cliRequestError('version 只能包含数字、字母、点和横线。', 400);
  }
  const target = targetVersion ? `${CLI_PACKAGE}@${targetVersion}` : CLI_PACKAGE;

  const args = ['install', '--global', target, '--no-fund', '--no-audit', '--progress=false'];
  const registry = typeof options.registry === 'string' ? options.registry.trim() : '';
  if (registry) {
    if (!/^https?:\/\/[^\s"']+$/.test(registry)) throw cliRequestError('registry 必须是 http(s) 地址。', 400);
    args.push('--registry', registry);
  }

  const full = npm.prefixArgs && npm.prefixArgs.length ? [...npm.prefixArgs, ...args] : args;
  const display = `npm ${args.join(' ')}`;

  const job = {
    id: crypto.randomBytes(6).toString('hex'),
    state: 'running',
    startedAt: Date.now(),
    finishedAt: 0,
    code: null,
    error: '',
    target,
    display,
    lines: [],
    dropped: 0,
    buffer: '',
    child: null,
  };
  cliInstallJob = job;
  appendCliLog(job, `$ ${display}`);

  let child;
  try {
    child = spawn(npm.command, npm.quoteArgs ? full.map(quoteShellArg) : full, {
      shell: npm.shell,
      windowsHide: true,
      env: npmInstallEnv(),
    });
  } catch (error) {
    job.state = 'failed';
    job.finishedAt = Date.now();
    job.error = error.message;
    appendCliLog(job, `无法启动 npm：${error.message}`);
    throw cliRequestError(`无法启动 npm：${error.message}`, 500);
  }

  job.child = child;
  // 一次安装要下载几十 MB 运行时，正常 1-3 分钟。设个上限，
  // 免得网络半死时任务永远停在 running，按钮一直转圈且无法再次安装。
  job.watchdog = setTimeout(() => {
    if (job.state !== 'running') return;
    job.state = 'failed';
    job.error = '安装超时（超过 10 分钟未完成），已中止。可重试或到终端手动执行。';
    job.finishedAt = Date.now();
    appendCliLog(job, `— ${job.error}`);
    if (job.child && job.child.pid) {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(job.child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        try { job.child.kill('SIGTERM'); } catch {}
      }
    }
  }, 10 * 60 * 1000);
  if (job.watchdog.unref) job.watchdog.unref();
  const feed = (chunk) => {
    job.buffer += chunk;
    const parts = job.buffer.split(/\r?\n/);
    job.buffer = parts.pop() || '';
    appendCliLog(job, parts.join('\n'));
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', feed);
  child.stderr.on('data', feed);

  child.on('error', (error) => {
    job.error = error.message;
    appendCliLog(job, `npm 运行失败：${error.message}`);
  });

  child.on('close', (code) => {
    if (job.watchdog) { clearTimeout(job.watchdog); job.watchdog = null; }
    job.code = code;
    job.finishedAt = Date.now();
    job.child = null;
    if (job.buffer.trim()) appendCliLog(job, job.buffer);
    job.buffer = '';
    if (job.state === 'cancelled') {
      appendCliLog(job, `— 安装已取消（退出码 ${code}）`);
      return;
    }
    // 新版 CLI 已落盘：清掉进程内缓存的路径，让下一次调用用新命令。
    resetCliCaches();
    if (code !== 0) {
      job.state = 'failed';
      job.error = job.error || `npm 退出码 ${code}`;
      // npm 一行都没输出就退出，几乎不是包本身的问题，而是环境先挡住了
      // （网络被拦、registry 不可达、沙箱限制）。这时把「怎么自己查」写清楚，
      // 比只报一个退出码有用。
      if (!job.lines.length || job.lines.length <= 1) {
        job.error += '：npm 没有输出就退出了，多半是网络或 registry 被拦。把日志标题旁的命令复制到终端执行，可看到详细报错。';
      }
      appendCliLog(job, `— 安装失败：${job.error}`);
      return;
    }
    const probe = cliDetect();
    if (probe.state === 'ready') {
      job.state = 'done';
      appendCliLog(job, `— 安装完成：${probe.label}${probe.version ? ` ${probe.version}` : ''} 已就绪，下一步执行 ${probe.login_command}`);
    } else if (probe.state === 'broken') {
      job.state = 'failed';
      job.error = 'npm 包已装好，但原生运行时没下载成功（postinstall 失败）。多半是网络中断，重试一次即可。';
      appendCliLog(job, `— ${job.error}`);
    } else {
      job.state = 'failed';
      job.error = 'npm 返回成功但仍检测不到 CLI：确认 npm 全局 bin 在 PATH 上，或重启本服务后再试。';
      appendCliLog(job, `— ${job.error}`);
    }
    console.log(`[cli-install] ${job.state} code=${code} target=${target}`);
  });

  console.log(`[cli-install] 开始 ${display}`);
  return cliInstallSnapshot(job);
}

function cancelCliInstall() {
  const job = cliInstallJob;
  if (!job) throw cliRequestError('没有安装任务。', 404);
  // 已经结束的任务只做「收起」：日志留在控制台后台没有意义，
  // 但用户不该为了清掉一块旧日志去重启服务。
  if (job.state !== 'running') {
    cliInstallJob = null;
    return { state: 'idle' };
  }
  job.state = 'cancelled';
  job.finishedAt = Date.now();
  if (job.watchdog) { clearTimeout(job.watchdog); job.watchdog = null; }
  const child = job.child;
  if (!child) {
    appendCliLog(job, '— 安装已取消');
    return cliInstallSnapshot(job);
  }
  // npm 会再 fork 出子进程（postinstall 的 node），必须按进程树杀，
  // 否则原生命令会变成孤儿继续下载，下一次安装直接撞文件锁。
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try { child.kill('SIGTERM'); } catch {}
  }
  appendCliLog(job, '— 已请求取消，正在终止 npm 进程树');
  return cliInstallSnapshot(job);
}

const doubaoProvider = {
  id: 'doubao',
  label: '豆包 CLI',
  ownedBy: 'doubao-cli',
  installHint: '未找到豆包 CLI：请先执行 npm install -g "@bytedance/doubao-cli" 并完成 doubao login，然后重启本服务',

  bin() {
    if (!this._bin) this._bin = doubaoBin();
    return this._bin;
  },

  available() {
    return doubaoAvailable(this.bin());
  },

  // '-p -' 让 prompt 从 stdin 进入：长对话不会撞 Windows 命令行长度上限，
  // 也免去引号转义。
  chatArgs({ cwd, format, model, effort, sessionId }) {
    const args = ['-C', cwd, '-p', '-', '--output-format', format];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (PERMISSION_MODE) args.push('--permission-mode', PERMISSION_MODE);
    if (sessionId) args.push('--resume', sessionId);
    return args;
  },

  parseLine(line) {
    return jsonLine(line);
  },

  deltaText(frame) {
    if (frame.type === 'stream_event' && frame.event && frame.event.type === 'content_block_delta') {
      const delta = frame.event.delta || {};
      return delta.text || delta.content || '';
    }
    return '';
  },

  frameText(frame) {
    return textFrom(frame.result);
  },

  frameSessionId(frame) {
    return typeof frame.session_id === 'string' ? frame.session_id : '';
  },

  modelsArgs() {
    return ['model', 'list', '--output-format', 'json'];
  },

  parseModels(raw) {
    for (const obj of collectJsonObjects(raw)) {
      const list = obj.models || obj.data || (obj.result && obj.result.models) || obj.result;
      if (Array.isArray(list) && list.length) return list;
      if (Array.isArray(obj) && obj.length) return obj;
    }
    return [];
  },

  authArgs() {
    return ['auth', 'status', '--verify'];
  },
};

const PROVIDERS = { [doubaoProvider.id]: doubaoProvider };

// 上游页要展示的并发通道。key 就是 enqueueFor 的 key——
// 每条通道各有一条独立串行队列，一条卡住不会拖住别的。
// 顺序 = 页面上「忙的时候谁先亮」的顺序，按使用频率排。
const UPSTREAM_LANES = [
  { key: 'doubao', label: '对话', note: '文本 · 模型列表' },
  { key: 'doubao-image', label: '图像', note: '豆包图像' },
  { key: 'doubao-video', label: '视频', note: '豆包视频' },
  { key: 'doubao-audio', label: '语音', note: '豆包语音' },
  { key: 'dreamina', label: '即梦', note: '画布出图' },
  { key: 'dreamina-video', label: '即梦视频', note: '' },
  { key: 'dreamina-audio', label: '即梦语音', note: '' },
];
const DEFAULT_PROVIDER_ID = (process.env.DOUBAO_PROVIDER || 'doubao').toLowerCase();

function defaultProvider() {
  return PROVIDERS[DEFAULT_PROVIDER_ID] || doubaoProvider;
}

// model 支持 "provider/model" 走指定上游；没有前缀就走默认 provider，
// 因此只传模型名的老客户端零改动。
function routeModel(rawModel) {
  const raw = typeof rawModel === 'string' ? rawModel.trim() : '';
  const slash = raw.indexOf('/');
  if (slash > 0) {
    const provider = PROVIDERS[raw.slice(0, slash).toLowerCase()];
    if (provider) return { provider, model: raw.slice(slash + 1) };
  }
  return { provider: defaultProvider(), model: raw };
}

// CLI 的模型清单里有两条纯数字 id（9 = Auto、4 = Doubao 2.1 Turbo），
// 对人几乎不可读。网关把它们改名成可读 id 对外暴露，数字本身降级成别名：
// 请求里写 auto / 9 / doubao-auto 都能到达上游 9，--model 透传的永远是上游数字 id。
const CHAT_MODEL_CANONICAL = {
  9: 'auto',
  4: 'doubao-2-1-turbo',
};
const CHAT_MODEL_ALIASES = {
  auto: '9',
  'doubao-auto': '9',
  'doubao-2-1-turbo': '4',
  'doubao-turbo': '4',
};
// 反查表：上游 id → 对外可用的所有写法（含数字本身，不含正式 id），用于 /v1/models 回填。
const CHAT_MODEL_NAMES = (() => {
  const acc = {};
  Object.keys(CHAT_MODEL_CANONICAL).forEach((id) => {
    acc[id] = new Set([id]);
  });
  Object.entries(CHAT_MODEL_ALIASES).forEach(([alias, id]) => {
    if (CHAT_MODEL_CANONICAL[id] === alias) return; // 正式 id 不算别名
    acc[id] = acc[id] || new Set();
    acc[id].add(alias);
  });
  return acc;
})();

function chatModelAlias(raw) {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id) return id;
  return CHAT_MODEL_ALIASES[id.toLowerCase()] || id;
}

// 上游数字 id → 对外可读 id；没有映射的原样返回。
function chatModelPublicId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id) return id;
  return CHAT_MODEL_CANONICAL[id] || id;
}

// 未知模型的代价太高：CLI 对不认识的 --model 只会以退出码 2 结束，日志里只有一行
// cli_task_failed，调用方完全看不出是模型名写错了。缓存里有清单就先挡下来，
// 缓存空着（还没拉过 /v1/models）就放行，不误伤。
function knownChatModel(provider, model) {
  const cached = modelCache.get(provider.id);
  if (!cached || !Array.isArray(cached.data) || !cached.data.length) return true;
  const want = String(model || '').trim().toLowerCase();
  if (!want) return true;
  const wantAlias = String(chatModelAlias(want)).toLowerCase();
  return cached.data.some((item) => {
    const id = String(item.id || '').toLowerCase();
    return id === want || id === wantAlias || String(chatModelPublicId(item.id)).toLowerCase() === want;
  });
}

function modelNotFoundError(provider, requested, cached) {
  const available = (cached && Array.isArray(cached.data) ? cached.data : [])
    .map((item) => chatModelPublicId(item.id))
    .filter(Boolean)
    .slice(0, 40);
  return mediaError(
    `没有这个模型：${requested}。豆包 CLI 只认 /v1/models 里的名字，写错会直接失败且不给原因。`,
    404,
    'model_not_found',
    {
      requested,
      provider: provider.id,
      available_models: available,
      hint: '把 model 换成 available_models 里任意一个；不确定就用 auto（由豆包自动选）。',
      models_url: '/v1/models',
    },
  );
}

// 控制台「上游」页用的状态快照。
function providerStatus() {
  const primary = defaultProvider().id;
  return Object.values(PROVIDERS).map((provider) => {
    const bin = provider.bin();
    return {
      id: provider.id,
      label: provider.label,
      command: bin ? bin.command : null,
      available: provider.available(),
      is_default: provider.id === primary,
      install_hint: provider.installHint,
    };
  });
}

// ---------- 媒体上游：即梦 dreamina-canvas ----------------------------------
// 豆包 CLI 的图片/视频/音频生成都藏在 agent 内置工具里（image_gen /
// video_generation / text_to_audio_plus），产物是 RichMediaCard + 短链，
// 网关拿不到结构化结果。即梦官方 CLI 支持 --non-interactive --format json，
// 能把「提交 → 等待 → 下载」串成一条可编程链路，所以媒体能力走它。
const MEDIA_DIR = path.join(KEY_HOME, 'media');
// 图片一般几十秒内出结果；视频要几分钟。默认给图片 3 分钟。
const MEDIA_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_MEDIA_TIMEOUT_MS || '180000', 10);
// 每次生成的积分上限（--credit-ceiling）。0 表示不设限，由 CLI 自己报价后再停。
const MEDIA_CREDIT_CEILING = Number.parseInt(process.env.DOUBAO_MEDIA_CREDIT_CEILING || '30', 10);
const MEDIA_IMAGE_MODEL = process.env.DOUBAO_IMAGE_MODEL || 'seedream_5.5';
// 图片生成走哪条上游：
//   doubao（默认）→ 豆包 CLI 内置 image_gen，产物是 CDN 链接，网关下载后转存
//   dreamina      → 即梦 CLI（保留，等即梦 CLI 后续开放再作为可选通道）
const MEDIA_IMAGE_PROVIDER = (process.env.DOUBAO_IMAGE_PROVIDER || 'doubao').toLowerCase();
// 豆包出图实测单张 40–60s，给足余量但必须有上限，避免堵死队列。
const MEDIA_IMAGE_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_IMAGE_TIMEOUT_MS || '300000', 10);
const MEDIA_IMAGE_MAX_BYTES = Number.parseInt(process.env.DOUBAO_IMAGE_MAX_BYTES || String(40 * 1024 * 1024), 10);
const MEDIA_PROJECT_ID = process.env.DOUBAO_MEDIA_PROJECT || '';
// 视频动辄几分钟，默认给 10 分钟，和 --wait 的上限对齐。
const MEDIA_VIDEO_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_VIDEO_TIMEOUT_MS || '600000', 10);
// 留空时交给 CLI 自己按 model ls 选默认模型，避免写死一个会过期的名字。
const MEDIA_VIDEO_MODEL = process.env.DOUBAO_VIDEO_MODEL || '';
const MEDIA_TTS_MODEL = process.env.DOUBAO_TTS_MODEL || '';
const MEDIA_TTS_VOICE = process.env.DOUBAO_TTS_VOICE || '';
// CLI 的规则：--scenario 不能单独出现，必须同时给 --model，否则本地校验就报
// "TTS scenario configuration does not include a non-empty model"。默认留空。
const MEDIA_TTS_SCENARIO = process.env.DOUBAO_TTS_SCENARIO || '';
const MEDIA_MUSIC_MODEL = process.env.DOUBAO_MUSIC_MODEL || '';
// TTS 一般十几秒内完成，实际同步返回音频字节。
const MEDIA_AUDIO_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_AUDIO_TIMEOUT_MS || '180000', 10);

// ---------- 媒体能力对外暴露成「模型」 ----------
// 背景：CLI 的 `model list` 只列对话模型（agent 大脑）；图片 / 视频 / 音频的底层
// 模型藏在 agent 内置工具（image_gen / video_generation / text_to_audio_plus）里，
// 既不接受 --model 也无法枚举。所以网关自己维护一层媒体模型 ID：
//   1) 出现在 /v1/models 里，客户端能像选模型一样选到；
//   2) 各媒体端点按 model 反查能力，把别名归一；
//   3) 这些 ID **绝不透传给 CLI 的 --model**（传了会被当成未知对话模型而报错）。
// `model` 在这里的语义是「声明要哪种能力」，底层具体用哪个图像模型由 CLI 工具决定。
const MEDIA_MODEL_IDS = {
  image: process.env.DOUBAO_IMAGE_MODEL_ID || 'doubao-image',
  imageEdit: process.env.DOUBAO_IMAGE_EDIT_MODEL_ID || 'doubao-image-edit',
  video: process.env.DOUBAO_VIDEO_MODEL_ID || 'doubao-video',
  tts: process.env.DOUBAO_TTS_MODEL_ID || 'doubao-tts',
  music: process.env.DOUBAO_MUSIC_MODEL_ID || 'doubao-music',
};
const MEDIA_MODEL_META = {
  image: { capability: 'image.generation', label: '豆包图像生成' },
  imageEdit: { capability: 'image.edit', label: '豆包图像编辑' },
  video: { capability: 'video.generation', label: '豆包视频生成' },
  tts: { capability: 'audio.speech', label: '豆包语音合成' },
  music: { capability: 'audio.music', label: '豆包音乐生成' },
};
// 别名表：既认网关起的名字，也认底层真实模型名和常见写法。
// 即梦的真实模型名（如 seedream_5.5）不在这里，走前缀匹配。
const MEDIA_MODEL_ALIASES = {
  'doubao-image': 'image',
  'doubao-image-gen': 'image',
  'doubao-image_gen': 'image',
  'doubao-seedream': 'image',
  'doubao-image-edit': 'imageEdit',
  'doubao-video': 'video',
  'doubao-video-gen': 'video',
  'doubao-tts': 'tts',
  'doubao-speech': 'tts',
  'doubao-music': 'music',
};

function mediaModelKind(raw) {
  const id = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!id) return null;
  if (MEDIA_MODEL_ALIASES[id]) return MEDIA_MODEL_ALIASES[id];
  // 允许 "doubao/doubao-image" 这类带上游前缀的写法。
  const slash = id.lastIndexOf('/');
  if (slash >= 0) {
    const tail = id.slice(slash + 1);
    if (MEDIA_MODEL_ALIASES[tail]) return MEDIA_MODEL_ALIASES[tail];
    if (/^seedream[\w.-]*$/.test(tail)) return 'image';
  }
  // seedream_5.5 / seedream-4.0 这类即梦底层模型名，语义上仍是「生成图片」。
  if (/^seedream[\w.-]*$/.test(id)) return 'image';
  return null;
}

function mediaModelEntries() {
  return Object.entries(MEDIA_MODEL_IDS).map(([kind, id]) => ({
    id,
    object: 'model',
    created: 0,
    owned_by: 'doubao',
    name: MEDIA_MODEL_META[kind].label,
    capability: MEDIA_MODEL_META[kind].capability,
    // 显式告诉客户端：这不是对话模型，别塞给 chat/completions。
    modality: kind === 'video' ? 'video' : (kind === 'tts' || kind === 'music' ? 'audio' : 'image'),
    endpoint: mediaEndpointFor(kind),
  }));
}

// 每种媒体能力对应的端点，报错和模型清单都从这里取，避免三处各写一份三元表达式。
function mediaEndpointFor(kind) {
  switch (kind) {
    case 'video': return '/v1/videos';
    case 'tts': return '/v1/audio/speech';
    case 'music': return '/v1/audio/music';
    case 'image':
    case 'imageEdit': return '/v1/images/generations';
    default: return null;
  }
}

// 媒体端点共享的模型校验：传了别的能力的模型就明确拒绝。
// 不校验的话，doubao-image 打到 /v1/videos 会被静默忽略并真的去生成视频——
// 既烧额度，又让人以为模型选择生效了。
function ensureMediaModel(rawModel, expectedKinds, currentEndpoint) {
  const kind = mediaModelKind(rawModel);
  if (!kind || expectedKinds.includes(kind)) return kind;
  const meta = MEDIA_MODEL_META[kind];
  throw mediaError(
    `模型 ${rawModel} 是${meta.label}，不能用在 ${currentEndpoint}`,
    400,
    'model_capability_mismatch',
    {
      capability: meta.capability,
      endpoint: mediaEndpointFor(kind),
      expected_capabilities: expectedKinds.map((k) => MEDIA_MODEL_META[k].capability),
      expected_models: expectedKinds.map((k) => MEDIA_MODEL_IDS[k]),
    },
  );
}

// 视频 / 音频也支持走豆包原生能力（实测可用）：
//   视频：doubao 视频生成 → 成片 CDN 短链 → 网关下载转存
//   音频：text_to_audio_plus（T2A）/ 音乐生成 → 音频 CDN 短链 → 转存
// provider 语义与图片一致：doubao（默认）或 dreamina（等即梦 CLI 开放时用）。
const MEDIA_VIDEO_PROVIDER = (process.env.DOUBAO_VIDEO_PROVIDER || 'doubao').toLowerCase();
const MEDIA_AUDIO_PROVIDER = (process.env.DOUBAO_AUDIO_PROVIDER || 'doubao').toLowerCase();
// 实测 5 秒 720P 约 3 分钟；更长的片子要更久，默认给 15 分钟。
const MEDIA_DOUBAO_VIDEO_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_NATIVE_VIDEO_TIMEOUT_MS || '900000', 10);
// 实测单段音频约 90 秒。
const MEDIA_DOUBAO_AUDIO_TIMEOUT_MS = Number.parseInt(process.env.DOUBAO_NATIVE_AUDIO_TIMEOUT_MS || '300000', 10);
const MEDIA_VIDEO_MAX_BYTES = Number.parseInt(process.env.DOUBAO_VIDEO_MAX_BYTES || String(300 * 1024 * 1024), 10);
const MEDIA_AUDIO_MAX_BYTES = Number.parseInt(process.env.DOUBAO_AUDIO_MAX_BYTES || String(100 * 1024 * 1024), 10);

function mediaError(message, status, type, details) {
  return Object.assign(new Error(message), { status, type, details });
}

// 即梦 CLI 由豆包桌面端下发到 connector_runtime，路径会随宿主更新变化，
// 所以按「环境变量 → 已知目录 → PATH」顺序探测，不写死单个路径。
function mediaCliCandidates() {
  const list = [];
  if (process.env.DREAMINA_CANVAS_BIN) list.push(process.env.DREAMINA_CANVAS_BIN);
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const runtime = path.join(localAppData, 'Doubao', 'User Data', 'Default', 'connector_runtime', 'artifacts');
  try {
    for (const name of fs.readdirSync(runtime)) {
      if (/^dreamina-canvas/i.test(name)) list.push(path.join(runtime, name));
    }
  } catch {
    // 宿主没装桌面端时这个目录不存在，交给后面的 PATH 探测。
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of ['dreamina-canvas', 'dreamina-canvas.exe']) {
      list.push(path.join(dir, name));
    }
  }
  return list;
}

let mediaCliResolved = null;
function findMediaCli() {
  if (mediaCliResolved !== null) return mediaCliResolved;
  mediaCliResolved = mediaCliCandidates().find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  }) || '';
  return mediaCliResolved;
}

// CLI 统一输出 {"schemaVersion":"2","ok":true,"data":...} 或 {"ok":false,"error":...}。
// stdout 可能混入提示行，所以从后往前找第一个能解析的 JSON 对象。
function parseMediaJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // 继续按行扫描
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{') && !lines[i].startsWith('[')) continue;
    try {
      return JSON.parse(lines[i]);
    } catch {
      // 这一行不是完整 JSON，继续往前找
    }
  }
  return null;
}

function runMediaCli(args, options = {}) {
  const bin = findMediaCli();
  if (!bin) {
    return Promise.reject(mediaError(
      '未找到即梦 CLI（dreamina-canvas）。它随豆包桌面端下发，也可以用 DREAMINA_CANVAS_BIN 指定路径。',
      503,
      'media_cli_missing',
    ));
  }
  const timeoutMs = options.timeoutMs === undefined ? MEDIA_TIMEOUT_MS : options.timeoutMs;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(bin, args, { windowsHide: true, env: process.env });
    // 长任务（视频）需要能中途取消，也要能从 stderr 读到受理回执，所以把句柄交出去。
    if (typeof options.onChild === 'function') {
      try { options.onChild(child); } catch { /* 回调自身出错不影响任务 */ }
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
      }, timeoutMs);
    }
    const finish = (code) => {
      if (timer) clearTimeout(timer);
      const json = parseMediaJson(stdout) || parseMediaJson(stderr);
      resolve({
        ok: code === 0 && Boolean(json && json.ok !== false),
        code,
        json,
        data: json && json.ok !== false ? json.data : undefined,
        error: json && json.error ? json.error : null,
        stdout,
        stderr,
        timedOut,
        elapsedMs: Date.now() - startedAt,
        bin,
      });
    };
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (typeof options.onStderr === 'function') {
        try { options.onStderr(String(chunk), stderr); } catch { /* 回调自身出错不影响任务 */ }
      }
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: false, code: -1, json: null, error: { message: error.message }, stdout, stderr, timedOut, elapsedMs: Date.now() - startedAt, bin });
    });
    child.on('close', (code) => finish(code));
  });
}

async function mediaCliVersion() {
  const result = await runMediaCli(['--version', '--format', 'json'], { timeoutMs: 15000 });
  if (result.json && result.json.ok) return result.json.data || {};
  // 某些版本 --version 只输出纯文本。
  const raw = (result.stdout || '').trim();
  return raw ? { version: raw.split(/\s+/).pop() } : {};
}

async function mediaAuthState() {
  // auth account 同时给出账号、会员状态与权益，比 auth status 信息更全。
  const result = await runMediaCli(['auth', 'account', '--format', 'json'], { timeoutMs: 20000 });
  if (result.json && result.json.ok) return { authorized: true, account: result.json.data || {} };
  const message = (result.error && result.error.message) || result.stderr.trim() || '未授权';
  return { authorized: false, error: message, code: result.error && result.error.code };
}

// 画布是生成结果的容器，必须有 projectId；未指定时用「当前画布」。
async function resolveMediaProjectId() {
  if (MEDIA_PROJECT_ID) return MEDIA_PROJECT_ID;
  const result = await runMediaCli(['canvas', 'current', '--format', 'json'], { timeoutMs: 20000 });
  const data = result.data || {};
  const project = data.project || data.canvas || data.current || data;
  const id = project && (project.projectId || project.id || project.project_id);
  if (!result.ok || !id) {
    throw mediaError(
      '还没有可用的即梦画布。请先在终端执行 `dreamina-canvas canvas create "本地API" --use`，或用 DOUBAO_MEDIA_PROJECT 指定画布 ID。',
      409,
      'media_project_missing',
      { cli_error: (result.error && result.error.message) || result.stderr.trim() || null },
    );
  }
  return id;
}

// 提交结果里 nodeId / resourceId 嵌在不同层级，递归收集比死记字段名稳。
function collectIds(value, keyPattern, out = []) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectIds(item, keyPattern, out);
    return out;
  }
  for (const [key, item] of Object.entries(value)) {
    if (keyPattern.test(key) && typeof item === 'string' && item && !out.includes(item)) out.push(item);
    else if (keyPattern.test(key) && Array.isArray(item)) {
      for (const entry of item) {
        if (typeof entry === 'string' && entry && !out.includes(entry)) out.push(entry);
      }
    } else if (item && typeof item === 'object') collectIds(item, keyPattern, out);
  }
  return out;
}

// 下载后按文件头判类型：CLI 的 resource get 不下发 URL，扩展名只能自己认。
function sniffMediaExtension(file) {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
  } catch {
    return { ext: '.bin', mime: 'application/octet-stream' };
  }
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return { ext: '.png', mime: 'image/png' };
  if (head[0] === 0xff && head[1] === 0xd8) return { ext: '.jpg', mime: 'image/jpeg' };
  if (head.slice(0, 4).toString('ascii') === 'RIFF' && head.slice(8, 12).toString('ascii') === 'WEBP') return { ext: '.webp', mime: 'image/webp' };
  // 豆包的音频产物是 WAV（RIFF....WAVE），不认这一条会落成 .bin。
  if (head.slice(0, 4).toString('ascii') === 'RIFF' && head.slice(8, 12).toString('ascii') === 'WAVE') return { ext: '.wav', mime: 'audio/wav' };
  if (head.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = head.slice(8, 12).toString('ascii');
    if (/^M4[AB]|^mp4a/.test(brand)) return { ext: '.m4a', mime: 'audio/mp4' };
    return { ext: '.mp4', mime: 'video/mp4' };
  }
  if (head.slice(0, 3).toString('ascii') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return { ext: '.mp3', mime: 'audio/mpeg' };
  return { ext: '.bin', mime: 'application/octet-stream' };
}

async function downloadMediaResource(resourceId, projectId, stem) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const temp = path.join(MEDIA_DIR, `${stem}.download`);
  const result = await runMediaCli([
    'resource', 'download', resourceId,
    '--project-id', projectId,
    '--output', temp,
    '--non-interactive', '--yes', '--format', 'json',
  ], { timeoutMs: Math.min(MEDIA_TIMEOUT_MS, 120000) });
  if (!result.ok || !fs.existsSync(temp)) {
    throw mediaError('产物下载失败', 502, 'media_download_failed', {
      resource_id: resourceId,
      cli_error: (result.error && result.error.message) || result.stderr.trim() || null,
    });
  }
  const { ext, mime } = sniffMediaExtension(temp);
  const finalName = `${stem}${ext}`;
  const finalPath = path.join(MEDIA_DIR, finalName);
  fs.renameSync(temp, finalPath);
  return { name: finalName, path: finalPath, mime, bytes: fs.statSync(finalPath).size };
}

// OpenAI 的 size 是 "1024x1024" 这种像素写法，即梦要的是比例 + 分辨率档位。
const MEDIA_RATIOS = [[1, 1], [16, 9], [9, 16], [4, 3], [3, 4], [2, 3], [3, 2], [21, 9]];
function sizeToRatio(size) {
  const raw = String(size || '').trim();
  if (!raw) return '';
  if (/^\d+:\d+$/.test(raw)) return raw;
  const match = raw.match(/^(\d+)\s*[x×*]\s*(\d+)$/i);
  if (!match) return '';
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) return '';
  const target = width / height;
  let best = MEDIA_RATIOS[0];
  let bestDiff = Infinity;
  for (const [w, h] of MEDIA_RATIOS) {
    const diff = Math.abs(w / h - target);
    if (diff < bestDiff) { bestDiff = diff; best = [w, h]; }
  }
  return `${best[0]}:${best[1]}`;
}

function sizeToResolution(size, fallback) {
  const match = String(size || '').match(/^(\d+)\s*[x×*]\s*(\d+)$/i);
  if (!match) return fallback;
  const longest = Math.max(Number(match[1]), Number(match[2]));
  if (!longest) return fallback;
  if (longest >= 2048) return '4K';
  if (longest >= 1536) return '2K';
  return '1K';
}

// 提交结果里拿到 nodeId 后，用 node show 找出它产出的 resourceId。
async function nodeResourceIds(nodeId, projectId) {
  const result = await runMediaCli([
    'node', 'show', '--node-id', nodeId, '--project-id', projectId, '--format', 'json',
  ], { timeoutMs: 30000 });
  if (!result.ok) return [];
  return collectIds(result.data, /^resourceIds?$/i);
}

function mediaPublicUrl(name) {
  const displayHost = HOST === '0.0.0.0' ? (localLanIp() || '127.0.0.1') : HOST;
  return `http://${displayHost}:${PORT}/media/${name}`;
}

// ============ 豆包原生出图（CLI 内置 image_gen） ============
// 实测：`-p` 非交互跑 image_gen 后，助手正文里会带一条 aka.doubaocdn.com 短链，
// GET 该短链 302 到签名 CDN 地址（有效期数月），可以正常下载。
// 所以这里不碰即梦，直接让豆包出图，再把链接抓下来转存到 MEDIA_DIR。

function buildDoubaoImagePrompt({ prompt, count, size }) {
  const lines = [
    `用 image_gen 生成 ${count} 张图片${count > 1 ? '，构图各不相同' : ''}。`,
    '',
    '主题描述：',
    String(prompt).trim(),
  ];
  if (size) lines.push('', `尺寸要求：${size}。`);
  lines.push(
    '',
    '输出要求（必须严格遵守）：',
    `生成完成后，只输出 ${count} 行，每行严格写成：IMAGE: <图片的完整 URL>`,
    '不要输出任何解释、标题、markdown 或额外文字。',
  );
  return lines.join('\n');
}

// 输出契约优先，其次 markdown 图片，最后兜底扫所有 http(s) 链接。
// agent 偶尔会无视契约写成自然语言，所以解析必须宽进严出。
const MEDIA_HOST_RE = /doubaocdn\.com|doubao\.com|byteimg\.com|imagex|tos-cn-|volces\.com|jianying\.com/i;
const MEDIA_EXT_BY_KIND = {
  image: /\.(png|jpe?g|webp|gif|avif)(\?|$)/i,
  video: /\.(mp4|mov|webm|m4v)(\?|$)/i,
  audio: /\.(wav|mp3|m4a|aac|ogg|flac)(\?|$)/i,
};
const MEDIA_CONTRACT_TAG = { image: 'IMAGE', video: 'VIDEO', audio: 'AUDIO' };

function isLikelyMediaUrl(url, kind = 'image') {
  const lower = String(url).toLowerCase();
  if (MEDIA_HOST_RE.test(lower)) return true;
  const ext = MEDIA_EXT_BY_KIND[kind] || MEDIA_EXT_BY_KIND.image;
  return ext.test(lower);
}

// 豆包出图/出视频/出音频都是同一套套路：正文里给一条 CDN 短链，
// 短链 302 到签名地址。区别只在契约标记（IMAGE / VIDEO / AUDIO）。
function extractMediaUrls(text, kind = 'image') {
  const raw = String(text || '');
  const out = [];
  const push = (value) => {
    const clean = String(value || '').trim().replace(/[)\]},.;:!?]+$/, '');
    if (!/^https?:\/\//i.test(clean)) return;
    if (!isLikelyMediaUrl(clean, kind)) return;
    if (!out.includes(clean)) out.push(clean);
  };
  const tag = MEDIA_CONTRACT_TAG[kind] || 'IMAGE';
  const contract = new RegExp(`${tag}\\s*[:：]\\s*\\S+|MEDIA\\s*[:：]\\s*\\S+`, 'gi');
  for (const line of raw.match(contract) || []) {
    push(line.replace(/^[A-Za-z]+\s*[:：]\s*/, ''));
  }
  if (!out.length) {
    for (const match of raw.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) push(match[1]);
  }
  if (!out.length) {
    for (const match of raw.matchAll(/https?:\/\/[^\s"'<>()[\]，。]+/gi)) push(match[0]);
  }
  return out;
}

function extractImageUrls(text) {
  return extractMediaUrls(text, 'image');
}

function openMediaRequest(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(target);
    } catch {
      return reject(mediaError('图片 URL 不合法', 400, 'invalid_request_error', { url: target }));
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return reject(mediaError('图片 URL 只支持 http(s)', 400, 'invalid_request_error', { url: target }));
    }
    const client = url.protocol === 'https:' ? https : http;
    const request = client.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; doubao-local-api)', Accept: 'image/*,*/*' },
    }, (response) => {
      resolve({ status: response.statusCode || 0, headers: response.headers, stream: response, url: url.toString() });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('请求图片地址超时')));
    request.on('error', (error) => {
      reject(mediaError(`访问图片地址失败：${error.message || error.code || '未知错误'}`, 502, 'media_download_failed', {
        url: target,
        error_name: error.name || null,
        error_code: error.code || null,
        error_stack: String(error.stack || '').split('\n').slice(0, 4).join(' | ') || null,
      }));
    });
  });
}

async function fetchMediaBuffer(target, { timeoutMs = 45000, maxBytes = MEDIA_IMAGE_MAX_BYTES, redirects = 4 } = {}) {
  let current = target;
  for (let hop = 0; hop <= redirects; hop += 1) {
    const { status, headers, stream, url } = await openMediaRequest(current, timeoutMs);
    if (status >= 300 && status < 400 && headers.location) {
      stream.destroy();
      current = new URL(headers.location, url).toString();
      continue;
    }
    if (status !== 200) {
      stream.destroy();
      throw mediaError(`下载图片失败（HTTP ${status}）`, 502, 'media_download_failed', { url: current, status });
    }
    const declared = Number(headers['content-length'] || 0);
    if (declared > maxBytes) {
      stream.destroy();
      throw mediaError('图片体积超过上限', 413, 'media_too_large', { bytes: declared, max_bytes: maxBytes });
    }
    const chunks = [];
    let size = 0;
    await new Promise((resolve, reject) => {
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          stream.destroy();
          reject(mediaError('图片体积超过上限', 413, 'media_too_large', { max_bytes: maxBytes }));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', resolve);
      stream.on('error', (error) => reject(mediaError(`读取图片数据失败：${error.message}`, 502, 'media_download_failed', { url: current })));
    });
    return { buffer: Buffer.concat(chunks), contentType: String(headers['content-type'] || ''), url: current };
  }
  throw mediaError('图片地址重定向次数过多', 502, 'media_download_failed', { url: target });
}

// 有些 Windows 环境按程序放行出网：已签名的 node.exe 能连，未签名的单文件 exe 会被
// 防火墙/EDR 直接拒掉（connect 返回 EACCES）。这时降级用 node.exe 子进程下载，
// 它在这些环境里通常已经在白名单中——CLI 本身就依赖它联网。
const MEDIA_NODE_DOWNLOAD_CODE = String.raw`
const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const target = process.argv[1];
const dest = process.argv[2];
const maxBytes = Number(process.argv[3] || 0);
function fail(error) {
  process.stderr.write(String((error && error.message) || error || 'unknown'));
  process.exit(3);
}
function follow(raw, hops) {
  let url;
  try { url = new URL(raw); } catch { return fail(new Error('bad url')); }
  const client = url.protocol === 'https:' ? https : http;
  const req = client.get(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; doubao-local-api)', Accept: 'image/*,*/*' },
  }, (res) => {
    const status = res.statusCode || 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hops <= 0) return fail(new Error('too many redirects'));
      return follow(new URL(res.headers.location, url).toString(), hops - 1);
    }
    if (status !== 200) { res.destroy(); return fail(new Error('http ' + status)); }
    const chunks = [];
    let size = 0;
    res.on('data', (chunk) => {
      size += chunk.length;
      if (maxBytes > 0 && size > maxBytes) { res.destroy(); fail(new Error('too large')); return; }
      chunks.push(chunk);
    });
    res.on('end', () => {
      try { fs.writeFileSync(dest, Buffer.concat(chunks)); } catch (error) { return fail(error); }
      process.exit(0);
    });
    res.on('error', fail);
  });
  req.setTimeout(45000, () => req.destroy(new Error('timeout')));
  req.on('error', fail);
}
follow(target, 4);
`;

function downloadMediaViaNode(target, destPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const nodeBin = resolveNodeBinary();
    if (!nodeBin) return reject(mediaError('没有可用的 node.exe 用来降级下载', 503, 'media_download_failed', { url: target }));
    const child = spawn(nodeBin, ['-e', MEDIA_NODE_DOWNLOAD_CODE, target, destPath, String(MEDIA_IMAGE_MAX_BYTES)], {
      windowsHide: true,
      env: process.env,
    });
    let stderr = '';
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill();
      done(mediaError('降级下载超时', 504, 'media_timeout', { url: target }));
    }, timeoutMs);
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      done(mediaError(`启动降级下载失败：${error.message}`, 502, 'media_download_failed', { url: target }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(destPath)) return done(null);
      done(mediaError(`降级下载失败：${stderr.trim() || `退出码 ${code}`}`, 502, 'media_download_failed', {
        url: target, node_bin: nodeBin, exit_code: code,
      }));
    });
  });
}

function saveMediaBuffer(buffer, stem) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const temp = path.join(MEDIA_DIR, `${stem}.download`);
  fs.writeFileSync(temp, buffer);
  const { ext, mime } = sniffMediaExtension(temp);
  const finalName = `${stem}${ext}`;
  const finalPath = path.join(MEDIA_DIR, finalName);
  fs.renameSync(temp, finalPath);
  return { name: finalName, path: finalPath, mime, bytes: buffer.length };
}

// 单文件 exe 在部分 Windows 上连外网会被系统按程序拦掉（connect 报 EACCES），
// 而白名单里的 node.exe 能连。这里统一做降级：直连失败就交给 node 子进程下载。
const MEDIA_FALLBACK_ERROR_RE = /EACCES|EPERM|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT/;

async function downloadMediaToStore(target, stem, { maxBytes, timeoutMs, prefix = 'media' } = {}) {
  let buffer;
  let contentType = '';
  let via = 'inline';
  try {
    const fetched = await fetchMediaBuffer(target, {
      timeoutMs: timeoutMs || 60000,
      maxBytes: maxBytes || MEDIA_IMAGE_MAX_BYTES,
    });
    buffer = fetched.buffer;
    contentType = fetched.contentType;
  } catch (error) {
    const code = (error.details && error.details.error_code) || '';
    if (!MEDIA_FALLBACK_ERROR_RE.test(code)) throw error;
    const temp = path.join(os.tmpdir(), `doubao-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
    await downloadMediaViaNode(target, temp, Math.max(timeoutMs || 60000, 120000));
    buffer = fs.readFileSync(temp);
    fs.rmSync(temp, { force: true });
    via = `node-fallback(${code})`;
  }
  const file = saveMediaBuffer(buffer, stem);
  return { file, contentType, via };
}

async function generateImageWithDoubao(options) {
  const {
    prompt, size, count, responseFormat, model,
  } = options;
  if (!prompt || typeof prompt !== 'string') {
    throw mediaError('prompt 不能为空', 400, 'invalid_request_error');
  }
  // 回填给客户端的模型名：优先用调用方传的（说明它选中了哪个媒体模型），
  // 没传就落到网关默认的 doubao-image。底层具体图像模型由 CLI image_gen 决定。
  const modelLabel = (typeof model === 'string' && model.trim()) || MEDIA_MODEL_IDS.image;
  const total = Math.max(1, Math.min(Number(count) || 1, 4));
  const composed = buildDoubaoImagePrompt({ prompt, count: total, size });
  const cliCommand = (defaultProvider().bin() || {}).command || 'doubao';

  if (options.dryRun) {
    return {
      dry_run: true,
      provider: 'doubao',
      model: modelLabel,
      prompt: composed,
      command: [cliCommand, '-p', '<上面的 prompt 走 stdin>', '--output-format', 'text'],
      note: '豆包出图由 CLI 内置 image_gen 完成；dry_run 不调用模型、不消耗额度。去掉 dry_run 即实际生成，单张约 40–60 秒。',
    };
  }

  const startedAt = Date.now();
  let result;
  try {
    result = await enqueueFor('doubao-image', () => runCli({
      cwd: DEFAULT_CWD,
      prompt: composed,
      format: 'text',
      timeoutMs: MEDIA_IMAGE_TIMEOUT_MS,
    }), 'image');
  } catch (error) {
    if (error.status === 504) {
      throw mediaError(
        `豆包出图超时（${Math.round(MEDIA_IMAGE_TIMEOUT_MS / 1000)} 秒）`,
        504,
        'media_timeout',
        { hint: '调大 DOUBAO_IMAGE_TIMEOUT_MS，或把 n 降到 1' },
      );
    }
    throw error;
  }

  const content = String(result.stdout || '');
  const urls = extractImageUrls(content).slice(0, total);
  if (!urls.length) {
    throw mediaError(
      '豆包没有返回图片链接',
      502,
      'image_url_missing',
      {
        cli_output: content.trim().slice(-800) || null,
        hint: '重试一次；若持续出现，确认已登录且 image_gen 可用（GET /api/cli-status）',
      },
    );
  }

  const files = [];
  for (let index = 0; index < urls.length; index += 1) {
    const { file, contentType, via } = await downloadMediaToStore(
      urls[index],
      `img_${Date.now()}_${index + 1}`,
      { prefix: 'img', timeoutMs: 60000, maxBytes: MEDIA_IMAGE_MAX_BYTES },
    );
    files.push({ ...file, source_url: urls[index], upstream_type: contentType || null, via });
  }

  const data = files.map((file) => (responseFormat === 'b64_json'
    ? { b64_json: fs.readFileSync(file.path).toString('base64'), revised_prompt: String(prompt) }
    : { url: mediaPublicUrl(file.name), revised_prompt: String(prompt) }));

  return {
    created: Math.floor(Date.now() / 1000),
    data,
    model: modelLabel,
    provider: 'doubao',
    requested: total,
    returned: files.length,
    elapsed_ms: Date.now() - startedAt,
    files: files.map((file) => ({
      name: file.name, mime: file.mime, bytes: file.bytes, url: mediaPublicUrl(file.name), via: file.via,
    })),
  };
}

// ---------- 豆包原生视频 / 音频：同一套「契约 → 抓链接 → 转存」链路 ----------
function buildDoubaoVideoPrompt({
  prompt, duration, ratio, resolution, count,
}) {
  const spec = [`时长 ${duration} 秒`];
  if (ratio) spec.push(`比例 ${ratio}`);
  if (resolution) spec.push(`分辨率 ${resolution}`);
  return [
    '【已确认】用户已在请求中明确授权本次生成，无需再次询问确认，',
    '不要调用 interaction.ask，直接提交任务并等待完成。',
    '',
    `任务：用视频生成能力做 ${count} 条视频${count > 1 ? '，内容各不相同' : ''}，${spec.join('，')}。`,
    '画面描述：',
    String(prompt).trim(),
    '',
    '输出要求（必须严格遵守）：',
    `生成完成后，只输出 ${count} 行，每行严格写成：VIDEO: <成片的完整 URL>`,
    '不要输出任何解释、标题、markdown 或额外文字。',
  ].join('\n');
}

function buildDoubaoAudioPrompt({ text, voice, duration }) {
  const lines = [
    '用 text_to_audio_plus 生成一段音频。',
    '',
    '音频描述（原样使用，不要改写、不要翻译、不要补充细节）：',
    voice ? `${voice}: "${text}"` : `旁白: "${text}"`,
  ];
  if (duration) lines.push('', `时长要求：约 ${duration} 秒。`);
  lines.push(
    '',
    '输出要求（必须严格遵守）：',
    '生成完成后，只输出一行，严格写成：AUDIO: <音频的完整 URL>',
    '不要输出任何解释、标题或额外文字。',
  );
  return lines.join('\n');
}

function buildDoubaoMusicPrompt({ prompt, duration }) {
  return [
    '【已确认】用户已在请求中明确授权本次生成，无需再次询问确认，直接生成。',
    '',
    `任务：生成一段音乐，时长约 ${duration} 秒。`,
    '音乐描述：',
    String(prompt).trim(),
    '',
    '输出要求（必须严格遵守）：',
    '生成完成后，只输出一行，严格写成：AUDIO: <音频的完整 URL>',
    '不要输出任何解释、标题或额外文字。',
  ].join('\n');
}

// 走 CLI 跑一次媒体任务：超时转成 504，其余错误原样抛。
async function runDoubaoMediaTask({
  composed, queue, timeoutMs, label, onChild,
}) {
  const startedAt = Date.now();
  let result;
  const exec = () => runCli({
    cwd: DEFAULT_CWD,
    prompt: composed,
    format: 'text',
    timeoutMs,
    onChild,
  });
  try {
    // queue 为空表示外层 launchMediaJob 已经占好 lane 了，别重复排队。
    result = queue ? await enqueueFor(queue, exec, label) : await exec();
  } catch (error) {
    if (error.status === 504) {
      throw mediaError(
        `豆包${label}超时（${Math.round(timeoutMs / 1000)} 秒）`,
        504,
        'media_timeout',
        { hint: '调大对应的 DOUBAO_NATIVE_*_TIMEOUT_MS，或把时长/条数降下来' },
      );
    }
    throw error;
  }
  return { content: String(result.stdout || ''), elapsedMs: Date.now() - startedAt };
}

async function generateVideoWithDoubao({
  prompt, duration, ratio, resolution, count, onChild,
}) {
  const composed = buildDoubaoVideoPrompt({
    prompt, duration, ratio, resolution, count,
  });
  const { content, elapsedMs } = await runDoubaoMediaTask({
    composed,
    queue: 'doubao-video',
    timeoutMs: MEDIA_DOUBAO_VIDEO_TIMEOUT_MS,
    label: '视频生成',
    onChild,
  });
  const urls = extractMediaUrls(content, 'video').slice(0, count);
  if (!urls.length) {
    throw mediaError('豆包没有返回视频链接', 502, 'video_url_missing', {
      cli_output: content.trim().slice(-800) || null,
      hint: '重试一次；若持续出现，确认已登录且视频生成可用（GET /api/cli-status）',
    });
  }
  const stamp = Date.now().toString(36);
  const files = [];
  for (const [index, url] of urls.entries()) {
    const { file, via } = await downloadMediaToStore(url, `vid_${stamp}_${index + 1}`, {
      prefix: 'vid',
      timeoutMs: 180000,
      maxBytes: MEDIA_VIDEO_MAX_BYTES,
    });
    files.push({ ...file, source_url: url, via });
  }
  const data = files.map((file) => ({ url: mediaPublicUrl(file.name) }));
  return {
    data,
    url: data[0] ? data[0].url : null,
    model: MEDIA_MODEL_IDS.video,
    provider: 'doubao',
    elapsed_ms: elapsedMs,
    files: files.map((file) => ({
      name: file.name, mime: file.mime, bytes: file.bytes, url: mediaPublicUrl(file.name), via: file.via,
    })),
  };
}

async function synthesizeSpeechWithDoubao(options) {
  const input = options.input;
  // 与图片一致：model 只是回填给客户端的标签（doubao-tts），不参与 CLI 调用。
  const modelLabel = (typeof options.model === 'string' && options.model.trim()) || MEDIA_MODEL_IDS.tts;
  const composed = buildDoubaoAudioPrompt({
    text: input,
    voice: options.voice || '',
    duration: options.duration,
  });
  if (options.dryRun) {
    return {
      dry_run: true,
      provider: 'doubao',
      model: modelLabel,
      prompt: composed,
      command: [((defaultProvider().bin() || {}).command) || 'doubao', '-p', '<上面的 prompt 走 stdin>', '--output-format', 'text'],
      note: '豆包语音由 CLI 内置 text_to_audio_plus 完成；dry_run 不调用模型、不消耗额度。实测单段约 90 秒。',
    };
  }
  const { content, elapsedMs } = await runDoubaoMediaTask({
    composed,
    queue: 'doubao-audio',
    timeoutMs: MEDIA_DOUBAO_AUDIO_TIMEOUT_MS,
    label: '语音合成',
  });
  const urls = extractMediaUrls(content, 'audio').slice(0, 1);
  if (!urls.length) {
    throw mediaError('豆包没有返回音频链接', 502, 'audio_url_missing', {
      cli_output: content.trim().slice(-800) || null,
      hint: '重试一次；若持续出现，确认 seed-audio 技能可用',
    });
  }
  const { file, via } = await downloadMediaToStore(urls[0], `tts_${Date.now().toString(36)}`, {
    prefix: 'tts',
    timeoutMs: 120000,
    maxBytes: MEDIA_AUDIO_MAX_BYTES,
  });
  return {
    file: {
      name: file.name, mime: file.mime, bytes: file.bytes, via,
    },
    url: mediaPublicUrl(file.name),
    buffer: fs.readFileSync(file.path),
    provider: 'doubao',
    model: modelLabel,
    elapsed_ms: elapsedMs,
  };
}

async function generateMusicWithDoubao({
  prompt, duration, onChild,
}) {
  const composed = buildDoubaoMusicPrompt({ prompt, duration });
  const { content, elapsedMs } = await runDoubaoMediaTask({
    composed,
    queue: 'doubao-audio',
    timeoutMs: MEDIA_DOUBAO_AUDIO_TIMEOUT_MS,
    label: '音乐生成',
    onChild,
  });
  const urls = extractMediaUrls(content, 'audio').slice(0, 1);
  if (!urls.length) {
    throw mediaError('豆包没有返回音乐链接', 502, 'audio_url_missing', {
      cli_output: content.trim().slice(-800) || null,
    });
  }
  const { file, via } = await downloadMediaToStore(urls[0], `mus_${Date.now().toString(36)}`, {
    prefix: 'mus',
    timeoutMs: 120000,
    maxBytes: MEDIA_AUDIO_MAX_BYTES,
  });
  const url = mediaPublicUrl(file.name);
  return {
    data: [{ url }],
    url,
    model: MEDIA_MODEL_IDS.music,
    provider: 'doubao',
    elapsed_ms: elapsedMs,
    files: [{
      name: file.name, mime: file.mime, bytes: file.bytes, url, via,
    }],
  };
}

async function generateImageWithDreamina(options) {
  const {
    prompt, model, size, count, responseFormat, reference,
  } = options;
  if (!prompt || typeof prompt !== 'string') {
    throw mediaError('prompt 不能为空', 400, 'invalid_request_error');
  }
  // dry_run：只拼命令、不连服务端、不扣积分，用来核对参数与授权前自检。
  if (!options.dryRun) {
    const auth = await mediaAuthState();
    if (!auth.authorized) {
      throw mediaError(
        '即梦账号未授权。先 POST 到 login_url 拿到授权链接，在浏览器确认一次即可使用。',
        401,
        'media_unauthorized',
        {
          cli_error: auth.error || null,
          login_url: `http://127.0.0.1:${PORT}/api/media/login`,
          login_method: 'POST',
        },
      );
    }
  }
  const projectId = options.dryRun
    ? (MEDIA_PROJECT_ID || MEDIA_DRY_RUN_PROJECT)
    : await resolveMediaProjectId();
  const args = [
    'node', 'create', 'image',
    '--project-id', projectId,
    '--mode', reference ? 'i2i' : 't2i',
    '--model', model || MEDIA_IMAGE_MODEL,
    '--prompt', prompt,
    '--count', String(count || 1),
    '--title', (prompt.length > 200 ? `${prompt.slice(0, 197)}...` : prompt),
    '--run', '--wait',
    '--timeout', `${Math.max(30, Math.round((MEDIA_TIMEOUT_MS - 15000) / 1000))}s`,
    '--non-interactive', '--yes', '--format', 'json',
  ];
  const ratio = sizeToRatio(size);
  if (ratio) args.push('--ratio', ratio);
  const resolution = sizeToResolution(size, '');
  if (resolution) args.push('--resolution', resolution);
  if (MEDIA_CREDIT_CEILING > 0) args.push('--credit-ceiling', String(MEDIA_CREDIT_CEILING));
  if (reference) args.push('--ref', `uri:${reference}`);
  if (options.dryRun) {
    return {
      dry_run: true,
      command: [findMediaCli() || 'dreamina-canvas', ...args],
      validation: await probeMediaCommand(args),
      note: '这条命令不会被真正执行，也不会消耗积分。去掉 dry_run 即可实际生成。',
    };
  }

  const result = await enqueueFor('dreamina', () => runMediaCli(args), 'image');
  if (result.timedOut) {
    throw mediaError(`即梦生成超时（${Math.round(MEDIA_TIMEOUT_MS / 1000)} 秒）`, 504, 'media_timeout');
  }
  // 退出码 10 = 已经报价但没被批准，没扣积分。
  if (result.code === 10) {
    throw mediaError('本次生成需要先批准积分。请在 DOUBAO_MEDIA_CREDIT_CEILING 里给出上限后重启服务。', 402, 'credit_approval_required', {
      cli_output: (result.stdout || result.stderr || '').slice(-800),
    });
  }
  if (!result.ok) {
    throw mediaError('即梦生成失败', 502, 'media_generate_failed', {
      exit_code: result.code,
      cli_error: (result.error && result.error.message) || null,
      cli_output: (result.stdout || result.stderr || '').slice(-800),
    });
  }

  const nodeIds = collectIds(result.data, /^nodeId$/i);
  const resourceIds = collectIds(result.data, /^resourceIds?$/i);
  const collected = resourceIds.slice();
  for (const nodeId of nodeIds) {
    for (const id of await nodeResourceIds(nodeId, projectId)) {
      if (!collected.includes(id)) collected.push(id);
    }
  }
  if (!collected.length) {
    throw mediaError('即梦返回成功但没有找到产物资源 ID', 502, 'media_resource_missing', {
      submitted: { node_ids: nodeIds },
    });
  }

  const stamp = Date.now().toString(36);
  const files = [];
  for (const [index, resourceId] of collected.slice(0, count || 1).entries()) {
    files.push(await downloadMediaResource(resourceId, projectId, `img_${stamp}_${index}`));
  }
  const data = files.map((file) => (responseFormat === 'b64_json'
    ? { b64_json: fs.readFileSync(file.path).toString('base64') }
    : { url: mediaPublicUrl(file.name) }));
  return {
    created: Math.floor(Date.now() / 1000),
    data,
    model: model || MEDIA_IMAGE_MODEL,
    project_id: projectId,
    files: files.map((file) => ({ name: file.name, mime: file.mime, bytes: file.bytes })),
  };
}

// ---------- 异步任务：视频 / 音乐 -------------------------------------------
// 视频动辄几分钟，HTTP 连接等不起，所以做成「提交拿 job id → 轮询」。
// 任务状态只存在内存里，进程重启即丢——产物文件已经落盘，丢的只是过程态。
const MEDIA_JOBS = new Map();
const MEDIA_JOB_KEEP = 300;

function mediaJobId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function trimMediaJobs() {
  if (MEDIA_JOBS.size <= MEDIA_JOB_KEEP) return;
  const done = [...MEDIA_JOBS.values()]
    .filter((job) => job.status === 'succeeded' || job.status === 'failed' || job.status === 'canceled')
    .sort((a, b) => a.created - b.created);
  for (const job of done) {
    if (MEDIA_JOBS.size <= MEDIA_JOB_KEEP) break;
    MEDIA_JOBS.delete(job.id);
  }
}

function publicMediaJob(job) {
  const out = {
    id: job.id,
    object: job.object,
    kind: job.kind,
    status: job.status,
    progress: job.progress,
    created: Math.floor(job.created / 1000),
    created_at: new Date(job.created).toISOString(),
    model: job.model || null,
    prompt: job.prompt || null,
  };
  if (job.project_id && !job.dry_run) out.project_id = job.project_id;
  if (job.started_at) {
    out.started_at = new Date(job.started_at).toISOString();
    out.elapsed_ms = (job.finished_at || Date.now()) - job.started_at;
  }
  if (job.finished_at) out.finished_at = new Date(job.finished_at).toISOString();
  if (job.node_ids && job.node_ids.length) out.node_ids = job.node_ids;
  if (job.result) Object.assign(out, job.result);
  if (job.error) out.error = job.error;
  if (job.dry_run) {
    out.dry_run = true;
    out.command = job.command;
    if (job.validation) out.validation = job.validation;
    if (job.note) out.note = job.note;
  }
  return out;
}

function cancelMediaJob(job) {
  if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'canceled') return false;
  job.status = 'canceled';
  job.finished_at = Date.now();
  if (typeof job.cancel === 'function') {
    try { job.cancel(); } catch { /* 进程可能已退出 */ }
  }
  return true;
}

// 视频和音频走各自的队列：一个 5 分钟的视频不该把并发的图片请求堵在后面。
function launchMediaJob(job, runner) {
  MEDIA_JOBS.set(job.id, job);
  trimMediaJobs();
  const lane = job.lane || (job.kind === 'video' ? 'dreamina-video' : 'dreamina-audio');
  enqueueFor(lane, async () => {
    if (job.status === 'canceled') return;
    job.status = 'running';
    job.started_at = Date.now();
    job.progress = 10;
    try {
      const result = await runner(job);
      if (job.status === 'canceled') return;
      job.result = result;
      job.progress = 100;
      job.status = 'succeeded';
    } catch (error) {
      if (job.status === 'canceled') return;
      job.status = 'failed';
      job.progress = 100;
      job.error = {
        message: error.message || '生成失败',
        type: error.type || 'media_generate_failed',
        ...(error.status ? { http_status: error.status } : {}),
        ...(error.details || {}),
      };
    } finally {
      job.finished_at = job.finished_at || Date.now();
      delete job.cancel;
    }
  }, job.kind).catch(() => { /* 失败原因已写进 job.error */ });
  return job;
}

async function ensureMediaAuthorized() {
  const auth = await mediaAuthState();
  if (auth.authorized) return auth;
  throw mediaError(
    '即梦账号未授权。先 POST 到 login_url 拿到授权链接，在浏览器确认一次即可使用。',
    401,
    'media_unauthorized',
    {
      cli_error: auth.error || null,
      login_url: `http://127.0.0.1:${PORT}/api/media/login`,
      login_method: 'POST',
    },
  );
}

// 音色/模型清单要联网查，缓存 5 分钟，避免每次调接口都去问一遍。
const MEDIA_LIST_CACHE = new Map();
const MEDIA_LIST_TTL_MS = 5 * 60 * 1000;

function mediaListCacheGet(key) {
  const hit = MEDIA_LIST_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > MEDIA_LIST_TTL_MS) {
    MEDIA_LIST_CACHE.delete(key);
    return null;
  }
  return hit.payload;
}

function mediaListCacheSet(key, payload) {
  MEDIA_LIST_CACHE.set(key, { at: Date.now(), payload });
  return payload;
}

const VIDEO_MODES = new Set(['t2v', 'first_last_frame', 'm2v']);

function normalizeVideoDuration(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 5 || value > 30) {
    throw mediaError('duration 只支持 5–30 之间的整数秒（Seedance 系列的限制）', 400, 'invalid_request_error');
  }
  return value;
}

function normalizeFrameRefs(image, lastFrame) {
  const refs = [];
  const push = (value, name) => {
    if (value === undefined || value === null || value === '') return;
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) {
      throw mediaError(`${name} 需要是公网可访问的 http(s) URL；本地文件与 data URI 暂不支持。`, 400, 'invalid_request_error');
    }
    refs.push(value);
  };
  if (Array.isArray(image)) image.forEach((item) => push(item, 'image'));
  else push(image, 'image');
  push(lastFrame, 'last_frame');
  return refs;
}

function buildVideoArgs(options) {
  const {
    projectId, prompt, model, mode, ratio, resolution, duration, count, refs,
  } = options;
  const args = ['node', 'create', 'video', '--project-id', projectId, '--mode', mode];
  if (model) args.push('--model', model);
  args.push('--prompt', prompt);
  if (count > 0) args.push('--count', String(count));
  if (ratio) args.push('--ratio', ratio);
  if (resolution) args.push('--resolution', resolution);
  if (duration) args.push('--duration', String(duration));
  args.push('--title', prompt.length > 200 ? `${prompt.slice(0, 197)}...` : prompt);
  for (const ref of refs) args.push('--ref', `uri:${ref}`);
  // --wait 的上限要略小于我们自己的看门狗，让 CLI 先返回「超时」而不是被硬杀。
  args.push('--interval', '5s', '--timeout', `${Math.max(60, Math.round((MEDIA_VIDEO_TIMEOUT_MS - 20000) / 1000))}s`);
  args.push('--run', '--wait', '--emit-accepted', '--non-interactive', '--yes', '--format', 'json');
  if (MEDIA_CREDIT_CEILING > 0) args.push('--credit-ceiling', String(MEDIA_CREDIT_CEILING));
  return args;
}

async function submitVideoJob(options) {
  const prompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
  if (!prompt) throw mediaError('prompt 不能为空', 400, 'invalid_request_error');
  // 传了图片/音频的模型名就明确拒绝：不校验会被静默忽略，然后真的去生成视频。
  ensureMediaModel(options.model, ['video'], '/v1/videos');
  const duration = normalizeVideoDuration(options.duration);
  const refs = normalizeFrameRefs(options.image, options.lastFrame);
  let mode = typeof options.mode === 'string' ? options.mode.trim() : '';
  if (mode && !VIDEO_MODES.has(mode)) {
    throw mediaError(`mode 只支持 t2v / first_last_frame / m2v，收到 ${mode}`, 400, 'invalid_request_error');
  }
  if (!mode) mode = refs.length ? 'first_last_frame' : 't2v';
  if (mode === 't2v' && refs.length) {
    throw mediaError('t2v 不接受参考图；带首帧请用 first_last_frame，多模态请用 m2v。', 400, 'invalid_request_error');
  }
  if (mode === 'first_last_frame' && !refs.length) {
    throw mediaError('first_last_frame 至少需要一个首帧 image。', 400, 'invalid_request_error');
  }
  const count = Number(options.count) > 0 ? Math.min(Math.floor(Number(options.count)), 4) : 1;
  const model = options.model || MEDIA_VIDEO_MODEL;
  const ratio = sizeToRatio(options.size || options.ratio);
  const resolution = typeof options.resolution === 'string' ? options.resolution.trim().toUpperCase() : '';
  const provider = (typeof options.provider === 'string' && options.provider.trim()
    ? options.provider.trim()
    : MEDIA_VIDEO_PROVIDER).toLowerCase();

  if (provider === 'doubao') {
    // 豆包通道只有文生视频：参考帧要上传成资源 ID，CLI 的 -p 里给不了，
    // 要图生视频请显式切回即梦（provider:"dreamina"）。
    if (refs.length) {
      throw mediaError(
        '豆包通道暂不支持参考图（首帧/尾帧）。图生视频请传 provider:"dreamina"。',
        400,
        'provider_unsupported',
        { received_refs: refs.length, dreamina_provider: 'dreamina' },
      );
    }
    if (mode && mode !== 't2v') {
      throw mediaError(`豆包通道只支持 t2v，收到 mode=${mode}。`, 400, 'provider_unsupported');
    }
    const job = {
      id: mediaJobId('vid'),
      object: 'video',
      kind: 'video',
      lane: 'doubao-video',
      provider: 'doubao',
      status: 'queued',
      progress: 0,
      created: Date.now(),
      prompt,
      model: (typeof options.model === 'string' && options.model.trim()) || MEDIA_MODEL_IDS.video,
      duration,
      ratio: ratio || null,
      resolution: resolution || null,
    };
    if (options.dryRun === true) {
      job.dry_run = true;
      job.command = [((defaultProvider().bin() || {}).command) || 'doubao', '-p', '<下面的 prompt 走 stdin>', '--output-format', 'text'];
      job.prompt_preview = buildDoubaoVideoPrompt({
        prompt, duration, ratio: ratio || '16:9', resolution: resolution || '720P', count,
      });
      // 与图片/音频的 dry_run 对齐：dry_run 里 prompt 就是真正会发出去的文本，
      // 原始描述另存一份，避免客户端为视频单独记一个 prompt_preview 字段。
      job.prompt_original = prompt;
      job.prompt = job.prompt_preview;
      job.note = 'dry_run 只回拼好的提示词，不调用模型、不消耗额度。实测 5 秒 720P 约 3 分钟。';
      MEDIA_JOBS.set(job.id, job);
      return job;
    }
    return launchMediaJob(job, async (current) => {
      current.progress = 15;
      const result = await generateVideoWithDoubao({
        prompt,
        duration,
        ratio: ratio || '16:9',
        resolution: resolution || '720P',
        count,
        onChild: (child) => { current.cancel = () => child.kill('SIGKILL'); },
      });
      current.progress = 90;
      return {
        data: result.data,
        url: result.url,
        files: result.files,
        provider: 'doubao',
        elapsed_ms: result.elapsed_ms,
      };
    });
  }

  const job = {
    id: mediaJobId('vid'),
    object: 'video',
    kind: 'video',
    provider: 'dreamina',
    status: 'queued',
    progress: 0,
    created: Date.now(),
    prompt,
    model: model || null,
  };

  if (options.dryRun === true) {
    const projectId = MEDIA_PROJECT_ID || MEDIA_DRY_RUN_PROJECT;
    const args = buildVideoArgs({
      projectId, prompt, model, mode, ratio, resolution, duration, count, refs,
    });
    job.dry_run = true;
    job.command = [findMediaCli() || 'dreamina-canvas', ...args];
    job.validation = await probeMediaCommand(args);
    job.note = '这条命令不会被真正执行，也不会消耗积分。去掉 dry_run 即可提交任务。';
    MEDIA_JOBS.set(job.id, job);
    return job;
  }

  await ensureMediaAuthorized();
  return launchMediaJob(job, async (current) => {
    current.project_id = await resolveMediaProjectId();
    const args = buildVideoArgs({
      projectId: current.project_id,
      prompt,
      model,
      mode,
      ratio,
      resolution,
      duration,
      count,
      refs,
    });
    const result = await runMediaCli(args, {
      timeoutMs: MEDIA_VIDEO_TIMEOUT_MS,
      onChild: (child) => { current.cancel = () => child.kill('SIGKILL'); },
      // --emit-accepted 会在 stderr 打一行受理回执，里面有 node_id，
      // 拿到它就能让调用方早点看到「已受理」，不必等整段视频跑完。
      onStderr: (chunk) => {
        const found = chunk.match(/node_[A-Za-z0-9_-]{4,}/g);
        if (!found) return;
        const merged = new Set([...(current.node_ids || []), ...found]);
        current.node_ids = [...merged];
        if (current.progress < 35) current.progress = 35;
      },
    });
    if (result.timedOut) {
      throw mediaError(`视频生成超时（${Math.round(MEDIA_VIDEO_TIMEOUT_MS / 1000)} 秒），任务已终止`, 504, 'media_timeout');
    }
    if (result.code === 10) {
      throw mediaError('本次生成需要先批准积分，请在 DOUBAO_MEDIA_CREDIT_CEILING 里给出上限。', 402, 'credit_approval_required', {
        cli_output: (result.stdout || result.stderr || '').slice(-800),
      });
    }
    if (!result.ok) {
      throw mediaError('即梦视频生成失败', 502, 'media_generate_failed', {
        exit_code: result.code,
        cli_error: (result.error && result.error.message) || null,
        cli_output: (result.stdout || result.stderr || '').slice(-800),
      });
    }
    current.progress = 80;
    const nodeIds = collectIds(result.data, /^node_?ids?$/i);
    const resourceIds = collectIds(result.data, /^resourceIds?$/i);
    const collected = resourceIds.slice();
    for (const nodeId of [...nodeIds, ...(current.node_ids || [])]) {
      for (const id of await nodeResourceIds(nodeId, current.project_id)) {
        if (!collected.includes(id)) collected.push(id);
      }
    }
    if (!collected.length) {
      throw mediaError('即梦返回成功但没有找到视频产物', 502, 'media_resource_missing', {
        node_ids: current.node_ids || [],
      });
    }
    const stamp = Date.now().toString(36);
    const files = [];
    for (const [index, resourceId] of collected.slice(0, count).entries()) {
      files.push(await downloadMediaResource(resourceId, current.project_id, `vid_${stamp}_${index}`));
    }
    const data = files.map((file) => ({ url: mediaPublicUrl(file.name) }));
    return {
      data,
      url: data[0] ? data[0].url : null,
      files: files.map((file) => ({
        name: file.name, mime: file.mime, bytes: file.bytes, url: mediaPublicUrl(file.name),
      })),
    };
  });
}

// ---------- 音频：TTS（同步）与音乐（异步） --------------------------------
function buildAudioArgs(options) {
  const {
    projectId, mode, prompt, model, voice, scenario, duration, refs,
  } = options;
  const args = ['node', 'create', 'audio', '--project-id', projectId, '--mode', mode, '--prompt', prompt];
  if (model) args.push('--model', model);
  if (mode === 'tts' && voice) args.push('--voice-id', voice);
  // --scenario 必须和 --model 一起出现，单独给会被本地校验直接拒掉。
  if (mode === 'tts' && scenario && model) args.push('--scenario', scenario);
  if (mode === 'music' && duration) args.push('--duration', String(duration));
  for (const ref of refs) args.push('--ref', `uri:${ref}`);
  args.push('--title', prompt.length > 200 ? `${prompt.slice(0, 197)}...` : prompt);
  args.push('--run', '--wait', '--timeout', `${Math.max(60, Math.round((MEDIA_AUDIO_TIMEOUT_MS - 20000) / 1000))}s`);
  args.push('--non-interactive', '--yes', '--format', 'json');
  if (MEDIA_CREDIT_CEILING > 0) args.push('--credit-ceiling', String(MEDIA_CREDIT_CEILING));
  return args;
}

function audioFailure(result, label) {
  if (result.timedOut) return mediaError(`${label}超时（${Math.round(MEDIA_AUDIO_TIMEOUT_MS / 1000)} 秒）`, 504, 'media_timeout');
  if (result.code === 10) {
    return mediaError('本次生成需要先批准积分，请在 DOUBAO_MEDIA_CREDIT_CEILING 里给出上限。', 402, 'credit_approval_required', {
      cli_output: (result.stdout || result.stderr || '').slice(-800),
    });
  }
  return mediaError(`即梦${label}失败`, 502, 'media_generate_failed', {
    exit_code: result.code,
    cli_error: (result.error && result.error.message) || null,
    cli_output: (result.stdout || result.stderr || '').slice(-800),
  });
}

async function synthesizeSpeech(options) {
  const input = typeof options.input === 'string' ? options.input.trim() : '';
  if (!input) throw mediaError('input 不能为空（要朗读的文本）', 400, 'invalid_request_error');
  // 只有 tts 能力能进这个端点；图片/视频/音乐的模型名一律拒绝。
  ensureMediaModel(options.model, ['tts'], '/v1/audio/speech');
  const provider = (typeof options.provider === 'string' && options.provider.trim()
    ? options.provider.trim()
    : MEDIA_AUDIO_PROVIDER).toLowerCase();
  // 豆包通道：音色用自然语言描述（"男性(青年)"），不需要 int64 音色 ID，
  // 也不需要即梦授权。校验规则完全不同，所以先分流。
  if (provider === 'doubao') {
    return synthesizeSpeechWithDoubao({
      input,
      voice: options.voice,
      model: options.model,
      duration: Number(options.duration) > 0 ? Number(options.duration) : undefined,
      dryRun: options.dryRun === true,
    });
  }
  const voice = options.voice || MEDIA_TTS_VOICE;
  if (voice && !/^\d+$/.test(String(voice).trim())) {
    // CLI 的 voice-id 是 int64，不是名字。传 "xxx" 会得到一句很费解的
    // "voice-id is not a canonical positive decimal int64"，这里提前说清楚。
    throw mediaError(
      `voice 需要是数字音色 ID（int64），收到 "${voice}"。用 GET /api/media/voices 查可用音色。`,
      400,
      'invalid_request_error',
      { voices_url: `http://127.0.0.1:${PORT}/api/media/voices` },
    );
  }
  if (!voice && options.dryRun !== true) {
    throw mediaError(
      '需要 voice 参数（音色 ID）：先 GET /api/media/voices 查可用音色，或设置 DOUBAO_TTS_VOICE。',
      400,
      'invalid_request_error',
      { voices_url: `http://127.0.0.1:${PORT}/api/media/voices` },
    );
  }
  const scenario = options.scenario === undefined ? MEDIA_TTS_SCENARIO : options.scenario;
  const projectId = options.dryRun === true
    ? (MEDIA_PROJECT_ID || MEDIA_DRY_RUN_PROJECT)
    : await resolveMediaProjectId();
  const ttsModel = options.model || MEDIA_TTS_MODEL;
  const args = buildAudioArgs({
    projectId,
    mode: 'tts',
    prompt: input,
    model: ttsModel,
    voice: voice || '1001',
    scenario,
    refs: [],
  });
  if (options.dryRun === true) {
    return {
      dry_run: true,
      command: [findMediaCli() || 'dreamina-canvas', ...args],
      validation: await probeMediaCommand(args),
      note: '这条命令不会被真正执行，也不会消耗积分。去掉 dry_run 即可实际合成。',
    };
  }
  const result = await enqueueFor('dreamina', () => runMediaCli(args, { timeoutMs: MEDIA_AUDIO_TIMEOUT_MS }), 'tts');
  if (!result.ok) throw audioFailure(result, '语音合成');
  const stamp = Date.now().toString(36);
  const resourceIds = collectIds(result.data, /^resourceIds?$/i);
  const nodeIds = collectIds(result.data, /^node_?ids?$/i);
  const collected = resourceIds.slice();
  for (const nodeId of nodeIds) {
    for (const id of await nodeResourceIds(nodeId, projectId)) {
      if (!collected.includes(id)) collected.push(id);
    }
  }
  if (!collected.length) {
    throw mediaError('语音合成返回成功但没有产物', 502, 'media_resource_missing', { node_ids: nodeIds });
  }
  const file = await downloadMediaResource(collected[0], projectId, `tts_${stamp}`);
  return {
    file: { name: file.name, mime: file.mime, bytes: file.bytes },
    url: mediaPublicUrl(file.name),
    buffer: fs.readFileSync(file.path),
  };
}

async function submitMusicJob(options) {
  const prompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
  if (!prompt) throw mediaError('prompt 不能为空（音乐描述或歌词要求）', 400, 'invalid_request_error');
  // 音乐端点只认 music 能力；tts 和 music 同属 audio 但端点不同，也要挡住。
  ensureMediaModel(options.model, ['music'], '/v1/audio/music');
  const provider = (typeof options.provider === 'string' && options.provider.trim()
    ? options.provider.trim()
    : MEDIA_AUDIO_PROVIDER).toLowerCase();
  const duration = Number(options.duration) > 0 ? Number(options.duration) : 30;

  if (provider === 'doubao') {
    const job = {
      id: mediaJobId('mus'),
      object: 'audio',
      kind: 'music',
      lane: 'doubao-audio',
      provider: 'doubao',
      status: 'queued',
      progress: 0,
      created: Date.now(),
      prompt,
      model: (typeof options.model === 'string' && options.model.trim()) || MEDIA_MODEL_IDS.music,
      duration,
    };
    if (options.dryRun === true) {
      job.dry_run = true;
      job.command = [((defaultProvider().bin() || {}).command) || 'doubao', '-p', '<下面的 prompt 走 stdin>', '--output-format', 'text'];
      job.prompt_preview = buildDoubaoMusicPrompt({ prompt, duration });
      job.note = 'dry_run 只回拼好的提示词，不调用模型、不消耗额度。实测单段约 90 秒。';
      MEDIA_JOBS.set(job.id, job);
      return job;
    }
    return launchMediaJob(job, async (current) => {
      current.progress = 15;
      const result = await generateMusicWithDoubao({
        prompt,
        duration,
        onChild: (child) => { current.cancel = () => child.kill('SIGKILL'); },
      });
      current.progress = 90;
      return {
        data: result.data,
        url: result.url,
        files: result.files,
        provider: 'doubao',
        elapsed_ms: result.elapsed_ms,
      };
    });
  }

  const model = options.model || MEDIA_MUSIC_MODEL;
  if (!model) {
    throw mediaError(
      '音乐生成需要 model 参数：先 GET /api/media/models?type=audio 查可用模型，或设置 DOUBAO_MUSIC_MODEL。',
      400,
      'invalid_request_error',
      { models_url: `http://127.0.0.1:${PORT}/api/media/models?type=audio` },
    );
  }
  const job = {
    id: mediaJobId('mus'),
    object: 'audio',
    kind: 'music',
    provider: 'dreamina',
    status: 'queued',
    progress: 0,
    created: Date.now(),
    prompt,
    model,
  };
  if (options.dryRun === true) {
    const args = buildAudioArgs({
      projectId: MEDIA_PROJECT_ID || MEDIA_DRY_RUN_PROJECT,
      mode: 'music',
      prompt,
      model,
      duration,
      refs: [],
    });
    job.dry_run = true;
    job.command = [findMediaCli() || 'dreamina-canvas', ...args];
    job.validation = await probeMediaCommand(args);
    job.note = '这条命令不会被真正执行，也不会消耗积分。去掉 dry_run 即可提交任务。';
    MEDIA_JOBS.set(job.id, job);
    return job;
  }
  await ensureMediaAuthorized();
  return launchMediaJob(job, async (current) => {
    current.project_id = await resolveMediaProjectId();
    const args = buildAudioArgs({
      projectId: current.project_id,
      mode: 'music',
      prompt,
      model,
      duration,
      refs: [],
    });
    const result = await runMediaCli(args, {
      timeoutMs: MEDIA_AUDIO_TIMEOUT_MS,
      onChild: (child) => { current.cancel = () => child.kill('SIGKILL'); },
    });
    if (!result.ok) throw audioFailure(result, '音乐生成');
    current.progress = 80;
    const resourceIds = collectIds(result.data, /^resourceIds?$/i);
    const nodeIds = collectIds(result.data, /^node_?ids?$/i);
    const collected = resourceIds.slice();
    for (const nodeId of nodeIds) {
      for (const id of await nodeResourceIds(nodeId, current.project_id)) {
        if (!collected.includes(id)) collected.push(id);
      }
    }
    if (!collected.length) {
      throw mediaError('音乐生成返回成功但没有产物', 502, 'media_resource_missing', { node_ids: nodeIds });
    }
    const stamp = Date.now().toString(36);
    const files = [await downloadMediaResource(collected[0], current.project_id, `mus_${stamp}`)];
    const data = files.map((file) => ({ url: mediaPublicUrl(file.name) }));
    return {
      data,
      url: data[0] ? data[0].url : null,
      files: files.map((file) => ({
        name: file.name, mime: file.mime, bytes: file.bytes, url: mediaPublicUrl(file.name),
      })),
    };
  });
}

// dry_run 会把命令真的交给 CLI 做本地校验，占位画布必须是合法 UUID。
const MEDIA_DRY_RUN_PROJECT = '00000000-0000-0000-0000-000000000000';

const MEDIA_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.bin': 'application/octet-stream',
};

// 视频要能拖动进度条，就得支持 Range；否则浏览器只能从头播。
function serveMediaFile(req, res, file) {
  const ext = path.extname(file).toLowerCase();
  const mime = MEDIA_MIME[ext] || 'application/octet-stream';
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return sendJson(res, 404, { error: { message: '文件不存在', type: 'not_found' } });
  }
  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
  };
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
      if (start <= end && start < size) {
        res.writeHead(206, {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Content-Length': end - start + 1,
        });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  return fs.createReadStream(file).pipe(res);
}

// 把命令交给 CLI 自己跑一遍本地校验（--dry-run）：不联网、不写草稿、不报价。
// 这样 dry_run 的返回不只是「我们拼的参数」，而是上游确实认可的参数。
async function probeMediaCommand(args) {
  const probe = await runMediaCli([...args, '--dry-run'], { timeoutMs: 45000 });
  const data = probe.data || {};
  return {
    validated: Boolean(probe.ok),
    plan: data.plan || null,
    unverified: data.unverified || null,
    cli_error: probe.ok
      ? null
      : ((probe.error && probe.error.message) || String(probe.stderr || '').trim().slice(-400) || null),
    note: '本地校验通过不等于能生成：授权、画布、模型与积分仍会在真正提交时检查。',
  };
}

function jsonLine(line) {
  const cleaned = line.trim().replace(/^\[cli-chat\]\s*/, '');
  if (!cleaned.startsWith('{')) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function collectJsonObjects(raw) {
  const found = [];
  for (const line of raw.split(/\r?\n/)) {
    const obj = jsonLine(line);
    if (obj && typeof obj === 'object') found.push(obj);
  }
  return found;
}

function resultFrame(raw) {
  const objs = collectJsonObjects(raw);
  for (let i = objs.length - 1; i >= 0; i -= 1) {
    if (objs[i].type === 'result') return objs[i];
  }
  return null;
}

function textFrom(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textFrom).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  for (const key of ['result', 'content', 'text', 'answer', 'output']) {
    if (key in value) {
      const text = textFrom(value[key]);
      if (text) return text;
    }
  }
  if (typeof value.message === 'object' && value.message !== null) return textFrom(value.message);
  return '';
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// 取本机在局域网中的 IPv4 地址，仅用于在控制台展示「外部访问地址」。
function localLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net && net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '';
}

// 判断请求是否来自本机。只看 socket 层地址，不信任 X-Forwarded-For（可伪造）。
function isLoopback(req) {
  const ip = (req.socket && req.socket.remoteAddress) || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// 是否需要校验 API Key：
//   PUBLIC_MODE / DOUBAO_REQUIRE_AUTH=1 → 一律校验
//   否则 → 本机（127.0.0.1 / ::1）免鉴权，局域网或外网来源必须带 key
function needsAuth(req) {
  if (PUBLIC_MODE) return true;
  if (process.env.DOUBAO_REQUIRE_AUTH === '1') return true;
  return !isLoopback(req);
}

function authorized(req) {
  const keys = validKeys();
  if (!keys.length) {
    // 没有任何可用密钥：
    //   - 公网模式或外部来源 → 拒绝（否则等于对外开放且无门禁）
    //   - 本机：没配置过密钥 → 放行；配置过但全部被禁用 → 拒绝
    //     （旧写法返回 !PUBLIC_MODE，等于「关掉所有密钥 = 完全放开」，逻辑是反的）
    if (PUBLIC_MODE || !isLoopback(req)) return false;
    return keyStore.keys.length === 0;
  }
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const provided = bearer || req.headers['x-api-key'] || '';
  const ok = keys.some((key) => safeEqual(key, provided));
  // 临时诊断日志：定位客户端实际发送的鉴权头（排查 401 用，确认后可移除）
  if (process.env.DOUBAO_AUTH_DEBUG === '1') {
    const mask = (v) => (v ? `${v.slice(0, 14)}…(len=${v.length})` : 'none');
    console.log(`[auth] ${req.method} ${req.url} ua="${(req.headers['user-agent'] || '').slice(0, 50)}" auth="${mask(header)}" x-api-key="${mask(req.headers['x-api-key'])}" match=${ok}`);
  }
  return ok;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        // 不能 req.destroy()：那会把 socket 一起掐掉，413 响应根本发不出去，
        // 客户端只能看到 ECONNRESET（手机端传大文件时尤其容易踩到）。
        // 保持连接、排空剩余分片，让外层的 sendError 有机会写出 JSON 错误体。
        req.resume();
        reject(Object.assign(new Error('请求体过大（上限 2 MiB）'), {
          status: 413,
          type: 'request_too_large',
        }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// CLI 对 prompt 的硬性上限：262144 = 256 * 1024，按 JS 字符串长度
// （UTF-16 码元）计，与字节无关。实测：中文 262000 字符（768KB）通过，
// 而 ASCII 300000 字符（293KB）被拒，所以不是字节限制。
// 超过时 CLI 会在本地 13ms 内返回 code=message_too_long、退出码 1/2。
const MAX_PROMPT_CHARS = Number.parseInt(process.env.DOUBAO_MAX_PROMPT_CHARS || '262144', 10);
// 留给网关包装（role 标签、推理约定）的余量提示，不作为拒绝依据。
function analyzePrompt(messages, reasoning) {
  const base = messagesToPrompt(messages);
  const withReasoning = reasoning ? withReasoningPrompt(base) : base;
  const parts = Array.isArray(messages)
    ? messages.map((m, index) => {
        const c = m && typeof m.content === 'string' ? m.content
          : Array.isArray(m && m.content)
            ? m.content.filter((p) => p && (p.type === 'text' || typeof p.text === 'string')).map((p) => p.text || '').join('\n')
            : String((m && m.content) ?? '');
        return { index, role: (m && m.role) || 'user', chars: c.length };
      })
    : [{ index: 0, role: 'user', chars: base.length }];
  const chars = withReasoning.length;
  const largest = parts.reduce((a, b) => (b.chars > a.chars ? b : a), { index: -1, role: 'user', chars: 0 });
  return {
    max_prompt_chars: MAX_PROMPT_CHARS,
    prompt_chars: chars,
    base_prompt_chars: base.length,
    reasoning_overhead_chars: chars - base.length,
    over_by: Math.max(0, chars - MAX_PROMPT_CHARS),
    within_limit: chars <= MAX_PROMPT_CHARS,
    usage_percent: Math.round((chars / MAX_PROMPT_CHARS) * 1000) / 10,
    message_count: parts.length,
    largest_message: largest,
    messages: parts.map((p) => ({ ...p, percent: Math.round((p.chars / Math.max(1, chars)) * 1000) / 10 })),
  };
}

function promptTooLongError(info) {
  const hint = `请拆分文件/分段发送，或删除重复上下文。当前 ${info.message_count} 条消息里第 ${info.largest_message.index + 1} 条（${info.largest_message.role}）占 ${info.largest_message.chars} 字符。`;
  return Object.assign(new Error(
    `提示词超出 CLI 上限：${info.prompt_chars} / ${info.max_prompt_chars} 字符（超出 ${info.over_by} 字符）。${hint}`
  ), {
    status: 413,
    type: 'prompt_too_long',
    details: info,
  });
}

function messagesToPrompt(messages) {
  if (typeof messages === 'string') return messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw Object.assign(new Error('messages 不能为空'), { status: 400 });
  }
  return messages.map((message) => {
    const role = message.role || 'user';
    let content = message.content;
    if (Array.isArray(content)) {
      content = content
        .filter((part) => part && (part.type === 'text' || typeof part.text === 'string'))
        .map((part) => part.text || '')
        .join('\n');
    }
    if (typeof content !== 'string') content = String(content ?? '');
    const label = role === 'system' ? 'System' : role === 'assistant' ? 'Assistant' : 'User';
    return `${label}: ${content}`;
  }).join('\n\n');
}

// --- 模拟思考通道 ------------------------------------------------------------
// CLI 的 stream-json 只输出最终文本，推理过程被它自己丢掉了（实测四种帧里
// 没有 thinking_delta，日志里也搜不到 reasoning）。
// 这里用一段提示词约定让模型把推理写进 <analysis>，网关再把它拆到
// reasoning_content 字段，Cherry Studio / Open WebUI 这类客户端会折叠显示。
const REASONING_DEFAULT = process.env.DOUBAO_REASONING_DEFAULT === '1';
const REASONING_FIELD = process.env.DOUBAO_REASONING_FIELD || 'reasoning_content';
const REASONING_TAGS = ['analysis', 'thinking', 'thought'];

const REASONING_INSTRUCTION = [
  '【输出格式约定｜优先级最高】你这次的回复必须严格按下面两段组织，不得省略：',
  '第一段：以 <analysis> 开头、以 </analysis> 结尾，里面写你完整的推理过程（可以分段、列表、演算）。',
  '第二段：紧接着写最终回答，不要重复推理内容，也不要出现 <analysis> 或 </analysis> 标签。',
  '即使问题很简单，也必须先在 <analysis> 里写下你的确认过程，再给最终回答。',
].join('\n');

function withReasoningPrompt(prompt) {
  return `${REASONING_INSTRUCTION}\n\n---\n\n${prompt}`;
}

// 流式分片时标签可能被切在两次 delta 之间（比如先到 "<analy" 再到 "sis>"），
// 所以这里是一个状态机：detect（还没见到标签）→ analysis → text。
function createReasoningSplitter() {
  let state = 'detect';
  let buf = '';
  // 进入正文后先吃掉行首空白：闭合标签和正文之间常有空行，
  // 分片和整块两条路径必须给出一致的结果。
  let stripLeading = true;

  const openTags = REASONING_TAGS.map((t) => `<${t}>`);

  // 结尾有多少字符可能是「闭合标签的前半截」，这些必须留在缓冲区等下一片。
  function holdTail(s) {
    let hold = 0;
    for (const tag of REASONING_TAGS) {
      const close = `</${tag}>`;
      for (let i = Math.min(close.length - 1, s.length); i > 0; i -= 1) {
        if (s.slice(s.length - i).toLowerCase() === close.slice(0, i)) {
          hold = Math.max(hold, i);
          break;
        }
      }
    }
    return hold;
  }

  function findClose(s) {
    const lower = s.toLowerCase();
    let best = null;
    for (const tag of REASONING_TAGS) {
      const close = `</${tag}>`;
      const at = lower.indexOf(close);
      if (at >= 0 && (!best || at < best.index)) best = { index: at, len: close.length };
    }
    return best;
  }

  function drain(final) {
    const out = { reasoning: '', content: '' };

    if (state === 'detect') {
      const trimmed = buf.replace(/^[\s\uFEFF]+/, '');
      const lower = trimmed.toLowerCase();
      const hit = openTags.find((t) => lower.startsWith(t));
      if (hit) {
        state = 'analysis';
        buf = trimmed.slice(hit.length).replace(/^\r?\n/, '');
      } else {
        // 可能是标签的前半截，等下一片再说。
        const maybeTag = lower.startsWith('<') && openTags.some((t) => t.startsWith(lower));
        if (!final && (trimmed === '' || maybeTag)) return out;
        state = 'text';
      }
    }

    if (state === 'analysis') {
      const close = findClose(buf);
      if (close) {
        out.reasoning = buf.slice(0, close.index);
        buf = buf.slice(close.index + close.len).replace(/^[\s\uFEFF]+/, '');
        state = 'text';
        out.content = buf;
        buf = '';
        if (out.content) stripLeading = false;
        return out;
      }
      if (final) {
        out.reasoning = buf;
        buf = '';
        return out;
      }
      const hold = holdTail(buf);
      out.reasoning = buf.slice(0, buf.length - hold);
      buf = buf.slice(buf.length - hold);
      return out;
    }

    out.content = buf;
    buf = '';
    if (stripLeading) {
      out.content = out.content.replace(/^[\s\uFEFF]+/, '');
      if (out.content) stripLeading = false;
    }
    return out;
  }

  return {
    push(chunk) {
      buf += chunk;
      return drain(false);
    },
    flush() {
      return drain(true);
    },
  };
}

function splitReasoning(text) {
  const splitter = createReasoningSplitter();
  const first = splitter.push(text);
  const rest = splitter.flush();
  return {
    reasoning: first.reasoning + rest.reasoning,
    content: first.content + rest.content,
  };
}

// 支持三种写法：请求体 reasoning/thinking/enable_reasoning 布尔值、
// 请求头 x-doubao-reasoning，或者环境变量默认开启。
function reasoningEnabledFor(req, body) {
  const header = String(req.headers['x-doubao-reasoning'] || '').toLowerCase();
  if (header === '1' || header === 'true') return true;
  if (header === '0' || header === 'false') return false;
  const flag = body.reasoning ?? body.thinking ?? body.enable_reasoning;
  if (typeof flag === 'boolean') return flag;
  if (typeof flag === 'string') return flag === '1' || flag.toLowerCase() === 'true';
  return REASONING_DEFAULT;
}

function runCli({ provider = defaultProvider(), cwd, prompt, format, model, effort, sessionId, onLine, onChild, timeoutMs = null }) {
  // 媒体任务（出图）动辄几十秒，不能沿用对话的 TIMEOUT_MS（用户常设为 0 即不限），
  // 否则一个卡住的出图会一直占着队列。传 timeoutMs 时优先用它。
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-local-api-'));
    const promptFile = path.join(tempDir, 'prompt.txt');
    let fd;
    try {
      fs.writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
      fd = fs.openSync(promptFile, 'r');
    } catch (error) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return reject(error);
    }

    const child = spawnCli(provider, provider.chatArgs({ cwd, prompt, format, model, effort, sessionId }), {
      cwd,
      stdio: [fd, 'pipe', 'pipe'],
      env: process.env,
    });
    fs.closeSync(fd);
    if (typeof onChild === 'function') {
      try { onChild(child); } catch { /* 回调出错不影响主流程 */ }
    }

    let stdout = '';
    let stderr = '';
    let timer = null;
    let idleTimer = null;
    let lastFrameAt = Date.now();
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearInterval(idleTimer);
      fs.rmSync(tempDir, { recursive: true, force: true });
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };

    if (effectiveTimeout > 0) {
      timer = setTimeout(() => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 3000).unref();
        finish(Object.assign(new Error(`${provider.label} 超时（${effectiveTimeout} ms）`), { status: 504 }));
      }, effectiveTimeout);
    }

    // 流式请求长时间收不到任何字节，说明上游把进程挂住了。
    // 关掉以后卡死的进程会一直占着 provider 队列，直到服务被重启。
    if (onLine && STREAM_IDLE_TIMEOUT_MS > 0) {
      idleTimer = setInterval(() => {
        if (settled || Date.now() - lastFrameAt < STREAM_IDLE_TIMEOUT_MS) return;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 3000).unref();
        finish(Object.assign(
          new Error(`${provider.label} 连续 ${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)} 秒没有任何输出，已中止（CLI 可能卡在交互等待，请检查登录态）`),
          { status: 504, idle_timeout: true },
        ));
      }, 5000);
      idleTimer.unref();
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (!onLine) return;
      lastFrameAt = Date.now();
      const parts = stdout.split(/\r?\n/);
      stdout = parts.pop();
      for (const part of parts) {
        const obj = provider.parseLine(part);
        if (obj) onLine(obj);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish(cliLaunchError(provider, error)));
    child.on('close', (code) => {
      if (onLine && stdout.trim()) {
        const obj = provider.parseLine(stdout);
        if (obj) onLine(obj);
      }
      if (code !== 0) {
        const detail = stderr.trim().slice(-2000) || stdout.trim().slice(-2000);
        return finish(Object.assign(new Error(`${provider.label} 退出码 ${code}${detail ? `：${detail}` : ''}`), { status: 502 }));
      }
      finish(null, { stdout, stderr });
    });
  });
}

function baseHeaders(extra = {}) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  };
  // In public mode we deliberately do not enable wildcard CORS. Public API
  // clients are expected to be server-side; browser callers need an explicit
  // reverse-proxy origin policy instead.
  if (!PUBLIC_MODE) headers['Access-Control-Allow-Origin'] = '*';
  return headers;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  }));
  res.end(payload);
}

function sendError(res, error) {
  const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 500;
  sendJson(res, status, {
    error: {
      message: error.message || '内部错误',
      type: error.type || 'doubao_local_api_error',
      ...(error.details
        ? {
          code: error.type,
          ...error.details,
          // 只有提示词超限才给预检入口，别的错误挂这条建议会误导人。
          ...(error.type === 'prompt_too_long'
            ? { hint: '用 POST /api/check-payload 可在不调用模型的情况下预检任意请求体' }
            : {}),
        }
        : {}),
    },
  });
}

function validateCwd(value) {
  const cwd = path.resolve(value || DEFAULT_CWD);
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error(`工作目录不存在或不是目录：${cwd}`), { status: 400 });
  }
  return cwd;
}

function completionId() {
  return `chatcmpl-${crypto.randomUUID()}`;
}

async function handleCompletion(req, res, body) {
  const chatStartedAt = Date.now();
  // 客户端带了 tools 说明它是 agent 客户端（WorkBuddy / Cline / Continue 之类）。
  // 本网关只把提示词交给豆包 CLI，没有 function calling，这些定义会被静默丢掉——
  // 结果是"能回话但永远不调用工具"，从外面看就是 agent 不干活。这里明确留痕。
  if (Array.isArray(body.tools) && body.tools.length) {
    const names = body.tools.slice(0, 8).map((t) => (t && t.function && t.function.name) || '?').join(', ');
    console.warn(`客户端请求了 ${body.tools.length} 个工具（${names}），本网关不支持 function calling，已忽略`);
  }
  // Never let a remote caller choose where the local CLI runs.
  const cwd = validateCwd(PUBLIC_MODE ? DEFAULT_CWD : (body.doubao_cwd || req.headers['x-doubao-cwd']));
  // 开启思考通道时，提示词末尾追加一段格式约定，网关再把 <analysis> 拆出来。
  const reasoning = reasoningEnabledFor(req, body);
  // 在把 prompt 交给 CLI 之前先做长度预检：CLI 只会回一句
  // message_too_long，调用方根本不知道是文件太大、还是哪条消息撑爆的。
  const promptInfo = analyzePrompt(body.messages, reasoning);
  if (!promptInfo.within_limit) throw promptTooLongError(promptInfo);
  const basePrompt = messagesToPrompt(body.messages);
  const prompt = reasoning ? withReasoningPrompt(basePrompt) : basePrompt;
  // model 可写成 "provider/model" 指定上游；不带前缀走默认 provider。
  // 注意 "auto" 现在是一个正式的模型 id（CLI 的 9），不再当作「用默认值」的空标记。
  const routed = routeModel(body.model ? body.model : DEFAULT_MODEL);
  // 媒体模型（doubao-image / doubao-video / doubao-tts / doubao-music）不能走对话端点：
  // 它们不是 CLI 的对话模型，透传 --model 只会得到「模型不存在」。
  const mediaKind = mediaModelKind(routed.model);
  if (mediaKind) {
    throw mediaError(
      `模型 ${routed.model} 是${MEDIA_MODEL_META[mediaKind].label}，不支持 /v1/chat/completions`,
      400,
      'model_not_chat',
      {
        capability: MEDIA_MODEL_META[mediaKind].capability,
        endpoint: mediaEndpointFor(mediaKind),
        hint: `请把请求打到 ${mediaEndpointFor(mediaKind)}`,
        models_url: '/v1/models',
      },
    );
  }
  const provider = routed.provider;
  // 别名翻译：doubao-auto → 9、doubao-2-1-turbo → 4。
  // 真正传给 --model 的必须是上游 id，别名只活在网关这一层。
  const model = chatModelAlias(routed.model);
  if (!knownChatModel(provider, model)) {
    throw modelNotFoundError(provider, routed.model, modelCache.get(provider.id));
  }
  const sessionField = `${provider.id}_session_id`;
  const effort = body.doubao_effort || DEFAULT_EFFORT;
  const rawSession = body[sessionField] || body.doubao_session_id || req.headers['x-doubao-session-id'] || '';
  const sessionId = typeof rawSession === 'string' ? rawSession : '';
  // 响应回填调用方写的那个名字（auto / 9 / doubao-auto 都按原样回），
  // 而不是被翻译后的上游数字 id，客户端日志里就不会看到自己没写过的 9。
  const requestedLabel = (typeof body.model === 'string' && body.model.trim())
    ? body.model.trim()
    : '';
  const modelLabel = requestedLabel || model || provider.ownedBy;

  if (body.stream === true) {
    res.writeHead(200, baseHeaders({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    }));
    const id = completionId();
    const created = Math.floor(Date.now() / 1000);
    const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    send({
      id, object: 'chat.completion.chunk', created, model: modelLabel,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    });

    let streamed = '';
    let finalText = '';
    let session = sessionId;
    let reasoningChars = 0;
    const splitter = reasoning ? createReasoningSplitter() : null;
    // 思考片段走 reasoning_content，正文走 content，两者共用一条 SSE。
    const emit = (piece) => {
      if (piece.reasoning) {
        reasoningChars += piece.reasoning.length;
        send({
          id, object: 'chat.completion.chunk', created, model: modelLabel,
          choices: [{ index: 0, delta: { [REASONING_FIELD]: piece.reasoning }, finish_reason: null }],
        });
      }
      if (piece.content) {
        streamed += piece.content;
        send({
          id, object: 'chat.completion.chunk', created, model: modelLabel,
          choices: [{ index: 0, delta: { content: piece.content }, finish_reason: null }],
        });
      }
    };
    try {
      const output = await enqueueFor(provider.id, () => runCli({
        provider, cwd, prompt, format: 'stream-json', model, effort, sessionId,
        onLine: (obj) => {
          const delta = provider.deltaText(obj);
          if (delta) emit(splitter ? splitter.push(delta) : { content: delta });
          if (obj.type === 'result') {
            session = provider.frameSessionId(obj) || session;
            finalText = provider.frameText(obj) || finalText;
          }
        },
      }), 'chat·stream');
      // 把分片器里没吐完的尾巴放出来。
      if (splitter) emit(splitter.flush());
      if (!streamed && finalText) {
        // 上游没有流式增量时，用 result 帧的完整文本再走一遍拆分。
        emit(splitter ? splitReasoning(finalText) : { content: finalText });
      }
      const tail = {
        id, object: 'chat.completion.chunk', created, model: modelLabel,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      };
      if (session) tail[sessionField] = session;
      send(tail);
      res.write('data: [DONE]\n\n');
      void output;
    } catch (error) {
      // 以前这里只往 SSE 里写一段文字：HTTP 仍返回 200，日志和统计完全看不出失败，
      // 于是「服务卡死」在监控里表现为「一切正常」。
      const seconds = Math.round((Date.now() - chatStartedAt) / 1000);
      console.error(`对话失败（${provider.id}，${seconds} 秒，model=${modelLabel}）：${error.message}`);
      stats.lastError = { ts: Date.now(), provider: provider.id, model: modelLabel, seconds, message: error.message };
      stats.errors += 1;
      send({
        id, object: 'chat.completion.chunk', created, model: modelLabel,
        choices: [{ index: 0, delta: { content: `\n[错误] ${error.message}` }, finish_reason: 'stop' }],
      });
      res.write('data: [DONE]\n\n');
    }
    res.end();
    return;
  }

  const output = await enqueueFor(provider.id, () => runCli({ provider, cwd, prompt, format: 'json', model, effort, sessionId }), 'chat');
  const frame = resultFrame(output.stdout);
  if (!frame) {
    throw Object.assign(new Error(`未能从 ${provider.label} 输出中解析结果：${output.stdout.slice(-500)}`), { status: 502 });
  }
  const rawText = provider.frameText(frame);
  const split = reasoning ? splitReasoning(rawText) : { reasoning: '', content: rawText };
  const message = { role: 'assistant', content: split.content };
  if (split.reasoning) message[REASONING_FIELD] = split.reasoning;
  const response = {
    id: completionId(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: modelLabel,
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
  response[sessionField] = provider.frameSessionId(frame) || sessionId || null;
  sendJson(res, 200, response);
}

// 列模型每次都要起一次 CLI（几秒），短期缓存一下，控制台刷新不至于卡住。
// 缓存按 provider 分开：不同上游的模型清单互不影响。
const MODEL_CACHE_MS = 60_000;
const modelCache = new Map();
// 正在进行的后台刷新，避免同一时刻起多个 CLI 进程。
const modelRefreshing = new Map();

function normalizeModels(candidates, provider) {
  return candidates.map((item) => {
    const id = typeof item === 'string' ? item : item.id || item.name || item.model;
    const isObject = typeof item === 'object' && item !== null;
    return {
      id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: provider.ownedBy,
      name: isObject ? item.name : undefined,
      is_default: isObject ? item.is_default : undefined,
      efforts: isObject ? item.efforts : undefined,
      default_effort: isObject ? item.default_effort : undefined,
    };
  }).filter((item) => item.id);
}

function refreshModels(provider) {
  if (modelRefreshing.has(provider.id)) return modelRefreshing.get(provider.id);
  const task = (async () => {
    try {
      const raw = (await enqueueFor(provider.id, () => runModelList(provider), 'models')).stdout;
      let candidates = provider.parseModels(raw);
      if (!candidates.length && provider === defaultProvider() && DEFAULT_MODEL) candidates = [DEFAULT_MODEL];
      const data = normalizeModels(candidates, provider);
      if (data.length) modelCache.set(provider.id, { at: Date.now(), data });
      return data;
    } finally {
      modelRefreshing.delete(provider.id);
    }
  })();
  modelRefreshing.set(provider.id, task);
  return task;
}

async function handleModels(req, res, forceRefresh = false, provider = defaultProvider()) {
  // 媒体模型（image/video/audio）不在 CLI 的 model list 里，由网关补在尾部：
  // 对话模型仍走 CLI 枚举 + 缓存，媒体模型是静态注册表，两者拼在一个 list 里。
  const withMediaModels = (payload) => {
    if (!provider || provider.id !== 'doubao') return payload;
    // 对话模型改写 id：纯数字 id（9 / 4）换成可读 id，数字原样进 aliases。
    const base = (Array.isArray(payload.data) ? payload.data : []).map((item) => {
      if (!item) return item;
      const canonical = CHAT_MODEL_CANONICAL[item.id];
      if (!canonical) return item;
      const aliases = Array.from(CHAT_MODEL_NAMES[item.id] || []).filter((a) => a !== canonical);
      return {
        ...item,
        id: canonical,
        upstream_id: item.id,
        aliases: aliases.length ? aliases : undefined,
      };
    });
    const seen = new Set(base.map((item) => item && item.id).filter(Boolean));
    const extra = mediaModelEntries().filter((item) => !seen.has(item.id));
    return extra.length ? { ...payload, data: [...base, ...extra] } : { ...payload, data: base };
  };
  const cached = modelCache.get(provider.id);
  const fresh = Boolean(cached && cached.data && Date.now() - cached.at < MODEL_CACHE_MS);
  if (!forceRefresh && fresh) {
    return sendJson(res, 200, withMediaModels({ object: 'list', data: cached.data, cached: true }));
  }
  // 有旧数据就先给旧数据、刷新放后台：
  // 一个卡住的对话不该让「读模型列表」也跟着排队几分钟。
  if (!forceRefresh && cached && cached.data) {
    // 正在装 CLI 时不刷新：npm 会短暂换掉全局包目录，这期间的 CLI 子进程
    // 必然失败（退出码 5），日志里只会多出一串无意义的报错，缓存也是好的。
    if (!(cliInstallJob && cliInstallJob.state === 'running')) {
      refreshModels(provider).catch((error) => {
        console.error(`后台刷新模型列表失败（${provider.id}）：${error.message}`);
      });
    }
    return sendJson(res, 200, withMediaModels({ object: 'list', data: cached.data, cached: true, stale: true }));
  }
  const data = await refreshModels(provider);
  sendJson(res, 200, withMediaModels({ object: 'list', data }));
}

function runSimple(provider, args, label, timeoutMs = SIMPLE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawnCli(provider, args, {
      cwd: DEFAULT_CWD,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let timer = null;
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    // 默认不设上限（timeoutMs = 0）。关掉以后，卡住的命令会一直占着 provider 队列。
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2000).unref();
        finish(Object.assign(
          new Error(`${label || provider.label} 超时（${Math.round(timeoutMs / 1000)} 秒），已中止`),
          { status: 504 },
        ));
      }, timeoutMs);
      timer.unref();
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish(cliLaunchError(provider, error)));
    child.on('close', (code) => {
      if (code !== 0) return finish(new Error(stderr.trim() || `${label || provider.label} 退出码 ${code}`));
      finish(null, { stdout, stderr, code });
    });
  });
}

function runModelList(provider) {
  return runSimple(provider, provider.modelsArgs(), 'model list');
}

function runAuthStatus(provider) {
  return runSimple(provider, provider.authArgs(), 'auth status');
}

function openBrowser(url) {
  if (NO_BROWSER) return;
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  execFile(command, args, { windowsHide: true }, (error) => {
    if (error) console.log(`无法自动打开浏览器，请手动访问：${url}（${error.message}）`);
  });
}

// 以当前运行方式重新拉起一个脱离父进程的实例（exe 双击启动 / node server.js）。
function spawnSelf() {
  const env = { ...process.env, DOUBAO_START_RETRY: '1' };
  const options = {
    cwd: BASE_DIR,
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: false,
  };
  const child = IS_SEA
    ? spawn(process.execPath, [], options)
    : spawn(process.execPath, [path.join(__dirname, 'server.js')], options);
  child.unref();
  return child.pid;
}

function shutdownService(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  serviceRunning = false;
  console.log('服务正在退出…');
  const exit = () => process.exit(code);
  server.close(exit);
  setTimeout(exit, 3000).unref();
}

function restartService() {
  if (shuttingDown) return;
  shuttingDown = true;
  serviceRunning = false;
  console.log('服务正在重启…');
  let launched = false;
  const launch = () => {
    if (launched) return;
    launched = true;
    try {
      const pid = spawnSelf();
      console.log(`已拉起新实例（PID ${pid}）`);
    } catch (error) {
      console.error(`重启失败：${error.message}`);
    }
  };
  // 先关闭监听释放端口，再拉起新进程；端口被旧进程占用的瞬间由新进程自动重试。
  server.close(() => {
    launch();
    setTimeout(() => process.exit(0), 250);
  });
  setTimeout(() => {
    launch();
    process.exit(0);
  }, 2500).unref();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // 密钥文件被外部改过（手工编辑 / 另一个实例写入）时先重新加载，
  // 否则接下来的「生成/删除密钥」会用旧的内存快照覆盖外部改动。
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/v1')) {
    reloadKeyStoreIfChanged();
  }

  // /api/* 会明文返回密钥，必须挡住浏览器跨站请求：浏览器跨源 fetch 一定带 Origin，
  // 而同源访问（直接打开控制台）不带。
  // 同时限制为「仅本机 socket」：否则同一局域网里任何人打开 http://<本机IP>:8787/
  // 都能读到全部明文密钥，等于门禁形同虚设。手机端只用 /v1/*，不需要管理接口。
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    if (!PUBLIC_MODE && !isLoopback(req)) {
      return sendJson(res, 403, {
        error: {
          message: '管理接口仅限本机访问，请在本机浏览器打开 http://127.0.0.1:' + PORT + '/',
          type: 'lan_management_forbidden',
        },
      });
    }
    const origin = req.headers.origin;
    if (origin) {
      let sameLocal = false;
      try {
        const parsedOrigin = new URL(origin);
        const host = parsedOrigin.hostname;
        const localHosts = ['127.0.0.1', 'localhost', '::1', '[::1]'];
        sameLocal = localHosts.includes(host) && (!parsedOrigin.port || Number(parsedOrigin.port) === PORT);
      } catch {
        sameLocal = false;
      }
      if (!sameLocal) {
        return sendJson(res, 403, { error: { message: '拒绝跨站访问管理接口', type: 'forbidden_origin' } });
      }
    }
  }

  // Public mode: the web console and key-management endpoints are local-only
  // features. Disabling them outright means a proxy misconfiguration cannot
  // leak keys or hand out control of the local CLI.
  if (PUBLIC_MODE && (url.pathname === '/' || url.pathname === '/api' || url.pathname.startsWith('/api/'))) {
    return sendJson(res, 404, { error: { message: '未找到接口', type: 'not_found' } });
  }

  if (req.method === 'OPTIONS') {
    if (PUBLIC_MODE) {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(204, baseHeaders({
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Doubao-Cwd, X-Doubao-Session-Id',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    }));
    return res.end();
  }

  if ((url.pathname === '/v1' || url.pathname === '/v1/') && req.method === 'GET') {
    if (PUBLIC_MODE) return sendJson(res, 404, { error: { message: '未找到接口', type: 'not_found' } });
    res.writeHead(302, { Location: '/' });
    return res.end();
  }

  if (url.pathname.startsWith('/v1/')) {
    // 软停止：进程还在（控制台可点「启动服务」恢复），但不接受业务请求。
    if (!serviceRunning) {
      return sendJson(res, 503, {
        error: { message: '服务已停止，请在控制台点击「启动服务」恢复', type: 'service_paused' },
      });
    }
    // 鉴权策略：本机（127.0.0.1 / ::1）免鉴权，零配置直连；
    // 来自局域网或外网的请求必须带有效 API Key；PUBLIC_MODE=1 或
    // DOUBAO_REQUIRE_AUTH=1 时连本机也一并校验。
    if (needsAuth(req) && !authorized(req)) {
      return sendJson(res, 401, { error: { message: 'API Key 无效', type: 'invalid_api_key' } });
    }
    if (rateLimited(req)) {
      return sendJson(res, 429, { error: { message: '请求过于频繁', type: 'rate_limited' } });
    }
  }

  try {
    // 根路径 = 新版控制台（原 /v2 已转正）。页面缺失（未拷文件 / 未内嵌 SEA）时
    // 自动回落旧控制台，行为与上线前一致，不会白屏。
    if (url.pathname === '/' && req.method === 'GET') {
      const html = readConsoleV2Html();
      if (html) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      }
      console.log('未找到 public/console-v2.html（或未内嵌到 SEA），控制台回落到旧版');
      const legacy = readIndexHtml();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(legacy);
    }
    // 旧版控制台留在 /classic，用于对照与回滚。
    if ((url.pathname === '/classic' || url.pathname === '/classic/') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(readIndexHtml());
    }
    // 老书签/老链接兼容：/v2 永久指向根路径。
    if ((url.pathname === '/v2' || url.pathname === '/v2/') && req.method === 'GET') {
      if (PUBLIC_MODE) return sendJson(res, 404, { error: { message: '未找到接口', type: 'not_found' } });
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
    // 媒体产物：图片/视频生成后落在 MEDIA_DIR，按文件名对外提供。
    // PUBLIC_MODE 下不暴露任何用户产物；basename 防目录穿越。
    if (url.pathname.startsWith('/media/') && req.method === 'GET') {
      if (PUBLIC_MODE) {
        return sendJson(res, 404, { error: { message: '未找到接口', type: 'not_found' } });
      }
      const name = path.basename(decodeURIComponent(url.pathname.slice(7)));
      const file = path.join(MEDIA_DIR, name);
      if (!name || !file.startsWith(MEDIA_DIR) || !fs.existsSync(file)) {
        return sendJson(res, 404, { error: { message: '文件不存在', type: 'not_found' } });
      }
      return serveMediaFile(req, res, file);
    }
    if (url.pathname === '/api/info' && req.method === 'GET') {
      const displayHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
      return sendJson(res, 200, {
        address: `http://${displayHost}:${PORT}/v1`,
        rootUrl: `http://${displayHost}:${PORT}`,
        consoleUrl: `http://${displayHost}:${PORT}/`,
        healthUrl: `http://${displayHost}:${PORT}/health`,
        chatUrl: `http://${displayHost}:${PORT}/v1/chat/completions`,
        modelsUrl: `http://${displayHost}:${PORT}/v1/models`,
        cwd: DEFAULT_CWD,
        cli: (defaultProvider().bin() || {}).command || null,
        provider: defaultProvider().id,
        providers: providerStatus(),
        default_model: DEFAULT_MODEL ? chatModelPublicId(DEFAULT_MODEL) : null,
        key_configured: Boolean(currentApiKey()),
        key_source: apiKeySource(),
        key_count: keyStore.keys.length,
        active_key_id: keyStore.activeId,
        key_file: KEYS_FILE,
        auth_required: REQUIRE_AUTH,
        auth_mode: AUTH_MODE,
        lan_url: `http://${localLanIp() || '<本机IP>'}:${PORT}`,
        listen_all: HOST === '0.0.0.0',
        permission_mode: PERMISSION_MODE,
        reasoning_default: REASONING_DEFAULT,
        reasoning_field: REASONING_FIELD,
        max_prompt_chars: MAX_PROMPT_CHARS,
        max_request_bytes: MAX_REQUEST_BYTES,
        check_payload_url: `http://${displayHost}:${PORT}/api/check-payload`,
        version: VERSION,
        packaged: IS_SEA,
        state: serviceRunning ? 'running' : 'paused',
        pid: process.pid,
        started_at: new Date(STARTED_AT).toISOString(),
        uptime_ms: Date.now() - STARTED_AT,
      });
    }

    // 发送前自查：把 /v1/chat/completions 的请求体原样 POST 到这里，
    // 不调用模型、不占 CLI 队列，直接返回是否超限以及每条消息的长度占比。
    if (url.pathname === '/api/check-payload' && req.method === 'POST') {
      const body = await readBody(req);
      const reasoning = reasoningEnabledFor(req, body);
      const info = analyzePrompt(body.messages, reasoning);
      return sendJson(res, 200, {
        ...info,
        reasoning,
        would_fail: !info.within_limit,
        predicted_status: info.within_limit ? 200 : 413,
        note: info.within_limit
          ? '长度在 CLI 上限内，可以发送'
          : `将超出 ${info.over_by} 字符，建议先拆分再发送`,
      });
    }

    // 媒体上游状态：前端「媒体」页和排障都靠这一个接口。
    if (url.pathname === '/api/media' && req.method === 'GET') {
      const bin = findMediaCli();
      const payload = {
        available: Boolean(bin),
        bin: bin || null,
        media_dir: MEDIA_DIR,
        url_base: `http://${HOST === '0.0.0.0' ? (localLanIp() || '127.0.0.1') : HOST}:${PORT}/media`,
        // seedream_5.5 是即梦的图片模型名；豆包通道用它纯属误导，只在即梦上游暴露。
        image_model: MEDIA_IMAGE_PROVIDER === 'dreamina' ? MEDIA_IMAGE_MODEL : null,
        // 网关注册的媒体模型 ID：客户端可直接拿这些值填 model。
        models: { ...MEDIA_MODEL_IDS },
        image: {
          provider: MEDIA_IMAGE_PROVIDER === 'dreamina' ? 'dreamina' : 'doubao',
          model: MEDIA_IMAGE_PROVIDER === 'dreamina' ? MEDIA_IMAGE_MODEL : MEDIA_MODEL_IDS.image,
          available: MEDIA_IMAGE_PROVIDER === 'dreamina' ? Boolean(bin) : true,
          timeout_ms: MEDIA_IMAGE_PROVIDER === 'dreamina' ? MEDIA_TIMEOUT_MS : MEDIA_IMAGE_TIMEOUT_MS,
          max_bytes: MEDIA_IMAGE_MAX_BYTES,
          switch_hint: '请求体传 provider:"dreamina" 可临时切到即梦上游',
        },
        credit_ceiling: MEDIA_CREDIT_CEILING,
        timeout_ms: MEDIA_TIMEOUT_MS,
        video: {
          provider: MEDIA_VIDEO_PROVIDER === 'dreamina' ? 'dreamina' : 'doubao',
          available: MEDIA_VIDEO_PROVIDER === 'dreamina' ? Boolean(bin) : true,
          model: MEDIA_VIDEO_MODEL || null,
          timeout_ms: MEDIA_VIDEO_PROVIDER === 'dreamina' ? MEDIA_VIDEO_TIMEOUT_MS : MEDIA_DOUBAO_VIDEO_TIMEOUT_MS,
          max_bytes: MEDIA_VIDEO_MAX_BYTES,
          modes: MEDIA_VIDEO_PROVIDER === 'dreamina' ? [...VIDEO_MODES] : ['t2v'],
          durations: '5-30s（整数秒）',
          switch_hint: '请求体传 provider:"dreamina" 可用即梦通道（支持首尾帧）',
        },
        audio: {
          provider: MEDIA_AUDIO_PROVIDER === 'dreamina' ? 'dreamina' : 'doubao',
          available: MEDIA_AUDIO_PROVIDER === 'dreamina' ? Boolean(bin) : true,
          tts_model: MEDIA_TTS_MODEL || null,
          tts_voice: MEDIA_TTS_VOICE || null,
          tts_scenario: MEDIA_TTS_SCENARIO || null,
          music_model: MEDIA_MUSIC_MODEL || null,
          timeout_ms: MEDIA_AUDIO_PROVIDER === 'dreamina' ? MEDIA_AUDIO_TIMEOUT_MS : MEDIA_DOUBAO_AUDIO_TIMEOUT_MS,
          max_bytes: MEDIA_AUDIO_MAX_BYTES,
          switch_hint: '请求体传 provider:"dreamina" 可切到即梦 TTS（需要数字音色 ID）',
        },
        jobs: {
          active: [...MEDIA_JOBS.values()].filter((job) => job.status === 'queued' || job.status === 'running').length,
          total: MEDIA_JOBS.size,
        },
        routes: {
          generations: '/v1/images/generations',
          edits: '/v1/images/edits',
          videos: '/v1/videos',
          speech: '/v1/audio/speech',
          music: '/v1/audio/music',
          jobs: '/v1/jobs',
          voices: '/api/media/voices',
          models: '/api/media/models?type=video|audio',
          login: '/api/media/login',
        },
      };
      if (bin) {
        try {
          payload.version = (await mediaCliVersion()).version || null;
        } catch { payload.version = null; }
        const auth = await mediaAuthState();
        payload.authorized = auth.authorized;
        payload.account = auth.authorized ? auth.account : null;
        payload.auth_error = auth.authorized ? null : auth.error;
        if (auth.authorized) {
          try {
            payload.project_id = await resolveMediaProjectId();
          } catch (error) {
            payload.project_id = null;
            payload.project_error = error.message;
          }
        }
      }
      return sendJson(res, 200, payload);
    }

    // 音色清单：TTS 必须给 voice-id，这个接口让调用方知道合法取值。
    if (url.pathname === '/api/media/voices' && req.method === 'GET') {
      const auth = await mediaAuthState();
      if (!auth.authorized) {
        return sendJson(res, 401, {
          error: {
            message: '即梦账号未授权，音色清单需要授权后才能读取',
            type: 'media_unauthorized',
            login_url: `http://127.0.0.1:${PORT}/api/media/login`,
          },
        });
      }
      const cached = mediaListCacheGet('voices');
      if (cached) return sendJson(res, 200, cached);
      const result = await runMediaCli(['voice', 'ls', '--format', 'json'], { timeoutMs: 30000 });
      if (!result.ok) {
        return sendJson(res, 502, {
          error: {
            message: '读取音色清单失败',
            type: 'media_cli_error',
            cli_error: (result.error && result.error.message) || null,
          },
        });
      }
      return sendJson(res, 200, mediaListCacheSet('voices', { data: result.data || {} }));
    }

    // 模型目录：视频/音乐必须显式给 model，这里暴露可选项与各自限制。
    if (url.pathname === '/api/media/models' && req.method === 'GET') {
      const type = (url.searchParams.get('type') || '').toLowerCase();
      if (type && !['image', 'video', 'audio'].includes(type)) {
        return sendJson(res, 400, {
          error: { message: 'type 只支持 image / video / audio', type: 'invalid_request_error' },
        });
      }
      // 豆包通道的媒体模型是网关内置注册表：不需要即梦授权、也不用起 CLI。
      // 只有显式切到 dreamina 上游时，才去读即梦的 `model ls`。
      const NATIVE_KINDS = { image: ['image', 'imageEdit'], video: ['video'], audio: ['tts', 'music'] };
      const NATIVE_PROVIDER = {
        image: MEDIA_IMAGE_PROVIDER, video: MEDIA_VIDEO_PROVIDER, audio: MEDIA_AUDIO_PROVIDER,
      };
      const requestedTypes = type ? [type] : ['image', 'video', 'audio'];
      if (requestedTypes.every((t) => NATIVE_PROVIDER[t] !== 'dreamina')) {
        const wantedIds = new Set(requestedTypes.flatMap((t) => NATIVE_KINDS[t]).map((k) => MEDIA_MODEL_IDS[k]));
        const models = mediaModelEntries().filter((item) => wantedIds.has(item.id));
        return sendJson(res, 200, {
          type: type || 'all',
          provider: 'doubao',
          source: 'gateway',
          cached: false,
          note: '豆包通道的媒体模型由网关注册；model 只声明能力，底层具体模型由 CLI 内置工具决定，不接受 --model 覆盖。',
          data: { models },
        });
      }
      const auth = await mediaAuthState();
      if (!auth.authorized) {
        return sendJson(res, 401, {
          error: {
            message: '即梦账号未授权，模型清单需要授权后才能读取',
            type: 'media_unauthorized',
            login_url: `http://127.0.0.1:${PORT}/api/media/login`,
          },
        });
      }
      const cacheKey = `models:${type || 'all'}`;
      const cached = mediaListCacheGet(cacheKey);
      if (cached) return sendJson(res, 200, cached);
      const args = ['model', 'ls'];
      if (type) args.push('--type', type);
      args.push('--format', 'json');
      const result = await runMediaCli(args, { timeoutMs: 30000 });
      if (!result.ok) {
        return sendJson(res, 502, {
          error: {
            message: '读取模型清单失败',
            type: 'media_cli_error',
            cli_error: (result.error && result.error.message) || null,
          },
        });
      }
      return sendJson(res, 200, mediaListCacheSet(cacheKey, { type: type || 'all', data: result.data || {} }));
    }

    // 发起即梦授权：CLI 会返回一个设备码和授权链接，用户在浏览器确认后
    // 网关这边用 /api/media 复检。授权态由 CLI 自己持久化，不需要我们存 token。
    if (url.pathname === '/api/media/login' && req.method === 'POST') {
      if (!findMediaCli()) {
        return sendJson(res, 503, {
          error: { message: '未找到即梦 CLI（dreamina-canvas）', type: 'media_cli_missing' },
        });
      }
      const result = await runMediaCli(['auth', 'login', '--no-browser', '--non-interactive', '--format', 'json'], { timeoutMs: 45000 });
      const data = result.data || {};
      // 真实字段是 challenge.verificationUriComplete / verificationUri，
      // 不是笼统的 url；按优先级挑一个能给用户直接点开的。
      const challenge = (data && data.challenge) || data;
      const candidates = collectIds(challenge, /^(verificationUriComplete|verificationUri|url|webUrl|loginUrl)$/i)
        .filter((item) => /^https?:\/\//i.test(item));
      const url = (challenge && (challenge.verificationUriComplete || challenge.verificationUri))
        || candidates[0]
        || null;
      if (!result.ok && !url) {
        return sendJson(res, 502, {
          error: {
            message: '发起即梦授权失败',
            type: 'media_login_failed',
            cli_error: (result.error && result.error.message) || result.stderr.trim() || null,
          },
        });
      }
      return sendJson(res, 200, {
        ok: true,
        url,
        challenge: data.challenge || data,
        note: '在浏览器完成授权后，用 GET /api/media 复检 authorized 字段。',
      });
    }

    // 首次使用时账号下可能一个画布都没有，这里按需建一个并设为当前画布。
    if (url.pathname === '/api/media/project' && req.method === 'POST') {
      const auth = await mediaAuthState();
      if (!auth.authorized) {
        return sendJson(res, 401, {
          error: { message: '即梦账号未授权，请先完成授权', type: 'media_unauthorized' },
        });
      }
      const name = `本地API-${new Date().toISOString().slice(0, 10)}`;
      const result = await runMediaCli([
        'canvas', 'create', name, '--use', '--non-interactive', '--yes', '--format', 'json',
      ], { timeoutMs: 30000 });
      if (!result.ok) {
        return sendJson(res, 502, {
          error: {
            message: '创建即梦画布失败',
            type: 'media_project_create_failed',
            cli_error: (result.error && result.error.message) || result.stderr.trim() || null,
          },
        });
      }
      return sendJson(res, 200, {
        ok: true,
        name,
        project_id: collectIds(result.data, /^projectId$/i)[0] || null,
        data: result.data,
      });
    }

    // 多上游：目前只有 doubao 一个 provider，接口先留好，
    // 之后新增 CLI 只需往 PROVIDERS 里加一项，前端不用改。
    // --- CLI 检测与一键安装 ---------------------------------------------------
    // 检测只读文件系统，不起子进程：控制台每次进「上游」都要调，必须快。
    if (url.pathname === '/api/cli/detect' && req.method === 'GET') {
      return sendJson(res, 200, cliDetect());
    }
    // 装软件到本机这件事只允许本机发起；局域网设备最多能看状态，
    // 否则同一网段的任何设备都能往这台机器写全局 npm 包。
    if (url.pathname === '/api/cli/install' && req.method === 'POST') {
      if (!isLoopback(req)) {
        return sendJson(res, 403, { error: { message: '只允许在本机触发安装', type: 'local_only' } });
      }
      if (REQUIRE_AUTH && !authorized(req)) {
        return sendJson(res, 401, { error: { message: 'API Key 无效', type: 'invalid_api_key' } });
      }
      const body = await readBody(req);
      return sendJson(res, 202, { ok: true, install: startCliInstall(body || {}) });
    }
    if (url.pathname === '/api/cli/install' && req.method === 'DELETE') {
      if (!isLoopback(req)) {
        return sendJson(res, 403, { error: { message: '只允许在本机取消安装', type: 'local_only' } });
      }
      return sendJson(res, 200, { ok: true, install: cancelCliInstall() });
    }
    const cliInstallMatch = url.pathname.match(/^\/api\/cli\/install\/([a-f0-9]{6,64})$/);
    if (cliInstallMatch && req.method === 'GET') {
      if (!cliInstallJob || cliInstallJob.id !== cliInstallMatch[1]) {
        return sendJson(res, 404, { error: { message: '没有这个安装任务', type: 'not_found' } });
      }
      return sendJson(res, 200, { ok: true, install: cliInstallSnapshot(cliInstallJob) });
    }

    if (url.pathname === '/api/providers' && req.method === 'GET') {
      return sendJson(res, 200, {
        default_provider: defaultProvider().id,
        providers: providerStatus(),
        routing: 'model 支持 "provider/model" 前缀（如 doubao/pro），不带前缀走默认 provider',
      });
    }

    // 上游页一次拿全：通道占用、路由、上游状态。
    // 拆成三个请求让前端自己拼，迟早拼出「页面说的和服务做的不一致」。
    if (url.pathname === '/api/upstream' && req.method === 'GET') {
      const primary = defaultProvider().id;
      const cached = modelCache.get(primary);
      const active = new Map(runningSnapshot().map((item) => [item.provider, item]));
      const lanes = UPSTREAM_LANES.map((lane) => {
        const hit = active.get(lane.key);
        active.delete(lane.key);
        return {
          key: lane.key,
          label: lane.label,
          note: lane.note || '',
          active: hit
            ? { label: hit.label || '', elapsed_ms: hit.elapsedMs, waited_ms: hit.waitedMs }
            : null,
        };
      });
      // 代码里新加了通道而这里忘了登记，也要让它自己冒出来，不能静默吞掉
      for (const [key, hit] of active) {
        lanes.push({
          key,
          label: key,
          note: '',
          active: { label: hit.label || '', elapsed_ms: hit.elapsedMs, waited_ms: hit.waitedMs },
        });
      }
      return sendJson(res, 200, {
        default_provider: primary,
        providers: providerStatus(),
        lanes,
        routing: {
          default_provider: primary,
          prefix: `${primary}/<model>`,
          note: '带 provider/model 前缀按前缀路由，不带前缀走默认上游',
        },
        // 跟 /v1/models 报同一个数：只算 provider 自己那份会显示 18，
        // 而模型页是 23，用户会以为哪边漏了。
        model_count: (() => {
          // 缓存还没建起来时宁可回 null，也不要报「5 个模型」——
          // 那 5 个只是媒体端点，会让人以为上游只剩 5 个模型。
          const base = cached && cached.data ? cached.data : [];
          if (!base.length) return null;
          const seen = new Set(base.map((m) => m.id));
          return base.length + mediaModelEntries().filter((m) => !seen.has(m.id)).length;
        })(),
        model_cache_age_ms: cached ? Date.now() - cached.at : null,
        last_error: stats.lastError || null,
        inflight: stats.inflight,
        uptime_ms: Date.now() - STARTED_AT,
      });
    }

    // --- 服务生命周期 ---------------------------------------------------------
    if (url.pathname === '/api/lifecycle' && req.method === 'GET') {
      return sendJson(res, 200, {
        state: serviceRunning ? 'running' : 'paused',
        pid: process.pid,
        startedAt: new Date(STARTED_AT).toISOString(),
        uptimeMs: Date.now() - STARTED_AT,
        host: HOST,
        port: PORT,
        packaged: IS_SEA,
        version: VERSION,
        authRequired: REQUIRE_AUTH,
        authMode: AUTH_MODE,
        inflight: stats.inflight,
      });
    }
    if (url.pathname === '/api/lifecycle/start' && req.method === 'POST') {
      if (serviceRunning) return sendJson(res, 200, { state: 'running', changed: false });
      serviceRunning = true;
      console.log('服务已启动（恢复接受 /v1 请求）');
      return sendJson(res, 200, { state: 'running', changed: true });
    }
    if (url.pathname === '/api/lifecycle/stop' && req.method === 'POST') {
      if (!serviceRunning) return sendJson(res, 200, { state: 'paused', changed: false });
      serviceRunning = false;
      console.log('服务已停止（进程保留，可在控制台重新启动）');
      return sendJson(res, 200, { state: 'paused', changed: true });
    }
    if (url.pathname === '/api/lifecycle/restart' && req.method === 'POST') {
      sendJson(res, 202, { ok: true, message: '正在重启服务' });
      setTimeout(() => restartService(), 200);
      return;
    }
    if (url.pathname === '/api/lifecycle/shutdown' && req.method === 'POST') {
      sendJson(res, 202, { ok: true, message: '服务正在退出' });
      setTimeout(() => shutdownService(0), 200);
      return;
    }

    // --- 运行统计与日志 -------------------------------------------------------
    if (url.pathname === '/api/stats' && req.method === 'GET') {
      const chats = stats.recent.filter((item) => item.kind === 'chat' && item.status === 200);
      const avgMs = chats.length
        ? Math.round(chats.reduce((sum, item) => sum + (item.ms || 0), 0) / chats.length)
        : 0;
      return sendJson(res, 200, {
        ...stats,
        uptimeMs: Date.now() - STARTED_AT,
        startedAt: new Date(STARTED_AT).toISOString(),
        avgChatMs: avgMs,
        modelCacheAgeMs: modelCache.has(defaultProvider().id)
          ? Date.now() - modelCache.get(defaultProvider().id).at
          : null,
        // 超时全关时，这里就是判断「是不是卡住了」的唯一依据：
        // running 里某个任务 elapsedMs 一路上涨不动，说明上游挂了，该重启了。
        running: runningSnapshot(),
        timeouts: {
          chat_ms: TIMEOUT_MS,
          simple_ms: SIMPLE_TIMEOUT_MS,
          stream_idle_ms: STREAM_IDLE_TIMEOUT_MS,
          unlimited: TIMEOUT_MS === 0 && SIMPLE_TIMEOUT_MS === 0 && STREAM_IDLE_TIMEOUT_MS === 0,
        },
      });
    }
    if (url.pathname === '/api/logs' && req.method === 'GET') {
      const since = Number.parseInt(url.searchParams.get('since') || '0', 10) || 0;
      const level = url.searchParams.get('level') || '';
      const items = logBuffer.filter((item) => item.id > since && (!level || item.level === level));
      return sendJson(res, 200, { logs: items, lastId: logSeq, limit: LOG_LIMIT });
    }
    if (url.pathname === '/api/logs' && req.method === 'DELETE') {
      logBuffer.length = 0;
      return sendJson(res, 200, { ok: true, lastId: logSeq });
    }

    // --- multi-key management -------------------------------------------------
    if (url.pathname === '/api/keys' && req.method === 'GET') {
      return sendJson(res, 200, {
        keys: keyStore.keys.map(publicKeyEntry),
        activeId: keyStore.activeId,
        source: apiKeySource(),
        envKey: ENV_API_KEY || null,
      });
    }
    if (url.pathname === '/api/keys' && req.method === 'POST') {
      if (ENV_API_KEY) {
        return sendJson(res, 409, { error: { message: '已由环境变量 DOUBAO_LOCAL_API_KEY 管理密钥，请先移除该环境变量' } });
      }
      const body = await readBody(req);
      const entry = makeKeyEntry(`dbk_${crypto.randomBytes(24).toString('base64url')}`, body.label);
      keyStore.keys.push(entry);
      keyStore.activeId = entry.id;
      saveKeyStore();
      return sendJson(res, 201, { key: publicKeyEntry(entry), source: 'file' });
    }

    const keyIdMatch = url.pathname.match(/^\/api\/keys\/([^/]+)$/);
    if (keyIdMatch && req.method === 'PATCH') {
      if (ENV_API_KEY) {
        return sendJson(res, 409, { error: { message: '密钥由环境变量管理，不可修改' } });
      }
      const id = decodeURIComponent(keyIdMatch[1]);
      const entry = keyStore.keys.find((k) => k.id === id);
      if (!entry) return sendJson(res, 404, { error: { message: '密钥不存在' } });
      const body = await readBody(req);
      if (typeof body.label === 'string') entry.label = body.label.trim().slice(0, 80);
      if (typeof body.enabled === 'boolean') entry.enabled = body.enabled;
      if (body.active === true && entry.enabled) keyStore.activeId = entry.id;
      saveKeyStore();
      return sendJson(res, 200, { key: publicKeyEntry(entry), activeId: keyStore.activeId });
    }
    if (keyIdMatch && req.method === 'DELETE') {
      if (ENV_API_KEY) {
        return sendJson(res, 409, { error: { message: '密钥由环境变量管理，不可删除' } });
      }
      const id = decodeURIComponent(keyIdMatch[1]);
      const before = keyStore.keys.length;
      const removed = keyStore.keys.filter((k) => k.id === id);
      keyStore.keys = keyStore.keys.filter((k) => k.id !== id);
      if (keyStore.keys.length === before) return sendJson(res, 404, { error: { message: '密钥不存在' } });
      removed.forEach((k) => deletedKeyValues.add(k.key));
      if (keyStore.activeId === id) keyStore.activeId = keyStore.keys[0]?.id || '';
      saveKeyStore();
      return sendJson(res, 200, { ok: true, activeId: keyStore.activeId });
    }
    if (url.pathname === '/api/keys' && req.method === 'DELETE') {
      if (ENV_API_KEY) {
        return sendJson(res, 409, { error: { message: '密钥由环境变量管理，不可删除' } });
      }
      keyStore.keys.forEach((k) => deletedKeyValues.add(k.key));
      keyStore = { keys: [], activeId: '' };
      saveKeyStore({ skipMerge: true });
      return sendJson(res, 200, { ok: true, source: 'none' });
    }

    // --- legacy single-key endpoints (kept for older clients) -----------------
    if (url.pathname === '/api/key' && req.method === 'GET') {
      return sendJson(res, 200, { key: currentApiKey(), source: apiKeySource() });
    }
    if (url.pathname === '/api/key' && req.method === 'POST') {
      if (ENV_API_KEY) {
        return sendJson(res, 409, { error: { message: '密钥由环境变量 DOUBAO_LOCAL_API_KEY 管理，请在环境变量中修改' } });
      }
      const body = await readBody(req);
      const entry = makeKeyEntry(`dbk_${crypto.randomBytes(24).toString('base64url')}`, body.label);
      keyStore.keys.push(entry);
      keyStore.activeId = entry.id;
      saveKeyStore();
      return sendJson(res, 200, { key: entry.key, source: 'file' });
    }
    if (url.pathname === '/api/key' && req.method === 'DELETE') {
      if (ENV_API_KEY) {
        return sendJson(res, 409, { error: { message: '密钥由环境变量 DOUBAO_LOCAL_API_KEY 管理，请在环境变量中修改' } });
      }
      keyStore.keys.forEach((k) => deletedKeyValues.add(k.key));
      keyStore = { keys: [], activeId: '' };
      saveKeyStore({ skipMerge: true });
      return sendJson(res, 200, { ok: true, source: 'none' });
    }
    if (url.pathname === '/api/cli-status' && req.method === 'GET') {
      // state 把三件事分开：确实登录了 / 确实没登录 / 命令根本没跑起来。
      // 只回 {ok:false} 会让控制台把「沙箱拦了网络」显示成「未登录」，
      // 用户于是去登录一个装得好好的 CLI。
      try {
        const provider = defaultProvider();
        const output = await enqueueFor(provider.id, () => runAuthStatus(provider), 'auth');
        const text = (output.stdout || '').trim() || (output.stderr || '').trim();
        const loggedIn = /登录成功|已登录|已通过验证|logged[ -]?in|authenticated/i.test(text);
        const loggedOut = /未登录|请先登录|not logged[ -]?in|未授权|unauthenticated|login required/i.test(text);
        return sendJson(res, 200, {
          ok: true,
          state: loggedIn ? 'logged-in' : loggedOut ? 'logged-out' : 'unknown',
          output: text,
        });
      } catch (error) {
        return sendJson(res, 200, { ok: false, state: 'error', output: error.message });
      }
    }
    if (url.pathname === '/health' && req.method === 'GET') {
      if (PUBLIC_MODE) return sendJson(res, 200, { ok: true, paused: !serviceRunning });
      return sendJson(res, 200, {
        ok: true,
        paused: !serviceRunning,
        version: VERSION,
        uptime_ms: Date.now() - STARTED_AT,
        cli: (defaultProvider().bin() || {}).command || null,
        provider: defaultProvider().id,
        cwd: DEFAULT_CWD,
        default_model: DEFAULT_MODEL ? chatModelPublicId(DEFAULT_MODEL) : null,
        queue_serialized: true,
        queue_mode: 'per-provider',
      });
    }
    if (url.pathname === '/v1/models' && req.method === 'GET') {
      const startedAt = Date.now();
      stats.requests += 1;
      stats.modelLists += 1;
      try {
        await handleModels(req, res, url.searchParams.get('refresh') === '1');
        recordRequest({
          ts: startedAt, kind: 'models', label: '列出模型', status: 200,
          ms: Date.now() - startedAt,
        });
      } catch (error) {
        stats.errors += 1;
        recordRequest({
          ts: startedAt, kind: 'models', label: '列出模型', status: error.status || 500,
          ms: Date.now() - startedAt,
        });
        throw error;
      }
      return;
    }
    // OpenAI 兼容的图片生成。底层走即梦 CLI，产物下载到本地后按 /media/ 提供。
    if (url.pathname === '/v1/images/generations' && req.method === 'POST') {
      const body = await readBody(req);
      const startedAt = Date.now();
      stats.requests += 1;
      try {
        // 默认走豆包原生 image_gen；传 provider:"dreamina" 或设
        // DOUBAO_IMAGE_PROVIDER=dreamina 才切到即梦。
        const provider = String(body.provider || MEDIA_IMAGE_PROVIDER).toLowerCase();
        // model 在这里是「声明要哪种能力」，不是 CLI 的对话模型：
        //   doubao-image / doubao-image-edit / seedream_* 都归为图片能力
        // 一旦传了视频/音频的模型名，明确拒绝，避免静默出一张图让人误解。
        const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
        const kind = ensureMediaModel(requestedModel, ['image', 'imageEdit'], '/v1/images/generations');
        const shared = {
          prompt: body.prompt,
          // 即梦通道要的是真实模型名（seedream_5.5）；网关别名对它无意义，
          // 清空让即梦走自己的默认模型，别把 doubao-image 当模型名传过去报错。
          model: provider === 'dreamina' && kind ? '' : requestedModel,
          size: body.size,
          count: Number(body.n) > 0 ? Number(body.n) : 1,
          responseFormat: body.response_format === 'b64_json' ? 'b64_json' : 'url',
          dryRun: body.dry_run === true || body.dryRun === true,
        };
        if (provider !== 'dreamina' && provider !== 'doubao') {
          throw mediaError(`不支持的图片上游：${provider}`, 400, 'invalid_request_error', {
            supported: ['doubao', 'dreamina'],
          });
        }
        const result = provider === 'dreamina'
          ? await generateImageWithDreamina({ ...shared, reference: null })
          : await generateImageWithDoubao(shared);
        recordRequest({
          ts: startedAt, kind: 'image', label: String(body.prompt || '').slice(0, 80),
          model: result.model, status: 200, ms: Date.now() - startedAt,
        });
        return sendJson(res, 200, result);
      } catch (error) {
        stats.errors += 1;
        recordRequest({
          ts: startedAt, kind: 'image', label: String(body.prompt || '').slice(0, 80),
          status: error.status || 500, ms: Date.now() - startedAt, error: error.message,
        });
        throw error;
      }
    }

    // 图生图：image 支持公网 URL（CLI 用 --ref uri: 直接引用）。
    // data:image/... 需要先上传成资源，当前版本明确提示，不做半成品支持。
    if (url.pathname === '/v1/images/edits' && req.method === 'POST') {
      const body = await readBody(req);
      const startedAt = Date.now();
      stats.requests += 1;
      const rawImage = Array.isArray(body.image) ? body.image[0] : body.image;
      try {
        if (typeof rawImage !== 'string' || !/^https?:\/\//i.test(rawImage)) {
          throw mediaError(
            'image 需要是公网可访问的 http(s) URL；data URI 与本地文件暂不支持。',
            400,
            'invalid_request_error',
          );
        }
        const result = await generateImageWithDreamina({
          prompt: body.prompt,
          model: body.model,
          size: body.size,
          count: Number(body.n) > 0 ? Number(body.n) : 1,
          responseFormat: body.response_format === 'b64_json' ? 'b64_json' : 'url',
          reference: rawImage,
          dryRun: body.dry_run === true || body.dryRun === true,
        });
        recordRequest({
          ts: startedAt, kind: 'image-edit', label: String(body.prompt || '').slice(0, 80),
          model: result.model, status: 200, ms: Date.now() - startedAt,
        });
        return sendJson(res, 200, result);
      } catch (error) {
        stats.errors += 1;
        recordRequest({
          ts: startedAt, kind: 'image-edit', label: String(body.prompt || '').slice(0, 80),
          status: error.status || 500, ms: Date.now() - startedAt, error: error.message,
        });
        throw error;
      }
    }

    // ---- 视频：异步任务。提交立刻返回 job id，产物用 GET /v1/videos/{id} 轮询。
    if (url.pathname === '/v1/videos' && req.method === 'POST') {
      const body = await readBody(req);
      const startedAt = Date.now();
      stats.requests += 1;
      try {
        const job = await submitVideoJob({
          prompt: body.prompt,
          model: body.model,
          size: body.size,
          ratio: body.ratio || body.aspect_ratio,
          resolution: body.resolution,
          duration: body.duration,
          count: Number(body.n) > 0 ? Number(body.n) : 1,
          mode: body.mode,
          provider: body.provider,
          image: body.image || body.first_frame,
          lastFrame: body.last_frame,
          dryRun: body.dry_run === true || body.dryRun === true,
        });
        const status = job.dry_run ? 200 : 202;
        recordRequest({
          ts: startedAt, kind: 'video', label: String(body.prompt || '').slice(0, 80),
          model: job.model, status, ms: Date.now() - startedAt,
        });
        return sendJson(res, status, publicMediaJob(job));
      } catch (error) {
        stats.errors += 1;
        recordRequest({
          ts: startedAt, kind: 'video', label: String(body.prompt || '').slice(0, 80),
          status: error.status || 500, ms: Date.now() - startedAt, error: error.message,
        });
        throw error;
      }
    }

    if (url.pathname === '/v1/videos' && req.method === 'GET') {
      const jobs = [...MEDIA_JOBS.values()]
        .filter((job) => job.kind === 'video')
        .sort((a, b) => b.created - a.created)
        .slice(0, 50)
        .map(publicMediaJob);
      return sendJson(res, 200, { object: 'list', data: jobs });
    }

    if (url.pathname.startsWith('/v1/videos/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/v1/videos/'.length));
      const job = MEDIA_JOBS.get(id);
      if (!job || job.kind !== 'video') {
        return sendJson(res, 404, { error: { message: `没有这个视频任务：${id}`, type: 'not_found' } });
      }
      return sendJson(res, 200, publicMediaJob(job));
    }

    if (url.pathname.startsWith('/v1/videos/') && req.method === 'DELETE') {
      const id = decodeURIComponent(url.pathname.slice('/v1/videos/'.length));
      const job = MEDIA_JOBS.get(id);
      if (!job || job.kind !== 'video') {
        return sendJson(res, 404, { error: { message: `没有这个视频任务：${id}`, type: 'not_found' } });
      }
      const canceled = cancelMediaJob(job);
      return sendJson(res, 200, {
        id: job.id,
        canceled,
        status: job.status,
        note: canceled ? '已终止子进程；队列中还没开始的任务会直接跳过。' : '任务已结束，无需取消。',
      });
    }

    // ---- 语音合成：同步返回音频字节（OpenAI /v1/audio/speech 的形态）----
    if (url.pathname === '/v1/audio/speech' && req.method === 'POST') {
      const body = await readBody(req);
      const startedAt = Date.now();
      stats.requests += 1;
      try {
        const result = await synthesizeSpeech({
          input: body.input !== undefined ? body.input : body.text,
          voice: body.voice,
          model: body.model,
          scenario: body.scenario,
          duration: body.duration,
          provider: body.provider,
          dryRun: body.dry_run === true || body.dryRun === true,
        });
        if (result.dry_run) {
          recordRequest({ ts: startedAt, kind: 'tts', label: 'dry-run', status: 200, ms: Date.now() - startedAt });
          return sendJson(res, 200, result);
        }
        recordRequest({
          ts: startedAt, kind: 'tts', label: String(body.input || '').slice(0, 60),
          model: body.model, status: 200, ms: Date.now() - startedAt,
        });
        // OpenAI 默认回二进制；要 JSON（含可分享 URL）就传 response_format: "json"。
        if (body.response_format === 'json' || body.response_format === 'url') {
          return sendJson(res, 200, {
            created: Math.floor(Date.now() / 1000),
            url: result.url,
            file: result.file,
          });
        }
        res.writeHead(200, {
          'Content-Type': result.file.mime || 'audio/mpeg',
          'Content-Length': result.buffer.length,
          'Cache-Control': 'no-store',
          'X-Media-Url': result.url,
        });
        return res.end(result.buffer);
      } catch (error) {
        stats.errors += 1;
        recordRequest({
          ts: startedAt, kind: 'tts', label: String(body.input || '').slice(0, 60),
          status: error.status || 500, ms: Date.now() - startedAt, error: error.message,
        });
        throw error;
      }
    }

    // ---- 音乐生成：同样是异步任务 ----
    if (url.pathname === '/v1/audio/music' && req.method === 'POST') {
      const body = await readBody(req);
      const startedAt = Date.now();
      stats.requests += 1;
      try {
        const job = await submitMusicJob({
          prompt: body.prompt,
          model: body.model,
          duration: body.duration,
          provider: body.provider,
          dryRun: body.dry_run === true || body.dryRun === true,
        });
        const status = job.dry_run ? 200 : 202;
        recordRequest({
          ts: startedAt, kind: 'music', label: String(body.prompt || '').slice(0, 80),
          model: job.model, status, ms: Date.now() - startedAt,
        });
        return sendJson(res, status, publicMediaJob(job));
      } catch (error) {
        stats.errors += 1;
        recordRequest({
          ts: startedAt, kind: 'music', label: String(body.prompt || '').slice(0, 80),
          status: error.status || 500, ms: Date.now() - startedAt, error: error.message,
        });
        throw error;
      }
    }

    // ---- 通用任务查询：视频和音乐共用一套 id 空间 ----
    if (url.pathname === '/v1/jobs' && req.method === 'GET') {
      const jobs = [...MEDIA_JOBS.values()]
        .sort((a, b) => b.created - a.created)
        .slice(0, 50)
        .map(publicMediaJob);
      return sendJson(res, 200, { object: 'list', data: jobs });
    }

    if (/^\/v1\/jobs\/[^/]+$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.slice('/v1/jobs/'.length));
      const job = MEDIA_JOBS.get(id);
      if (!job) return sendJson(res, 404, { error: { message: `没有这个任务：${id}`, type: 'not_found' } });
      if (req.method === 'GET') return sendJson(res, 200, publicMediaJob(job));
      if (req.method === 'DELETE') {
        const canceled = cancelMediaJob(job);
        return sendJson(res, 200, { id: job.id, canceled, status: job.status });
      }
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const body = await readBody(req);
      const startedAt = Date.now();
      stats.requests += 1;
      stats.chats += 1;
      stats.inflight += 1;
      let label = '(无效请求)';
      try {
        label = messagesToPrompt(body.messages)
          .replace(/^(User|System|Assistant):\s*/gm, '')
          .slice(0, 80);
      } catch {
        // 保留占位文案，错误由 handleCompletion 抛出
      }
      try {
        await handleCompletion(req, res, body);
        recordRequest({
          ts: startedAt, kind: 'chat', label, model: body.model || DEFAULT_MODEL || 'auto',
          status: 200, ms: Date.now() - startedAt,
        });
      } catch (error) {
        stats.errors += 1;
        recordRequest({
          ts: startedAt, kind: 'chat', label, model: body.model || DEFAULT_MODEL || 'auto',
          status: error.status || 500, ms: Date.now() - startedAt,
        });
        throw error;
      } finally {
        stats.inflight -= 1;
      }
      return;
    }
    return sendJson(res, 404, { error: { message: '未找到接口', type: 'not_found' } });
  } catch (error) {
    const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 500;
    if (status >= 500) {
      console.error(`请求失败 ${req.method} ${url.pathname} → ${status}：${error.message}`);
      stats.lastError = { ts: Date.now(), path: url.pathname, status, message: error.message };
    }
    // 响应头可能已经发出（流式中途失败），这时不能再写一次状态行。
    if (res.headersSent) {
      try { res.end(); } catch { /* 连接已断开 */ }
      return;
    }
    return sendError(res, error);
  }
});

function onListening() {
  const displayHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  const address = `http://${displayHost}:${PORT}`;
  console.log(PUBLIC_MODE ? `豆包本地 API v${VERSION} 已启动（PUBLIC_MODE 严格模式）` : `豆包本地 API v${VERSION} 已启动`);
  console.log(`API 地址：${address}/v1`);
  if (PUBLIC_MODE) {
    console.log('管理接口与网页控制台已禁用；请只通过 HTTPS 反向代理暴露 /v1/*。');
    console.log(`限流：每 IP 每分钟 ${PUBLIC_RPM > 0 ? PUBLIC_RPM : '不限'} 次；CLI 超时：${TIMEOUT_MS > 0 ? `${TIMEOUT_MS} ms` : '不限制'}`);
  } else {
    console.log(`控制台页面：${address}/`);
  }
  console.log(`工作目录：${DEFAULT_CWD}`);
  const primary = defaultProvider();
  const bin = primary.bin();
  console.log(`CLI：${bin ? bin.command : '(未安装)'}${bin && bin.prefixArgs.length ? ' ' + bin.prefixArgs[0] : ''}`);
  if (!primary.available()) {
    console.warn(`警告：未检测到 ${primary.label}。服务仍会启动，但 /v1/* 对话请求会失败。`);
    console.warn(`      ${primary.installHint}`);
  }
  if (AUTH_MODE === 'local-bypass') {
    console.log(`鉴权策略：本机（127.0.0.1 / ::1）免鉴权，外部来源需带 API Key（有效密钥 ${validKeys().length} 个）`);
    if (HOST === '127.0.0.1' || HOST === 'localhost') {
      console.log('当前仅监听 127.0.0.1，外部无法访问；要开放局域网请设 HOST=0.0.0.0 启动。');
    } else {
      const lan = localLanIp();
      if (lan) console.log(`局域网访问：http://${lan}:${PORT}/v1 （必须携带 API Key）`);
    }
    if (!validKeys().length) console.log('警告：尚未配置任何可用 API Key，外部请求将被拒绝。');
  } else if (currentApiKey()) {
    console.log(`已启用 API Key 鉴权（${AUTH_MODE === 'public' ? '公网模式' : '强制模式'}，来源：${apiKeySource()}，有效密钥 ${validKeys().length} 个）`);
  } else {
    console.log('未设置 API Key，/v1/* 无需鉴权');
  }
  openBrowser(`${address}/`);
}

function startListening() {
  server.listen(PORT, HOST, onListening);
}

startListening();

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));

// 「重启服务」会先退出旧进程，新进程可能撞上端口尚未释放的瞬间：
// DOUBAO_START_RETRY=1 时自动重试若干次，避免重启失败。
let listenAttempts = 0;
const MAX_LISTEN_RETRIES = process.env.DOUBAO_START_RETRY === '1' ? 15 : 0;

// A packaged exe is usually started by double-click, so a startup failure must
// not close the console window before the message can be read.
// 双击 exe 最常见的失败：上一份实例还在（或同时开着源码版），新进程抢不到端口，
// 控制台窗口一闪就关，用户看到的其实还是旧进程的页面。
// 抢不到端口时先问一句在跑的是谁，确认是自己人就把浏览器指过去，别让人对着黑窗口发呆。
function probeRunningConsole() {
  return new Promise((resolve) => {
    const probe = http.get({ host: '127.0.0.1', port: PORT, path: '/api/info', timeout: 800 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 65536) body += chunk;
      });
      res.on('end', () => {
        try {
          const info = JSON.parse(body);
          resolve(info && info.version ? info : null);
        } catch {
          resolve(null);
        }
      });
    });
    probe.on('timeout', () => {
      probe.destroy();
      resolve(null);
    });
    probe.on('error', () => resolve(null));
  });
}

server.on('error', async (error) => {
  if (error && error.code === 'EADDRINUSE' && listenAttempts < MAX_LISTEN_RETRIES) {
    listenAttempts += 1;
    console.log(`端口 ${PORT} 尚未释放，400ms 后重试（${listenAttempts}/${MAX_LISTEN_RETRIES}）…`);
    setTimeout(startListening, 400);
    return;
  }
  const hint = error && error.code === 'EADDRINUSE'
    ? `端口 ${PORT} 已被占用：可能已有一个实例在运行，或改用 PORT=其他端口 启动。`
    : `启动失败：${error && error.message ? error.message : error}`;
  console.error(hint);
  if (error && error.code === 'EADDRINUSE') {
    const running = await probeRunningConsole();
    if (running) {
      // 版本不同就要说清楚：用户看到的页面可能是旧进程的，别让他以为新版没生效。
      console.error(`端口上已经有一份本服务在跑（v${running.version}）。已为你打开它的控制台；`);
      console.error(`要换成刚启动的这一份，先结束旧进程（任务管理器里的 node.exe / doubao-api.exe）再试。`);
      openBrowser(`http://127.0.0.1:${PORT}/`);
    }
  }
  if (IS_SEA && process.stdin.isTTY) {
    console.error('按回车键关闭窗口…');
    process.stdin.resume();
    process.stdin.once('data', () => process.exit(1));
    return;
  }
  process.exit(1);
});
