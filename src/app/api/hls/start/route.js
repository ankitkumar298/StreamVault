import { NextResponse } from 'next/server';
import { getInternalUrl } from '@/lib/ffmpegTools';
import { startHlsSession, stopHlsSession } from '@/lib/hlsSessions';

export const runtime = 'nodejs';

export async function POST(request) {
  try {
    const body = await request.json();
    const streamPath = body?.streamPath || '';
    const audioIndex = Math.max(0, Number(body?.audioIndex || 0));
    const start = Math.max(0, Math.floor(Number(body?.start || 0)));
    const transcode = Boolean(body?.transcode);
    const mode = body?.mode === 'saver' ? 'saver' : 'auto';
    const prevSessionId = body?.prevSessionId || '';

    if (!streamPath.startsWith('/api/')) {
      return NextResponse.json({ error: 'Invalid streamPath' }, { status: 400 });
    }

    const reqUrl = new URL(request.url);
    const localUrl = getInternalUrl(reqUrl, streamPath);
    const isCacheStream = streamPath.includes('cache=1');

    const result = await startHlsSession({
      localUrl,
      isCacheStream,
      audioIndex,
      start,
      transcode,
      mode,
      prevSessionId,
      signal: request.signal,
    });

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err?.message || 'Failed to start HLS session' },
      { status: 500 }
    );
  }
}

export async function DELETE(request) {
  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get('sessionId') || '';
  if (sessionId) {
    stopHlsSession(sessionId);
  }
  return NextResponse.json({ stopped: true });
}
