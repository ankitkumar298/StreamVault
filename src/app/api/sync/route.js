import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const runtime = 'nodejs';

const SYNC_DIR = path.join(os.tmpdir(), 'streamvault-sync');
if (!fs.existsSync(SYNC_DIR)) {
  fs.mkdirSync(SYNC_DIR, { recursive: true });
}

const syncMem = globalThis.__streamVaultSync || new Map();
globalThis.__streamVaultSync = syncMem;

function normalizeCode(raw = '') {
  return String(raw).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 16);
}

function hashPin(pin = '') {
  if (!pin) return '';
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = 'SV-';
  for (let i = 0; i < 4; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

export async function POST(request) {
  try {
    const body = await request.json();
    const action = body?.action || 'push';
    const pinHash = hashPin(body?.pin || '');

    if (action === 'push') {
      let code = normalizeCode(body?.code || '');
      if (!code) code = generateCode();
      const filePath = path.join(SYNC_DIR, `${code}.json`);

      let existing = syncMem.get(code);
      if (!existing && fs.existsSync(filePath)) {
        try {
          existing = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
        } catch {
          existing = null;
        }
      }
      if (existing?.pinHash && existing.pinHash !== pinHash) {
        return Response.json({ error: 'Invalid PIN for this Sync Code' }, { status: 403 });
      }

      const record = {
        code,
        pinHash: pinHash || existing?.pinHash || '',
        updatedAt: Date.now(),
        payload: {
          watchHistory: Array.isArray(body?.payload?.watchHistory)
            ? body.payload.watchHistory.slice(0, 30)
            : [],
          epProgress: body?.payload?.epProgress || {},
          watchlist: Array.isArray(body?.payload?.watchlist)
            ? body.payload.watchlist.slice(0, 40)
            : [],
        },
      };

      syncMem.set(code, record);
      if (syncMem.size > 500) {
        const oldest = syncMem.keys().next().value;
        if (oldest) syncMem.delete(oldest);
      }
      await fs.promises.writeFile(filePath, JSON.stringify(record), 'utf8');
      return Response.json({ code, updatedAt: record.updatedAt });
    }

    if (action === 'pull') {
      const code = normalizeCode(body?.code || '');
      if (!code) {
        return Response.json({ error: 'Sync code is required' }, { status: 400 });
      }
      const filePath = path.join(SYNC_DIR, `${code}.json`);
      let record = syncMem.get(code);
      if (!record && fs.existsSync(filePath)) {
        try {
          record = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
          syncMem.set(code, record);
        } catch {
          record = null;
        }
      }
      if (!record) {
        return Response.json({ error: 'Sync code not found' }, { status: 404 });
      }
      if (record.pinHash && record.pinHash !== pinHash) {
        return Response.json({ error: 'Incorrect PIN for this Sync Code' }, { status: 403 });
      }
      return Response.json({
        code,
        updatedAt: record.updatedAt,
        payload: record.payload,
      });
    }

    return Response.json({ error: 'Unknown sync action' }, { status: 400 });
  } catch (err) {
    return Response.json({ error: err?.message || 'Sync failed' }, { status: 500 });
  }
}
