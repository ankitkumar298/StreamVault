const subCache = globalThis.__streamVaultSubCache || new Map();
globalThis.__streamVaultSubCache = subCache;
const MAX_SUB_CACHE = 60;

const prefetchJobs = globalThis.__streamVaultSubPrefetchJobs || new Map();
globalThis.__streamVaultSubPrefetchJobs = prefetchJobs;
const MAX_PREFETCH_JOBS = 30;

export function getSubCacheKey(streamPath, subIndex) {
  return `${streamPath}::${subIndex}`;
}

export function getCachedSubtitle(streamPath, subIndex) {
  const key = getSubCacheKey(streamPath, subIndex);
  const val = subCache.get(key);
  if (!val) return null;
  // Refresh LRU recency
  subCache.delete(key);
  subCache.set(key, val);
  return val;
}

export function setCachedSubtitle(streamPath, subIndex, vttText) {
  if (vttText && vttText.includes('-->')) {
    const key = getSubCacheKey(streamPath, subIndex);
    if (subCache.has(key)) subCache.delete(key);
    subCache.set(key, vttText);
    while (subCache.size > MAX_SUB_CACHE) {
      const oldest = subCache.keys().next().value;
      if (oldest === undefined) break;
      subCache.delete(oldest);
    }
    if (prefetchJobs.size > MAX_PREFETCH_JOBS) {
      const oldestJob = prefetchJobs.keys().next().value;
      if (oldestJob !== undefined) prefetchJobs.delete(oldestJob);
    }
  }
}

export function getPrefetchJobs() {
  return prefetchJobs;
}
