import { NextResponse } from 'next/server';
import { getInternalUrl, probeMediaTracks } from '@/lib/ffmpegTools';

export const runtime = 'nodejs';

const trackCache = globalThis.__streamVaultTrackCache || new Map();
globalThis.__streamVaultTrackCache = trackCache;
const TRACK_TTL_MS = 15 * 60 * 1000;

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

    const cacheKey = `${targetUrl}::${supportsRange}`;
    const cached = trackCache.get(cacheKey);
    if (cached && Date.now() - cached.at < TRACK_TTL_MS) {
      return NextResponse.json(cached.info);
    }

    const info = await probeMediaTracks(targetUrl, !supportsRange);
    trackCache.set(cacheKey, { at: Date.now(), info });
    if (trackCache.size > 200) {
      const first = trackCache.keys().next().value;
      if (first !== undefined) trackCache.delete(first);
    }
    return NextResponse.json(info);
  } catch (err) {
    return NextResponse.json(
      { error: err?.message || 'Failed to probe media tracks' },
      { status: 500 }
    );
  }
}
