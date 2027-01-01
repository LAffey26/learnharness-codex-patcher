"use strict";

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const GRAPH_JSONL_FILES = ["nodes.jsonl", "chains.jsonl", "coverage.jsonl", "sessions.jsonl"];
const GRAPH_JSONL_SET = new Set(GRAPH_JSONL_FILES);
const CLOCK_SKEW_MS = 5000;
const TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days
const RETRYABLE_CODES = new Set(["ETIMEDOUT", "EAGAIN", "EBUSY", "EINTR", "ECANCELED", "EIO"]);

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
  const msg = String(err.message || "");
  return /ETIMEDOUT|timed out|resource busy/i.test(msg);
}

function formatICloudError(err, operation = "синхронизации", targetPath = "") {
  const code = err?.code || "";
  const name = targetPath ? ` (${path.basename(targetPath)})` : "";
  if (code === "ETIMEDOUT" || /ETIMEDOUT|timed out/i.test(String(err?.message || ""))) {
    const wrapped = new Error(
      `iCloud Drive временно не отвечает (ETIMEDOUT) при ${operation}${name}. ` +
      `Файл ещё загружается из облака — подождите несколько секунд и повторите попытку.`
    );
    wrapped.code = "ETIMEDOUT";
    wrapped.cause = err;
    return wrapped;
  }
  if (code === "EACCES" || code === "EPERM") {
    const wrapped = new Error(
      `Нет прав доступа (${code}) при ${operation}${name}. Проверьте доступ LearnHarness к папке iCloud Drive.`
    );
    wrapped.code = code;
    wrapped.cause = err;
    return wrapped;
  }
  if (code === "ENOSPC") {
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
  if (process.platform !== "darwin" || !filePath) return;
  try {
    execFileSync("brctl", ["download", filePath], { stdio: "ignore", timeout: 15000 });
  } catch {}
}

function withICloudRetry(fn, { filePath = "", operation = "работе с файлом", retries = 4, baseDelayMs = 500 } = {}) {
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
  if (process.platform !== "darwin" || !dir || !fs.existsSync(dir)) return;
  requestMacDownload(dir);
  const walk = d => {
    try {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".icloud")) {
          try { execFileSync("brctl", ["download", full], { stdio: "ignore", timeout: 10000 }); } catch {}
        }
      }
    } catch {}
  };
  walk(dir);
}

function findICloudSyncDir() {
  if (process.env.LEARNHARNESS_ICLOUD_SYNC_DIR) {
    return path.resolve(process.env.LEARNHARNESS_ICLOUD_SYNC_DIR);
  }
  const candidates = process.platform === "darwin"
    ? [path.join(os.homedir(), "Library", "Mobile Documents", "com~apple~CloudDocs")]
    : process.platform === "win32"
      ? [
          "C:\\icloud drive\\iCloudDrive",
          path.join(os.homedir(), "iCloudDrive"),
          path.join(os.homedir(), "iCloud Drive"),
        ]
      : [];
  for (const root of candidates) {
    if (fs.existsSync(root)) return path.join(root, "LearnHarness", "Sync");
  }
  return null;
}

function normalizeRel(rel) {
  return rel.split(path.sep).join("/");
}

function listFilesRecursive(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = withICloudRetry(
    () => fs.readdirSync(dir, { withFileTypes: true }),
    { filePath: dir, operation: "чтении папки" }
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".tmp") || entry.name.endsWith(".icloud")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) out.push({ full, rel: normalizeRel(path.relative(base, full)) });
  }
  return out;
}

function safeMtime(p) {
  try {
    return withICloudRetry(
      () => fs.statSync(p).mtimeMs,
      { filePath: p, operation: "проверке файла", retries: 3, baseDelayMs: 350 }
    );
  } catch (err) {
    if (err?.code === "ENOENT") return 0;
    if (isRetryableICloudError(err)) throw err;
    return 0;
  }
}

function readFileBufferSafe(filePath) {
  return withICloudRetry(
    () => fs.readFileSync(filePath),
    { filePath, operation: "чтении файла" }
  );
}

