import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  watch,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { registerAgy2UiRoutes } from './agy2-assets.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = resolve(HERE, '..', '..', 'assets', 'logo.svg');
const STARTED_AT = Date.now();
const app = new SidecarApp();

const WATCHED_ASSETS = ['index.html', 'styles.css', 'app.js', 'agy2-ui.css', 'agy2-theme.js'];

function getAssetVersion() {
  let latest = STARTED_AT;
  for (const file of WATCHED_ASSETS) {
    try {
      const m = statSync(join(HERE, file)).mtimeMs;
      if (m > latest) latest = Math.floor(m);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn(`[workspace-nav] statSync failed for ${file}:`, err.message);
      }
    }
  }
  return latest;
}

// ---------------------------------------------------------------------------
// Static file serving
// ---------------------------------------------------------------------------
function readLocalResponse(name, contentType) {
  try {
    const content = readFileSync(join(HERE, name), 'utf8');
    return new Response(content, {
      contentType,
      headers: { 'Cache-Control': 'no-cache' },
    });
  } catch (err) {
    console.error(`[workspace-nav] Failed serving "${name}":`, err.message);
    return new Response(`Asset unavailable: ${name}`, {
      status: 500,
      contentType: 'text/plain; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    });
  }
}

function serveLogoSvg() {
  try {
    const svg = readFileSync(LOGO_PATH, 'utf8');
    return new Response(svg, {
      contentType: 'image/svg+xml; charset=utf-8',
      headers: { 'Cache-Control': 'max-age=3600' },
    });
  } catch (err) {
    console.warn('[workspace-nav] Logo SVG read failed:', err.message);
    return new Response('', { status: 204 });
  }
}

app.page('/', () => readLocalResponse('index.html', 'text/html; charset=utf-8'));
app.page('/app.js', () => readLocalResponse('app.js', 'application/javascript; charset=utf-8'));
app.api('/styles.css', () => readLocalResponse('styles.css', 'text/css; charset=utf-8'), 'GET');
app.api('/favicon.ico', serveLogoSvg, 'GET');
app.api('/logo.svg', serveLogoSvg, 'GET');
registerAgy2UiRoutes(app, HERE);

// ---------------------------------------------------------------------------
// Workspace path helpers & security
// ---------------------------------------------------------------------------
function resolveWorkspaceInfo(workspaceUri) {
  if (typeof workspaceUri === 'string' && workspaceUri.trim()) {
    const raw = workspaceUri.trim();
    if (/^file:\/\//i.test(raw)) {
      try {
        return { wsDir: resolve(fileURLToPath(raw)), source: 'uri' };
      } catch (err) {
        throw new Error(`无效的工作区 URI "${raw}": ${err.message}`);
      }
    }
    return { wsDir: resolve(raw), source: 'path' };
  }
  const envDir = (process.env.WORKSPACE_NAVIGATOR_DIR || process.env.ANTIGRAVITY_WORKSPACE || '').trim();
  if (envDir) {
    return { wsDir: resolve(envDir), source: 'env' };
  }
  return { wsDir: resolve(process.cwd()), source: 'cwd' };
}

function resolveWorkspaceDir(workspaceUri) {
  return resolveWorkspaceInfo(workspaceUri).wsDir;
}

function resolveSafePath(rootDir, relPath = '') {
  const root = resolve(rootDir);
  const cleaned = typeof relPath === 'string' ? relPath : '';
  const target = resolve(root, cleaned);
  const rel = relative(root, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Access denied: Path is outside of workspace');
  }
  return target;
}

const INVALID_WIN_CHARS = /[<>:"|?*\x00-\x1f]/;
const RESERVED_WIN_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

function normalizeEntrySegments(name) {
  return String(name || '')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0);
}

function validateEntryName(name, allowNested = false) {
  const trimmed = (name || '').trim();
  if (!trimmed) return '名称不能为空';
  const segments = normalizeEntrySegments(trimmed);
  if (segments.length === 0) return '名称无效';
  if (!allowNested && segments.length > 1) return '名称不能包含路径分隔符';
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return '名称不能包含 "." 或 ".."';
    if (INVALID_WIN_CHARS.test(seg)) return '名称包含非法字符 (< > : " | ? *)';
    if (process.platform === 'win32') {
      if (/[. ]$/.test(seg)) return 'Windows 文件/目录名不能以点号或空格结尾';
      if (RESERVED_WIN_NAMES.test(seg)) return `名称 "${seg}" 是 Windows 系统保留设备名`;
    }
  }
  return null;
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function unquoteGitPath(p) {
  if (typeof p !== 'string') return '';
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    const inner = p.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7' && i + 3 < inner.length) {
          const oct = inner.slice(i + 1, i + 4);
          if (/^[0-7]{3}$/.test(oct)) {
            bytes.push(parseInt(oct, 8));
            i += 3;
            continue;
          }
        }
        const map = { n: 10, r: 13, t: 9, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
        if (map[next] !== undefined) {
          bytes.push(map[next]);
          i += 1;
          continue;
        }
      }
      const buf = Buffer.from(ch, 'utf8');
      for (const b of buf) bytes.push(b);
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return p;
}

function validateGitRefArg(value, label = 'Git 引用') {
  if (typeof value !== 'string' || !value.trim()) {
    return `${label}不能为空`;
  }
  const s = value.trim();
  if (s.startsWith('-')) {
    return `${label}不能以 "-" 开头`;
  }
  if (/[\x00-\x1f\x7f]/.test(s)) {
    return `${label}包含非法控制字符`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Git CLI Runner & Context Helpers
// ---------------------------------------------------------------------------
function runGit(args, cwd, timeoutMs = 30000) {
  return new Promise((resolveResult) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd,
        windowsHide: true,
        maxBuffer: 20 * 1024 * 1024,
        timeout: timeoutMs,
        env: {
          ...process.env,
          LC_MESSAGES: 'C',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (error, stdout, stderr) => {
        const isTimeout = Boolean(error && (error.killed || error.signal === 'SIGTERM'));
        const isNotInstalled = Boolean(error && error.code === 'ENOENT');
        resolveResult({
          ok: !error,
          code: error ? (error.code ?? 1) : 0,
          isNotInstalled,
          stdout: stdout ? stdout.toString() : '',
          stderr: isNotInstalled
            ? '未检测到 Git 可执行程序，请确认已安装 Git 并加入 PATH'
            : isTimeout
              ? `Git 命令执行超时 (${Math.round(timeoutMs / 1000)}s)`
              : stderr
                ? stderr.toString()
                : '',
        });
      }
    );
  });
}

async function getGitContext(wsDir) {
  if (!existsSync(wsDir)) {
    return { ok: false, isGit: false, error: '工作区目录不存在' };
  }
  const topRes = await runGit(
    ['rev-parse', '--show-toplevel', '--git-dir', '--is-inside-work-tree', '--show-prefix'],
    wsDir
  );
  if (!topRes.ok) {
    if (topRes.isNotInstalled) {
      return { ok: false, isGit: false, error: topRes.stderr };
    }
    const errLower = (topRes.stderr || '').toLowerCase();
    if (errLower.includes('not a git repository') || errLower.includes('must be run in a work tree')) {
      return { ok: true, isGit: false };
    }
    return { ok: false, isGit: false, error: topRes.stderr.trim() || '检查 Git 仓库状态失败' };
  }

  const lines = topRes.stdout.replace(/\r\n/g, '\n').split('\n');
  const topRaw = (lines[0] || '').trim();
  const gitDirRaw = (lines[1] || '').trim();
  const insideRaw = (lines[2] || '').trim();
  const prefixRaw = (lines[3] || '').trim();

  if (insideRaw !== 'true' || !topRaw) {
    return { ok: true, isGit: false };
  }

  const gitRoot = resolve(topRaw);
  const gitDir = resolve(wsDir, gitDirRaw || '.git');
  const wsPrefix = toPosix(prefixRaw).replace(/^\/+|\/+$/g, '');

  return {
    ok: true,
    isGit: true,
    gitRoot,
    gitDir,
    wsPrefix,
  };
}

function toRepoRelPath(relPath, wsPrefix, pathBase = 'repo') {
  if (typeof relPath !== 'string') return '';
  const clean = toPosix(relPath).replace(/^\/+/, '');
  if (!clean || clean === '.') return clean;
  if (pathBase === 'workspace' && wsPrefix) {
    return `${wsPrefix}/${clean}`;
  }
  return clean;
}

function toWorkspaceRelPath(repoRelPath, wsPrefix) {
  const clean = toPosix(repoRelPath).replace(/^\/+/, '');
  if (!wsPrefix) return clean;
  if (clean === wsPrefix) return '';
  if (clean.startsWith(`${wsPrefix}/`)) {
    return clean.slice(wsPrefix.length + 1);
  }
  return null;
}

async function listRemotes(gitRoot) {
  const res = await runGit(['remote'], gitRoot);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
}

async function resolveGitRemote(gitRoot, preferredRemote = '', branchName = '') {
  if (preferredRemote && preferredRemote.trim()) {
    return preferredRemote.trim();
  }
  if (branchName) {
    const cfgRes = await runGit(['config', '--get', `branch.${branchName}.remote`], gitRoot);
    const configured = cfgRes.ok ? cfgRes.stdout.trim() : '';
    if (configured) return configured;
  }
  const remotes = await listRemotes(gitRoot);
  if (remotes.length === 0) return '';
  return remotes.includes('origin') ? 'origin' : remotes[0];
}

// ---------------------------------------------------------------------------
// Workspace Filesystem Watcher Manager
// ---------------------------------------------------------------------------
const WATCHER_IDLE_TTL_MS = 15 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 160;
const WATCH_NOISE_TOP_DIRS = new Set([
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
]);

const workspaceWatchers = new Map();

function normalizeWatchKey(wsDir) {
  const resolved = resolve(wsDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveDotGitDir(wsDir) {
  const dotGit = join(wsDir, '.git');
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory()) return { gitDir: dotGit, isWorktreeFile: false };
    if (st.isFile()) {
      const content = readFileSync(dotGit, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/im);
      if (m) {
        return { gitDir: resolve(wsDir, m[1].trim()), isWorktreeFile: true };
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[workspace-nav] Failed inspecting .git in "${wsDir}":`, err.message);
    }
  }
  return { gitDir: null, isWorktreeFile: false };
}

function classifyGitSubPath(sub) {
  if (!sub) return { tree: false, gitStatus: false, gitRef: false };
  if (sub.endsWith('.lock') || sub.startsWith('objects/') || sub.startsWith('logs/')) {
    return { tree: false, gitStatus: false, gitRef: false };
  }
  if (sub === 'index') {
    return { tree: false, gitStatus: true, gitRef: false };
  }
  if (
    sub === 'HEAD' ||
    sub === 'packed-refs' ||
    sub === 'MERGE_HEAD' ||
    sub === 'REBASE_HEAD' ||
    sub === 'CHERRY_PICK_HEAD' ||
    sub === 'FETCH_HEAD' ||
    sub === 'ORIG_HEAD' ||
    sub.startsWith('refs/') ||
    sub.startsWith('rebase-merge/') ||
    sub.startsWith('rebase-apply/')
  ) {
    return { tree: false, gitStatus: true, gitRef: true };
  }
  return { tree: false, gitStatus: false, gitRef: false };
}

function classifyWatchEvent(rawFilename) {
  if (!rawFilename) {
    return { tree: true, gitStatus: true, gitRef: false };
  }
  const rel = toPosix(String(rawFilename)).replace(/^\/+/, '');
  if (!rel) return { tree: true, gitStatus: true, gitRef: false };

  if (rel === '.git' || rel.startsWith('.git/')) {
    const sub = rel === '.git' ? '' : rel.slice(5);
    return classifyGitSubPath(sub);
  }

  const parts = rel.split('/');
  if (parts.length > 1 && WATCH_NOISE_TOP_DIRS.has(parts[0])) {
    return { tree: false, gitStatus: false, gitRef: false };
  }
  const base = parts[parts.length - 1];
  if (base.endsWith('.tmp') && base.startsWith('.')) {
    return { tree: false, gitStatus: false, gitRef: false };
  }

  return { tree: true, gitStatus: true, gitRef: false };
}

function computeFallbackFingerprint(wsDir) {
  const parts = [];
  try {
    const rootStat = statSync(wsDir);
    parts.push(`r:${Math.floor(rootStat.mtimeMs)}`);
    const entries = readdirSync(wsDir);
    parts.push(`c:${entries.length}`);
  } catch (err) {
    console.warn(`[workspace-nav] Fallback stat failed for "${wsDir}":`, err.message);
  }
  const { gitDir } = resolveDotGitDir(wsDir);
  if (gitDir) {
    for (const gitFile of ['HEAD', 'index', 'packed-refs', 'MERGE_HEAD']) {
      try {
        const st = statSync(join(gitDir, gitFile));
        parts.push(`${gitFile}:${Math.floor(st.mtimeMs)}:${st.size}`);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          console.warn(`[workspace-nav] Fallback git stat failed for "${gitFile}":`, err.message);
        }
      }
    }
  }
  return parts.join('|');
}

function closeWatcherEntry(key, entry) {
  if (!entry) return;
  if (entry.debounceTimer) {
    clearTimeout(entry.debounceTimer);
    entry.debounceTimer = null;
  }
  if (entry.watcher) {
    try {
      entry.watcher.close();
    } catch (err) {
      console.warn('[workspace-nav] Error closing workspace watcher:', err.message);
    }
    entry.watcher = null;
  }
  if (entry.gitWatcher) {
    try {
      entry.gitWatcher.close();
    } catch (err) {
      console.warn('[workspace-nav] Error closing gitDir watcher:', err.message);
    }
    entry.gitWatcher = null;
  }
  entry.active = false;
  workspaceWatchers.delete(key);
}

function ensureWorkspaceWatcher(wsDir) {
  const key = normalizeWatchKey(wsDir);
  let entry = workspaceWatchers.get(key);
  if (entry) {
    entry.lastAccessAt = Date.now();
    if (!entry.active && Date.now() - entry.lastStartAttemptAt > 10000) {
      attachFsWatcher(key, entry);
    }
    return entry;
  }

  entry = {
    wsDir: resolve(wsDir),
    version: 1,
    gitStatusVersion: 1,
    gitRefVersion: 1,
    active: false,
    watcher: null,
    gitWatcher: null,
    pendingTree: false,
    pendingGitStatus: false,
    pendingGitRef: false,
    debounceTimer: null,
    lastAccessAt: Date.now(),
    lastStartAttemptAt: 0,
    fallbackFingerprint: '',
  };
  workspaceWatchers.set(key, entry);
  attachFsWatcher(key, entry);
  return entry;
}

function scheduleWatcherBump(entry, { tree = false, gitStatus = false, gitRef = false }) {
  if (!tree && !gitStatus && !gitRef) return;
  if (tree) entry.pendingTree = true;
  if (gitStatus) entry.pendingGitStatus = true;
  if (gitRef) entry.pendingGitRef = true;
  if (entry.debounceTimer) return;

  entry.debounceTimer = setTimeout(() => {
    entry.debounceTimer = null;
    if (entry.pendingTree) {
      entry.version += 1;
      entry.pendingTree = false;
    }
    if (entry.pendingGitStatus) {
      entry.gitStatusVersion += 1;
      entry.pendingGitStatus = false;
    }
    if (entry.pendingGitRef) {
      entry.gitRefVersion += 1;
      entry.pendingGitRef = false;
    }
  }, WATCH_DEBOUNCE_MS);
  if (typeof entry.debounceTimer.unref === 'function') {
    entry.debounceTimer.unref();
  }
}

function attachFsWatcher(_key, entry) {
  entry.lastStartAttemptAt = Date.now();
  if (!existsSync(entry.wsDir)) {
    entry.active = false;
    return;
  }
  try {
    const watcher = watch(entry.wsDir, { recursive: true, persistent: false }, (_eventType, filename) => {
      const flags = classifyWatchEvent(filename);
      if (flags.tree || flags.gitStatus || flags.gitRef) {
        scheduleWatcherBump(entry, flags);
      }
    });
    watcher.on('error', (err) => {
      console.warn(`[workspace-nav] fs.watch error on "${entry.wsDir}":`, err.message);
      try {
        watcher.close();
      } catch (closeErr) {
        console.warn('[workspace-nav] fs.watch close error:', closeErr.message);
      }
      if (entry.watcher === watcher) {
        entry.watcher = null;
        entry.active = false;
      }
    });
    entry.watcher = watcher;
    entry.active = true;

    // For Git worktrees / submodules where .git is a file pointing outside wsDir, watch the real gitDir too
    const { gitDir, isWorktreeFile } = resolveDotGitDir(entry.wsDir);
    if (isWorktreeFile && gitDir && existsSync(gitDir) && !entry.gitWatcher) {
      try {
        const gitWatcher = watch(gitDir, { recursive: true, persistent: false }, (_eventType, filename) => {
          const sub = toPosix(String(filename || '')).replace(/^\/+/, '');
          const flags = classifyGitSubPath(sub);
          if (flags.gitStatus || flags.gitRef) {
            scheduleWatcherBump(entry, flags);
          }
        });
        gitWatcher.on('error', (err) => {
          console.warn(`[workspace-nav] gitDir fs.watch error on "${gitDir}":`, err.message);
          try {
            gitWatcher.close();
          } catch (closeErr) {
            console.warn('[workspace-nav] gitDir watcher close error:', closeErr.message);
          }
          if (entry.gitWatcher === gitWatcher) {
            entry.gitWatcher = null;
          }
        });
        entry.gitWatcher = gitWatcher;
      } catch (err) {
        console.warn(`[workspace-nav] Failed watching worktree gitDir "${gitDir}":`, err.message);
      }
    }
  } catch (err) {
    console.warn(`[workspace-nav] Recursive watch unavailable on "${entry.wsDir}", using fingerprint fallback:`, err.message);
    entry.watcher = null;
    entry.active = false;
    entry.fallbackFingerprint = computeFallbackFingerprint(entry.wsDir);
  }
}

function notifyWorkspaceChange(wsDir, { tree = false, gitStatus = false, gitRef = false } = {}) {
  const key = normalizeWatchKey(wsDir);
  const entry = workspaceWatchers.get(key);
  if (!entry) return;
  if (tree) entry.version += 1;
  if (gitStatus) entry.gitStatusVersion += 1;
  if (gitRef) entry.gitRefVersion += 1;
}

const watcherCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of workspaceWatchers.entries()) {
    if (now - entry.lastAccessAt > WATCHER_IDLE_TTL_MS) {
      closeWatcherEntry(key, entry);
    }
  }
}, 5 * 60 * 1000);
if (typeof watcherCleanupTimer.unref === 'function') {
  watcherCleanupTimer.unref();
}

app.api('/api/watch/poll', async (data) => {
  try {
    const { wsDir, source } = resolveWorkspaceInfo(data?.workspaceUri);
    if (!existsSync(wsDir)) {
      return { ok: false, error: 'Workspace does not exist', startedAt: getAssetVersion() };
    }
    const entry = ensureWorkspaceWatcher(wsDir);
    if (!entry.active) {
      const fp = computeFallbackFingerprint(wsDir);
      if (entry.fallbackFingerprint && fp !== entry.fallbackFingerprint) {
        entry.version += 1;
        entry.gitStatusVersion += 1;
        entry.gitRefVersion += 1;
      }
      entry.fallbackFingerprint = fp;
    }
    return {
      ok: true,
      startedAt: getAssetVersion(),
      workspace: wsDir,
      workspaceSource: source,
      version: entry.version,
      gitStatusVersion: entry.gitStatusVersion,
      gitRefVersion: entry.gitRefVersion,
      gitVersion: entry.gitStatusVersion + entry.gitRefVersion,
      watchActive: entry.active,
    };
  } catch (err) {
    return { ok: false, error: err.message, startedAt: getAssetVersion() };
  }
});

// ---------------------------------------------------------------------------
// Filesystem APIs
// ---------------------------------------------------------------------------
const DEFAULT_IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.DS_Store',
  'Thumbs.db',
]);

// Directories shown in the tree (when not ignored), not eagerly auto-expanded
const HEAVY_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  'out',
  'vendor',
  '.cache',
]);

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

function isIgnoredName(name, showIgnored = false) {
  if (showIgnored) return false;
  return DEFAULT_IGNORED_NAMES.has(name);
}

function inspectEntryStat(fullPath) {
  let lst;
  try {
    lst = lstatSync(fullPath);
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'EPERM' && err?.code !== 'EACCES') {
      console.warn(`[workspace-nav] lstatSync failed for "${fullPath}":`, err.message);
    }
    return null;
  }

  const isSymlink = lst.isSymbolicLink();
  if (!isSymlink) {
    return {
      isDirectory: lst.isDirectory(),
      isFile: lst.isFile(),
      isSymlink: false,
      brokenSymlink: false,
      size: lst.size,
      mtime: lst.mtimeMs,
    };
  }

  try {
    const targetStat = statSync(fullPath);
    return {
      isDirectory: targetStat.isDirectory(),
      isFile: targetStat.isFile(),
      isSymlink: true,
      brokenSymlink: false,
      size: targetStat.size,
      mtime: targetStat.mtimeMs,
    };
  } catch {
    return {
      isDirectory: false,
      isFile: true,
      isSymlink: true,
      brokenSymlink: true,
      size: 0,
      mtime: lst.mtimeMs,
    };
  }
}

function dirHasVisibleEntries(dirPath, showIgnored = false) {
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (isIgnoredName(ent.name, showIgnored)) continue;
      const info = inspectEntryStat(join(dirPath, ent.name));
      if (info && (info.isDirectory || info.isFile)) return true;
    }
  } catch (err) {
    if (err?.code !== 'EACCES' && err?.code !== 'EPERM' && err?.code !== 'ENOENT') {
      console.warn(`[workspace-nav] dirHasVisibleEntries failed for "${dirPath}":`, err.message);
    }
  }
  return false;
}

function readDirectChildren(dirPath, rootDir, showIgnored = false) {
  let rawEntries;
  try {
    rawEntries = readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    console.warn(`[workspace-nav] readdirSync failed for "${dirPath}":`, err.message);
    return [];
  }

  const items = [];
  for (const ent of rawEntries) {
    if (isIgnoredName(ent.name, showIgnored)) continue;
    const fullPath = join(dirPath, ent.name);
    const info = inspectEntryStat(fullPath);
    if (!info) continue;
    const relPath = toPosix(relative(rootDir, fullPath));

    if (info.isDirectory) {
      items.push({
        name: ent.name,
        path: relPath,
        type: 'directory',
        hasChildren: false,
        ...(info.isSymlink ? { isSymlink: true } : {}),
        _fullPath: fullPath,
      });
    } else if (info.isFile) {
      items.push({
        name: ent.name,
        path: relPath,
        type: 'file',
        size: info.size,
        mtime: info.mtime,
        ...(info.isSymlink ? { isSymlink: true } : {}),
        ...(info.brokenSymlink ? { brokenSymlink: true } : {}),
      });
    }
  }

  items.sort((a, b) => {
    const aDir = a.type === 'directory';
    const bDir = b.type === 'directory';
    if (aDir === bDir) {
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    }
    return aDir ? -1 : 1;
  });

  return items;
}

function stripInternalFields(nodes) {
  for (const node of nodes) {
    if ('_fullPath' in node) delete node._fullPath;
    if (Array.isArray(node.children)) {
      stripInternalFields(node.children);
    }
  }
  return nodes;
}

function buildFileTreeBFS(
  targetDir,
  rootDir,
  { maxDepth = 2, expandedPaths = [], showIgnored = false, maxNodes = 5000 } = {}
) {
  const expandedSet = new Set(
    (Array.isArray(expandedPaths) ? expandedPaths : [])
      .map((p) => (typeof p === 'string' ? toPosix(p).replace(/^\/+|\/+$/g, '') : ''))
      .filter(Boolean)
  );
  for (const p of Array.from(expandedSet)) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) {
      expandedSet.add(segs.slice(0, i).join('/'));
    }
  }

  const budget = { count: 0, max: maxNodes, truncated: false };
  const rootChildren = readDirectChildren(targetDir, rootDir, showIgnored);
  budget.count += rootChildren.length;

  const expandedQueue = [];
  const eagerQueue = [];
  const MAX_EXPANDED_DEPTH = 25;

  function enqueueChildDirs(items, nextDepth) {
    for (const item of items) {
      if (item.type !== 'directory') continue;
      const isExplicitlyExpanded = expandedSet.has(item.path);
      if (isExplicitlyExpanded && nextDepth <= MAX_EXPANDED_DEPTH) {
        expandedQueue.push({ node: item, depth: nextDepth, explicit: true });
      } else if (nextDepth <= maxDepth && !item.isSymlink && !HEAVY_DIRS.has(item.name)) {
        eagerQueue.push({ node: item, depth: nextDepth, explicit: false });
      } else {
        item.hasChildren = dirHasVisibleEntries(item._fullPath, showIgnored);
      }
    }
  }

  enqueueChildDirs(rootChildren, 1);

  while (expandedQueue.length > 0 || eagerQueue.length > 0) {
    const task = expandedQueue.length > 0 ? expandedQueue.shift() : eagerQueue.shift();
    const { node, depth, explicit } = task;

    if (!explicit && budget.count >= budget.max) {
      budget.truncated = true;
      node.hasChildren = dirHasVisibleEntries(node._fullPath, showIgnored);
      continue;
    }

    const children = readDirectChildren(node._fullPath, rootDir, showIgnored);
    node.children = children;
    node.hasChildren = children.length > 0;
    budget.count += children.length;

    const tooWideForEager = !explicit && children.length > 400;
    if (tooWideForEager) {
      budget.truncated = true;
      for (const ch of children) {
        if (ch.type === 'directory') {
          if (expandedSet.has(ch.path) && depth + 1 <= MAX_EXPANDED_DEPTH) {
            expandedQueue.push({ node: ch, depth: depth + 1, explicit: true });
          } else {
            ch.hasChildren = dirHasVisibleEntries(ch._fullPath, showIgnored);
          }
        }
      }
    } else {
      enqueueChildDirs(children, depth + 1);
    }
  }

  return {
    tree: stripInternalFields(rootChildren),
    truncated: budget.truncated,
  };
}

async function searchWorkspaceFiles(rootDir, query, { showIgnored = false, limit = 250 } = {}) {
  const q = query.trim().toLowerCase();
  if (!q) return { tree: [], totalMatches: 0, truncated: false, skippedHeavyDirs: [] };

  const matchedFiles = [];
  const matchedDirs = new Set();
  const skippedHeavyDirs = new Set();
  let scanned = 0;
  let dirsProcessed = 0;
  const MAX_SCAN = 30000;
  const deadline = Date.now() + 900;
  let truncated = false;

  const queue = [{ fullPath: rootDir, relPath: '', depth: 0 }];
  while (queue.length > 0) {
    if (scanned >= MAX_SCAN || matchedFiles.length + matchedDirs.size >= limit || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const cur = queue.shift();
    if (cur.depth > 25) continue;

    dirsProcessed += 1;
    if (dirsProcessed % 120 === 0) {
      await new Promise((r) => setImmediate(r));
    }

    let entries;
    try {
      entries = readdirSync(cur.fullPath, { withFileTypes: true });
    } catch (err) {
      if (err?.code !== 'EACCES' && err?.code !== 'EPERM' && err?.code !== 'ENOENT') {
        console.warn(`[workspace-nav] Search readdirSync failed for "${cur.fullPath}":`, err.message);
      }
      continue;
    }

    for (const ent of entries) {
      if (isIgnoredName(ent.name, showIgnored)) continue;
      scanned += 1;
      if (scanned > MAX_SCAN) {
        truncated = true;
        break;
      }
      const fullPath = join(cur.fullPath, ent.name);
      const info = inspectEntryStat(fullPath);
      if (!info) continue;
      const relPath = cur.relPath ? `${cur.relPath}/${ent.name}` : ent.name;
      const lowerName = ent.name.toLowerCase();
      const lowerRel = relPath.toLowerCase();

      if (info.isDirectory) {
        const isMatch = lowerName.includes(q) || lowerRel.includes(q);
        if (isMatch) {
          matchedDirs.add(relPath);
          if (matchedFiles.length + matchedDirs.size >= limit) {
            truncated = true;
            break;
          }
        }
        const skipHeavy = !showIgnored && HEAVY_DIRS.has(ent.name) && !isMatch && !q.includes(lowerName);
        if (!info.isSymlink) {
          if (skipHeavy) {
            skippedHeavyDirs.add(relPath);
          } else {
            queue.push({ fullPath, relPath, depth: cur.depth + 1 });
          }
        }
      } else if (info.isFile) {
        if (lowerName.includes(q) || lowerRel.includes(q)) {
          matchedFiles.push({
            name: ent.name,
            path: relPath,
            type: 'file',
            size: info.size,
            mtime: info.mtime,
            ...(info.isSymlink ? { isSymlink: true } : {}),
            ...(info.brokenSymlink ? { brokenSymlink: true } : {}),
          });
          if (matchedFiles.length + matchedDirs.size >= limit) {
            truncated = true;
            break;
          }
        }
      }
    }
  }

  const rootMap = new Map();
  function ensureDirNode(dirRelPath) {
    const segs = dirRelPath.split('/').filter(Boolean);
    let currentMap = rootMap;
    let acc = '';
    let node = null;
    for (const seg of segs) {
      acc = acc ? `${acc}/${seg}` : seg;
      node = currentMap.get(acc);
      if (!node) {
        node = {
          name: seg,
          path: acc,
          type: 'directory',
          hasChildren: true,
          children: [],
          _childMap: new Map(),
        };
        currentMap.set(acc, node);
      }
      currentMap = node._childMap;
    }
    return node;
  }

  for (const dirRel of matchedDirs) {
    const node = ensureDirNode(dirRel);
    if (node) {
      node.hasChildren = dirHasVisibleEntries(join(rootDir, dirRel), showIgnored);
    }
  }

  for (const f of matchedFiles) {
    const idx = f.path.lastIndexOf('/');
    if (idx === -1) {
      rootMap.set(f.path, f);
    } else {
      const parentRel = f.path.slice(0, idx);
      const parentNode = ensureDirNode(parentRel);
      parentNode._childMap.set(f.path, f);
    }
  }

  function finalizeMap(map) {
    const arr = Array.from(map.values());
    arr.sort((a, b) => {
      const aDir = a.type === 'directory';
      const bDir = b.type === 'directory';
      if (aDir === bDir) {
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      }
      return aDir ? -1 : 1;
    });
    for (const item of arr) {
      if (item.type === 'directory' && item._childMap) {
        const finalizedChildren = finalizeMap(item._childMap);
        if (finalizedChildren.length > 0) {
          item.children = finalizedChildren;
          item.hasChildren = true;
        } else {
          delete item.children;
        }
        delete item._childMap;
      }
    }
    return arr;
  }

  return {
    tree: finalizeMap(rootMap),
    totalMatches: matchedFiles.length + matchedDirs.size,
    truncated,
    skippedHeavyDirs: Array.from(skippedHeavyDirs).slice(0, 6),
  };
}

app.api('/api/files/tree', async (data) => {
  try {
    const { wsDir, source } = resolveWorkspaceInfo(data?.workspaceUri);
    const subPath = data?.subPath || '';
    const maxDepth = typeof data?.maxDepth === 'number' ? Math.max(0, Math.min(data.maxDepth, 6)) : 2;
    const showIgnored = !!data?.showIgnored;
    const expandedPaths = Array.isArray(data?.expandedPaths) ? data.expandedPaths : [];
    const targetDir = resolveSafePath(wsDir, subPath);

    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      return { ok: false, error: 'Directory does not exist', startedAt: getAssetVersion() };
    }

    const watcherEntry = ensureWorkspaceWatcher(wsDir);
    const { tree, truncated } = buildFileTreeBFS(targetDir, wsDir, {
      maxDepth,
      expandedPaths,
      showIgnored,
      maxNodes: 5000,
    });
    return {
      ok: true,
      startedAt: getAssetVersion(),
      workspace: wsDir,
      workspaceSource: source,
      subPath,
      truncated,
      watchVersion: watcherEntry.version,
      gitStatusWatchVersion: watcherEntry.gitStatusVersion,
      gitRefWatchVersion: watcherEntry.gitRefVersion,
      gitWatchVersion: watcherEntry.gitStatusVersion + watcherEntry.gitRefVersion,
      watchActive: watcherEntry.active,
      tree,
    };
  } catch (err) {
    return { ok: false, error: err.message, startedAt: getAssetVersion() };
  }
});

app.api('/api/files/search', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const query = typeof data?.query === 'string' ? data.query.trim() : '';
    const showIgnored = !!data?.showIgnored;
    const limit = typeof data?.limit === 'number' ? Math.max(10, Math.min(data.limit, 500)) : 250;

    if (!existsSync(wsDir) || !statSync(wsDir).isDirectory()) {
      return { ok: false, error: 'Directory does not exist', startedAt: getAssetVersion() };
    }

    const result = await searchWorkspaceFiles(wsDir, query, { showIgnored, limit });
    return {
      ok: true,
      startedAt: getAssetVersion(),
      ...result,
    };
  } catch (err) {
    return { ok: false, error: err.message, startedAt: getAssetVersion() };
  }
});

app.api('/api/files/read', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const relPath = data?.relativePath;
    if (!relPath) return { ok: false, error: 'relativePath is required' };

    let baseDir = wsDir;
    let effectiveRel = relPath;
    if (data?.pathBase === 'repo') {
      const ctx = await getGitContext(wsDir);
      if (!ctx.ok || !ctx.isGit) {
        return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
      }
      baseDir = ctx.gitRoot;
    }

    const targetFile = resolveSafePath(baseDir, effectiveRel);
    let st;
    try {
      st = statSync(targetFile);
    } catch {
      return { ok: false, error: '文件不存在或符号链接已失效' };
    }
    if (!st.isFile()) {
      return { ok: false, error: '目标路径不是普通文件' };
    }

    const ext = extname(targetFile).toLowerCase();
    const imageMime = IMAGE_MIME_MAP[ext];

    if (imageMime && ext !== '.svg') {
      if (st.size > 5 * 1024 * 1024) {
        return {
          ok: true,
          tooLarge: true,
          isImage: true,
          size: st.size,
          lines: null,
          relativePath: relPath,
          content: null,
          reason: `图片体积为 ${(st.size / 1024 / 1024).toFixed(2)} MB（超过 5 MB 预览上限），未直接加载`,
        };
      }
      const buf = readFileSync(targetFile);
      return {
        ok: true,
        isImage: true,
        mimeType: imageMime,
        size: st.size,
        lines: null,
        relativePath: relPath,
        content: null,
        dataUrl: `data:${imageMime};base64,${buf.toString('base64')}`,
      };
    }

    if (st.size > 2 * 1024 * 1024) {
      return {
        ok: true,
        tooLarge: true,
        size: st.size,
        lines: null,
        relativePath: relPath,
        content: null,
        reason: `文件体积为 ${(st.size / 1024 / 1024).toFixed(2)} MB（超过 2 MB 预览上限），为保证流畅度未加载全文`,
      };
    }

    const buf = readFileSync(targetFile);
    let isBinary = false;
    const checkLen = Math.min(buf.length, 8192);
    for (let i = 0; i < checkLen; i++) {
      if (buf[i] === 0) {
        isBinary = true;
        break;
      }
    }

    if (isBinary) {
      return {
        ok: true,
        isBinary: true,
        size: st.size,
        lines: null,
        relativePath: relPath,
        content: null,
        reason: '无法以纯文本方式预览，请使用外部程序或在编辑器中查看',
      };
    }

    const content = buf.toString('utf8');
    const normalized = content.replace(/\r\n/g, '\n');
    const lines = normalized.length === 0 ? 0 : normalized.split('\n').length;

    return {
      ok: true,
      size: st.size,
      lines,
      relativePath: relPath,
      content: normalized,
      ...(ext === '.svg' ? { isSvg: true, dataUrl: `data:image/svg+xml;base64,${buf.toString('base64')}` } : {}),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function spawnDetachedReveal(cmd, args) {
  return new Promise((resolveResult) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolveResult(val);
    };
    const child = execFile(cmd, args, { windowsHide: false }, (err) => {
      // On Windows explorer.exe often exits with code 1 even on success; only fail on spawn error (ENOENT/EACCES)
      if (err && typeof err.code === 'string') {
        finish({ ok: false, error: `打开系统资源管理器失败: ${err.message}` });
      } else {
        finish({ ok: true });
      }
    });
    child.once('error', (err) => {
      finish({ ok: false, error: `无法启动 ${cmd}: ${err.message}` });
    });
    // Don't block HTTP response waiting for explorer/finder to close
    const timer = setTimeout(() => finish({ ok: true }), 250);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

app.api('/api/files/reveal', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const relPath = data?.relativePath || '';
    let baseDir = wsDir;
    if (data?.pathBase === 'repo') {
      const ctx = await getGitContext(wsDir);
      if (ctx.ok && ctx.isGit) baseDir = ctx.gitRoot;
    }
    const target = resolveSafePath(baseDir, relPath);
    let lst;
    try {
      lst = lstatSync(target);
    } catch {
      return { ok: false, error: '路径不存在' };
    }

    let isDir = lst.isDirectory();
    if (lst.isSymbolicLink()) {
      try {
        isDir = statSync(target).isDirectory();
      } catch {
        isDir = false;
      }
    }

    if (process.platform === 'win32') {
      if (isDir) {
        return await spawnDetachedReveal('explorer.exe', [target]);
      }
      return await spawnDetachedReveal('explorer.exe', ['/select,', target]);
    }
    if (process.platform === 'darwin') {
      return await spawnDetachedReveal('open', ['-R', target]);
    }
    return await spawnDetachedReveal('xdg-open', [isDir ? target : dirname(target)]);
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/files/create', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const parentPath = data?.parentPath || '';
    const name = data?.name?.trim();
    const type = data?.type || 'file';

    const nameErr = validateEntryName(name, true);
    if (nameErr) return { ok: false, error: nameErr };

    const targetDir = resolveSafePath(wsDir, parentPath);
    if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
      return { ok: false, error: '目标父目录不存在' };
    }

    const safeRelName = normalizeEntrySegments(name).join('/');
    const relCandidate = parentPath ? join(parentPath, safeRelName) : safeRelName;
    const target = resolveSafePath(wsDir, relCandidate);

    let alreadyExists = false;
    try {
      lstatSync(target);
      alreadyExists = true;
    } catch {
      alreadyExists = false;
    }
    if (alreadyExists) {
      return { ok: false, error: '同名文件或目录已存在' };
    }

    if (type === 'directory') {
      mkdirSync(target, { recursive: true });
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, '', 'utf8');
    }
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true });
    return { ok: true, relativePath: toPosix(relative(wsDir, target)) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/files/rename', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const oldRel = data?.oldRelPath;
    const newName = data?.newName?.trim();
    if (!oldRel || !newName) return { ok: false, error: '参数缺失' };

    const nameErr = validateEntryName(newName, false);
    if (nameErr) return { ok: false, error: nameErr };

    const oldTarget = resolveSafePath(wsDir, oldRel);
    try {
      lstatSync(oldTarget);
    } catch {
      return { ok: false, error: '源文件或目录不存在' };
    }

    const parentRel = dirname(oldRel);
    const newRelCandidate = parentRel === '.' ? newName : join(parentRel, newName);
    const newTarget = resolveSafePath(wsDir, newRelCandidate);

    if (oldTarget.toLowerCase() !== newTarget.toLowerCase()) {
      let targetExists = false;
      try {
        lstatSync(newTarget);
        targetExists = true;
      } catch {
        targetExists = false;
      }
      if (targetExists) {
        return { ok: false, error: '目标名称已存在' };
      }
    }

    renameSync(oldTarget, newTarget);
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true });
    return { ok: true, newRelPath: toPosix(relative(wsDir, newTarget)) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/files/delete', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const relPath = data?.relativePath;
    if (!relPath) return { ok: false, error: 'relativePath is required' };

    const target = resolveSafePath(wsDir, relPath);
    if (target === resolve(wsDir)) {
      return { ok: false, error: '不能删除工作区根目录' };
    }

    let lst;
    try {
      lst = lstatSync(target);
    } catch {
      return { ok: false, error: '文件或目录不存在' };
    }

    if (lst.isSymbolicLink()) {
      unlinkSync(target);
    } else if (lst.isDirectory()) {
      rmSync(target, { recursive: true, force: true });
    } else {
      unlinkSync(target);
    }
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/ignore', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const relPath = data?.relativePath;
    if (!relPath) return { ok: false, error: 'relativePath is required' };

    const ctx = await getGitContext(wsDir);
    const baseDir = ctx.ok && ctx.isGit ? ctx.gitRoot : wsDir;
    const repoRel = ctx.ok && ctx.isGit ? toRepoRelPath(relPath, ctx.wsPrefix, data?.pathBase || 'repo') : toPosix(relPath).replace(/^\/+/, '');

    const gitignorePath = resolveSafePath(baseDir, '.gitignore');
    const entry = toPosix(repoRel).replace(/^\/+/, '');

    let existing = '';
    if (existsSync(gitignorePath)) {
      existing = readFileSync(gitignorePath, 'utf8');
      const lines = existing.split(/\r?\n/).map((l) => l.trim());
      if (lines.includes(entry)) {
        return { ok: true, alreadyExists: true };
      }
    }

    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    writeFileSync(gitignorePath, `${existing}${prefix}${entry}\n`, 'utf8');
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ---------------------------------------------------------------------------
// Git APIs
// ---------------------------------------------------------------------------
app.api('/api/git/init', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const res = await runGit(['init'], wsDir);
    if (res.ok) {
      notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    }
    return { ok: res.ok, message: res.stdout || res.stderr, error: res.ok ? undefined : res.stderr || res.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function getRepoStateFromGitDir(gitDir) {
  if (!gitDir) {
    return { isRebasing: false, isMerging: false, isCherryPicking: false, isInProgress: false };
  }
  const isRebasing = existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'));
  const isMerging = existsSync(join(gitDir, 'MERGE_HEAD'));
  const isCherryPicking = existsSync(join(gitDir, 'CHERRY_PICK_HEAD'));
  return {
    isRebasing,
    isMerging,
    isCherryPicking,
    isInProgress: isRebasing || isMerging || isCherryPicking,
  };
}

app.api('/api/git/info', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok) {
      return { ok: false, error: ctx.error, workspace: wsDir, startedAt: getAssetVersion() };
    }
    if (!ctx.isGit) {
      return { ok: true, isGit: false, workspace: wsDir, startedAt: getAssetVersion() };
    }

    const { gitRoot, gitDir, wsPrefix } = ctx;
    const repoState = getRepoStateFromGitDir(gitDir);

    const [branchRes, upstreamRes, stashRes, remotes, lastMsgRes] = await Promise.all([
      runGit(['branch', '--show-current'], gitRoot),
      runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], gitRoot),
      runGit(['stash', 'list'], gitRoot),
      listRemotes(gitRoot),
      runGit(['log', '-1', '--pretty=format:%B'], gitRoot),
    ]);

    let branch = branchRes.stdout.trim();
    let detached = false;
    let isUnborn = false;
    if (!branch) {
      const headRes = await runGit(['rev-parse', '--short', 'HEAD'], gitRoot);
      if (headRes.ok && headRes.stdout.trim()) {
        branch = `HEAD (${headRes.stdout.trim()})`;
        detached = true;
      } else {
        const symRes = await runGit(['symbolic-ref', '--short', 'HEAD'], gitRoot);
        branch = symRes.ok && symRes.stdout.trim() ? symRes.stdout.trim() : 'HEAD';
        isUnborn = true;
      }
    } else {
      const headVerify = await runGit(['rev-parse', '--verify', 'HEAD'], gitRoot);
      if (!headVerify.ok) isUnborn = true;
    }

    const upstream = upstreamRes.ok ? upstreamRes.stdout.trim() : '';
    let ahead = 0;
    let behind = 0;
    if (upstream) {
      const abRes = await runGit(['rev-list', '--left-right', '--count', `HEAD...${upstream}`], gitRoot);
      if (abRes.ok) {
        const parts = abRes.stdout.trim().split(/\s+/);
        ahead = parseInt(parts[0], 10) || 0;
        behind = parseInt(parts[1], 10) || 0;
      }
    }

    const primaryRemote = await resolveGitRemote(gitRoot, '', detached ? '' : branch);
    let remoteUrl = '';
    if (primaryRemote) {
      const urlRes = await runGit(['remote', 'get-url', primaryRemote], gitRoot);
      if (urlRes.ok) remoteUrl = urlRes.stdout.trim();
    }

    const stashLines = stashRes.ok ? stashRes.stdout.split(/\r?\n/).filter((l) => l.trim()) : [];

    return {
      ok: true,
      startedAt: getAssetVersion(),
      isGit: true,
      branch,
      detached,
      isUnborn,
      upstream,
      ahead,
      behind,
      stashCount: stashLines.length,
      remotes,
      primaryRemote,
      remoteUrl,
      gitRoot,
      wsPrefix,
      workspace: wsDir,
      lastCommitMessage: lastMsgRes.ok ? lastMsgRes.stdout.trim() : '',
      repoState,
    };
  } catch (err) {
    return { ok: false, error: err.message, startedAt: getAssetVersion() };
  }
});

app.api('/api/git/branches', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok) return { ok: false, error: ctx.error };
    if (!ctx.isGit) return { ok: false, error: '当前目录不是 Git 仓库' };

    const { gitRoot, gitDir } = ctx;
    const repoState = getRepoStateFromGitDir(gitDir);
    const fmt =
      '%(HEAD)%00%(refname)%00%(refname:short)%00%(objectname)%00%(objectname:short)%00%(upstream:short)%00%(upstream:track)%00%(committerdate:relative)%00%(committerdate:iso)%00%(authorname)%00%(subject)';

    const [refRes, remotes] = await Promise.all([
      runGit(['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads', 'refs/remotes'], gitRoot),
      listRemotes(gitRoot),
    ]);

    if (!refRes.ok) {
      return { ok: false, error: refRes.stderr || '获取分支列表失败', repoState };
    }

    const lines = refRes.stdout.split(/\r?\n/);
    let current = '';
    const branches = [];
    const localBranches = [];
    const remoteBranches = [];

    for (const line of lines) {
      if (!line.trim()) continue;
      const parts = line.split('\x00');
      if (parts.length < 11) continue;

      const [
        headMarker,
        refname,
        shortName,
        hash,
        shortHash,
        upstream,
        track,
        relativeDate,
        isoDate,
        author,
        subject,
      ] = parts;

      if (refname.endsWith('/HEAD') || shortName.endsWith('/HEAD')) {
        continue;
      }

      const isCurrent = headMarker.trim() === '*';
      if (isCurrent) {
        current = shortName;
      }

      const isRemote = refname.startsWith('refs/remotes/');

      let ahead = 0;
      let behind = 0;
      let gone = false;
      if (track) {
        const aheadMatch = track.match(/ahead\s+(\d+)/i);
        if (aheadMatch) ahead = parseInt(aheadMatch[1], 10);
        const behindMatch = track.match(/behind\s+(\d+)/i);
        if (behindMatch) behind = parseInt(behindMatch[1], 10);
        if (/\bgone\b/i.test(track)) gone = true;
      }

      let remoteName = '';
      let branchName = shortName;
      if (isRemote) {
        const matchedRemote = remotes.find((r) => shortName.startsWith(`${r}/`));
        if (matchedRemote) {
          remoteName = matchedRemote;
          branchName = shortName.slice(matchedRemote.length + 1);
        } else {
          const slashIdx = shortName.indexOf('/');
          if (slashIdx !== -1) {
            remoteName = shortName.slice(0, slashIdx);
            branchName = shortName.slice(slashIdx + 1);
          } else {
            remoteName = remotes[0] || '';
          }
        }
      }

      const branchObj = {
        name: shortName,
        refname,
        isCurrent,
        isRemote,
        remoteName,
        branchName,
        upstream: upstream || '',
        ahead,
        behind,
        gone,
        lastCommit: {
          hash,
          shortHash,
          relativeDate,
          isoDate,
          author,
          subject,
        },
      };

      branches.push(branchObj);
      if (isRemote) {
        remoteBranches.push(branchObj);
      } else {
        localBranches.push(branchObj);
      }
    }

    let detached = false;
    if (!current) {
      const curRes = await runGit(['branch', '--show-current'], gitRoot);
      const curBranch = curRes.stdout.trim();
      if (curBranch) {
        current = curBranch;
      } else {
        const headRes = await runGit(['rev-parse', '--short', 'HEAD'], gitRoot);
        if (headRes.ok && headRes.stdout.trim()) {
          current = `HEAD (${headRes.stdout.trim()})`;
          detached = true;
        } else {
          const symRes = await runGit(['symbolic-ref', '--short', 'HEAD'], gitRoot);
          current = symRes.ok && symRes.stdout.trim() ? symRes.stdout.trim() : 'HEAD';
        }
      }
    }

    return {
      ok: true,
      current,
      detached,
      branches,
      localBranches,
      remoteBranches,
      remotes,
      repoState,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/checkout', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const branch = data?.branch?.trim();
    const refErr = validateGitRefArg(branch, '分支名');
    if (refErr) return { ok: false, error: refErr };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    const checkLocalDirect = await runGit(['show-ref', '--verify', `refs/heads/${branch}`], gitRoot);
    if (checkLocalDirect.ok && !data?.isRemote) {
      const res = await runGit(['checkout', branch], gitRoot);
      if (!res.ok) return { ok: false, error: res.stderr || res.stdout || 'Checkout failed' };
      notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
      return { ok: true, branch, message: res.stdout || res.stderr };
    }

    const remotes = await listRemotes(gitRoot);
    const matchingRemote = remotes.find((r) => branch === r || branch.startsWith(`${r}/`));

    if (data?.isRemote || branch.startsWith('refs/remotes/') || matchingRemote) {
      const cleanRef = branch.replace(/^refs\/remotes\//, '');
      const remoteName = matchingRemote || remotes[0] || '';
      let localName = cleanRef;
      if (matchingRemote && cleanRef.startsWith(`${matchingRemote}/`)) {
        localName = cleanRef.slice(matchingRemote.length + 1);
      } else if (!matchingRemote && cleanRef.includes('/')) {
        localName = cleanRef.slice(cleanRef.indexOf('/') + 1);
      }

      const checkLocal = await runGit(['show-ref', '--verify', `refs/heads/${localName}`], gitRoot);
      if (checkLocal.ok) {
        const res = await runGit(['checkout', localName], gitRoot);
        if (!res.ok) return { ok: false, error: res.stderr || res.stdout || 'Checkout failed' };
        notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
        return { ok: true, branch: localName, switchedExisting: true, message: res.stdout || res.stderr };
      }

      const trackTarget = matchingRemote ? cleanRef : remoteName ? `${remoteName}/${cleanRef}` : cleanRef;
      const res = await runGit(['checkout', '--track', trackTarget], gitRoot);
      if (!res.ok) {
        const res2 = await runGit(['checkout', '-b', localName, trackTarget], gitRoot);
        if (!res2.ok) return { ok: false, error: res2.stderr || res2.stdout || res.stderr || 'Checkout failed' };
        notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
        return { ok: true, branch: localName, message: res2.stdout || res2.stderr };
      }
      notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
      return { ok: true, branch: localName, message: res.stdout || res.stderr };
    }

    const res = await runGit(['checkout', branch], gitRoot);
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || 'Checkout failed' };
    }
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    return { ok: true, branch, message: res.stdout || res.stderr };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-create', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const name = data?.name?.trim();
    const startPoint = data?.startPoint?.trim();
    const checkout = data?.checkout !== false;

    const nameErr = validateGitRefArg(name, '分支名称');
    if (nameErr) return { ok: false, error: nameErr };
    if (startPoint) {
      const spErr = validateGitRefArg(startPoint, '基准起点');
      if (spErr) return { ok: false, error: spErr };
    }

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    const formatCheck = await runGit(['check-ref-format', '--branch', name], gitRoot);
    if (!formatCheck.ok) {
      return { ok: false, error: `分支名称 "${name}" 不符合 Git 命名规范` };
    }

    const args = checkout ? ['checkout', '-b', name] : ['branch', name];
    if (startPoint) {
      args.push(startPoint);
    }

    const res = await runGit(args, gitRoot);
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '创建分支失败' };
    }
    notifyWorkspaceChange(wsDir, { tree: checkout, gitStatus: true, gitRef: true });
    return { ok: true, branch: name, message: res.stdout || res.stderr };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-rename', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    let oldName = data?.oldName?.trim();
    const newName = data?.newName?.trim();

    const newErr = validateGitRefArg(newName, '新分支名');
    if (newErr) return { ok: false, error: newErr };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    if (!oldName) {
      const curRes = await runGit(['branch', '--show-current'], gitRoot);
      oldName = curRes.stdout.trim();
    }
    const oldErr = validateGitRefArg(oldName, '原分支名');
    if (oldErr) return { ok: false, error: '未能确定待重命名的原分支' };

    const formatCheck = await runGit(['check-ref-format', '--branch', newName], gitRoot);
    if (!formatCheck.ok) {
      return { ok: false, error: `新分支名 "${newName}" 不符合 Git 命名规范` };
    }

    const res = await runGit(['branch', '-m', oldName, newName], gitRoot);
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '重命名分支失败' };
    }
    notifyWorkspaceChange(wsDir, { gitRef: true });
    return { ok: true, message: res.stdout || res.stderr || '重命名分支成功' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-delete', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const name = data?.name?.trim();
    const force = !!data?.force;
    const isRemote = !!data?.isRemote;

    const nameErr = validateGitRefArg(name, '分支名称');
    if (nameErr) return { ok: false, error: nameErr };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    if (isRemote) {
      const remotes = await listRemotes(gitRoot);
      if (remotes.length === 0) {
        return { ok: false, error: '未配置任何远程仓库，无法删除远程分支' };
      }
      const cleanName = name.replace(/^refs\/remotes\//, '');
      const remote = remotes.find((r) => cleanName === r || cleanName.startsWith(`${r}/`));
      if (!remote) {
        return { ok: false, error: `无法从 "${name}" 解析所属远程仓库` };
      }
      const branchName = cleanName.slice(remote.length + 1);
      if (!branchName) {
        return { ok: false, error: `远程分支名无效: "${name}"` };
      }

      const res = await runGit(['push', remote, '--delete', branchName], gitRoot, 60000);
      if (!res.ok) {
        return { ok: false, error: res.stderr || res.stdout || '删除远程分支失败' };
      }
      await runGit(['branch', '-r', '-d', `${remote}/${branchName}`], gitRoot);
      notifyWorkspaceChange(wsDir, { gitRef: true });
      return { ok: true, message: res.stdout || res.stderr || `已删除远程分支 ${remote}/${branchName}` };
    }

    const curRes = await runGit(['branch', '--show-current'], gitRoot);
    if (curRes.stdout.trim() === name) {
      return { ok: false, error: `无法删除当前处于检出状态的分支 "${name}"，请先切换到其他分支。` };
    }

    const res = await runGit(['branch', force ? '-D' : '-d', '--', name], gitRoot);
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '删除分支失败' };
    }
    notifyWorkspaceChange(wsDir, { gitRef: true });
    return { ok: true, message: res.stdout || res.stderr };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-merge', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const branch = data?.branch?.trim();
    const noFf = !!data?.noFf;
    const message = data?.message?.trim();

    const refErr = validateGitRefArg(branch, '合并源分支');
    if (refErr) return { ok: false, error: refErr };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const args = ['merge'];
    if (noFf) args.push('--no-ff');
    if (message) args.push('-m', message);
    args.push('--', branch);

    const res = await runGit(args, ctx.gitRoot);
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      const hasConflict = output.includes('CONFLICT') || output.includes('Automatic merge failed');
      return {
        ok: false,
        conflict: hasConflict,
        error: res.stderr || res.stdout || '合并失败',
        output,
      };
    }
    return { ok: true, output: res.stdout || res.stderr || '合并完成' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/merge-abort', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const res = await runGit(['merge', '--abort'], ctx.gitRoot);
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '中止合并失败' };
    }
    return { ok: true, output: res.stdout || res.stderr || '已中止合并并恢复原分支状态' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-rebase', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const upstream = data?.upstream?.trim();
    const autostash = data?.autostash !== false;

    const refErr = validateGitRefArg(upstream, '变基基准分支');
    if (refErr) return { ok: false, error: refErr };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const args = ['rebase'];
    if (autostash) args.push('--autostash');
    args.push(upstream);

    const res = await runGit(args, ctx.gitRoot);
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      const hasConflict =
        output.includes('CONFLICT') || output.includes('could not apply') || output.includes('Resolve all conflicts');
      return {
        ok: false,
        conflict: hasConflict,
        error: res.stderr || res.stdout || '变基失败',
        output,
      };
    }
    return { ok: true, output: res.stdout || res.stderr || '变基完成' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/rebase-abort', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const res = await runGit(['rebase', '--abort'], ctx.gitRoot);
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '中止变基失败' };
    }
    return { ok: true, output: res.stdout || res.stderr || '已中止变基并恢复原状态' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/rebase-continue', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const res = await runGit(['-c', 'core.editor=true', 'rebase', '--continue'], ctx.gitRoot);
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      const hasConflict =
        output.includes('CONFLICT') || output.includes('could not apply') || output.includes('Resolve all conflicts');
      return {
        ok: false,
        conflict: hasConflict,
        error: res.stderr || res.stdout || '继续变基失败，请确保所有冲突已解决并暂存',
        output,
      };
    }
    return { ok: true, output: res.stdout || res.stderr || '变基继续执行成功' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/rebase-skip', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const res = await runGit(['rebase', '--skip'], ctx.gitRoot);
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '跳过提交失败', output };
    }
    return { ok: true, output: res.stdout || res.stderr || '已跳过当前提交并继续变基' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/cherry-pick', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const hash = data?.commitHash?.trim();
    const action = data?.action || 'pick';

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    if (action === 'abort') {
      const res = await runGit(['cherry-pick', '--abort'], gitRoot);
      notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
      return { ok: res.ok, error: res.ok ? undefined : res.stderr || res.stdout };
    }
    if (action === 'continue') {
      const res = await runGit(['-c', 'core.editor=true', 'cherry-pick', '--continue'], gitRoot);
      notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
      return { ok: res.ok, error: res.ok ? undefined : res.stderr || res.stdout };
    }

    const hashErr = validateGitRefArg(hash, 'Commit Hash');
    if (hashErr) return { ok: false, error: hashErr };

    const res = await runGit(['cherry-pick', hash], gitRoot);
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      const conflict = output.includes('CONFLICT') || output.includes('could not apply');
      return { ok: false, conflict, error: res.stderr || res.stdout || 'Cherry-pick 失败' };
    }
    return { ok: true, output: res.stdout || res.stderr || 'Cherry-pick 成功' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-pull', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const branch = data?.branch?.trim();
    const preferredRemote = data?.remote?.trim();
    const rebase = !!data?.rebase;

    if (branch) {
      const bErr = validateGitRefArg(branch, '分支名');
      if (bErr) return { ok: false, error: bErr };
    }
    if (preferredRemote) {
      const rErr = validateGitRefArg(preferredRemote, '远程仓库名');
      if (rErr) return { ok: false, error: rErr };
    }

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    const curRes = await runGit(['branch', '--show-current'], gitRoot);
    const currentBranch = curRes.stdout.trim();
    const remote = await resolveGitRemote(gitRoot, preferredRemote, branch || currentBranch);
    if (!remote) {
      return { ok: false, error: '未配置任何 Git 远程仓库，无法执行拉取' };
    }

    // Safely fast-forward non-current local branch without merging into checked-out HEAD!
    if (branch && currentBranch && branch !== currentBranch) {
      const mergeCfg = await runGit(['config', '--get', `branch.${branch}.merge`], gitRoot);
      const remoteBranch = mergeCfg.ok && mergeCfg.stdout.trim()
        ? mergeCfg.stdout.trim().replace(/^refs\/heads\//, '')
        : branch;

      const res = await runGit(['fetch', remote, `${remoteBranch}:${branch}`], gitRoot, 60000);
      notifyWorkspaceChange(wsDir, { gitRef: true });
      if (!res.ok) {
        return {
          ok: false,
          error: res.stderr || res.stdout || `无法快进更新非当前分支 "${branch}"`,
          output: `${res.stdout || ''}\n${res.stderr || ''}`,
        };
      }
      return { ok: true, fastForwarded: true, output: res.stdout || res.stderr || `已快进更新分支 ${branch}` };
    }

    const args = ['pull'];
    if (rebase) args.push('--rebase');
    if (preferredRemote && branch) {
      args.push(remote, branch);
    } else if (branch) {
      const hasUpstream = (await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], gitRoot)).ok;
      if (!hasUpstream) {
        args.push(remote, branch);
      }
    }

    const res = await runGit(args, gitRoot, 60000);
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      const hasConflict = output.includes('CONFLICT') || output.includes('could not apply');
      return {
        ok: false,
        conflict: hasConflict,
        error: res.stderr || res.stdout || '拉取失败',
        output,
      };
    }
    return { ok: true, output: res.stdout || res.stderr || '拉取完成' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-diff', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const target = data?.targetBranch?.trim();
    let base = data?.baseBranch?.trim();

    const targetErr = validateGitRefArg(target, '目标分支');
    if (targetErr) return { ok: false, error: targetErr };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    if (!base || base.startsWith('HEAD (')) {
      const curRes = await runGit(['branch', '--show-current'], gitRoot);
      base = curRes.stdout.trim() || 'HEAD';
    } else {
      const baseErr = validateGitRefArg(base, '基准分支');
      if (baseErr) return { ok: false, error: baseErr };
    }

    let [diffRes, aheadLogRes, behindLogRes] = await Promise.all([
      runGit(['diff', `${base}...${target}`], gitRoot),
      runGit(['log', '--pretty=format:%H%x00%h%x00%an%x00%ar%x00%s', `${base}..${target}`], gitRoot),
      runGit(['log', '--pretty=format:%H%x00%h%x00%an%x00%ar%x00%s', `${target}..${base}`], gitRoot),
    ]);

    if (!diffRes.ok) {
      diffRes = await runGit(['diff', `${base}..${target}`], gitRoot);
    }

    if (!diffRes.ok) {
      return { ok: false, error: diffRes.stderr || diffRes.stdout || '计算分支差异失败' };
    }

    const parseCommits = (raw) => {
      if (!raw) return [];
      return raw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [hash, shortHash, author, relativeDate, subject] = line.split('\x00');
          return { hash, shortHash, author, relativeDate, subject };
        });
    };

    const commitsTargetNotBase = aheadLogRes.ok ? parseCommits(aheadLogRes.stdout) : [];
    const commitsBaseNotTarget = behindLogRes.ok ? parseCommits(behindLogRes.stdout) : [];

    return {
      ok: true,
      base,
      target,
      diff: diffRes.stdout,
      commitsTargetNotBase,
      commitsBaseNotTarget,
      aheadCount: commitsTargetNotBase.length,
      behindCount: commitsBaseNotTarget.length,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/branch-push', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const branch = data?.branch?.trim();
    const preferredRemote = data?.remote?.trim();
    const setUpstream = data?.setUpstream !== false;
    const force = !!data?.force;

    if (branch) {
      const bErr = validateGitRefArg(branch, '分支名');
      if (bErr) return { ok: false, error: bErr };
    }
    if (preferredRemote) {
      const rErr = validateGitRefArg(preferredRemote, '远程仓库名');
      if (rErr) return { ok: false, error: rErr };
    }

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    let targetBranch = branch;
    if (!targetBranch) {
      const branchRes = await runGit(['branch', '--show-current'], gitRoot);
      targetBranch = branchRes.stdout.trim();
    }
    if (!targetBranch) return { ok: false, error: '当前处于游离 HEAD 状态，请先切换到本地分支再推送' };

    const remote = await resolveGitRemote(gitRoot, preferredRemote, targetBranch);
    if (!remote) return { ok: false, error: '未配置任何 Git 远程仓库，无法推送' };

    const args = ['push'];
    if (setUpstream) args.push('-u');
    if (force) args.push('--force-with-lease');
    args.push(remote, targetBranch);

    const res = await runGit(args, gitRoot, 60000);
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '推送分支失败' };
    }
    notifyWorkspaceChange(wsDir, { gitRef: true });
    return { ok: true, output: res.stdout || res.stderr || '推送成功' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// NUL-delimited (-z) parsers for lossless handling of non-ASCII, spaces, quotes, arrows
function parseNumStatZ(stdout) {
  const map = new Map();
  if (!stdout) return map;
  const tokens = stdout.split('\x00');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const firstTab = tok.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = tok.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;

    const addStr = tok.slice(0, firstTab);
    const delStr = tok.slice(firstTab + 1, secondTab);
    const rest = tok.slice(secondTab + 1);
    const add = addStr === '-' ? null : parseInt(addStr, 10) || 0;
    const del = delStr === '-' ? null : parseInt(delStr, 10) || 0;

    let filePath = rest;
    // In `git diff --numstat -z`, renames have an empty path field followed by oldPath\0newPath\0
    if (rest === '') {
      const _oldPath = tokens[i + 1] || '';
      const newPath = tokens[i + 2] || '';
      filePath = newPath;
      i += 2;
    }
    if (filePath) {
      map.set(toPosix(filePath), { additions: add, deletions: del });
    }
  }
  return map;
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function parseStatusPorcelainZ(stdout, unstagedStats, stagedStats, wsPrefix) {
  const conflicts = [];
  const staged = [];
  const unstaged = [];
  const untracked = [];

  if (!stdout) return { conflicts, staged, unstaged, untracked };

  const tokens = stdout.split('\x00');
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (rec.length < 4) continue;
    const indexStatus = rec[0];
    const workTreeStatus = rec[1];
    const xy = indexStatus + workTreeStatus;
    const filePath = toPosix(rec.slice(3));

    // In `git status --porcelain=v1 -z`, R/C entries emit newPath in rec, then origPath as next NUL token
    let oldPath = null;
    if (indexStatus === 'R' || indexStatus === 'C' || workTreeStatus === 'R' || workTreeStatus === 'C') {
      oldPath = tokens[i + 1] ? toPosix(tokens[i + 1]) : null;
      i += 1;
    }

    const wsPath = toWorkspaceRelPath(filePath, wsPrefix);

    if (CONFLICT_CODES.has(xy)) {
      conflicts.push({ path: filePath, wsPath, status: 'C', code: xy, additions: null, deletions: null });
      continue;
    }

    if (indexStatus === '?' && workTreeStatus === '?') {
      untracked.push({ path: filePath, wsPath, status: 'U', additions: null, deletions: null });
      continue;
    }

    if (indexStatus !== ' ' && indexStatus !== '?') {
      const st = stagedStats.get(filePath) || { additions: null, deletions: null };
      staged.push({ path: filePath, wsPath, ...(oldPath ? { oldPath } : {}), status: indexStatus, ...st });
    }

    if (workTreeStatus !== ' ' && workTreeStatus !== '?') {
      const st = unstagedStats.get(filePath) || { additions: null, deletions: null };
      unstaged.push({ path: filePath, wsPath, ...(oldPath ? { oldPath } : {}), status: workTreeStatus, ...st });
    }
  }

  return { conflicts, staged, unstaged, untracked };
}

app.api('/api/git/status', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok) return { ok: false, error: ctx.error };
    if (!ctx.isGit) return { ok: false, isGit: false, error: '当前目录不是 Git 仓库' };

    const { gitRoot, gitDir, wsPrefix } = ctx;
    const repoState = getRepoStateFromGitDir(gitDir);

    const [statusRes, unstagedStatRes, stagedStatRes] = await Promise.all([
      runGit(['status', '--porcelain=v1', '-z', '-uall'], gitRoot),
      runGit(['diff', '--numstat', '-z'], gitRoot),
      runGit(['diff', '--cached', '--numstat', '-z'], gitRoot),
    ]);

    if (!statusRes.ok) {
      return { ok: false, error: statusRes.stderr || 'Git status failed', repoState };
    }

    const unstagedStats = parseNumStatZ(unstagedStatRes.stdout);
    const stagedStats = parseNumStatZ(stagedStatRes.stdout);
    const { conflicts, staged, unstaged, untracked } = parseStatusPorcelainZ(
      statusRes.stdout,
      unstagedStats,
      stagedStats,
      wsPrefix
    );

    return {
      ok: true,
      gitRoot,
      wsPrefix,
      conflicts,
      staged,
      unstaged,
      untracked,
      totalChanges: conflicts.length + staged.length + unstaged.length + untracked.length,
      repoState,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/commit', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const message = data?.message?.trim();
    const amend = !!data?.amend;
    const stageAll = !!data?.stageAll;

    if (!message) {
      return { ok: false, error: '请输入提交说明 (Commit Message)' };
    }

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    if (stageAll) {
      const addRes = await runGit(['add', '-A'], gitRoot);
      if (!addRes.ok) {
        return { ok: false, error: addRes.stderr || '自动暂存失败' };
      }
    }

    const args = ['commit', '-m', message];
    if (amend) args.push('--amend');

    const res = await runGit(args, gitRoot);
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || '提交失败' };
    }
    notifyWorkspaceChange(wsDir, { gitStatus: true, gitRef: true });
    return { ok: true, output: res.stdout || res.stderr };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/fetch', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const remotes = await listRemotes(ctx.gitRoot);
    if (remotes.length === 0) {
      return { ok: false, error: '未配置任何 Git 远程仓库，无法执行 Fetch' };
    }

    const res = await runGit(['fetch', '--all', '--prune'], ctx.gitRoot, 60000);
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || 'Fetch 失败' };
    }
    notifyWorkspaceChange(wsDir, { gitRef: true });
    return { ok: true, output: res.stdout || res.stderr || '已同步远端引用' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/pull', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const remotes = await listRemotes(ctx.gitRoot);
    if (remotes.length === 0) {
      return { ok: false, error: '未配置任何 Git 远程仓库，无法执行 Pull' };
    }

    const res = await runGit(['pull'], ctx.gitRoot, 60000);
    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || 'Pull 失败' };
    }
    return { ok: true, output: res.stdout || res.stderr };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/push', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    const remotes = await listRemotes(gitRoot);
    if (remotes.length === 0) {
      return { ok: false, error: '未配置任何 Git 远程仓库，无法执行 Push' };
    }

    let res = await runGit(['push'], gitRoot, 60000);
    if (!res.ok && (res.stderr.includes('no upstream branch') || res.stderr.includes('set-upstream'))) {
      const branchRes = await runGit(['branch', '--show-current'], gitRoot);
      const branch = branchRes.stdout.trim();
      if (branch) {
        const remote = await resolveGitRemote(gitRoot, '', branch);
        if (remote) {
          res = await runGit(['push', '-u', remote, branch], gitRoot, 60000);
        }
      }
    }
    if (!res.ok) {
      return { ok: false, error: res.stderr || res.stdout || 'Push 失败' };
    }
    notifyWorkspaceChange(wsDir, { gitRef: true });
    return { ok: true, output: res.stdout || res.stderr || '推送成功' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/stash', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const action = data?.action || 'list';

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    if (action === 'push') {
      const msg = typeof data?.message === 'string' && data.message.trim()
        ? data.message.trim()
        : `WIP on ${new Date().toLocaleTimeString()}`;
      const res = await runGit(['stash', 'push', '-u', '-m', msg], gitRoot);
      if (!res.ok) return { ok: false, error: res.stderr || res.stdout };
      notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true, gitRef: true });
      return { ok: true, output: res.stdout || res.stderr };
    }

    if (action === 'apply' || action === 'pop' || action === 'drop') {
      const args = ['stash', action];
      if (data?.ref) {
        const refErr = validateGitRefArg(data.ref, 'Stash 引用');
        if (refErr) return { ok: false, error: refErr };
        args.push(data.ref.trim());
      }
      const res = await runGit(args, gitRoot);
      notifyWorkspaceChange(wsDir, { tree: action !== 'drop', gitStatus: true, gitRef: true });
      if (!res.ok) return { ok: false, error: res.stderr || res.stdout };
      return { ok: true, output: res.stdout || res.stderr };
    }

    const res = await runGit(['stash', 'list', '--pretty=format:%gd%x00%ar%x00%gs'], gitRoot);
    if (!res.ok) return { ok: false, error: res.stderr };
    const stashes = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [ref, date, subject] = line.split('\x00');
      stashes.push({ ref, date, subject });
    }
    return { ok: true, stashes };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/discard-all', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    // Sequential execution prevents .git/index.lock contention and exposes partial failures honestly
    const errors = [];
    const trackedCheck = await runGit(['ls-files'], gitRoot);
    const hasTrackedFiles = trackedCheck.ok && trackedCheck.stdout.trim().length > 0;

    if (hasTrackedFiles) {
      const coRes = await runGit(['checkout', '--', '.'], gitRoot);
      if (!coRes.ok) {
        errors.push(`还原已跟踪文件失败: ${(coRes.stderr || coRes.stdout).trim()}`);
      }
    }

    const cleanRes = await runGit(['clean', '-fd'], gitRoot);
    if (!cleanRes.ok) {
      errors.push(`清理未跟踪文件失败: ${(cleanRes.stderr || cleanRes.stdout).trim()}`);
    }

    notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true });
    if (errors.length > 0) {
      return { ok: false, error: errors.join('\n') };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/diff', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const isStaged = !!data?.staged;
    const commitHash = data?.commitHash?.trim();

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot, wsPrefix } = ctx;
    const repoRel = data?.relativePath ? toRepoRelPath(data.relativePath, wsPrefix, data?.pathBase || 'repo') : '';

    if (commitHash) {
      const hashErr = validateGitRefArg(commitHash, 'Commit Hash');
      if (hashErr) return { ok: false, error: hashErr };
      // `-m --first-parent` ensures merge commits display a standard unified diff instead of broken `@@@` combined diff
      const args = ['show', '-m', '--first-parent', '--patch', commitHash];
      if (repoRel) {
        args.push('--', repoRel);
      }
      const res = await runGit(args, gitRoot);
      return { ok: res.ok, diff: res.stdout, error: res.ok ? undefined : res.stderr || res.stdout };
    }

    if (isStaged) {
      const args = ['diff', '--cached'];
      if (repoRel) args.push('--', repoRel);
      const res = await runGit(args, gitRoot);
      return { ok: res.ok, diff: res.stdout, error: res.ok ? undefined : res.stderr || res.stdout };
    }

    if (repoRel) {
      const statusRes = await runGit(['status', '--porcelain=v1', '-z', '--', repoRel], gitRoot);
      if (statusRes.ok && statusRes.stdout.startsWith('?? ')) {
        const targetFile = resolveSafePath(gitRoot, repoRel);
        let lst;
        try {
          lst = lstatSync(targetFile);
        } catch (err) {
          return { ok: false, error: `无法读取未跟踪文件: ${err.message}` };
        }

        if (lst.isSymbolicLink()) {
          return {
            ok: true,
            diff: `diff --git a/${repoRel} b/${repoRel}\nnew file mode 120000\n--- /dev/null\n+++ b/${repoRel}\n@@ -0,0 +1 @@\n+Symbolic link`,
            isUntracked: true,
          };
        }

        if (lst.size > 1024 * 1024) {
          return {
            ok: true,
            tooLarge: true,
            isUntracked: true,
            size: lst.size,
            diff: '',
            reason: `新文件过大 (${(lst.size / 1024 / 1024).toFixed(2)} MB)，未展开全文 Diff`,
          };
        }

        const buf = readFileSync(targetFile);
        const checkLen = Math.min(buf.length, 8192);
        for (let i = 0; i < checkLen; i++) {
          if (buf[i] === 0) {
            return {
              ok: true,
              isBinary: true,
              isUntracked: true,
              diff: `diff --git a/${repoRel} b/${repoRel}\nnew file mode 100644\nBinary files /dev/null and b/${repoRel} differ`,
            };
          }
        }

        const content = buf.toString('utf8').replace(/\r\n/g, '\n');
        if (content.length === 0) {
          return {
            ok: true,
            isUntracked: true,
            diff: `diff --git a/${repoRel} b/${repoRel}\nnew file mode 100644\n--- /dev/null\n+++ b/${repoRel}`,
          };
        }
        const contentLines = content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n');
        const diffLines = [
          `diff --git a/${repoRel} b/${repoRel}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${repoRel}`,
          `@@ -0,0 +1,${contentLines.length} @@`,
          ...contentLines.map((l) => `+${l}`),
        ].join('\n');
        return { ok: true, diff: diffLines, isUntracked: true };
      }
    }

    const args = ['diff'];
    if (repoRel) args.push('--', repoRel);
    const res = await runGit(args, gitRoot);
    return { ok: res.ok, diff: res.stdout, error: res.ok ? undefined : res.stderr || res.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function parseCommitLogOutput(stdout) {
  const commits = [];
  for (const entry of stdout.split(/\r?\n/)) {
    if (!entry.trim()) continue;
    const [hash, shortHash, author, relativeDate, fullDate, subject, refs] = entry.split('\x00');
    commits.push({
      hash,
      shortHash,
      author,
      relativeDate,
      fullDate,
      subject,
      refs: refs ? refs.split(',').map((r) => r.trim()).filter(Boolean) : [],
    });
  }
  return commits;
}

app.api('/api/git/commits', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const count = typeof data?.limit === 'number' ? Math.max(1, Math.min(data.limit, 200)) : 40;
    const skip = typeof data?.skip === 'number' && data.skip > 0 ? Math.floor(data.skip) : 0;
    const search = typeof data?.search === 'string' ? data.search.trim() : '';

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    // When searching, scan up to 2000 recent commits so hash, author, ref, AND message all match cleanly without regex failures
    if (search) {
      const scanLimit = 2000;
      const res = await runGit(
        ['log', `-n`, `${scanLimit}`, '--pretty=format:%H%x00%h%x00%an%x00%ar%x00%ad%x00%s%x00%D'],
        gitRoot
      );
      if (!res.ok) {
        if (res.stderr.includes('does not have any commits yet') || res.stderr.includes('your current branch')) {
          return { ok: true, commits: [], hasMore: false, totalMatched: 0 };
        }
        return { ok: false, error: res.stderr || 'Git log failed' };
      }
      const q = search.toLowerCase();
      const all = parseCommitLogOutput(res.stdout);
      const matched = all.filter(
        (c) =>
          (c.subject && c.subject.toLowerCase().includes(q)) ||
          (c.shortHash && c.shortHash.toLowerCase().includes(q)) ||
          (c.hash && c.hash.toLowerCase().includes(q)) ||
          (c.author && c.author.toLowerCase().includes(q)) ||
          c.refs.some((r) => r.toLowerCase().includes(q))
      );
      const page = matched.slice(skip, skip + count);
      return {
        ok: true,
        commits: page,
        hasMore: skip + count < matched.length,
        totalMatched: matched.length,
        scannedCapHit: all.length >= scanLimit,
      };
    }

    // Fetch count + 1 to compute exact hasMore without off-by-one extra request
    const args = ['log', '-n', `${count + 1}`];
    if (skip > 0) {
      args.push(`--skip=${skip}`);
    }
    args.push('--pretty=format:%H%x00%h%x00%an%x00%ar%x00%ad%x00%s%x00%D');
    const res = await runGit(args, gitRoot);

    if (!res.ok) {
      if (res.stderr.includes('does not have any commits yet') || res.stderr.includes('your current branch')) {
        return { ok: true, commits: [], hasMore: false };
      }
      return { ok: false, error: res.stderr || 'Git log failed' };
    }

    const parsed = parseCommitLogOutput(res.stdout);
    const hasMore = parsed.length > count;
    const commits = hasMore ? parsed.slice(0, count) : parsed;

    return { ok: true, commits, hasMore };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function parseNameStatusZ(stdout) {
  const files = [];
  if (!stdout) return files;
  const tokens = stdout.split('\x00');
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!status) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i + 1] ? toPosix(tokens[i + 1]) : '';
      const newPath = tokens[i + 2] ? toPosix(tokens[i + 2]) : '';
      if (newPath) {
        files.push({ status, path: newPath, oldPath });
      }
      i += 2;
    } else {
      const p = tokens[i + 1] ? toPosix(tokens[i + 1]) : '';
      if (p) {
        files.push({ status, path: p });
      }
      i += 1;
    }
  }
  return files;
}

app.api('/api/git/commit-detail', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const commitHash = data?.commitHash?.trim();
    const hashErr = validateGitRefArg(commitHash, 'Commit Hash');
    if (hashErr) return { ok: false, error: hashErr };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const { gitRoot } = ctx;

    const [headerRes, filesRes] = await Promise.all([
      runGit(['show', '--quiet', '--pretty=format:%H%x00%an%x00%ae%x00%ar%x00%ad%x00%s%x00%b', commitHash], gitRoot),
      runGit(['show', '--name-status', '-z', '--pretty=format:', '-m', '--first-parent', commitHash], gitRoot),
    ]);

    if (!headerRes.ok) {
      return { ok: false, error: headerRes.stderr || 'Failed to inspect commit' };
    }

    const [hash, author, email, date, fullDate, subject, body] = headerRes.stdout.split('\x00');
    const files = parseNameStatusZ(filesRes.stdout);

    return {
      ok: true,
      commit: {
        hash,
        author,
        email,
        date,
        fullDate,
        subject,
        body: body?.trim(),
        files,
      },
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/stage', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const repoRel = data?.relativePath ? toRepoRelPath(data.relativePath, ctx.wsPrefix, data?.pathBase || 'repo') : '';
    const args = repoRel && repoRel !== '.' ? ['add', '--', repoRel] : ['add', '-A'];
    const res = await runGit(args, ctx.gitRoot);
    if (res.ok) notifyWorkspaceChange(wsDir, { gitStatus: true });
    return { ok: res.ok, error: res.ok ? undefined : res.stderr || res.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/unstage', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };

    const repoRel = data?.relativePath ? toRepoRelPath(data.relativePath, ctx.wsPrefix, data?.pathBase || 'repo') : '';
    const args = repoRel && repoRel !== '.' ? ['restore', '--staged', '--', repoRel] : ['restore', '--staged', '.'];
    let res = await runGit(args, ctx.gitRoot);
    if (!res.ok && (res.stderr.includes('could not resolve HEAD') || res.stderr.includes('not a valid object name'))) {
      const fallbackArgs = repoRel && repoRel !== '.' ? ['rm', '--cached', '--', repoRel] : ['rm', '-r', '--cached', '.'];
      res = await runGit(fallbackArgs, ctx.gitRoot);
    }
    if (res.ok) notifyWorkspaceChange(wsDir, { gitStatus: true });
    return { ok: res.ok, error: res.ok ? undefined : res.stderr || res.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

app.api('/api/git/discard', async (data) => {
  try {
    const wsDir = resolveWorkspaceDir(data?.workspaceUri);
    const relPath = data?.relativePath;
    const isUntracked = !!data?.untracked;
    if (!relPath) return { ok: false, error: 'relativePath is required' };

    const ctx = await getGitContext(wsDir);
    if (!ctx.ok || !ctx.isGit) return { ok: false, error: ctx.error || '当前目录不是 Git 仓库' };
    const repoRel = toRepoRelPath(relPath, ctx.wsPrefix, data?.pathBase || 'repo');

    if (isUntracked) {
      const full = resolveSafePath(ctx.gitRoot, repoRel);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        return { ok: false, error: '目标未跟踪文件不存在' };
      }
      if (lst.isSymbolicLink()) {
        unlinkSync(full);
      } else if (lst.isDirectory()) {
        rmSync(full, { recursive: true, force: true });
      } else {
        unlinkSync(full);
      }
      notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true });
      return { ok: true };
    }

    const res = await runGit(['checkout', '--', repoRel], ctx.gitRoot);
    if (res.ok) notifyWorkspaceChange(wsDir, { tree: true, gitStatus: true });
    return { ok: res.ok, error: res.ok ? undefined : res.stderr || res.stdout };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Run server
app.run();
