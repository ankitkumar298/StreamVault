import { NextResponse } from 'next/server';
import { getInternalUrl, probeMediaTracks } from '@/lib/ffmpegTools';

export const runtime = 'nodejs';

export async function POST(request) {
  try {
    const body = await request.json();
    const streamPath = body?.streamPath || '';
    const directUrl = body?.directUrl || '';
    const supportsRange = body?.supportsRange !== false;

    let targetUrl = '';
    if (directUrl && (directUrl.startsWith('http://') || directUrl.startsWith('https://'))) {
      targetUrl = directUrl;
    } else if (streamPath.startsWith('/api/')) {
      const reqUrl = new URL(request.url);
      targetUrl = getInternalUrl(reqUrl, streamPath);
    } else {
      return NextResponse.json({ error: 'Invalid streamPath' }, { status: 400 });
    }

    const info = await probeMediaTracks(targetUrl, !supportsRange);
    return NextResponse.json(info);
  } catch (err) {
    return NextResponse.json(
      { error: err?.message || 'Failed to probe media tracks' },
      { status: 500 }
    );
  }
}