function readFileTextSafe(filePath) {
  return withICloudRetry(
    () => fs.readFileSync(filePath, "utf8"),
    { filePath, operation: "чтении файла" }
  );
}

function sha256(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

function fileHash(filePath) {
  try {
    return sha256(readFileBufferSafe(filePath));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function filesDiffer(a, b) {
  if (!fs.existsSync(a) || !fs.existsSync(b)) return true;
  const bufA = readFileBufferSafe(a);
  const bufB = readFileBufferSafe(b);
  if (bufA.length !== bufB.length) return true;
  return !bufA.equals(bufB);
}

function copyAtomic(src, dst) {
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
  }, { filePath: src, operation: "копировании файла" });
}

function writeFileAtomic(dst, content) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  withICloudRetry(() => {
    const tmp = `${dst}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
      fs.writeFileSync(tmp, content, "utf8");
      fs.renameSync(tmp, dst);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw err;
    }
  }, { filePath: dst, operation: "записи файла" });
}

function removeFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return false;
  withICloudRetry(
    () => fs.rmSync(filePath, { force: true }),
    { filePath, operation: "удалении файла" }
  );
  return true;
}

function backupFile(src, bakPath) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(bakPath), { recursive: true });
  fs.copyFileSync(src, bakPath);
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function getChatTimestamp(filePath, fileMtimeMs) {
  let best = fileMtimeMs || 0;
  try {
    const obj = JSON.parse(readFileTextSafe(filePath));
    for (const k of ["updatedAt", "modifiedAt", "createdAt"]) {
      const ts = parseTimestamp(obj?.[k]);
      if (ts > best) best = ts;
    }
  } catch {}
  return best;
}

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
}

function getGraphRecordKey(fileName, obj) {
  if (obj && typeof obj === "object") {
    if (typeof obj.id === "string" && obj.id.trim()) return obj.id.trim();
    if (fileName === "coverage.jsonl") {
      const chatId = typeof obj.chatId === "string" ? obj.chatId.trim() : "";
      const fp = typeof obj.fp === "string" ? obj.fp.trim() : "";
      if (chatId && fp) return `${chatId}::${fp}`;
      if (chatId) return chatId;
    } else if (fileName === "sessions.jsonl") {
      if (typeof obj.chatId === "string" && obj.chatId.trim()) return obj.chatId.trim();
    } else if (typeof obj.chatId === "string" && obj.chatId.trim()) {
      return obj.chatId.trim();
    }
  }
  return `hash:${sha256(canonicalStringify(obj))}`;
}

function getGraphRecordTimestamp(obj, fallbackMtimeMs) {
  let best = 0;
  if (obj && typeof obj === "object") {
    for (const k of ["updatedAt", "modifiedAt", "foldedAt", "createdAt", "timestamp"]) {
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

  const mtimeMs = safeMtime(filePath);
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
  for (const rec of recordsMap.values()) lines.push(rec.raw);
  for (const line of unparseable) lines.push(line);
  return lines.length ? `${lines.join("\n")}\n` : "";
}

function createEmptyTombstones() {
  const graph = {};
  for (const f of GRAPH_JSONL_FILES) graph[f] = {};
  return { version: 1, updatedAt: null, chats: {}, graph };
}

function normalizeTombstones(raw) {
  const out = createEmptyTombstones();
  if (!raw || typeof raw !== "object") return out;
  out.updatedAt = raw.updatedAt || null;
  if (raw.chats && typeof raw.chats === "object") {
    for (const [k, v] of Object.entries(raw.chats)) {
      if (v && typeof v.deletedAt === "number" && Number.isFinite(v.deletedAt)) {
        out.chats[k] = { deletedAt: v.deletedAt, host: v.host || "", platform: v.platform || "" };
      }
    }
  }
  if (raw.graph && typeof raw.graph === "object") {
    for (const f of GRAPH_JSONL_FILES) {
      const src = raw.graph[f];
      if (src && typeof src === "object") {
        for (const [k, v] of Object.entries(src)) {
          if (v && typeof v.deletedAt === "number" && Number.isFinite(v.deletedAt)) {
            out.graph[f][k] = { deletedAt: v.deletedAt, host: v.host || "", platform: v.platform || "" };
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
        dst[k] = { deletedAt: chosen.deletedAt, host: chosen.host || "", platform: chosen.platform || "" };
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
  for (const f of GRAPH_JSONL_FILES) graph[f] = null;
  return {
    version: 1,
    initializedAt: null,
    lastSyncAt: null,
    chats: null,
    graph,
    tombstones: createEmptyTombstones(),
  };
}

function readLocalState(userDataRoot) {
  const p = path.join(userDataRoot, "icloud-sync-state.json");
  if (!fs.existsSync(p)) return createEmptyLocalState();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    const state = createEmptyLocalState();
    state.initializedAt = parsed.initializedAt || null;
    state.lastSyncAt = parsed.lastSyncAt || null;
    state.chats = parsed.chats && typeof parsed.chats === "object" ? parsed.chats : null;
    for (const f of GRAPH_JSONL_FILES) {
      state.graph[f] = parsed.graph?.[f] && typeof parsed.graph[f] === "object" ? parsed.graph[f] : null;
    }
    state.tombstones = normalizeTombstones(parsed.tombstones);
    return state;
  } catch {
    return createEmptyLocalState();
  }
}

function saveLocalState(userDataRoot, state) {
  const p = path.join(userDataRoot, "icloud-sync-state.json");
  const nowIso = new Date().toISOString();
  if (!state.initializedAt) state.initializedAt = nowIso;
  state.lastSyncAt = nowIso;
  writeFileAtomic(p, JSON.stringify(state, null, 2) + "\n");
}

function readCloudTombstones(cloudDir) {
  const p = path.join(cloudDir, "sync-tombstones.json");
  if (!fs.existsSync(p)) return createEmptyTombstones();
  try {
    return normalizeTombstones(JSON.parse(readFileTextSafe(p)));
  } catch (err) {
    if (isRetryableICloudError(err)) throw err;
    return createEmptyTombstones();
  }
}

function writeCloudTombstones(cloudDir, tombstones) {
  writeFileAtomic(path.join(cloudDir, "sync-tombstones.json"), JSON.stringify(tombstones, null, 2) + "\n");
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

function readMeta(cloudDir) {
  try {
    return JSON.parse(readFileTextSafe(path.join(cloudDir, "sync-meta.json")));
  } catch {
    return null;
  }
}

function countTombstones(tombs) {
  let count = Object.keys(tombs?.chats || {}).length;
  for (const f of GRAPH_JSONL_FILES) {
    count += Object.keys(tombs?.graph?.[f] || {}).length;
  }
  return count;
}

exports.activate = ctx => {
  const localDataDir = ctx.learning.directory;
  const userDataRoot = path.dirname(localDataDir);
  const backupRoot = path.join(userDataRoot, "icloud-pull-backup");

  function getStatus() {
    const cloudDir = findICloudSyncDir();
    const localChats = listFilesRecursive(path.join(localDataDir, "chats")).length;
    const localGraph = listFilesRecursive(path.join(localDataDir, "graph")).length;
    if (!cloudDir) {
      return { found: false, cloudDir: null, localChats, localGraph, cloudChats: 0, cloudGraph: 0, meta: null, tombstones: 0 };
    }
    hydrateMacICloudDir(cloudDir);
    const cloudChats = listFilesRecursive(path.join(cloudDir, "chats")).length;
    const cloudGraph = listFilesRecursive(path.join(cloudDir, "graph")).length;
    let tombsCount = 0;
    try {
      tombsCount = countTombstones(readCloudTombstones(cloudDir));
    } catch {}
    return {
      found: true,
      cloudDir,
      localChats,
      localGraph,
      cloudChats,
      cloudGraph,
      meta: readMeta(cloudDir),
      tombstones: tombsCount,
    };
  }

  function pushToCloud() {
    const cloudDir = findICloudSyncDir();
    if (!cloudDir) throw new Error("Папка iCloud Drive не найдена.");
    fs.mkdirSync(cloudDir, { recursive: true });
    hydrateMacICloudDir(cloudDir);

    const now = Date.now();
    const localState = readLocalState(userDataRoot);
    const cloudTombs = readCloudTombstones(cloudDir);
    const tombstones = mergeTombstoneMaps(localState.tombstones, cloudTombs, now);

    let pushed = 0;
    let deletedCloud = 0;
    let deletedGraphRecords = 0;

    // 1. Chats with deletion propagation & tombstone protection
    {
      const localChatsDir = path.join(localDataDir, "chats");
      const cloudChatsDir = path.join(cloudDir, "chats");
      fs.mkdirSync(localChatsDir, { recursive: true });
      fs.mkdirSync(cloudChatsDir, { recursive: true });

      const localFiles = new Map(listFilesRecursive(localChatsDir).map(f => [f.rel, f.full]));
      const cloudFiles = new Map(listFilesRecursive(cloudChatsDir).map(f => [f.rel, f.full]));
      const baseline = localState.chats;

      if (baseline) {
        for (const rel of Object.keys(baseline)) {
          if (!localFiles.has(rel)) {
            const prev = tombstones.chats[rel];
            if (!prev || prev.deletedAt < now) {
              tombstones.chats[rel] = makeTombstoneEntry(now);
            }
          }
        }
      }

      const allRels = new Set([...localFiles.keys(), ...cloudFiles.keys(), ...Object.keys(tombstones.chats)]);
      const nextBaseline = {};

      for (const rel of allRels) {
        const lPath = path.join(localChatsDir, rel);
        const cPath = path.join(cloudChatsDir, rel);
        const hasLocal = localFiles.has(rel);
        const hasCloud = cloudFiles.has(rel);
        const tomb = tombstones.chats[rel] || null;
        const baseEntry = baseline?.[rel] || null;

        const lMtime = hasLocal ? safeMtime(lPath) : 0;
        const cMtime = hasCloud ? safeMtime(cPath) : 0;
        const lHash = hasLocal ? fileHash(lPath) : null;
        const cHash = hasCloud ? fileHash(cPath) : null;
        const lTs = hasLocal ? getChatTimestamp(lPath, lMtime) : 0;
        const cTs = hasCloud ? getChatTimestamp(cPath, cMtime) : 0;

        if (tomb) {
          const localDefeated = !hasLocal || isDefeatedByTombstone(lTs, lHash, baseEntry, tomb);
          const cloudDefeated = !hasCloud || isDefeatedByTombstone(cTs, cHash, null, tomb);
          if (localDefeated && cloudDefeated) {
            if (hasCloud && removeFileSafe(cPath)) deletedCloud++;
            if (hasLocal && baseEntry) nextBaseline[rel] = baseEntry;
            continue;
          }
          delete tombstones.chats[rel];
        }

        if (hasLocal) {
          if (!hasCloud || (lHash !== cHash && (!baseEntry || baseEntry.hash !== lHash || lTs >= cTs))) {
            copyAtomic(lPath, cPath);
            pushed++;
          }
          nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
        }
      }

      localState.chats = nextBaseline;
    }

    // 2. Graph JSONL files (record-level merge + deletion propagation)
    {
      const localGraphDir = path.join(localDataDir, "graph");
      const cloudGraphDir = path.join(cloudDir, "graph");
      fs.mkdirSync(localGraphDir, { recursive: true });
      fs.mkdirSync(cloudGraphDir, { recursive: true });

      for (const fileName of GRAPH_JSONL_FILES) {
        const lPath = path.join(localGraphDir, fileName);
        const cPath = path.join(cloudGraphDir, fileName);
        const localData = readJsonlRecords(lPath, fileName);
        const cloudData = readJsonlRecords(cPath, fileName);
        const baseline = localState.graph[fileName];
        const fileTombs = tombstones.graph[fileName];

        if (baseline) {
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

        for (const key of allKeys) {
          const lRec = localData.records.get(key) || null;
          const cRec = cloudData.records.get(key) || null;
          const baseEntry = baseline?.[key] || null;
          const tomb = fileTombs[key] || null;

          if (tomb) {
            const localDefeated = !lRec || isDefeatedByTombstone(lRec.ts, lRec.hash, baseEntry, tomb);
            const cloudDefeated = !cRec || isDefeatedByTombstone(cRec.ts, cRec.hash, null, tomb);
            if (localDefeated && cloudDefeated) {
              if (cRec) deletedGraphRecords++;
              continue;
            }
            delete fileTombs[key];
          }

          let chosen = null;
          if (lRec && !cRec) chosen = lRec;
          else if (!lRec && cRec) chosen = cRec;
          else if (lRec && cRec) {
            if (lRec.hash === cRec.hash) chosen = lRec;
            else {
              const localChanged = !baseEntry || baseEntry.hash !== lRec.hash;
              const cloudChanged = !baseEntry || baseEntry.hash !== cRec.hash;
              if (localChanged && !cloudChanged) chosen = lRec;
              else if (cloudChanged && !localChanged) chosen = cRec;
              else chosen = lRec.ts >= cRec.ts ? lRec : cRec;
            }
          }
          if (chosen) mergedRecords.set(key, chosen);
        }

        const unparseable = [...new Set([...localData.unparseable, ...cloudData.unparseable])];
        const mergedText = serializeJsonlRecords(mergedRecords, unparseable);
        const cloudText = cloudData.exists ? readFileTextSafe(cPath) : "";

        if ((cloudData.exists || mergedRecords.size > 0) && mergedText !== cloudText) {
          writeFileAtomic(cPath, mergedText);
          pushed++;
        }

        const pushBaseline = {};
        for (const [k, rec] of localData.records.entries()) {
          if (!fileTombs[k] || !isDefeatedByTombstone(rec.ts, rec.hash, baseline?.[k], fileTombs[k])) {
            pushBaseline[k] = { hash: rec.hash, ts: rec.ts };
          } else if (baseline?.[k]) {
            pushBaseline[k] = baseline[k];
          }
        }
        localState.graph[fileName] = pushBaseline;
      }

      // Other graph files
      for (const { rel, full } of listFilesRecursive(localGraphDir)) {
        if (GRAPH_JSONL_SET.has(rel)) continue;
        const dst = path.join(cloudGraphDir, rel);
        if (filesDiffer(full, dst)) {
          copyAtomic(full, dst);
          pushed++;
        }
      }
    }

    // 3. Plugins dist
    const syncSubdir = relSub => {
      for (const { rel, full } of listFilesRecursive(path.join(localDataDir, relSub))) {
        const dst = path.join(cloudDir, relSub, rel);
        if (filesDiffer(full, dst)) {
          copyAtomic(full, dst);
          pushed++;
        }
      }
    };
    syncSubdir(path.join("plugins", "anki-sync", "dist"));
    syncSubdir(path.join("plugins", "icloud-sync", "dist"));

    // 4. settings.json
    const lSet = path.join(localDataDir, "settings.json");
    const cSet = path.join(cloudDir, "settings.json");
    if (fs.existsSync(lSet) && filesDiffer(lSet, cSet)) {
      copyAtomic(lSet, cSet);
      pushed++;
    }

    localState.tombstones = tombstones;
    if (!tombstonesEqual(cloudTombs, tombstones)) {
      writeCloudTombstones(cloudDir, tombstones);
    }
    saveLocalState(userDataRoot, localState);

    const meta = { lastPushAt: new Date().toISOString(), host: os.hostname(), platform: process.platform };
    writeFileAtomic(path.join(cloudDir, "sync-meta.json"), JSON.stringify(meta, null, 2) + "\n");

    return {
      pushed,
      deleted: deletedCloud,
      deletedRecords: deletedGraphRecords,
      status: getStatus(),
    };
  }

  function pullFromCloud() {
    const cloudDir = findICloudSyncDir();
    if (!cloudDir || !fs.existsSync(cloudDir)) {
      throw new Error("Папка iCloud Drive / LearnHarness/Sync не найдена.");
    }
    hydrateMacICloudDir(cloudDir);

    const now = Date.now();
    const localState = readLocalState(userDataRoot);
    const cloudTombs = readCloudTombstones(cloudDir);
    const tombstones = mergeTombstoneMaps(localState.tombstones, cloudTombs, now);

    let pulled = 0;
    let deletedLocal = 0;
    let deletedGraphRecords = 0;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const snapBackup = path.join(backupRoot, `manual-${stamp}`);

    // 1. Chats: pull new/updated & apply tombstones locally (preserving new unsynced local chats)
    {
      const localChatsDir = path.join(localDataDir, "chats");
      const cloudChatsDir = path.join(cloudDir, "chats");
      fs.mkdirSync(localChatsDir, { recursive: true });
      fs.mkdirSync(cloudChatsDir, { recursive: true });

      const localFiles = new Map(listFilesRecursive(localChatsDir).map(f => [f.rel, f.full]));
      const cloudFiles = new Map(listFilesRecursive(cloudChatsDir).map(f => [f.rel, f.full]));
      const baseline = localState.chats;
      const allRels = new Set([...localFiles.keys(), ...cloudFiles.keys(), ...Object.keys(tombstones.chats)]);
      const nextBaseline = {};

      for (const rel of allRels) {
        const lPath = path.join(localChatsDir, rel);
        const cPath = path.join(cloudChatsDir, rel);
        const hasLocal = localFiles.has(rel);
        const hasCloud = cloudFiles.has(rel);
        const tomb = tombstones.chats[rel] || null;
        const baseEntry = baseline?.[rel] || null;

        const lMtime = hasLocal ? safeMtime(lPath) : 0;
        const cMtime = hasCloud ? safeMtime(cPath) : 0;
        const lHash = hasLocal ? fileHash(lPath) : null;
        const cHash = hasCloud ? fileHash(cPath) : null;
        const lTs = hasLocal ? getChatTimestamp(lPath, lMtime) : 0;
        const cTs = hasCloud ? getChatTimestamp(cPath, cMtime) : 0;

        if (tomb) {
          const localDefeated = !hasLocal || isDefeatedByTombstone(lTs, lHash, baseEntry, tomb);
          const cloudDefeated = !hasCloud || isDefeatedByTombstone(cTs, cHash, null, tomb);
          if (localDefeated && cloudDefeated) {
            if (hasLocal) {
              backupFile(lPath, path.join(snapBackup, "chats", rel));
              if (removeFileSafe(lPath)) deletedLocal++;
            }
            continue;
          }
          delete tombstones.chats[rel];
        }

        if (hasCloud && !hasLocal) {
          copyAtomic(cPath, lPath);
          pulled++;
          nextBaseline[rel] = { mtimeMs: safeMtime(lPath), hash: cHash };
        } else if (hasLocal && !hasCloud) {
          nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
        } else if (hasLocal && hasCloud) {
          if (lHash !== cHash) {
            const cloudChanged = !baseEntry || baseEntry.hash !== cHash;
            const localChanged = !baseEntry || baseEntry.hash !== lHash;
            if ((cloudChanged && !localChanged) || cTs >= lTs) {
              backupFile(lPath, path.join(snapBackup, "chats", rel));
              copyAtomic(cPath, lPath);
              pulled++;
              nextBaseline[rel] = { mtimeMs: safeMtime(lPath), hash: cHash };
            } else {
              nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
            }
          } else {
            nextBaseline[rel] = { mtimeMs: lMtime, hash: lHash };
          }
        }
      }

      localState.chats = nextBaseline;
    }

    // 2. Graph JSONL files (record-level merge + tombstone deletions)
    {
      const localGraphDir = path.join(localDataDir, "graph");
      const cloudGraphDir = path.join(cloudDir, "graph");
      fs.mkdirSync(localGraphDir, { recursive: true });
      fs.mkdirSync(cloudGraphDir, { recursive: true });

      for (const fileName of GRAPH_JSONL_FILES) {
        const lPath = path.join(localGraphDir, fileName);
        const cPath = path.join(cloudGraphDir, fileName);
        const localData = readJsonlRecords(lPath, fileName);
        const cloudData = readJsonlRecords(cPath, fileName);
        const baseline = localState.graph[fileName];
        const fileTombs = tombstones.graph[fileName];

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
              if (lRec) deletedGraphRecords++;
              continue;
            }
            delete fileTombs[key];
          }

          let chosen = null;
          if (lRec && !cRec) chosen = lRec;
          else if (!lRec && cRec) chosen = cRec;
          else if (lRec && cRec) {
            if (lRec.hash === cRec.hash) chosen = lRec;
            else {
              const localChanged = !baseEntry || baseEntry.hash !== lRec.hash;
              const cloudChanged = !baseEntry || baseEntry.hash !== cRec.hash;
              if (cloudChanged && !localChanged) chosen = cRec;
              else if (localChanged && !cloudChanged) chosen = lRec;
              else chosen = cRec.ts >= lRec.ts ? cRec : lRec;
            }
          }

          if (chosen) {
            mergedRecords.set(key, chosen);
            nextBaseline[key] = { hash: chosen.hash, ts: chosen.ts };
          }
        }

        const unparseable = [...new Set([...localData.unparseable, ...cloudData.unparseable])];
        const mergedText = serializeJsonlRecords(mergedRecords, unparseable);
        const localText = localData.exists ? readFileTextSafe(lPath) : "";

        if ((localData.exists || mergedRecords.size > 0) && mergedText !== localText) {
          if (localData.exists) {
            backupFile(lPath, path.join(snapBackup, "graph", fileName));
          }
          writeFileAtomic(lPath, mergedText);
          pulled++;
        }

        localState.graph[fileName] = nextBaseline;
      }

      // Other graph files
      for (const { rel, full } of listFilesRecursive(cloudGraphDir)) {
        if (GRAPH_JSONL_SET.has(rel)) continue;
        const dst = path.join(localGraphDir, rel);
        if (filesDiffer(full, dst)) {
          backupFile(dst, path.join(snapBackup, "graph", rel));
          copyAtomic(full, dst);
          pulled++;
        }
      }
    }

    // 3. Plugins dist (anki-sync)
    for (const { rel, full } of listFilesRecursive(path.join(cloudDir, "plugins", "anki-sync", "dist"))) {
      const dst = path.join(localDataDir, "plugins", "anki-sync", "dist", rel);
      if (filesDiffer(full, dst)) {
        backupFile(dst, path.join(snapBackup, "plugins", "anki-sync", "dist", rel));
        copyAtomic(full, dst);
        pulled++;
      }
    }

    // 4. settings.json
    const cSet = path.join(cloudDir, "settings.json");
    const lSet = path.join(localDataDir, "settings.json");
    if (fs.existsSync(cSet) && filesDiffer(cSet, lSet)) {
      backupFile(lSet, path.join(snapBackup, "settings.json"));
      copyAtomic(cSet, lSet);
      pulled++;
    }

    localState.tombstones = tombstones;
    saveLocalState(userDataRoot, localState);

    const anyChange = pulled > 0 || deletedLocal > 0 || deletedGraphRecords > 0;
    return {
      pulled,
      deleted: deletedLocal,
      deletedRecords: deletedGraphRecords,
      backedUp: anyChange,
      backupDir: anyChange ? snapBackup : null,
      status: getStatus(),
    };
  }

  ctx.handle("status", () => getStatus());
  ctx.handle("push", () => pushToCloud());
  ctx.handle("pull", () => pullFromCloud());
  ctx.handle("refresh", () => pullFromCloud());
};
