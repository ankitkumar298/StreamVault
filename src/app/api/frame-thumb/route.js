import { spawn } from 'node:child_process';
import { getFfmpegBinaries, getInternalUrl } from '@/lib/ffmpegTools';

export const runtime = 'nodejs';

export async function GET(request) {
  const reqUrl = new URL(request.url);
  const streamPath = reqUrl.searchParams.get('streamPath') || '';
  const t = Math.max(5, Math.floor(Number(reqUrl.searchParams.get('t') || '45')));

  if (!streamPath.startsWith('/api/')) {
    return new Response('Invalid streamPath', { status: 400 });
  }

  const localUrl = getInternalUrl(reqUrl, streamPath);
  const { ffmpegPath } = getFfmpegBinaries();

  return new Promise((resolve) => {
    const args = [
      '-v',
      'error',
      '-rw_timeout',
      '15000000',
      '-probesize',
      '256k',
      '-analyzeduration',
      '500000',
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
    }, 18000);

    proc.stdout.on('data', (d) => chunks.push(d));
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || chunks.length === 0) {
        resolve(new Response('No frame', { status: 404 }));
        return;
      }
      resolve(
        new Response(Buffer.concat(chunks), {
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
}
