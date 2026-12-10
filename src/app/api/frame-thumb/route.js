import { spawn } from 'node:child_process';
import { getFfmpegBinaries, getInternalUrl } from '@/lib/ffmpegTools';

export const runtime = 'nodejs';

const thumbMemCache = globalThis.__streamVaultThumbCache || new Map();
globalThis.__streamVaultThumbCache = thumbMemCache;

let activeThumbJobs = 0;
const thumbWaiters = [];
function acquireThumbSlot() {
  if (activeThumbJobs < 3) {
    activeThumbJobs++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    thumbWaiters.push(() => {
      activeThumbJobs++;
      resolve();
    });
  });
}
function releaseThumbSlot() {
  activeThumbJobs = Math.max(0, activeThumbJobs - 1);
  const next = thumbWaiters.shift();
  if (next) next();
}

export async function GET(request) {
  const reqUrl = new URL(request.url);
  const streamPath = reqUrl.searchParams.get('streamPath') || '';
  const t = Math.max(5, Math.floor(Number(reqUrl.searchParams.get('t') || '45')));

  if (!streamPath.startsWith('/api/')) {
    return new Response('Invalid streamPath', { status: 400 });
  }

  const cacheKey = `${streamPath}::${t}`;
  const cached = thumbMemCache.get(cacheKey);
  if (cached) {
    return new Response(cached, {
      status: 200,
      headers: {
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, max-age=86400',
      },
    });
  }

  const localUrl = getInternalUrl(reqUrl, streamPath);
  const { ffmpegPath } = getFfmpegBinaries();

  await acquireThumbSlot();
  try {
    return await new Promise((resolve) => {
      const args = [
        '-v',
        'error',
        '-rw_timeout',
        '20000000',
        '-probesize',
        '1500000',
        '-analyzeduration',
        '1500000',
        '-noaccurate_seek',
        '-ss',
        String(t),
        '-i',
        localUrl,
        '-frames:v',
        '1',
        '-vf',
        'scale=240:-1',
        '-f',
        'image2',
        '-c:v',
        'libwebp',
        '-quality',
        '65',
        'pipe:1',
      ];

      const proc = spawn(ffmpegPath, args);
      const chunks = [];

      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        resolve(new Response('Timeout', { status: 504 }));
      }, 25000);

      proc.stdout.on('data', (d) => chunks.push(d));
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 || chunks.length === 0) {
          resolve(new Response('No frame', { status: 404 }));
          return;
        }
        const outBuf = Buffer.concat(chunks);
        thumbMemCache.set(cacheKey, outBuf);
        if (thumbMemCache.size > 120) {
          const first = thumbMemCache.keys().next().value;
          if (first !== undefined) thumbMemCache.delete(first);
        }
        resolve(
          new Response(outBuf, {
            status: 200,
            headers: {
              'Content-Type': 'image/webp',
              'Cache-Control': 'public, max-age=86400',
            },
          })
        );
      });
      proc.on('error', () => {
        clearTimeout(timer);
        resolve(new Response('Error', { status: 500 }));
      });
    });
  } finally {
    releaseThumbSlot();
  }
}
