import net from 'node:net';
import dns from 'node:dns/promises';

const VIDEO_EXTS = new Set([
  '.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.ts', '.m2ts', '.mts',
  '.flv', '.f4v', '.wmv', '.asf', '.3gp', '.mpg', '.mpeg', '.vob', '.ogv',
  '.divx', '.rmvb', '.rm', '.mxf',
]);
const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const AUDIO_EXTS = new Set([
  '.mp3', '.aac', '.m4a', '.ogg', '.opus', '.flac', '.wav', '.ac3', '.eac3', '.dts', '.wma', '.mka', '.alac',
]);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function isPrivateIpAddress(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean.startsWith('::ffff:')) {
    return isPrivateIpAddress(clean.slice(7));
  }
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // ULA
    if (clean.startsWith('fe80:') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) return true; // link-local
    return false;
  }
  return false;
}

function isLocalDevAllowed() {
  return process.env.ALLOW_LOCAL_TEST_MEDIA === '1';
}

export function validateHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are supported');
  }
  const host = (parsed.hostname || '').toLowerCase();
  if (!host) {
    throw new Error('Invalid URL hostname');
  }
  if (!isLocalDevAllowed()) {
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      isPrivateIpAddress(host)
    ) {
      throw new Error('Localhost and private network URLs are blocked');
    }
  }
  return parsed.toString();
}

export async function validateSafeExternalUrl(rawUrl) {
  const url = validateHttpUrl(rawUrl);
  if (isLocalDevAllowed()) return url;
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host)) {
    try {
      const addrs = await dns.lookup(host, { all: true });
      for (const a of addrs) {
        if (isPrivateIpAddress(a.address)) {
          throw new Error('URL resolves to a blocked private or local IP address');
        }
      }
    } catch (err) {
      if (err?.message?.includes('blocked')) throw err;
    }
  }
  return url;
}

export function getExtension(filename = '') {
  const clean = filename.split('?')[0].split('#')[0];
  const idx = clean.lastIndexOf('.');
  return idx >= 0 ? clean.slice(idx).toLowerCase() : '';
}

