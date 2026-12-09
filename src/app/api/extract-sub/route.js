import { spawn } from 'node:child_process';
import { getFfmpegBinaries, getInternalUrl } from '@/lib/ffmpegTools';
import { getCachedSubtitle, setCachedSubtitle } from '@/lib/subCache';

export const runtime = 'nodejs';

export async function GET(request) {
  const reqUrl = new URL(request.url);
  const streamPath = reqUrl.searchParams.get('streamPath') || '';
  const subIndex = Number(reqUrl.searchParams.get('subIndex') || '0');
  const start = Math.max(0, Math.floor(Number(reqUrl.searchParams.get('start') || '0')));

  if (!streamPath.startsWith('/api/') || Number.isNaN(subIndex) || subIndex < 0) {
    return new Response('Invalid parameters', { status: 400 });
  }

  // Instant 0ms return if background prefetcher or previous extraction already cached full VTT
  const cached = getCachedSubtitle(streamPath, subIndex);
  if (cached) {
    return new Response(cached, {
      status: 200,
      headers: {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const effectivePath = streamPath.includes('cache=1')
    ? `${streamPath}&noAdvance=1`
    : streamPath;
  const localUrl = getInternalUrl(reqUrl, effectivePath);
  const { ffmpegPath } = getFfmpegBinaries();

  const args = [
    '-v',
    'error',
    '-rw_timeout',
    '20000000',
    '-probesize',
    '256k',
    '-analyzeduration',
    '500000',
    '-fflags',
    '+fastseek',
  ];
  if (start > 0) {
    args.push('-ss', String(start));
  }
  args.push(
    '-i',
    localUrl,
    '-vn',
    '-an',
    '-map',
    `0:s:${subIndex}`,
    ...(start > 0 ? ['-copyts'] : []),
    '-flush_packets',
    '1',
    '-f',
    'webvtt',
    'pipe:1'
  );

  const proc = spawn(ffmpegPath, args);
  const collected = [];

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const safeClose = () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      };

      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        safeClose();
      }, 180000);

      proc.stdout.on('data', (chunk) => {
        collected.push(chunk);
        if (!closed) {
          try {
            controller.enqueue(chunk);
          } catch {
            closed = true;
            proc.kill('SIGKILL');
          }
        }
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && collected.length > 0 && start === 0) {
          setCachedSubtitle(streamPath, subIndex, Buffer.concat(collected).toString('utf8'));
        }
        safeClose();
      });

      proc.on('error', () => {
        clearTimeout(timer);
        safeClose();
      });

      request.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          closed = true;
          proc.kill('SIGKILL');
        },
        { once: true }
      );
    },
    cancel() {
      proc.kill('SIGKILL');
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
