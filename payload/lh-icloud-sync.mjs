import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const log = (...args) => console.info('[icloud-sync]', ...args);

const GRAPH_JSONL_FILES = ['nodes.jsonl', 'chains.jsonl', 'coverage.jsonl', 'sessions.jsonl'];
const GRAPH_JSONL_SET = new Set(GRAPH_JSONL_FILES);
const CLOCK_SKEW_MS = 5000;
const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days
const RETRYABLE_CODES = new Set(['ETIMEDOUT', 'EAGAIN', 'EBUSY', 'EINTR', 'ECANCELED', 'EIO']);

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback spin */ }
  }
}

function isRetryableICloudError(err) {
  if (!err) return false;
  if (RETRYABLE_CODES.has(err.code)) return true;
  const msg = String(err.message || '');
  return /ETIMEDOUT|timed out|resource busy/i.test(msg);
}

export function formatICloudError(err, operation = 'синхронизации', targetPath = '') {
  const code = err?.code || '';
  const name = targetPath ? ` (${path.basename(targetPath)})` : '';
  if (code === 'ETIMEDOUT' || /ETIMEDOUT|timed out/i.test(String(err?.message || ''))) {
    const wrapped = new Error(
      `iCloud Drive временно не отвечает (ETIMEDOUT) при ${operation}${name}. ` +
      `Файл ещё загружается из облака — подождите несколько секунд и повторите попытку.`
    );
    wrapped.code = 'ETIMEDOUT';
    wrapped.cause = err;
    return wrapped;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    const wrapped = new Error(
      `Нет прав доступа (${code}) при ${operation}${name}. Проверьте доступ LearnHarness к папке iCloud Drive.`
    );
    wrapped.code = code;
    wrapped.cause = err;
    return wrapped;
  }
  if (code === 'ENOSPC') {
    const wrapped = new Error(
      `Недостаточно свободного места на диске или в iCloud Drive (ENOSPC) при ${operation}${name}.`
    );
    wrapped.code = code;
    wrapped.cause = err;
    return wrapped;
  }
  return err instanceof Error ? err : new Error(String(err));
}

function requestMacDownload(filePath) {
  if (process.platform !== 'darwin' || !filePath) return;
  try {
    execFileSync('brctl', ['download', filePath], { stdio: 'ignore', timeout: 15000 });
  } catch {}
}

function withICloudRetry(fn, { filePath = '', operation = 'работе с файлом', retries = 4, baseDelayMs = 500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryableICloudError(err) || attempt === retries - 1) {
        throw formatICloudError(err, operation, filePath);
      }
      if (filePath) requestMacDownload(filePath);
      sleepSync(baseDelayMs * Math.pow(2, attempt));
    }
  }
  throw formatICloudError(lastErr, operation, filePath);
}

function hydrateMacICloudDir(dir) {
  if (process.platform !== 'darwin' || !dir || !fs.existsSync(dir)) return;
  requestMacDownload(dir);
  const walk = d => {
    try {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.icloud')) {
          try { execFileSync('brctl', ['download', full], { stdio: 'ignore', timeout: 10000 }); } catch {}
        }
      }
    } catch {}
  };
  walk(dir);
}

function getUserDataRoot() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'LearnHarness');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'LearnHarness');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'LearnHarness');
}

export function findICloudSyncDir() {
  if (process.env.LEARNHARNESS_ICLOUD_SYNC_DIR) {
    return path.resolve(process.env.LEARNHARNESS_ICLOUD_SYNC_DIR);
  }
  const candidates = process.platform === 'darwin'
    ? [path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs')]
    : process.platform === 'win32'
      ? [
          'C:\\icloud drive\\iCloudDrive',
          path.join(os.homedir(), 'iCloudDrive'),
          path.join(os.homedir(), 'iCloud Drive'),
        ]
      : [];

  for (const root of candidates) {
    if (fs.existsSync(root)) {
      return path.join(root, 'LearnHarness', 'Sync');
    }
  }
  return null;
}

function normalizeRel(rel) {
  return rel.split(path.sep).join('/');
}

function listFilesRecursive(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = withICloudRetry(
    () => fs.readdirSync(dir, { withFileTypes: true }),
    { filePath: dir, operation: 'чтении папки' }
  );
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.tmp') || entry.name.endsWith('.icloud')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base));
    } else if (entry.isFile()) {
      out.push({ full, rel: normalizeRel(path.relative(base, full)) });
    }
  }
  return out;
}

function safeStatMtime(filePath) {
  try {
    return withICloudRetry(
      () => fs.statSync(filePath).mtimeMs,
      { filePath, operation: 'проверке файла', retries: 3, baseDelayMs: 350 }
    );
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    if (isRetryableICloudError(err)) throw err;
    return 0;
  }
}

