import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let cachedBins = null;

export function getFfmpegBinaries() {
  if (cachedBins) return cachedBins;

  let ffmpegPath = 'ffmpeg';
  let ffprobePath = 'ffprobe';

  const localAppData = process.env.LOCALAPPDATA || '';
  const wingetPackages = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');

  if (fs.existsSync(wingetPackages)) {
    try {
      const dirs = fs.readdirSync(wingetPackages);
      const ffDir = dirs.find((d) => d.startsWith('Gyan.FFmpeg'));
      if (ffDir) {
        const pkgPath = path.join(wingetPackages, ffDir);
        const subDirs = fs.readdirSync(pkgPath);
        const buildDir = subDirs.find((d) => d.startsWith('ffmpeg-'));
        if (buildDir) {
          const binDir = path.join(pkgPath, buildDir, 'bin');
          const ffExe = path.join(binDir, 'ffmpeg.exe');
          const fpExe = path.join(binDir, 'ffprobe.exe');
          if (fs.existsSync(ffExe)) ffmpegPath = ffExe;
          if (fs.existsSync(fpExe)) ffprobePath = fpExe;
        }
      }
    } catch {
      // fallback to PATH
    }
  }

  cachedBins = { ffmpegPath, ffprobePath };
  return cachedBins;
}

export function getInternalUrl(requestUrl, pathnameWithQuery) {
  const port = process.env.PORT || requestUrl?.port || '3000';
  return `http://127.0.0.1:${port}${pathnameWithQuery}`;
}

const LANG_NAMES = {
  eng: 'English',
  en: 'English',
  hin: 'Hindi',
  hi: 'Hindi',
  tam: 'Tamil',
  ta: 'Tamil',
  tel: 'Telugu',
  te: 'Telugu',
  kor: 'Korean',
  ko: 'Korean',
  jpn: 'Japanese',
  ja: 'Japanese',
  mal: 'Malayalam',
  kan: 'Kannada',
  ben: 'Bengali',
  mar: 'Marathi',
  spa: 'Spanish',
  fre: 'French',
  fra: 'French',
  ger: 'German',
  deu: 'German',
  und: 'Default',
};

function formatLang(code) {
  if (!code) return '';
  const c = code.toLowerCase().trim();
  return LANG_NAMES[c] || c.toUpperCase();
}

function buildReadableTrackLabel(langName, rawTitle, fallback, channelTag = '') {
  const title = (rawTitle || '').trim();
  const hasKnownLang = Boolean(langName && langName !== 'Default');
  let base = fallback;

  if (hasKnownLang) {
    if (!title || title.toLowerCase() === langName.toLowerCase()) {
      base = langName;
    } else if (title.toLowerCase().includes(langName.toLowerCase())) {
      base = title;
    } else {
      const asciiOnly = title.replace(/[^\x20-\x7E]+/g, '').replace(/\s+/g, ' ').trim();
      base = asciiOnly && !/^[\[\]()\s.-]+$/.test(asciiOnly)
        ? `${langName} · ${asciiOnly}`
        : langName;
    }
  } else if (title) {
    base = title;
  }

  if (channelTag && !base.includes(channelTag)) {
    return `${base} (${channelTag})`;
  }
  return base;
}

