import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import {
  BROWSER_UA,
  fetchWithRetry,
  validateHttpUrl,
  getMimeType,
  getExtension,
  getZipEntryDataOffset,
} from '@/lib/remoteZip';

export const runtime = 'nodejs';

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) {
    return null;
  }
  const spec = rangeHeader.replace('bytes=', '').split(',')[0].trim();
  const [startStr, endStr] = spec.split('-');

  let start;
  let end;

  if (startStr === '') {
    const suffix = Number(endStr);
    if (Number.isNaN(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : totalSize - 1;
  }

  if (
    Number.isNaN(start) ||
    Number.isNaN(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return null;
  }

  end = Math.min(end, totalSize - 1);
  return { start, end };
}

function srtToVtt(srtText) {
  const normalized = srtText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const converted = normalized.replace(
    /(\d{2}:\d{2}:\d{2}),(\d{3})/g,
    '$1.$2'
  );
  return `WEBVTT\n\n${converted}`;
}

function assToVtt(assText) {
  const lines = assText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const cues = [];
  for (const line of lines) {
    if (!line.startsWith('Dialogue:')) continue;
    const parts = line.slice(9).split(',');
    if (parts.length < 10) continue;
    const toVttTime = (t) => {
      const m = t.trim().match(/^(\d+):(\d{2}):(\d{2})\.(\d{2})$/);
      if (!m) return null;
      return `${m[1].padStart(2, '0')}:${m[2]}:${m[3]}.${m[4]}0`;
    };
    const start = toVttTime(parts[1]);
    const end = toVttTime(parts[2]);
    if (!start || !end) continue;
    const text = parts
      .slice(9)
      .join(',')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/gi, '\n')
      .replace(/\\n/gi, '\n')
      .trim();
    if (text) cues.push(`${start} --> ${end}\n${text}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}`;
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawUrl = searchParams.get('url');
    const offset = Number(searchParams.get('offset'));
    const compSize = Number(searchParams.get('compSize'));
    const uncompSize = Number(searchParams.get('uncompSize'));
    const method = Number(searchParams.get('method'));
    const name = searchParams.get('name') || 'video.mp4';
    const asVtt = searchParams.get('vtt') === '1';
    const asDownload = searchParams.get('download') === '1';
    const mode = searchParams.get('mode') === 'saver' ? 'saver' : 'auto';
    const isHlsChunk = searchParams.get('hls') === '1';
    const chunkCap = isHlsChunk
      ? 16 * 1024 * 1024
      : mode === 'saver'
      ? 1024 * 1024
      : 4 * 1024 * 1024;

    if (!rawUrl || Number.isNaN(offset) || Number.isNaN(compSize) || Number.isNaN(uncompSize)) {
      return new Response('Missing or invalid ZIP entry parameters', { status: 400 });
    }

    const url = validateHttpUrl(rawUrl);
    const dataOffset = await getZipEntryDataOffset(url, offset);
    const ext = getExtension(name);
    const mimeType = asVtt ? 'text/vtt; charset=utf-8' : getMimeType(name);

    // Handle .srt / .ass / .ssa -> .vtt subtitle conversion on the fly
    if (asVtt && (ext === '.srt' || ext === '.ass' || ext === '.ssa')) {
      const upstream = await fetchWithRetry(url, {
        headers: {
          Range: `bytes=${dataOffset}-${dataOffset + compSize - 1}`,
          'User-Agent': BROWSER_UA,
        },
        redirect: 'follow',
      });
      const rawBuf = Buffer.from(await upstream.arrayBuffer());
      const textBuf = method === 8 ? zlib.inflateRawSync(rawBuf) : rawBuf;
      const rawText = textBuf.toString('utf8');
      const vtt = ext === '.srt' ? srtToVtt(rawText) : assToVtt(rawText);
      return new Response(vtt, {
        status: 200,
        headers: {
          'Content-Type': 'text/vtt; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    // Method 0 = STORE (uncompressed): full HTTP Range seeking supported!
    if (method === 0) {
      const rangeHeader = request.headers.get('range');
      const parsedRange = parseByteRange(rangeHeader, uncompSize);
      const start = parsedRange ? parsedRange.start : 0;
      let end = parsedRange ? parsedRange.end : uncompSize - 1;
      // Cap open-ended Range requests for streaming (Auto 4MB / Saver 1MB / HLS 16MB), never cap full downloads
      if (!asDownload && parsedRange && rangeHeader?.trim().endsWith('-')) {
        end = Math.min(end, start + chunkCap - 1);
      }

      const remoteStart = dataOffset + start;
      const remoteEnd = dataOffset + end;

      const upstream = await fetchWithRetry(url, {
        headers: {
          Range: `bytes=${remoteStart}-${remoteEnd}`,
          'User-Agent': BROWSER_UA,
        },
        redirect: 'follow',
        signal: request.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        return new Response(`Upstream error: HTTP ${upstream.status}`, {
          status: upstream.status,
        });
      }

      const headers = new Headers({
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
        'Cache-Control': 'no-store',
      });
      if (asDownload) {
        headers.set(
          'Content-Disposition',
          `attachment; filename="${name.replace(/"/g, '')}"`
        );
      }

      if (parsedRange) {
        headers.set('Content-Range', `bytes ${start}-${end}/${uncompSize}`);
      }

      return new Response(upstream.body, {
        status: parsedRange ? 206 : 200,
        headers,
      });
    }

    // Method 8 = DEFLATE (compressed): sequential inflate stream
    if (method === 8) {
      const upstream = await fetchWithRetry(url, {
        headers: {
          Range: `bytes=${dataOffset}-${dataOffset + compSize - 1}`,
          'User-Agent': BROWSER_UA,
        },
        redirect: 'follow',
        signal: request.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        return new Response(`Upstream error: HTTP ${upstream.status}`, {
          status: upstream.status,
        });
      }

      const nodeReadable = Readable.fromWeb(upstream.body);
      const inflate = zlib.createInflateRaw();
      request.signal?.addEventListener('abort', () => {
        nodeReadable.destroy();
        inflate.destroy();
      });
      const outStream = nodeReadable.pipe(inflate);
      const webStream = Readable.toWeb(outStream);

      const dlHeaders = {
        'Content-Type': mimeType,
        'Content-Length': String(uncompSize),
        'Cache-Control': 'no-store',
      };
      if (asDownload) {
        dlHeaders['Content-Disposition'] = `attachment; filename="${name.replace(/"/g, '')}"`;
      }
      return new Response(webStream, {
        status: 200,
        headers: dlHeaders,
      });
    }

    return new Response(`Unsupported ZIP compression method: ${method}`, {
      status: 415,
    });
  } catch (err) {
    if (request.signal?.aborted || err?.name === 'AbortError') {
      return new Response(null, { status: 499 });
    }
    return new Response(err?.message || 'ZIP stream failed', { status: 500 });
  }
}