function readFileBufferSafe(filePath) {
  return withICloudRetry(
    () => fs.readFileSync(filePath),
    { filePath, operation: 'чтении файла' }
  );
}

function readFileTextSafe(filePath) {
  return withICloudRetry(
    () => fs.readFileSync(filePath, 'utf8'),
    { filePath, operation: 'чтении файла' }
  );
}

function sha256(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function fileHash(filePath) {
  try {
    return sha256(readFileBufferSafe(filePath));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function copyFileAtomic(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  withICloudRetry(() => {
    const tmp = `${dst}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
      fs.copyFileSync(src, tmp);
      try {
        const st = fs.statSync(src);
        fs.utimesSync(tmp, st.atime, st.mtime);
      } catch {}
      fs.renameSync(tmp, dst);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw err;
    }
  }, { filePath: src, operation: 'копировании файла' });
}

function writeFileAtomic(dst, content) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  withICloudRetry(() => {
    const tmp = `${dst}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, dst);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw err;
    }
  }, { filePath: dst, operation: 'записи файла' });
}

function removeFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return false;
  withICloudRetry(
    () => fs.rmSync(filePath, { force: true }),
    { filePath, operation: 'удалении файла' }
  );
  return true;
}

function filesDiffer(a, b) {
  if (!fs.existsSync(a) || !fs.existsSync(b)) return true;
  const bufA = readFileBufferSafe(a);
  const bufB = readFileBufferSafe(b);
  if (bufA.length !== bufB.length) return true;
  return !bufA.equals(bufB);
}

