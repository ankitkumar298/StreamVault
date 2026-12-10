import fs from 'node:fs';
import { validateHttpUrl, getMimeType, fetchWithRetry } from '@/lib/remoteZip';
import { startOrGetCache, waitForBytes, markCacheRead } from '@/lib/streamCache';

export const runtime = 'nodejs';

function parseRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.replace('bytes=', '').split(',')[0].trim();
  const [startStr, endStr] = spec.split('-');
  let start = startStr === '' ? 0 : Number(startStr);
  let end = endStr ? Number(endStr) : totalSize ? totalSize - 1 : null;

  if (Number.isNaN(start) || start < 0) return null;
  if (totalSize && start >= totalSize) return null;
  if (end !== null && totalSize) end = Math.min(end, totalSize - 1);
  if (end !== null && end < start) return null;

  return { start, end };
}

function createProgressiveFileStream(entry, start, end, signal, advanceBuffer = true) {
  let cursor = start;
  let cancelled = false;

  return new ReadableStream({
    async pull(controller) {
      if (cancelled) {
        controller.close();
        return;
      }

      if (end !== null && cursor > end) {
        controller.close();
        return;
      }

      try {
        await waitForBytes(entry, cursor, signal);
      } catch {
        controller.close();
        return;
      }

      if (entry.downloadedBytes <= cursor) {
        // Reached EOF
        controller.close();
        return;
      }

      const maxReadable = end !== null
        ? Math.min(entry.downloadedBytes - 1, end)
        : entry.downloadedBytes - 1;
      const chunkLen = Math.min(256 * 1024, maxReadable - cursor + 1);

      if (chunkLen <= 0) {
        controller.close();
        return;
      }

      const fd = await fs.promises.open(entry.filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(chunkLen);
        const { bytesRead } = await fd.read(buf, 0, chunkLen, cursor);
        if (bytesRead > 0) {
          cursor += bytesRead;
          if (advanceBuffer) markCacheRead(entry, cursor);
          controller.enqueue(buf.subarray(0, bytesRead));
        } else {
          controller.close();
        }
      } finally {
        await fd.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawUrl = searchParams.get('url');
    const name = searchParams.get('name') || '';
    const useCache = searchParams.get('cache') === '1';
    const advanceBuffer = searchParams.get('noAdvance') !== '1';
    const asDownload = searchParams.get('download') === '1';
    const mode = searchParams.get('mode') === 'saver' ? 'saver' : 'auto';
    const isHlsChunk = searchParams.get('hls') === '1';
    const chunkCap = isHlsChunk
      ? 16 * 1024 * 1024
      : mode === 'saver'
      ? 1024 * 1024
      : 4 * 1024 * 1024;

    if (!rawUrl) {
      return new Response('Missing url parameter', { status: 400 });
    }

    const targetUrl = validateHttpUrl(rawUrl);
    const rangeHeader = request.headers.get('range');

    if (useCache) {
      const entry = startOrGetCache(targetUrl, mode);
      // Wait briefly for headers/first byte so we know totalBytes & contentType
      await waitForBytes(entry, 0, request.signal);

      const total = entry.totalBytes;
      const parsed = parseRange(rangeHeader, total);
      const fallbackType = name ? getMimeType(name) : 'video/mp4';
      const contentType =
        entry.contentType && !entry.contentType.includes('octet-stream')
          ? entry.contentType
          : fallbackType;

      // While downloading from a Range-less server:
      // Never block waiting for tail bytes (e.g. 2.9 GB end probe); start playing immediately at 0%
      if (!entry.done) {
        if (parsed && parsed.start > 0 && parsed.start < entry.downloadedBytes) {
          const safeEnd = Math.min(
            parsed.end !== null ? parsed.end : entry.downloadedBytes - 1,
            entry.downloadedBytes - 1
          );
          const stream = createProgressiveFileStream(entry, parsed.start, safeEnd, request.signal, advanceBuffer);
          return new Response(stream, {
            status: 206,
            headers: {
              'Content-Type': contentType,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(safeEnd - parsed.start + 1),
              'Content-Range': `bytes ${parsed.start}-${safeEnd}/${total || '*'}`,
              'Cache-Control': 'no-store',
            },
          });
        }

        if (parsed && parsed.start >= entry.downloadedBytes) {
          return new Response('Range not yet buffered', {
            status: 416,
            headers: {
              'Content-Range': `bytes */${total || '*'}`,
              'Accept-Ranges': 'none',
            },
          });
        }

        const stream = createProgressiveFileStream(entry, 0, null, request.signal, advanceBuffer);
        const headers = new Headers({
          'Content-Type': contentType,
          'Accept-Ranges': 'none',
          'Cache-Control': 'no-store',
        });
        if (total) headers.set('Content-Length', String(total));
        return new Response(stream, { status: 200, headers });
      }

      // Fully cached: full 206 Partial Content seeking across the whole file
      const start = parsed ? parsed.start : 0;
      const end = parsed ? parsed.end : total ? total - 1 : null;
      const stream = createProgressiveFileStream(entry, start, end, request.signal, advanceBuffer);

      const headers = new Headers({
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });

      if (total && end !== null) {
        headers.set('Content-Length', String(end - start + 1));
        if (parsed) {
          headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
        }
      }

      return new Response(stream, {
        status: parsed && total ? 206 : 200,
        headers,
      });
    }

    const upstreamHeaders = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };
    if (rangeHeader) {
      // Cap open-ended Range requests (bytes=start-) for streaming, but never cap explicit downloads
      const openMatch = !asDownload ? rangeHeader.match(/^bytes=(\d+)-$/i) : null;
      if (openMatch) {
        const s = Number(openMatch[1]);
        upstreamHeaders['Range'] = `bytes=${s}-${s + chunkCap - 1}`;
      } else {
        upstreamHeaders['Range'] = rangeHeader;
      }
    }

    const upstream = await fetchWithRetry(
      targetUrl,
      {
        headers: upstreamHeaders,
        redirect: 'follow',
        signal: request.signal,
      },
      2
    );

    if (!upstream.ok && upstream.status !== 206) {
      return new Response(`Upstream error: HTTP ${upstream.status}`, {
        status: upstream.status,
      });
    }

    const headers = new Headers();
    let upstreamType = (upstream.headers.get('content-type') || '').toLowerCase();
    if (upstreamType === 'video/mkv') {
      upstreamType = 'video/x-matroska';
    }
    const fallbackType = name ? getMimeType(name) : 'video/mp4';
    headers.set(
      'Content-Type',
      upstreamType && !upstreamType.includes('octet-stream')
        ? upstreamType
        : fallbackType
    );
    headers.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');

    const contentLength = upstream.headers.get('content-length');
    if (contentLength) headers.set('Content-Length', contentLength);

    const contentRange = upstream.headers.get('content-range');
    if (contentRange) headers.set('Content-Range', contentRange);

    headers.set('Cache-Control', 'no-store');
    if (asDownload && name) {
      headers.set(
        'Content-Disposition',
        `attachment; filename="${name.replace(/"/g, '')}"`
      );
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch (err) {
    return new Response(err?.message || 'Proxy stream failed', { status: 500 });
  }
}
