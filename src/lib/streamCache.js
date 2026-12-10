import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fetchWithRetry } from '@/lib/remoteZip';

const CACHE_DIR = path.join(os.tmpdir(), 'streamvault-cache');
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

// Default YouTube-style lookahead (~2m for Auto, ~45s for Data Saver), sized to handle high-bitrate 6GB-10GB films smoothly
const DEFAULT_AUTO_AHEAD = 64 * 1024 * 1024;
const DEFAULT_SAVER_AHEAD = 16 * 1024 * 1024;
const IDLE_CACHE_TTL_MS = 20 * 60 * 1000;
const ORPHAN_FILE_TTL_MS = 2 * 60 * 60 * 1000;

// Persist across hot reloads in dev
const globalStore = globalThis.__streamVaultCache || new Map();
globalThis.__streamVaultCache = globalStore;

export function getCacheKey(url) {
  return crypto.createHash('sha256').update(url).digest('hex').slice(0, 24);
}

export function getCacheEntry(url) {
  const key = getCacheKey(url);
  return globalStore.get(key) || null;
}

export function markCacheRead(entry, bytePos) {
  if (!entry) return;
  if (bytePos > entry.lastReadByte) {
    entry.lastReadByte = bytePos;
  }
  entry.lastReadAt = Date.now();
  entry.emitter.emit('read-advance');
}

export function boostCacheTarget(url, targetByte) {
  const entry = getCacheEntry(url);
  if (!entry) return null;
  if (targetByte > entry.seekTargetByte) {
    entry.seekTargetByte = targetByte;
    entry.emitter.emit('read-advance');
  }
  return entry;
}

export function stopCache(url) {
  if (!url) return;
  const key = getCacheKey(url);
  const entry = globalStore.get(key);
  if (!entry) return;
  try {
    entry.controller.abort();
  } catch {
    // ignore
  }
  entry.emitter.emit('read-advance');
  globalStore.delete(key);
  fs.promises.unlink(entry.filePath).catch(() => {});
}

export function setCacheMaxAhead(url, maxAheadBytes) {
  const entry = getCacheEntry(url);
  if (!entry || !maxAheadBytes || maxAheadBytes <= 0) return null;
  entry.maxAheadBytes = maxAheadBytes;
  entry.emitter.emit('read-advance');
  return entry;
}

export function cleanupStaleCache(activeKey = '') {
  const now = Date.now();
  // Evict idle in-memory entries so multi-GB temp files don't pile up
  for (const [k, entry] of globalStore.entries()) {
    if (k === activeKey) continue;
    if (now - entry.lastReadAt > IDLE_CACHE_TTL_MS || entry.failed) {
      stopCache(entry.url);
    }
  }
  // Keep at most 2 active multi-GB cache entries at once
  if (globalStore.size > 2) {
    const sorted = [...globalStore.entries()]
      .filter(([k]) => k !== activeKey)
      .sort((a, b) => a[1].lastReadAt - b[1].lastReadAt);
    while (globalStore.size > 2 && sorted.length > 0) {
      const [, oldest] = sorted.shift();
      stopCache(oldest.url);
    }
  }
  // Sweep orphan .media files on disk from crashed/restarted sessions
  fs.promises
    .readdir(CACHE_DIR)
    .then((files) => {
      for (const file of files) {
        if (!file.endsWith('.media')) continue;
        const k = file.slice(0, -6);
        if (globalStore.has(k)) continue;
        const full = path.join(CACHE_DIR, file);
        fs.promises
          .stat(full)
          .then((st) => {
            if (now - st.mtimeMs > ORPHAN_FILE_TTL_MS) {
              fs.promises.unlink(full).catch(() => {});
            }
          })
          .catch(() => {});
      }
    })
    .catch(() => {});
}

export function startOrGetCache(url, initialMode = 'auto') {
  const key = getCacheKey(url);
  cleanupStaleCache(key);
  const existing = globalStore.get(key);
  if (existing && !existing.failed) {
    return existing;
  }

  const filePath = path.join(CACHE_DIR, `${key}.media`);
  const entry = {
    key,
    url,
    filePath,
    downloadedBytes: 0,
    lastReadByte: 0,
    seekTargetByte: 0,
    maxAheadBytes: initialMode === 'saver' ? DEFAULT_SAVER_AHEAD : DEFAULT_AUTO_AHEAD,
    lastReadAt: Date.now(),
    totalBytes: null,
    contentType: 'video/x-matroska',
    done: false,
    failed: false,
    error: null,
    emitter: new EventEmitter(),
    controller: new AbortController(),
  };
  entry.emitter.setMaxListeners(50);
  globalStore.set(key, entry);

  // Start background progressive download with YouTube-style 24 MB lookahead cap
  (async () => {
    let writeStream = null;
    try {
      const res = await fetchWithRetry(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: entry.controller.signal,
      }, 0);

      if (!res.ok) {
        throw new Error(`Upstream HTTP ${res.status}`);
      }

      let ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct === 'video/mkv') ct = 'video/x-matroska';
      if (ct) entry.contentType = ct;

      const len = res.headers.get('content-length');
      if (len && /^\d+$/.test(len)) {
        entry.totalBytes = Number(len);
      }

      writeStream = fs.createWriteStream(filePath);
      const reader = res.body.getReader();

      while (true) {
        // Pause downloading when ahead window (Auto ~2m / Data Saver ~45s) is full
        while (
          entry.downloadedBytes >=
            Math.max(entry.lastReadByte + (entry.maxAheadBytes || DEFAULT_AUTO_AHEAD), entry.seekTargetByte) &&
          !entry.controller.signal.aborted
        ) {
          await new Promise((resolve) => {
            const onAdvance = () => {
              clearTimeout(t);
              entry.emitter.off('read-advance', onAdvance);
              resolve();
            };
            const t = setTimeout(() => {
              entry.emitter.off('read-advance', onAdvance);
              resolve();
            }, 500);
            entry.emitter.on('read-advance', onAdvance);
          });
        }

        if (entry.controller.signal.aborted) break;

        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (!writeStream.write(buf)) {
          await new Promise((resolve) => writeStream.once('drain', resolve));
        }
        entry.downloadedBytes += buf.length;
        entry.emitter.emit('progress');
      }

      await new Promise((resolve) => writeStream.end(resolve));
      if (!entry.totalBytes) {
        entry.totalBytes = entry.downloadedBytes;
      }
      entry.done = true;
      entry.emitter.emit('progress');
    } catch (err) {
      if (writeStream) {
        writeStream.destroy();
      }
      entry.failed = true;
      entry.error = err?.message || 'Cache download failed';
      entry.emitter.emit('progress');
    }
  })();

  return entry;
}

export async function waitForBytes(entry, minByteExclusive, signal) {
  if (entry.downloadedBytes > minByteExclusive || entry.done || entry.failed) {
    return;
  }

  return new Promise((resolve, reject) => {
    const onProgress = () => {
      if (entry.downloadedBytes > minByteExclusive || entry.done || entry.failed) {
        cleanup();
        if (entry.failed && entry.downloadedBytes <= minByteExclusive) {
          reject(new Error(entry.error || 'Stream failed'));
        } else {
          resolve();
        }
      }
    };

    const onAbort = () => {
      cleanup();
      reject(new Error('Client aborted'));
    };

    const cleanup = () => {
      entry.emitter.off('progress', onProgress);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    entry.emitter.on('progress', onProgress);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
