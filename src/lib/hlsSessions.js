import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getFfmpegBinaries, detectWorkingEncoder, detectTonemapSupport } from '@/lib/ffmpegTools';

const execFileAsync = promisify(execFile);

async function probeKeyframeStart(ffprobePath, inputUrl, requestedStart) {
  try {
    const { stdout } = await execFileAsync(
      ffprobePath,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_entries',
        'format=start_time:packet=pts_time',
        '-select_streams',
        'v:0',
        '-read_intervals',
        `${requestedStart}%+#1`,
        inputUrl,
      ],
      { timeout: 10000, maxBuffer: 1024 * 1024 }
    );
    const data = JSON.parse(stdout || '{}');
    const containerStart = Number(data.format?.start_time || 0);
    const pktPts = Number(data.packets?.[0]?.pts_time);
    if (Number.isFinite(pktPts)) {
      const relative = pktPts - (Number.isFinite(containerStart) ? containerStart : 0);
      if (relative >= 0 && relative <= requestedStart + 2) {
        return relative;
      }
    }
  } catch {
    // fallback to requestedStart
  }
  return requestedStart;
}

const HLS_ROOT = path.join(os.tmpdir(), 'streamvault-hls');
if (!fs.existsSync(HLS_ROOT)) {
  fs.mkdirSync(HLS_ROOT, { recursive: true });
}

const sessions = globalThis.__streamVaultHlsSessions || new Map();
globalThis.__streamVaultHlsSessions = sessions;
const MAX_CONCURRENT_HLS_SESSIONS = 6;
const IDLE_SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_HLS_DISK_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB cap

async function getDirSizeBytes(dirPath) {
  let total = 0;
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(dirPath, e.name);
      if (e.isFile()) {
        const st = await fs.promises.stat(p).catch(() => null);
        if (st) total += st.size;
      }
    }
  } catch {
    // ignore
  }
  return total;
}

async function sweepIdleAndDiskLimit() {
  const now = Date.now();
  for (const [id, sess] of sessions.entries()) {
    if (now - sess.lastTouch > IDLE_SESSION_TTL_MS) {
      stopHlsSession(id);
    }
  }
  // Enforce temp disk budget across active HLS sessions
  let totalBytes = 0;
  const sizes = [];
  for (const [id, sess] of sessions.entries()) {
    const sz = await getDirSizeBytes(sess.dir);
    totalBytes += sz;
    sizes.push({ id, lastTouch: sess.lastTouch, sz });
  }
  if (totalBytes > MAX_HLS_DISK_BYTES) {
    sizes.sort((a, b) => a.lastTouch - b.lastTouch);
    while (totalBytes > MAX_HLS_DISK_BYTES && sizes.length > 1) {
      const oldest = sizes.shift();
      stopHlsSession(oldest.id);
      totalBytes -= oldest.sz;
    }
  }
}

if (!globalThis.__streamVaultHlsSweeper) {
  const timer = setInterval(() => {
    sweepIdleAndDiskLimit().catch(() => {});
  }, 60 * 1000);
  timer.unref?.();
  globalThis.__streamVaultHlsSweeper = timer;
}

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
  copyAudio = false,
  fmp4 = false,
  videoCodec = '',
  isHdr = false,
  mode = 'auto',
  prevSessionId = '',
  signal = null,
}) {
  if (prevSessionId) {
    stopHlsSession(prevSessionId);
  }

  // Enforce idle sweep, disk budget, and max concurrent sessions
  await sweepIdleAndDiskLimit();
  const now = Date.now();
  if (sessions.size >= MAX_CONCURRENT_HLS_SESSIONS) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1].lastTouch - b[1].lastTouch)[0];
    if (oldest) stopHlsSession(oldest[0]);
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

  const { ffmpegPath, ffprobePath } = getFfmpegBinaries();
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

  const useFmp4 = Boolean(fmp4 && !transcode);
  const vCodecUpper = (videoCodec || '').toUpperCase();
  let videoArgs = ['-c:v', 'copy'];
  if (useFmp4 && (vCodecUpper === 'HEVC' || vCodecUpper === 'H265')) {
    videoArgs.push('-tag:v', 'hvc1');
  }
  if (transcode) {
    const encoder = await detectWorkingEncoder(ffmpegPath);
    const canTonemap = isHdr ? await detectTonemapSupport(ffmpegPath) : false;
    const vfParts = [];
    if (isHdr && canTonemap) {
      vfParts.push(
        'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv'
      );
    }
    vfParts.push("scale=w='min(1920,iw)':h=-2:force_original_aspect_ratio=decrease", 'scale=trunc(iw/2)*2:trunc(ih/2)*2', 'format=yuv420p');

    const encArgs =
      encoder === 'libx264'
        ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '23']
        : encoder === 'h264_nvenc'
        ? ['-c:v', 'h264_nvenc', '-preset', 'p1', '-rc', 'vbr', '-cq', '23']
        : ['-c:v', encoder];

    videoArgs = [
      ...encArgs,
      '-vf',
      vfParts.join(','),
      '-force_key_frames',
      'expr:gte(t,n_forced*2)',
      '-g',
      '48',
      '-keyint_min',
      '48',
    ];
  }

  const audioArgs = copyAudio
    ? ['-c:a', 'copy']
    : ['-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '192k'];

  args.push(
    '-map',
    '0:v:0',
    '-map',
    `0:a:${audioIndex}?`,
    ...videoArgs,
    ...audioArgs,
    '-threads',
    '0',
    '-max_muxing_queue_size',
    '1024',
    '-f',
    'hls',
    '-hls_playlist_type',
    'event',
    '-hls_init_time',
    start > 0 ? '0.5' : '1',
    '-hls_time',
    start > 0 ? '2' : '3',
    '-hls_list_size',
    '0',
    ...(useFmp4
      ? [
          '-hls_segment_type',
          'fmp4',
          '-hls_fmp4_init_filename',
          'init.mp4',
          '-hls_flags',
          'independent_segments+temp_file',
          '-hls_segment_filename',
          'seg_%05d.m4s',
        ]
      : [
          '-hls_flags',
          'independent_segments+temp_file',
          '-hls_segment_filename',
          'seg_%05d.ts',
        ]),
    'index.m3u8'
  );

  const proc = spawn(ffmpegPath, args, { cwd: dir });
  const keyframePromise =
    start > 0 && !transcode && !isNonSeekable
      ? probeKeyframeStart(ffprobePath, effectiveLocalUrl, start)
      : Promise.resolve(start);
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

  // Wait until index.m3u8 & first segment (and init.mp4 for fMP4) are ready
  const playlistPath = path.join(dir, 'index.m3u8');
  const initPath = path.join(dir, 'init.mp4');
  const seg0Path = path.join(dir, useFmp4 ? 'seg_00000.m4s' : 'seg_00000.ts');
  const deadline = Date.now() + 75000;

  while (Date.now() < deadline) {
    if (signal?.aborted || !sessions.has(sessionId)) {
      stopHlsSession(sessionId);
      throw new Error('HLS session cancelled');
    }
    const segReady =
      fs.existsSync(playlistPath) &&
      fs.existsSync(seg0Path) &&
      (!useFmp4 || fs.existsSync(initPath));
    if (segReady) {
      const actualStart = await keyframePromise;
      return {
        sessionId,
        playlistUrl: `/api/hls/${sessionId}/index.m3u8`,
        actualStart,
        requestedStart: start,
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
