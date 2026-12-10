import { NextResponse } from 'next/server';
import { inspectRemoteUrl, parseRemoteZip } from '@/lib/remoteZip';

export const runtime = 'nodejs';

const inspectCache = globalThis.__streamVaultInspectCache || new Map();
globalThis.__streamVaultInspectCache = inspectCache;
const INSPECT_TTL_MS = 5 * 60 * 1000;

export async function POST(request) {
  try {
    const body = await request.json();
    const rawUrl = (body?.url || '').trim();
    if (!rawUrl) {
      return NextResponse.json({ error: 'URL is required' }, { status: 400 });
    }

    const cached = inspectCache.get(rawUrl);
    if (cached && Date.now() - cached.at < INSPECT_TTL_MS) {
      return NextResponse.json(cached.payload);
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
      const payload = { meta, entries };
      inspectCache.set(rawUrl, { at: Date.now(), payload });
      return NextResponse.json(payload);
    }

    const payload = { meta, entries: [] };
    inspectCache.set(rawUrl, { at: Date.now(), payload });
    return NextResponse.json(payload);
  } catch (err) {
    return NextResponse.json(
      { error: err?.message || 'Failed to inspect URL' },
      { status: 500 }
    );
  }
}
