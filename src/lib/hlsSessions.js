import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getFfmpegBinaries } from '@/lib/ffmpegTools';

const HLS_ROOT = path.join(os.tmpdir(), 'streamvault-hls');
if (!fs.existsSync(HLS_ROOT)) {
  fs.mkdirSync(HLS_ROOT, { recursive: true });
}

const sessions = globalThis.__streamVaultHlsSessions || new Map();
globalThis.__streamVaultHlsSessions = sessions;

export function getHlsSession(sessionId) {
  const s = sessions.get(sessionId);
  if (s) s.lastTouch = Date.now();
  return s || null;
}

export function stopHlsSession(sessionId) {
  if (!sessionId) return;
  const s = sessions.get(sessionId);
  if (!s) return;
  try {
    s.proc?.kill('SIGKILL');
  } catch {
    // ignore
  }
  sessions.delete(sessionId);
  fs.promises.rm(s.dir, { recursive: true, force: true }).catch(() => {});
}

export async function startHlsSession({
  localUrl,
  isCacheStream,
  audioIndex = 0,
  start = 0,
  transcode = false,
  mode = 'auto',
  prevSessionId = '',
  signal = null,
}) {
  if (prevSessionId) {
    stopHlsSession(prevSessionId);
  }

  // Sweep stale sessions idle > 15 minutes
  const now = Date.now();
  for (const [id, sess] of sessions.entries()) {
    if (now - sess.lastTouch > 15 * 60 * 1000) {
      stopHlsSession(id);
    }
  }
  // Sweep orphan HLS directories on disk older than 1 hour
  fs.promises
    .readdir(HLS_ROOT)
    .then((dirs) => {
      for (const d of dirs) {
        if (sessions.has(d)) continue;
        const full = path.join(HLS_ROOT, d);
        fs.promises
          .stat(full)
          .then((st) => {
            if (now - st.mtimeMs > 60 * 60 * 1000) {
              fs.promises.rm(full, { recursive: true, force: true }).catch(() => {});
            }
          })
          .catch(() => {});
      }
    })
    .catch(() => {});

  const sessionId = crypto.randomBytes(10).toString('hex');
  const dir = path.join(HLS_ROOT, sessionId);
  await fs.promises.mkdir(dir, { recursive: true });

  const { ffmpegPath } = getFfmpegBinaries();
  const isDeflateZip = localUrl.includes('method=8');
  const isNonSeekable = isCacheStream || isDeflateZip;
  const effectiveLocalUrl = isNonSeekable
    ? localUrl
    : `${localUrl}${localUrl.includes('?') ? '&' : '?'}hls=1`;
  const args = [
    '-v',
    'error',
    '-reconnect',
    '1',
    '-reconnect_streamed',
    '1',
    '-reconnect_delay_max',
    '2',
    '-rw_timeout',
    '15000000',
    '-probesize',
    start > 0 && !isNonSeekable ? '1000000' : '4000000',
    '-analyzeduration',
    start > 0 && !isNonSeekable ? '1000000' : '3000000',
    // Do NOT throttle with -readrate when seeking inside a non-seekable (cache / DEFLATE method=8) stream
    ...(!(isNonSeekable && start > 0)
      ? [
          '-readrate',
          mode === 'saver' ? '1.05' : '1.35',
          '-readrate_initial_burst',
          mode === 'saver' ? '18' : '45',
        ]
      : []),
  ];

  if (isNonSeekable) {
    args.push('-seekable', '0', '-i', effectiveLocalUrl);
    if (start > 0) {
      args.push('-ss', String(start));
    }
  } else {
    args.push('-fflags', '+fastseek+discardcorrupt');
    if (start > 0) {
      args.push('-noaccurate_seek', '-ss', String(start));
    }
    args.push('-i', effectiveLocalUrl);
  }

  args.push(
    '-map',
    '0:v:0',
    '-map',
    `0:a:${audioIndex}?`,
    ...(transcode
      ? [
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-tune',
          'zerolatency',
          '-crf',
          '23',
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-pix_fmt',
          'yuv420p',
          '-g',
          '48',
          '-keyint_min',
          '48',
        ]
      : ['-c:v', 'copy']),
    '-c:a',
    'aac',
    '-ac',
    '2',
    '-ar',
    '48000',
    '-b:a',
    '192k',
    '-threads',
    '0',
    '-max_muxing_queue_size',
    '1024',
    '-f',
    'hls',
    '-hls_init_time',
    start > 0 ? '0.5' : '1',
    '-hls_time',
    start > 0 ? '2' : '3',
    '-hls_list_size',
    '0',
    '-hls_flags',
    'independent_segments+temp_file',
    '-hls_segment_filename',
    'seg_%05d.ts',
    'index.m3u8'
  );

  const proc = spawn(ffmpegPath, args, { cwd: dir });
  let stderrLog = '';
  proc.stderr.on('data', (d) => {
    const msg = d.toString('utf8').trim();
    if (msg) {
      stderrLog += `${msg}\n`;
      console.error('[hls]', msg);
    }
  });

  const session = {
    sessionId,
    dir,
    proc,
    done: false,
    failed: false,
    lastTouch: Date.now(),
  };
  sessions.set(sessionId, session);

  proc.on('close', (code) => {
    session.done = true;
    if (code !== 0 && code !== null) {
      session.failed = true;
    }
  });

  proc.on('error', () => {
    session.done = true;
    session.failed = true;
  });

  // Wait until index.m3u8 & first segment are ready (typically ~0.6s-1.5s)
  const playlistPath = path.join(dir, 'index.m3u8');
  const seg0Path = path.join(dir, 'seg_00000.ts');
  const deadline = Date.now() + 75000;

  while (Date.now() < deadline) {
    if (signal?.aborted || !sessions.has(sessionId)) {
      stopHlsSession(sessionId);
      throw new Error('HLS session cancelled');
    }
    if (fs.existsSync(playlistPath) && fs.existsSync(seg0Path)) {
      return {
        sessionId,
        playlistUrl: `/api/hls/${sessionId}/index.m3u8`,
      };
    }
    if (session.failed) {
      stopHlsSession(sessionId);
      throw new Error(stderrLog.trim() || 'FFmpeg HLS failed');
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  stopHlsSession(sessionId);
  throw new Error('Timed out starting HLS stream');
}