export function getMimeType(filename = '') {
  const ext = getExtension(filename);
  switch (ext) {
    case '.mp4':
    case '.m4v':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.mkv':
      return 'video/x-matroska';
    case '.mov':
      return 'video/quicktime';
    case '.avi':
      return 'video/x-msvideo';
    case '.ts':
    case '.m2ts':
    case '.mts':
      return 'video/mp2t';
    case '.flv':
    case '.f4v':
      return 'video/x-flv';
    case '.wmv':
    case '.asf':
      return 'video/x-ms-wmv';
    case '.mpg':
    case '.mpeg':
    case '.vob':
      return 'video/mpeg';
    case '.ogv':
      return 'video/ogg';
    case '.3gp':
      return 'video/3gpp';
    case '.m3u8':
      return 'application/vnd.apple.mpegurl';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.aac':
      return 'audio/mp4';
    case '.ogg':
      return 'audio/ogg';
    case '.wav':
      return 'audio/wav';
    case '.vtt':
      return 'text/vtt; charset=utf-8';
    case '.srt':
      return 'text/plain; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

export function classifyFile(filename = '') {
  const ext = getExtension(filename);
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (SUBTITLE_EXTS.has(ext)) return 'subtitle';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (IMAGE_EXTS.has(ext)) return 'image';
  return 'other';
}

function extractFilenameFromHeaders(headers, fallbackUrl) {
  const cd = headers.get('content-disposition') || '';
  const utf8Match = cd.match(/filename\*=UTF-8''([^;\n]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = cd.match(/filename="?([^";\n]+)"?/i);
  if (plainMatch) return plainMatch[1].trim();

  try {
    const pathname = new URL(fallbackUrl).pathname;
    const base = pathname.split('/').filter(Boolean).pop();
    if (base) return decodeURIComponent(base);
  } catch {
    // ignore
  }
  return 'media-file';
}

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export async function fetchWithRetry(url, init = {}, retries = 1) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      let currentUrl = await validateSafeExternalUrl(url);
      for (let hop = 0; hop < 6; hop++) {
        const res = await fetch(currentUrl, { ...init, redirect: 'manual' });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location');
          if (res.body) await res.body.cancel().catch(() => {});
          if (!loc) return res;
          currentUrl = await validateSafeExternalUrl(new URL(loc, currentUrl).toString());
          continue;
        }
        return res;
      }
      throw new Error('Too many redirects');
    } catch (err) {
      lastErr = err;
      if (err?.message?.includes('blocked') || err?.message?.includes('Invalid URL')) {
        throw err;
      }
      if (init?.signal?.aborted || attempt === retries) break;
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw lastErr;
}

export async function fetchRangeBuffer(url, start, end) {
  let res;
  try {
    res = await fetchWithRetry(url, {
      headers: {
        Range: `bytes=${start}-${end}`,
        'User-Agent': BROWSER_UA,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
    });
  } catch (err) {
    const reason = err?.cause?.code || err?.message || 'Network timeout';
    throw new Error(`Range request failed (${reason})`);
  }

  if (res.status !== 206) {
    if (res.status === 200) {
      // Abort immediately so we don't download a huge file
      if (res.body) await res.body.cancel().catch(() => {});
      throw new Error('Remote server ignored byte-range request (returned HTTP 200 instead of 206).');
    }
    if (res.status === 403) {
      throw new Error('Access denied (HTTP 403). The link may have expired or requires authentication.');
    }
    if ([400, 401, 404, 410].includes(res.status)) {
      throw new Error(`Link expired or not found (HTTP ${res.status}). Please provide a new link.`);
    }
    throw new Error(`Remote server returned HTTP ${res.status} for byte range ${start}-${end}`);
  }

  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

export async function inspectRemoteUrl(rawUrl) {
  const url = await validateSafeExternalUrl(rawUrl);

  let size = null;
  let contentType = '';
  let acceptRanges = '';
  let filename = '';

  try {
    const headRes = await fetchWithRetry(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': BROWSER_UA },
    }, 0);
    if (headRes.ok) {
      const len = headRes.headers.get('content-length');
      if (len && /^\d+$/.test(len)) size = Number(len);
      contentType = (headRes.headers.get('content-type') || '').toLowerCase();
      acceptRanges = (headRes.headers.get('accept-ranges') || '').toLowerCase();
      filename = extractFilenameFromHeaders(headRes.headers, headRes.url || url);
    }
  } catch {
    // Fallback to 1-byte GET
  }

  const headExt = getExtension(filename);
  const headKindKnown =
    headExt === '.zip' ||
    headExt === '.m3u8' ||
    ['video', 'audio'].includes(classifyFile(filename)) ||
    contentType.startsWith('video/') ||
    contentType.startsWith('audio/') ||
    contentType.includes('zip') ||
    contentType.includes('mpegurl');

  const needsProbe = size === null || acceptRanges !== 'bytes' || !headKindKnown;

  if (needsProbe) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);
    let probeRes;
    try {
      probeRes = await fetchWithRetry(url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          Range: 'bytes=0-15',
          'User-Agent': BROWSER_UA,
        },
      });
    } catch (err) {
      const reason = err?.cause?.code || err?.message || 'Network timeout';
      throw new Error(`Unable to reach media URL (${reason})`);
    } finally {
      clearTimeout(timeoutId);
    }

    if (!probeRes.ok && probeRes.status !== 206) {
      if (probeRes.status === 403) {
        throw new Error('Access denied (HTTP 403). The link may have expired or requires authentication.');
      }
      if ([400, 401, 404, 410].includes(probeRes.status)) {
        throw new Error(`Link expired or not found (HTTP ${probeRes.status}). Please provide a new link.`);
      }
      throw new Error(`Cannot access URL (HTTP ${probeRes.status})`);
    }

    contentType = contentType || (probeRes.headers.get('content-type') || '').toLowerCase();
    filename = filename || extractFilenameFromHeaders(probeRes.headers, probeRes.url || url);

    const cr = probeRes.headers.get('content-range');
    if (cr) {
      const match = cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
      if (match) size = Number(match[1]);
      acceptRanges = 'bytes';
    } else {
      const len = probeRes.headers.get('content-length');
      if (len && /^\d+$/.test(len)) size = Number(len);
      acceptRanges = (probeRes.headers.get('accept-ranges') || '').toLowerCase();
    }

    // Read only the first 16 bytes and cancel immediately so non-Range servers don't stream the whole file
    let buf = Buffer.alloc(0);
    if (probeRes.body) {
      const reader = probeRes.body.getReader();
      try {
        const { value } = await reader.read();
        if (value) buf = Buffer.from(value.slice(0, 16));
      } finally {
        await reader.cancel().catch(() => {});
        controller.abort();
      }
    }

    const isZipMagic =
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      (buf[2] === 0x03 || buf[2] === 0x05);

    const isRarMagic =
      buf.length >= 4 &&
      buf[0] === 0x52 &&
      buf[1] === 0x61 &&
      buf[2] === 0x72 &&
      buf[3] === 0x21;

    const is7zMagic =
      buf.length >= 4 &&
      buf[0] === 0x37 &&
      buf[1] === 0x7a &&
      buf[2] === 0xbc &&
      buf[3] === 0xaf;

    const isMkvMagic =
      buf.length >= 4 &&
      buf[0] === 0x1a &&
      buf[1] === 0x45 &&
      buf[2] === 0xdf &&
      buf[3] === 0xa3;

    const isMp4Magic =
      buf.length >= 8 &&
      buf[4] === 0x66 &&
      buf[5] === 0x74 &&
      buf[6] === 0x79 &&
      buf[7] === 0x70;

    const headSample = buf.toString('utf8', 0, Math.min(buf.length, 16)).trimStart().toLowerCase();
    const isHtmlMagic =
      headSample.startsWith('<!doc') ||
      headSample.startsWith('<html') ||
      headSample.startsWith('<?xml');

    if (contentType.includes('text/html') || isHtmlMagic) {
      throw new Error('This URL points to an HTML webpage instead of a direct video or .zip file.');
    }
    if (isRarMagic) {
      throw new Error('Unsupported archive format (.rar). Only .zip archives and direct video/HLS links are supported.');
    }
    if (is7zMagic) {
      throw new Error('Unsupported archive format (.7z). Only .zip archives and direct video/HLS links are supported.');
    }
    if (
      contentType &&
      !contentType.includes('octet-stream') &&
      !contentType.startsWith('video/') &&
      !contentType.startsWith('audio/') &&
      !contentType.includes('zip') &&
      !contentType.includes('mpegurl') &&
      !contentType.includes('matroska') &&
      !headKindKnown
    ) {
      throw new Error(`Unsupported format (${contentType}). Please provide a direct video, HLS (.m3u8), or .zip link.`);
    }
    if (isZipMagic && !contentType.includes('zip')) {
      contentType = 'application/zip';
    } else if (isMkvMagic) {
      contentType = 'video/x-matroska';
    } else if (isMp4Magic) {
      contentType = 'video/mp4';
    }
  }

  const ext = getExtension(filename);
  const isZip =
    ext === '.zip' ||
    contentType.includes('application/zip') ||
    contentType.includes('application/x-zip');

  const isHls = ext === '.m3u8' || contentType.includes('mpegurl');

  return {
    url,
    filename,
    size,
    contentType,
    supportsRange: acceptRanges === 'bytes',
    kind: isZip ? 'zip' : isHls ? 'hls' : 'video',
  };
}

