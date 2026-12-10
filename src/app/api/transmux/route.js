import { spawn } from 'node:child_process';
import { getFfmpegBinaries, getInternalUrl } from '@/lib/ffmpegTools';

export const runtime = 'nodejs';

export async function GET(request) {
  const reqUrl = new URL(request.url);
  const streamPath = reqUrl.searchParams.get('streamPath') || '';
  const audioIndex = Number(reqUrl.searchParams.get('audioIndex') || '0');
  const start = Math.max(0, Math.floor(Number(reqUrl.searchParams.get('start') || '0')));
  const transcode = reqUrl.searchParams.get('transcode') === '1';
  const mode = reqUrl.searchParams.get('mode') === 'saver' ? 'saver' : 'auto';

  if (!streamPath.startsWith('/api/') || Number.isNaN(audioIndex) || audioIndex < 0) {
    return new Response('Invalid parameters', { status: 400 });
  }

  const inputSource = getInternalUrl(reqUrl, streamPath);
  const isCacheStream = streamPath.includes('cache=1');
  const { ffmpegPath } = getFfmpegBinaries();

  const args = [
    '-v',
    'error',
    '-rw_timeout',
    '20000000',
    '-probesize',
    '512k',
    '-analyzeduration',
    '800000',
    '-readrate',
    mode === 'saver' ? '1.05' : '1.35',
    '-readrate_initial_burst',
    mode === 'saver' ? '12' : '30',
  ];

  if (isCacheStream) {
    // For Range-less progressive cache streams, read sequentially and seek by PTS after -i
    // so ffmpeg never mis-estimates byte offset from partial file size or restarts at 0:00!
    args.push('-seekable', '0', '-i', inputSource);
    if (start > 0) {
      args.push('-ss', String(start));
    }
  } else {
    args.push('-fflags', '+fastseek+discardcorrupt');
    if (start > 0) {
      args.push('-noaccurate_seek', '-ss', String(start));
    }
    args.push('-i', inputSource);
  }

  args.push(
    '-map',
    '0:v:0',
    '-map',
    `0:a:${audioIndex}?`,
    ...(transcode
      ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '23', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-pix_fmt', 'yuv420p']
      : ['-c:v', 'copy']),
    '-c:a',
    'aac',
    '-ac',
    '2',
    '-ar',
    '48000',
    '-b:a',
    '192k',
    '-avoid_negative_ts',
    'make_zero',
    '-f',
    'mp4',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration',
    '500000',
    'pipe:1'
  );

  const proc = spawn(ffmpegPath, args);
  proc.stderr.on('data', (d) => {
    console.error('[transmux]', d.toString('utf8').trim());
  });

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

      proc.stdout.on('data', (chunk) => {
        if (!closed) {
          try {
            controller.enqueue(chunk);
          } catch {
            closed = true;
            proc.kill('SIGKILL');
          }
        }
      });

      proc.stdout.on('end', safeClose);
      proc.on('close', safeClose);
      proc.on('error', () => {
        safeClose();
      });

      request.signal?.addEventListener(
        'abort',
        () => {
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
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
    },
  });
}