export async function probeMediaTracks(inputUrl, forceNonSeekable = false) {
  const { ffprobePath } = getFfmpegBinaries();
  const isCacheStream = forceNonSeekable || inputUrl.includes('cache=1');
  const args = [
    '-v',
    'quiet',
    '-probesize',
    '10000000',
    '-analyzeduration',
    '8000000',
    ...(isCacheStream ? ['-seekable', '0'] : []),
    '-print_format',
    'json',
    '-show_streams',
    '-show_format',
    inputUrl,
  ];
  const { stdout } = await execFileAsync(ffprobePath, args, {
    timeout: 45000,
    maxBuffer: 8 * 1024 * 1024,
  });

  const data = JSON.parse(stdout || '{}');
  const streams = data.streams || [];
  const duration = Number(data.format?.duration || 0);
  const formatBitrate = Number(data.format?.bit_rate || 0);

  let video = null;
  const audioTracks = [];
  const subtitleTracks = [];
  let audioIdx = 0;
  let subIdx = 0;

  for (const s of streams) {
    const tags = s.tags || {};
    const langCode = tags.language || tags.LANGUAGE || '';
    const title = tags.title || tags.TITLE || '';
    const langName = formatLang(langCode);

    if (s.codec_type === 'video' && !video && s.disposition?.attached_pic !== 1) {
      video = {
        codec: (s.codec_name || '').toUpperCase(),
        pixFmt: (s.pix_fmt || '').toLowerCase(),
        profile: (s.profile || '').toLowerCase(),
        level: typeof s.level === 'number' ? s.level : null,
        colorTransfer: (s.color_transfer || '').toLowerCase(),
        colorPrimaries: (s.color_primaries || '').toLowerCase(),
        width: s.width || 0,
        height: s.height || 0,
        bitrate: Number(s.bit_rate || formatBitrate || 0),
      };
    } else if (s.codec_type === 'audio') {
      const ch = s.channels === 6 ? '5.1' : s.channels === 8 ? '7.1' : s.channels === 2 ? 'Stereo' : s.channels ? `${s.channels}ch` : '';
      const label = buildReadableTrackLabel(langName, title, `Audio ${audioIdx + 1}`, ch);

      audioTracks.push({
        index: audioIdx,
        streamIndex: s.index,
        codec: (s.codec_name || '').toUpperCase(),
        profile: (s.profile || '').toLowerCase(),
        sampleRate: Number(s.sample_rate || 0),
        channels: s.channels || 2,
        language: langName || 'Audio',
        code: (langCode || `A${audioIdx + 1}`).toUpperCase(),
        label,
      });
      audioIdx++;
    } else if (s.codec_type === 'subtitle') {
      const codec = (s.codec_name || '').toLowerCase();
      const isTextBased = ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'].includes(codec);
      const label = buildReadableTrackLabel(langName, title, `Subtitle ${subIdx + 1}`);
      subtitleTracks.push({
        index: subIdx,
        streamIndex: s.index,
        codec: codec.toUpperCase(),
        language: langName || 'Subtitle',
        code: (langCode || `S${subIdx + 1}`).toUpperCase(),
        label,
        isTextBased,
      });
      subIdx++;
    }
  }

  const container = (data.format?.format_name || '').toLowerCase();
  return { duration, container, video, audioTracks, subtitleTracks };
}

export async function detectWorkingEncoder(ffmpegPath) {
  if (globalThis.__streamVaultHwEncoder) {
    return globalThis.__streamVaultHwEncoder;
  }
  const candidates =
    process.platform === 'darwin'
      ? ['h264_videotoolbox', 'libx264']
      : ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'];

  for (const enc of candidates) {
    if (enc === 'libx264') {
      globalThis.__streamVaultHwEncoder = 'libx264';
      return 'libx264';
    }
    try {
      await execFileAsync(
        ffmpegPath,
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=256x144:d=0.1',
          '-frames:v',
          '1',
          '-c:v',
          enc,
          '-f',
          'null',
          '-',
        ],
        { timeout: 4000 }
      );
      globalThis.__streamVaultHwEncoder = enc;
      return enc;
    } catch {
      // try next encoder
    }
  }
  globalThis.__streamVaultHwEncoder = 'libx264';
  return 'libx264';
}

export async function detectTonemapSupport(ffmpegPath) {
  if (typeof globalThis.__streamVaultTonemap === 'boolean') {
    return globalThis.__streamVaultTonemap;
  }
  try {
    const { stdout } = await execFileAsync(ffmpegPath, ['-v', 'error', '-filters'], {
      timeout: 4000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const supported = stdout.includes('tonemap') && stdout.includes('zscale');
    globalThis.__streamVaultTonemap = supported;
    return supported;
  } catch {
    globalThis.__streamVaultTonemap = false;
    return false;
  }
}
