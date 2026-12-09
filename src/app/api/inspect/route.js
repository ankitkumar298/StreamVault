import { NextResponse } from 'next/server';
import { inspectRemoteUrl, parseRemoteZip } from '@/lib/remoteZip';

export const runtime = 'nodejs';

export async function POST(request) {
  try {
    const body = await request.json();
    const rawUrl = (body?.url || '').trim();
    if (!rawUrl) {
      return NextResponse.json({ error: 'URL is required' }, { status: 400 });
    }

    const meta = await inspectRemoteUrl(rawUrl);

    if (meta.kind === 'zip') {
      if (!meta.supportsRange) {
        return NextResponse.json(
          {
            error:
              'Remote server does not support HTTP Range requests, so .zip cannot be inspected without downloading.',
            meta,
          },
          { status: 422 }
        );
      }

      const entries = await parseRemoteZip(meta.url, meta.size);
      return NextResponse.json({ meta, entries });
    }

    return NextResponse.json({ meta, entries: [] });
  } catch (err) {
    return NextResponse.json(
      { error: err?.message || 'Failed to inspect URL' },
      { status: 500 }
    );
  }
}