function backupLocalFile(localRoot, backupRoot, relPath) {
  const src = path.join(localRoot, relPath);
  if (!fs.existsSync(src)) return;
  const dst = path.join(backupRoot, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function getChatTimestamp(filePath, fileMtimeMs) {
  let best = fileMtimeMs || 0;
  try {
    const obj = JSON.parse(readFileTextSafe(filePath));
    for (const k of ['updatedAt', 'modifiedAt', 'createdAt']) {
      const ts = parseTimestamp(obj?.[k]);
      if (ts > best) best = ts;
    }
  } catch {}
  return best;
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

export function getGraphRecordKey(fileName, obj) {
  if (obj && typeof obj === 'object') {
    if (typeof obj.id === 'string' && obj.id.trim()) return obj.id.trim();
    if (fileName === 'coverage.jsonl') {
      const chatId = typeof obj.chatId === 'string' ? obj.chatId.trim() : '';
      const fp = typeof obj.fp === 'string' ? obj.fp.trim() : '';
      if (chatId && fp) return `${chatId}::${fp}`;
      if (chatId) return chatId;
    } else if (fileName === 'sessions.jsonl') {
      if (typeof obj.chatId === 'string' && obj.chatId.trim()) return obj.chatId.trim();
    } else if (typeof obj.chatId === 'string' && obj.chatId.trim()) {
      return obj.chatId.trim();
    }
  }
  return `hash:${sha256(canonicalStringify(obj))}`;
}

function getGraphRecordTimestamp(obj, fallbackMtimeMs) {
  let best = 0;
  if (obj && typeof obj === 'object') {
    for (const k of ['updatedAt', 'modifiedAt', 'foldedAt', 'createdAt', 'timestamp']) {
      const ts = parseTimestamp(obj[k]);
      if (ts > best) best = ts;
    }
  }
  return best || fallbackMtimeMs || 0;
}

function readJsonlRecords(filePath, fileName) {
  const records = new Map();
  const unparseable = [];
  if (!fs.existsSync(filePath)) return { exists: false, mtimeMs: 0, records, unparseable };

  const mtimeMs = safeStatMtime(filePath);
  const text = readFileTextSafe(filePath);
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      const key = getGraphRecordKey(fileName, obj);
      const hash = sha256(canonicalStringify(obj));
      const ts = getGraphRecordTimestamp(obj, mtimeMs);
      const existing = records.get(key);
      // Last occurrence in JSONL wins (LearnHarness appends updates to JSONL)
      if (!existing || ts >= existing.ts) {
        records.set(key, { key, obj, raw: trimmed, hash, ts });
      }
    } catch {
      unparseable.push(trimmed);
    }
  }
  return { exists: true, mtimeMs, records, unparseable };
}

function serializeJsonlRecords(recordsMap, unparseable = []) {
  const lines = [];
  for (const rec of recordsMap.values()) {
    lines.push(rec.raw);
  }
  for (const line of unparseable) {
    lines.push(line);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function createEmptyTombstones() {
  const graph = {};
  for (const f of GRAPH_JSONL_FILES) graph[f] = {};
  return { version: 1, updatedAt: null, chats: {}, graph };
}

function normalizeTombstones(raw) {
  const out = createEmptyTombstones();
  if (!raw || typeof raw !== 'object') return out;
  out.updatedAt = raw.updatedAt || null;
  if (raw.chats && typeof raw.chats === 'object') {
    for (const [k, v] of Object.entries(raw.chats)) {
      if (v && typeof v.deletedAt === 'number' && Number.isFinite(v.deletedAt)) {
        out.chats[k] = { deletedAt: v.deletedAt, host: v.host || '', platform: v.platform || '' };
      }
    }
  }
  if (raw.graph && typeof raw.graph === 'object') {
    for (const f of GRAPH_JSONL_FILES) {
      const src = raw.graph[f];
      if (src && typeof src === 'object') {
        for (const [k, v] of Object.entries(src)) {
          if (v && typeof v.deletedAt === 'number' && Number.isFinite(v.deletedAt)) {
            out.graph[f][k] = { deletedAt: v.deletedAt, host: v.host || '', platform: v.platform || '' };
          }
        }
      }
    }
  }
  return out;
}

function mergeTombstoneMaps(a, b, now = Date.now()) {
  const merged = createEmptyTombstones();
  const mergeDict = (dst, srcA, srcB) => {
    const keys = new Set([...Object.keys(srcA || {}), ...Object.keys(srcB || {})]);
    for (const k of keys) {
      const va = srcA?.[k];
      const vb = srcB?.[k];
      const chosen = !va ? vb : !vb ? va : (vb.deletedAt >= va.deletedAt ? vb : va);
      if (chosen && now - chosen.deletedAt <= TOMBSTONE_TTL_MS) {
        dst[k] = { deletedAt: chosen.deletedAt, host: chosen.host || '', platform: chosen.platform || '' };
      }
    }
  };
  mergeDict(merged.chats, a?.chats, b?.chats);
  for (const f of GRAPH_JSONL_FILES) {
    mergeDict(merged.graph[f], a?.graph?.[f], b?.graph?.[f]);
  }
  merged.updatedAt = new Date(now).toISOString();
  return merged;
}

function tombstonesEqual(a, b) {
  return canonicalStringify({ chats: a?.chats || {}, graph: a?.graph || {} }) ===
    canonicalStringify({ chats: b?.chats || {}, graph: b?.graph || {} });
}

function createEmptyLocalState() {
  const graph = {};
  for (const f of GRAPH_JSONL_FILES) graph[f] = null; // null = no baseline yet
  return {
    version: 1,
    initializedAt: null,
    lastSyncAt: null,
    chats: null, // null = no baseline yet
    graph,
    tombstones: createEmptyTombstones(),
  };
}

function getLocalStatePath(userDataRoot) {
  return path.join(userDataRoot, 'icloud-sync-state.json');
}

function readLocalState(userDataRoot) {
  const p = getLocalStatePath(userDataRoot);
  if (!fs.existsSync(p)) return createEmptyLocalState();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    const state = createEmptyLocalState();
    state.initializedAt = parsed.initializedAt || null;
    state.lastSyncAt = parsed.lastSyncAt || null;
    state.chats = parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : null;
    for (const f of GRAPH_JSONL_FILES) {
      state.graph[f] = parsed.graph?.[f] && typeof parsed.graph[f] === 'object' ? parsed.graph[f] : null;
    }
    state.tombstones = normalizeTombstones(parsed.tombstones);
    return state;
  } catch {
    return createEmptyLocalState();
  }
}

function saveLocalState(userDataRoot, state) {
  const p = getLocalStatePath(userDataRoot);
  const nowIso = new Date().toISOString();
  if (!state.initializedAt) state.initializedAt = nowIso;
  state.lastSyncAt = nowIso;
  writeFileAtomic(p, JSON.stringify(state, null, 2) + '\n');
}

function readCloudTombstones(cloudDir) {
  const p = path.join(cloudDir, 'sync-tombstones.json');
  if (!fs.existsSync(p)) return createEmptyTombstones();
  try {
    return normalizeTombstones(JSON.parse(readFileTextSafe(p)));
  } catch (err) {
    if (isRetryableICloudError(err)) throw err;
    return createEmptyTombstones();
  }
}

function writeCloudTombstones(cloudDir, tombstones) {
  const p = path.join(cloudDir, 'sync-tombstones.json');
  writeFileAtomic(p, JSON.stringify(tombstones, null, 2) + '\n');
}

function makeTombstoneEntry(now = Date.now()) {
  return { deletedAt: now, host: os.hostname(), platform: process.platform };
}

function isDefeatedByTombstone(itemTs, itemHash, baselineEntry, tombstone) {
  if (!tombstone) return false;
  if (baselineEntry && baselineEntry.hash && baselineEntry.hash === itemHash) return true;
  if (itemTs <= tombstone.deletedAt + CLOCK_SKEW_MS) return true;
  return false;
}

// Per-file bidirectional sync for plugins/non-tombstoned dirs
function syncDirByFile(localDir, cloudDir, localRoot, backupRoot, relPrefix) {
  let pulled = 0, pushed = 0;
  const localFiles = new Map(listFilesRecursive(localDir).map(f => [f.rel, f.full]));
  const cloudFiles = new Map(listFilesRecursive(cloudDir).map(f => [f.rel, f.full]));
  const allRels = new Set([...localFiles.keys(), ...cloudFiles.keys()]);

  for (const rel of allRels) {
    const lPath = path.join(localDir, rel);
    const cPath = path.join(cloudDir, rel);
    const lMtime = safeStatMtime(lPath);
    const cMtime = safeStatMtime(cPath);

    if (cMtime > 0 && lMtime === 0) {
      copyFileAtomic(cPath, lPath);
      pulled++;
    } else if (lMtime > 0 && cMtime === 0) {
      copyFileAtomic(lPath, cPath);
      pushed++;
    } else if (cMtime > lMtime + 1500 && filesDiffer(lPath, cPath)) {
      backupLocalFile(localRoot, backupRoot, path.join(relPrefix, rel));
      copyFileAtomic(cPath, lPath);
      pulled++;
    } else if (lMtime > cMtime + 1500 && filesDiffer(lPath, cPath)) {
      copyFileAtomic(lPath, cPath);
      pushed++;
    }
  }
  return { pulled, pushed };
}

// Deletion-aware chat sync (mode: 'bidirectional' | 'push' | 'pull')
function syncChatsWithTombstones({ localDataDir, cloudDir, backupRoot, localState, tombstones, mode, now }) {
  const localDir = path.join(localDataDir, 'chats');
  const cloudChatsDir = path.join(cloudDir, 'chats');
  fs.mkdirSync(localDir, { recursive: true });
  fs.mkdirSync(cloudChatsDir, { recursive: true });

  const localFiles = new Map(listFilesRecursive(localDir).map(f => [f.rel, f.full]));
  const cloudFiles = new Map(listFilesRecursive(cloudChatsDir).map(f => [f.rel, f.full]));
  const baseline = localState.chats; // null on first run before baseline exists

  let pulled = 0, pushed = 0, deletedLocal = 0, deletedCloud = 0;

  // 1. Detect local deletions (only when baseline exists and we are pushing or doing bidirectional sync)
  if (baseline && (mode === 'bidirectional' || mode === 'push')) {
    for (const rel of Object.keys(baseline)) {
      if (!localFiles.has(rel)) {
        const prev = tombstones.chats[rel];
        if (!prev || prev.deletedAt < now) {
          tombstones.chats[rel] = makeTombstoneEntry(now);
        }
      }
    }
  }

  const allRels = new Set([
    ...localFiles.keys(),
    ...cloudFiles.keys(),
    ...Object.keys(tombstones.chats),
  ]);

  const nextBaseline = {};

  for (const rel of allRels) {
    const lPath = path.join(localDir, rel);
    const cPath = path.join(cloudChatsDir, rel);
    const hasLocal = localFiles.has(rel);
    const hasCloud = cloudFiles.has(rel);
    const tomb = tombstones.chats[rel] || null;
    const baseEntry = baseline?.[rel] || null;

    const lMtime = hasLocal ? safeStatMtime(lPath) : 0;
    const cMtime = hasCloud ? safeStatMtime(cPath) : 0;
    const lHash = hasLocal ? fileHash(lPath) : null;
    const cHash = hasCloud ? fileHash(cPath) : null;
    const lTs = hasLocal ? getChatTimestamp(lPath, lMtime) : 0;
    const cTs = hasCloud ? getChatTimestamp(cPath, cMtime) : 0;

    if (tomb) {
      const localDefeated = !hasLocal || isDefeatedByTombstone(lTs, lHash, baseEntry, tomb);
      const cloudDefeated = !hasCloud || isDefeatedByTombstone(cTs, cHash, null, tomb);

      if (localDefeated && cloudDefeated) {
        if (hasCloud && (mode === 'bidirectional' || mode === 'push')) {
          if (removeFileSafe(cPath)) deletedCloud++;
        }
        if (hasLocal && (mode === 'bidirectional' || mode === 'pull')) {
          backupLocalFile(localDataDir, backupRoot, path.join('chats', rel));
          if (removeFileSafe(lPath)) deletedLocal++;
        } else if (hasLocal && mode === 'push') {
          // Do NOT resurrect into cloud; preserve baseline entry so next pull/startup removes it reliably
          if (baseEntry) nextBaseline[rel] = baseEntry;
        }
        continue;
      }

      // Genuinely newer post-deletion file supersedes obsolete tombstone
      delete tombstones.chats[rel];
    }

    // No active tombstone: resolve normally
    if (hasLocal && !hasCloud) {
      if (mode === 'bidirectional' || mode === 'push') {
        copyFileAtomic(lPath, cPath);
        pushed++;
      }
      nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
    } else if (!hasLocal && hasCloud) {
      if (mode === 'bidirectional' || mode === 'pull') {
        copyFileAtomic(cPath, lPath);
        pulled++;
        nextBaseline[rel] = { mtimeMs: safeStatMtime(lPath), hash: cHash };
      }
    } else if (hasLocal && hasCloud) {
      if (lHash === cHash) {
        nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
      } else {
        const localChanged = !baseEntry || baseEntry.hash !== lHash;
        const cloudChanged = !baseEntry || baseEntry.hash !== cHash;

        if (mode === 'push') {
          if (localChanged || lTs >= cTs) {
            copyFileAtomic(lPath, cPath);
            pushed++;
            nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
          } else {
            nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
          }
        } else if (mode === 'pull') {
          if (cloudChanged || cTs >= lTs) {
            backupLocalFile(localDataDir, backupRoot, path.join('chats', rel));
            copyFileAtomic(cPath, lPath);
            pulled++;
            nextBaseline[rel] = { mtimeMs: safeStatMtime(lPath), hash: cHash };
          } else {
            nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
          }
        } else {
          // bidirectional
          if (cloudChanged && !localChanged) {
            backupLocalFile(localDataDir, backupRoot, path.join('chats', rel));
            copyFileAtomic(cPath, lPath);
            pulled++;
            nextBaseline[rel] = { mtimeMs: safeStatMtime(lPath), hash: cHash };
          } else if (localChanged && !cloudChanged) {
            copyFileAtomic(lPath, cPath);
            pushed++;
            nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
          } else if (cTs > lTs + 1500) {
            backupLocalFile(localDataDir, backupRoot, path.join('chats', rel));
            copyFileAtomic(cPath, lPath);
            pulled++;
            nextBaseline[rel] = { mtimeMs: safeStatMtime(lPath), hash: cHash };
          } else if (lTs > cTs + 1500) {
            copyFileAtomic(lPath, cPath);
            pushed++;
            nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
          } else {
            nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
          }
        }
      }
    }
  }

  localState.chats = nextBaseline;
  return { pulled, pushed, deletedLocal, deletedCloud };
}

// Deletion-aware record-level merge for graph JSONL files + per-file sync for other graph files
function syncGraphWithTombstones({ localDataDir, cloudDir, backupRoot, localState, tombstones, mode, now }) {
  const localGraphDir = path.join(localDataDir, 'graph');
  const cloudGraphDir = path.join(cloudDir, 'graph');
  fs.mkdirSync(localGraphDir, { recursive: true });
  fs.mkdirSync(cloudGraphDir, { recursive: true });

  let pulled = 0, pushed = 0, deletedLocalRecords = 0, deletedCloudRecords = 0;

  // 1. Record-level sync for nodes.jsonl, chains.jsonl, coverage.jsonl, sessions.jsonl
  for (const fileName of GRAPH_JSONL_FILES) {
    const lPath = path.join(localGraphDir, fileName);
    const cPath = path.join(cloudGraphDir, fileName);
    const localData = readJsonlRecords(lPath, fileName);
    const cloudData = readJsonlRecords(cPath, fileName);
    const baseline = localState.graph[fileName]; // null if no baseline yet
    const fileTombs = tombstones.graph[fileName];

    // Detect local record deletions (only if baseline exists and we are pushing or bidirectional)
    if (baseline && (mode === 'bidirectional' || mode === 'push')) {
      for (const key of Object.keys(baseline)) {
        if (!localData.records.has(key)) {
          const prev = fileTombs[key];
          if (!prev || prev.deletedAt < now) {
            fileTombs[key] = makeTombstoneEntry(now);
          }
        }
      }
    }

    const allKeys = new Set([
      ...localData.records.keys(),
      ...cloudData.records.keys(),
      ...Object.keys(fileTombs),
    ]);

    const mergedRecords = new Map();
    const nextBaseline = {};

    for (const key of allKeys) {
      const lRec = localData.records.get(key) || null;
      const cRec = cloudData.records.get(key) || null;
      const baseEntry = baseline?.[key] || null;
      const tomb = fileTombs[key] || null;

      if (tomb) {
        const localDefeated = !lRec || isDefeatedByTombstone(lRec.ts, lRec.hash, baseEntry, tomb);
        const cloudDefeated = !cRec || isDefeatedByTombstone(cRec.ts, cRec.hash, null, tomb);

        if (localDefeated && cloudDefeated) {
          if (lRec && (mode === 'bidirectional' || mode === 'pull')) deletedLocalRecords++;
          if (cRec && (mode === 'bidirectional' || mode === 'push')) deletedCloudRecords++;
          continue;
        }

        // Genuinely newer record after deletion supersedes tombstone
        delete fileTombs[key];
      }

      let chosen = null;
      if (lRec && !cRec) {
        chosen = lRec;
      } else if (!lRec && cRec) {
        chosen = cRec;
      } else if (lRec && cRec) {
        if (lRec.hash === cRec.hash) {
          chosen = lRec;
        } else {
          const localChanged = !baseEntry || baseEntry.hash !== lRec.hash;
          const cloudChanged = !baseEntry || baseEntry.hash !== cRec.hash;
          if (cloudChanged && !localChanged) chosen = cRec;
          else if (localChanged && !cloudChanged) chosen = lRec;
          else if (cRec.ts > lRec.ts) chosen = cRec;
          else if (lRec.ts > cRec.ts) chosen = lRec;
          else chosen = cloudData.mtimeMs > localData.mtimeMs ? cRec : lRec;
        }
      }

      if (chosen) {
        mergedRecords.set(key, chosen);
        nextBaseline[key] = { hash: chosen.hash, ts: chosen.ts };
      }
    }

    const unparseable = [...new Set([...localData.unparseable, ...cloudData.unparseable])];
    const mergedText = serializeJsonlRecords(mergedRecords, unparseable);
    const localText = localData.exists ? readFileTextSafe(lPath) : '';
    const cloudText = cloudData.exists ? readFileTextSafe(cPath) : '';

    const shouldWriteLocal = (mode === 'bidirectional' || mode === 'pull') &&
      (localData.exists || mergedRecords.size > 0) &&
      mergedText !== localText;
    const shouldWriteCloud = (mode === 'bidirectional' || mode === 'push') &&
      (cloudData.exists || mergedRecords.size > 0) &&
      mergedText !== cloudText;

    if (shouldWriteLocal) {
      if (localData.exists) {
        backupLocalFile(localDataDir, backupRoot, path.join('graph', fileName));
      }
      writeFileAtomic(lPath, mergedText);
      pulled++;
    }
    if (shouldWriteCloud) {
      writeFileAtomic(cPath, mergedText);
      pushed++;
    }

    if (mode === 'push') {
      // On push-only, baseline tracks what is currently local (keeping baseline for tombstoned records until pull removes them)
      const pushBaseline = {};
      for (const [k, rec] of localData.records.entries()) {
        if (!fileTombs[k] || !isDefeatedByTombstone(rec.ts, rec.hash, baseline?.[k], fileTombs[k])) {
          pushBaseline[k] = { hash: rec.hash, ts: rec.ts };
        } else if (baseline?.[k]) {
          pushBaseline[k] = baseline[k];
        }
      }
      localState.graph[fileName] = pushBaseline;
    } else {
      localState.graph[fileName] = nextBaseline;
    }
  }

  // 2. Other graph files (format.json, positions.json, render-settings.json, source-organization.json, sources.json, etc.)
  const localOther = new Map(listFilesRecursive(localGraphDir).filter(f => !GRAPH_JSONL_SET.has(f.rel)).map(f => [f.rel, f.full]));
  const cloudOther = new Map(listFilesRecursive(cloudGraphDir).filter(f => !GRAPH_JSONL_SET.has(f.rel)).map(f => [f.rel, f.full]));
  const allOtherRels = new Set([...localOther.keys(), ...cloudOther.keys()]);

  for (const rel of allOtherRels) {
    const lPath = path.join(localGraphDir, rel);
    const cPath = path.join(cloudGraphDir, rel);
    const lMtime = localOther.has(rel) ? safeStatMtime(lPath) : 0;
    const cMtime = cloudOther.has(rel) ? safeStatMtime(cPath) : 0;

    if (mode === 'push') {
      if (lMtime > 0 && (cMtime === 0 || (lMtime > cMtime + 500 && filesDiffer(lPath, cPath)))) {
        copyFileAtomic(lPath, cPath);
        pushed++;
      }
    } else if (mode === 'pull') {
      if (cMtime > 0 && (lMtime === 0 || filesDiffer(lPath, cPath))) {
        if (lMtime > 0) backupLocalFile(localDataDir, backupRoot, path.join('graph', rel));
        copyFileAtomic(cPath, lPath);
        pulled++;
      }
    } else {
      if (cMtime > 0 && lMtime === 0) {
        copyFileAtomic(cPath, lPath);
        pulled++;
      } else if (lMtime > 0 && cMtime === 0) {
        copyFileAtomic(lPath, cPath);
        pushed++;
      } else if (cMtime > lMtime + 1500 && filesDiffer(lPath, cPath)) {
        backupLocalFile(localDataDir, backupRoot, path.join('graph', rel));
        copyFileAtomic(cPath, lPath);
        pulled++;
      } else if (lMtime > cMtime + 1500 && filesDiffer(lPath, cPath)) {
        copyFileAtomic(lPath, cPath);
        pushed++;
      }
    }
  }

  return { pulled, pushed, deletedLocalRecords, deletedCloudRecords };
}

function writeSyncMeta(cloudDir) {
  try {
    writeFileAtomic(
      path.join(cloudDir, 'sync-meta.json'),
      JSON.stringify({ lastPushAt: new Date().toISOString(), host: os.hostname(), platform: process.platform }, null, 2) + '\n'
    );
  } catch {}
}

export function runSync({ userDataRoot, localDataDir, cloudDir, mode = 'bidirectional' }) {
  const now = Date.now();
  fs.mkdirSync(localDataDir, { recursive: true });
  fs.mkdirSync(cloudDir, { recursive: true });
  hydrateMacICloudDir(cloudDir);

  const backupRoot = path.join(userDataRoot, 'icloud-pull-backup');
  const localState = readLocalState(userDataRoot);
  const cloudTombs = readCloudTombstones(cloudDir);
  const tombstones = mergeTombstoneMaps(localState.tombstones, cloudTombs, now);

  const chatsRes = syncChatsWithTombstones({
    localDataDir,
    cloudDir,
    backupRoot,
    localState,
    tombstones,
    mode,
    now,
  });

  const graphRes = syncGraphWithTombstones({
    localDataDir,
    cloudDir,
    backupRoot,
    localState,
    tombstones,
    mode,
    now,
  });

  let pluginsPulled = 0, pluginsPushed = 0;
  let settingsPulled = 0, settingsPushed = 0;

  if (mode === 'bidirectional') {
    const ankiRes = syncDirByFile(
      path.join(localDataDir, 'plugins', 'anki-sync', 'dist'),
      path.join(cloudDir, 'plugins', 'anki-sync', 'dist'),
      localDataDir, backupRoot, path.join('plugins', 'anki-sync', 'dist')
    );
    const icloudPluginRes = syncDirByFile(
      path.join(localDataDir, 'plugins', 'icloud-sync', 'dist'),
      path.join(cloudDir, 'plugins', 'icloud-sync', 'dist'),
      localDataDir, backupRoot, path.join('plugins', 'icloud-sync', 'dist')
    );
    pluginsPulled = ankiRes.pulled + icloudPluginRes.pulled;
    pluginsPushed = ankiRes.pushed + icloudPluginRes.pushed;

    const lSet = path.join(localDataDir, 'settings.json');
    const cSet = path.join(cloudDir, 'settings.json');
    const lSetM = safeStatMtime(lSet), cSetM = safeStatMtime(cSet);
    if (cSetM > lSetM + 1500 && filesDiffer(lSet, cSet)) {
      backupLocalFile(localDataDir, backupRoot, 'settings.json');
      copyFileAtomic(cSet, lSet);
      settingsPulled = 1;
    } else if (lSetM > cSetM + 1500 && filesDiffer(lSet, cSet)) {
      copyFileAtomic(lSet, cSet);
      settingsPushed = 1;
    }
  } else if (mode === 'push') {
    const lSet = path.join(localDataDir, 'settings.json');
    const cSet = path.join(cloudDir, 'settings.json');
    if (fs.existsSync(lSet) && safeStatMtime(lSet) > safeStatMtime(cSet) + 500 && filesDiffer(lSet, cSet)) {
      copyFileAtomic(lSet, cSet);
      settingsPushed = 1;
    }
    for (const pluginId of ['anki-sync', 'icloud-sync']) {
      const localDist = path.join(localDataDir, 'plugins', pluginId, 'dist');
      const cloudDist = path.join(cloudDir, 'plugins', pluginId, 'dist');
      for (const { rel, full } of listFilesRecursive(localDist)) {
        const dst = path.join(cloudDist, rel);
        if (safeStatMtime(full) > safeStatMtime(dst) + 500 && filesDiffer(full, dst)) {
          copyFileAtomic(full, dst);
          pluginsPushed++;
        }
      }
    }
  } else if (mode === 'pull') {
    const lSet = path.join(localDataDir, 'settings.json');
    const cSet = path.join(cloudDir, 'settings.json');
    if (fs.existsSync(cSet) && filesDiffer(cSet, lSet)) {
      if (fs.existsSync(lSet)) backupLocalFile(localDataDir, backupRoot, 'settings.json');
      copyFileAtomic(cSet, lSet);
      settingsPulled = 1;
    }
    const cloudAnki = path.join(cloudDir, 'plugins', 'anki-sync', 'dist');
    const localAnki = path.join(localDataDir, 'plugins', 'anki-sync', 'dist');
    for (const { rel, full } of listFilesRecursive(cloudAnki)) {
      const dst = path.join(localAnki, rel);
      if (filesDiffer(full, dst)) {
        if (fs.existsSync(dst)) backupLocalFile(localDataDir, backupRoot, path.join('plugins', 'anki-sync', 'dist', rel));
        copyFileAtomic(full, dst);
        pluginsPulled++;
      }
    }
  }

  localState.tombstones = tombstones;
  const tombstonesChanged = !tombstonesEqual(cloudTombs, tombstones);
  if (tombstonesChanged && (mode === 'bidirectional' || mode === 'push')) {
    writeCloudTombstones(cloudDir, tombstones);
  }
  saveLocalState(userDataRoot, localState);

  const totalPulled = chatsRes.pulled + graphRes.pulled + pluginsPulled + settingsPulled;
  const totalPushed = chatsRes.pushed + graphRes.pushed + pluginsPushed + settingsPushed;
  const deletedLocal = chatsRes.deletedLocal + graphRes.deletedLocalRecords;
  const deletedCloud = chatsRes.deletedCloud + graphRes.deletedCloudRecords;

  if (totalPushed > 0 || deletedCloud > 0 || (tombstonesChanged && mode !== 'pull')) {
    writeSyncMeta(cloudDir);
  }

  return {
    pulled: totalPulled,
    pushed: totalPushed,
    deletedLocal,
    deletedCloud,
    chats: chatsRes,
    graph: graphRes,
  };
}

export async function setupICloudSync(options = {}) {
  const userDataRoot = options.userDataRoot || getUserDataRoot();
  const localDataDir = options.localDataDir || path.join(userDataRoot, 'data');
  const cloudDir = options.cloudDir || findICloudSyncDir();

  if (!cloudDir) {
    log('iCloud Drive folder not found; skipping sync.');
    return { active: false };
  }

  let startupRes = { pulled: 0, pushed: 0, deletedLocal: 0, deletedCloud: 0 };
  try {
    startupRes = runSync({ userDataRoot, localDataDir, cloudDir, mode: 'bidirectional' });
    log(
      `startup sync complete (${cloudDir}): pulled=${startupRes.pulled}, pushed=${startupRes.pushed}, ` +
      `deletedLocal=${startupRes.deletedLocal}, deletedCloud=${startupRes.deletedCloud}`
    );
  } catch (err) {
    log('startup sync warning:', err?.message || err);
  }

  if (options.watch === false) {
    return { active: true, cloudDir, ...startupRes };
  }

  // Background debounced push (local -> iCloud, including deletion propagation) while LearnHarness runs
  let timer = null;
  const runBackgroundPush = () => {
    try {
      const res = runSync({ userDataRoot, localDataDir, cloudDir, mode: 'push' });
      if (res.pushed > 0 || res.deletedCloud > 0) {
        log(`pushed ${res.pushed} file(s), propagated ${res.deletedCloud} deletion(s) to iCloud`);
      }
    } catch (e) {
      log('push error:', e?.message || e);
    }
  };

  const schedulePush = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      runBackgroundPush();
    }, 4000);
    if (timer.unref) timer.unref();
  };

  const watchers = [];
  for (const sub of ['chats', 'graph']) {
    const dir = path.join(localDataDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    try {
      const w = fs.watch(dir, { persistent: false }, schedulePush);
      w.on('error', () => {});
      watchers.push(w);
    } catch {}
  }

  const flushOnExit = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    for (const w of watchers) { try { w.close(); } catch {} }
    runBackgroundPush();
  };

  process.once('beforeExit', flushOnExit);
  process.once('SIGINT', () => { flushOnExit(); process.exit(0); });
  process.once('SIGTERM', () => { flushOnExit(); process.exit(0); });

  return { active: true, cloudDir, ...startupRes, flush: flushOnExit };
}
