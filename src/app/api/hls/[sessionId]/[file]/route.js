import fs from 'node:fs';
import path from 'node:path';
import { getHlsSession } from '@/lib/hlsSessions';

export const runtime = 'nodejs';

export async function GET(_request, context) {
  const params = await context.params;
  const sessionId = params?.sessionId || '';
  const file = params?.file || '';

  if (!/^[a-f0-9]+$/i.test(sessionId) || !/^(index\.m3u8|init\.mp4|seg_\d+\.(?:ts|m4s))$/.test(file)) {
    return new Response('Invalid path', { status: 400 });
  }

  const session = getHlsSession(sessionId);
  if (!session) {
    return new Response('Session expired', { status: 404 });
  }

  const filePath = path.join(session.dir, file);
  // If FFmpeg is actively writing this segment, wait briefly instead of forcing a 404 retry
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath) && !session.done && !session.failed) {
    const waitDeadline = Date.now() + 1200;
    while (Date.now() < waitDeadline && !session.done && !session.failed) {
      await new Promise((r) => setTimeout(r, 40));
      if (fs.existsSync(/*turbopackIgnore: true*/ filePath)) break;
    }
  }
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) {
    return new Response('Not ready', { status: 404 });
  }

  const data = await fs.promises.readFile(/*turbopackIgnore: true*/ filePath);
  const isPlaylist = file.endsWith('.m3u8');
  const contentType = isPlaylist
    ? 'application/vnd.apple.mpegurl'
    : file.endsWith('.mp4') || file.endsWith('.m4s')
    ? 'video/mp4'
    : 'video/mp2t';

  return new Response(data, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': isPlaylist ? 'no-store' : 'public, max-age=3600',
    },
  });
}
