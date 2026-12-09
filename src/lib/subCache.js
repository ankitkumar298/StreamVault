const subCache = globalThis.__streamVaultSubCache || new Map();
globalThis.__streamVaultSubCache = subCache;

const prefetchJobs = globalThis.__streamVaultSubPrefetchJobs || new Map();
globalThis.__streamVaultSubPrefetchJobs = prefetchJobs;

export function getSubCacheKey(streamPath, subIndex) {
  return `${streamPath}::${subIndex}`;
}

export function getCachedSubtitle(streamPath, subIndex) {
  return subCache.get(getSubCacheKey(streamPath, subIndex)) || null;
}

export function setCachedSubtitle(streamPath, subIndex, vttText) {
  if (vttText && vttText.includes('-->')) {
    subCache.set(getSubCacheKey(streamPath, subIndex), vttText);
  }
}

export function getPrefetchJobs() {
  return prefetchJobs;
}
