import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { NextResponse } from 'next/server';
import { getFfmpegBinaries, getInternalUrl } from '@/lib/ffmpegTools';
import { getCachedSubtitle, setCachedSubtitle, getPrefetchJobs } from '@/lib/subCache';

export const runtime = 'nodejs';

const PREFETCH_DIR = path.join(os.tmpdir(), 'streamvault-subs-prefetch');
if (!fs.existsSync(PREFETCH_DIR)) {
  fs.mkdirSync(PREFETCH_DIR, { recursive: true });
}

export async function POST(request) {
  try {
    const body = await request.json();
    const streamPath = body?.streamPath || '';
    const subIndices = Array.isArray(body?.subIndices) ? body.subIndices : [];

    if (!streamPath.startsWith('/api/') || subIndices.length === 0) {
      return NextResponse.json({ started: false });
    }

    const jobs = getPrefetchJobs();
    if (jobs.has(streamPath)) {
      return NextResponse.json({ started: true, cached: true });
    }

    // Kill any older episode's background prefetch so bandwidth/CPU never piles up
    for (const [oldPath, job] of jobs.entries()) {
      if (oldPath !== streamPath && job?.running && job?.proc) {
        try {
          job.proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        jobs.delete(oldPath);
      }
    }

    const missing = subIndices.filter((idx) => !getCachedSubtitle(streamPath, idx));
    if (missing.length === 0) {
      return NextResponse.json({ started: true, cached: true });
    }

    const reqUrl = new URL(request.url);
    const localUrl = getInternalUrl(reqUrl, streamPath);
    const hash = crypto.createHash('sha256').update(streamPath).digest('hex').slice(0, 16);
    const { ffmpegPath } = getFfmpegBinaries();

    const args = [
      '-v',
      'error',
      '-rw_timeout',
      '30000000',
      '-probesize',
      '256k',
      '-analyzeduration',
      '500000',
      '-i',
      localUrl,
      '-vn',
      '-an',
    ];

    const outFiles = [];
    for (const idx of missing) {
      const outPath = path.join(PREFETCH_DIR, `${hash}_${idx}.vtt`);
      outFiles.push({ idx, outPath });
      args.push('-map', `0:s:${idx}`, '-f', 'webvtt', '-y', outPath);
    }

    const proc = spawn(ffmpegPath, args);
    jobs.set(streamPath, { running: true, proc });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      jobs.delete(streamPath);
    }, 240000);

    proc.on('close', async (code) => {
      clearTimeout(timer);
      if (code === 0) {
        for (const { idx, outPath } of outFiles) {
          try {
            if (fs.existsSync(outPath)) {
              const text = await fs.promises.readFile(outPath, 'utf8');
              setCachedSubtitle(streamPath, idx, text);
              fs.promises.unlink(outPath).catch(() => {});
            }
          } catch {
            // ignore per-file read error
          }
        }
      }
      jobs.set(streamPath, { running: false, done: code === 0 });
    });

    proc.on('error', () => {
      clearTimeout(timer);
      jobs.delete(streamPath);
    });

    return NextResponse.json({ started: true, count: missing.length });
  } catch {
    return NextResponse.json({ started: false });
  }
}