export async function parseRemoteZip(url, fileSize) {
  if (!fileSize || fileSize < 22) {
    throw new Error('Invalid or unknown ZIP file size');
  }

  const tailSize = Math.min(fileSize, 65557);
  const tailStart = fileSize - tailSize;
  const tailBuf = await fetchRangeBuffer(url, tailStart, fileSize - 1);

  // Find End of Central Directory (0x06054b50) from the end
  let eocdOffset = -1;
  for (let i = tailBuf.length - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tailBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailBuf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    for (let i = tailBuf.length - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen <= tailBuf.length) {
          eocdOffset = i;
          break;
        }
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error('ZIP End of Central Directory not found. Server may not support byte-range requests or file is not a valid ZIP.');
  }

  let totalEntries = tailBuf.readUInt16LE(eocdOffset + 10);
  let cdSize = tailBuf.readUInt32LE(eocdOffset + 12);
  let cdOffset = tailBuf.readUInt32LE(eocdOffset + 16);

  // Handle ZIP64 if any field is maxed out
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locPos = eocdOffset - 20;
    if (locPos >= 0 && tailBuf.readUInt32LE(locPos) === 0x07064b50) {
      const zip64EocdOffset = Number(tailBuf.readBigUInt64LE(locPos + 8));
      const z64InTail =
        zip64EocdOffset >= tailStart && zip64EocdOffset + 56 <= fileSize;
      const z64Buf = z64InTail
        ? tailBuf.subarray(zip64EocdOffset - tailStart, zip64EocdOffset - tailStart + 56)
        : await fetchRangeBuffer(url, zip64EocdOffset, zip64EocdOffset + 55);
      if (z64Buf.readUInt32LE(0) === 0x06064b50) {
        totalEntries = Number(z64Buf.readBigUInt64LE(32));
        cdSize = Number(z64Buf.readBigUInt64LE(40));
        cdOffset = Number(z64Buf.readBigUInt64LE(48));
      }
    }
  }

  if (cdSize <= 0 || cdSize > 64 * 1024 * 1024) {
    throw new Error('ZIP Central Directory is missing or too large');
  }

  const cdInTail = cdOffset >= tailStart && cdOffset + cdSize <= fileSize;
  const cdBuf = cdInTail
    ? tailBuf.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
    : await fetchRangeBuffer(url, cdOffset, cdOffset + cdSize - 1);
  const entries = [];
  let ptr = 0;

  while (ptr + 46 <= cdBuf.length) {
    const sig = cdBuf.readUInt32LE(ptr);
    if (sig !== 0x02014b50) break;

    const flags = cdBuf.readUInt16LE(ptr + 8);
    const method = cdBuf.readUInt16LE(ptr + 10);
    let compressedSize = cdBuf.readUInt32LE(ptr + 20);
    let uncompressedSize = cdBuf.readUInt32LE(ptr + 24);
    const nameLen = cdBuf.readUInt16LE(ptr + 28);
    const extraLen = cdBuf.readUInt16LE(ptr + 30);
    const commentLen = cdBuf.readUInt16LE(ptr + 32);
    let localHeaderOffset = cdBuf.readUInt32LE(ptr + 42);

    const nameStart = ptr + 46;
    const extraStart = nameStart + nameLen;
    const filename = cdBuf.subarray(nameStart, extraStart).toString(flags & 0x800 ? 'utf8' : 'utf8');

    // Parse ZIP64 extra field if needed
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let exPtr = extraStart;
      const exEnd = extraStart + extraLen;
      while (exPtr + 4 <= exEnd) {
        const headerId = cdBuf.readUInt16LE(exPtr);
        const dataSize = cdBuf.readUInt16LE(exPtr + 2);
        if (headerId === 0x0001) {
          let fieldPtr = exPtr + 4;
          if (uncompressedSize === 0xffffffff && fieldPtr + 8 <= exPtr + 4 + dataSize) {
            uncompressedSize = Number(cdBuf.readBigUInt64LE(fieldPtr));
            fieldPtr += 8;
          }
          if (compressedSize === 0xffffffff && fieldPtr + 8 <= exPtr + 4 + dataSize) {
            compressedSize = Number(cdBuf.readBigUInt64LE(fieldPtr));
            fieldPtr += 8;
          }
          if (localHeaderOffset === 0xffffffff && fieldPtr + 8 <= exPtr + 4 + dataSize) {
            localHeaderOffset = Number(cdBuf.readBigUInt64LE(fieldPtr));
          }
          break;
        }
        exPtr += 4 + dataSize;
      }
    }

    ptr = extraStart + extraLen + commentLen;

    if (filename.endsWith('/') || filename.startsWith('__MACOSX/')) {
      continue;
    }

    const kind = classifyFile(filename);
    entries.push({
      name: filename,
      shortName: filename.split('/').pop() || filename,
      compressionMethod: method,
      isStored: method === 0,
      isDeflated: method === 8,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      kind,
      mimeType: getMimeType(filename),
    });
  }

  entries.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  return entries;
}

const dataOffsetCache = globalThis.__streamVaultDataOffsetCache || new Map();
globalThis.__streamVaultDataOffsetCache = dataOffsetCache;

export async function getZipEntryDataOffset(url, localHeaderOffset) {
  const key = `${url}::${localHeaderOffset}`;
  if (dataOffsetCache.has(key)) {
    return dataOffsetCache.get(key);
  }
  const buf = await fetchRangeBuffer(url, localHeaderOffset, localHeaderOffset + 29);
  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Invalid ZIP local file header');
  }
  const nameLen = buf.readUInt16LE(26);
  const extraLen = buf.readUInt16LE(28);
  const dataOffset = localHeaderOffset + 30 + nameLen + extraLen;
  dataOffsetCache.set(key, dataOffset);
  if (dataOffsetCache.size > 1000) {
    const firstKey = dataOffsetCache.keys().next().value;
    if (firstKey !== undefined) dataOffsetCache.delete(firstKey);
  }
  return dataOffset;
}
