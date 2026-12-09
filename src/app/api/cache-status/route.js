import { NextResponse } from 'next/server';
import { getCacheEntry, stopCache, boostCacheTarget, setCacheMaxAhead } from '@/lib/streamCache';

export const runtime = 'nodejs';

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get('url');
  if (!url) {
    return NextResponse.json({ active: false });
  }

  const entry = getCacheEntry(url);
  if (!entry) {
    return NextResponse.json({ active: false });
  }

  return NextResponse.json({
    active: true,
    downloadedBytes: entry.downloadedBytes,
    totalBytes: entry.totalBytes,
    done: entry.done,
    failed: entry.failed,
    error: entry.error,
  });
}

export async function DELETE(request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get('url');
  if (url) {
    stopCache(url);
  }
  return NextResponse.json({ stopped: true });
}

export async function POST(request) {
  try {
    const body = await request.json();
    const url = body?.url || '';
    const targetByte = Number(body?.targetByte || 0);
    const maxAheadBytes = Number(body?.maxAheadBytes || 0);
    if (!url) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }
    let entry = null;
    if (maxAheadBytes > 0) {
      entry = setCacheMaxAhead(url, maxAheadBytes);
    }
    if (targetByte > 0) {
      entry = boostCacheTarget(url, targetByte);
    }
    return NextResponse.json({
      ok: Boolean(entry),
      downloadedBytes: entry?.downloadedBytes || 0,
      totalBytes: entry?.totalBytes || 0,
    });
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
}
