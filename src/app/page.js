'use client';

import { useState, useRef, useMemo, useEffect, useCallback } from 'react';
import Hls from 'hls.js';
import QRCode from 'qrcode';
import { SubtitleOverlay, TimeDisplay, SeekBar } from '@/components/PlayerTimeComponents';
import {
  IconBack,
  IconPlay,
  IconPause,
  IconVolume,
  IconMute,
  IconSeekBack10,
  IconSeekFwd10,
  IconPrev,
  IconNext,
  IconEpisodes,
  IconShare,
  IconDownload,
  IconScreen,
  IconCropMarks,
  IconStretch,
  IconPiP,
  IconAudio,
  IconCC,
  IconFullscreen,
  IconExitFullscreen,
  IconChevronUp,
  IconDoubleChevronUp,
  IconClose,
  IconHistory,
} from '@/components/PlayerIcons';
import {
  saveThumbBlob,
  loadThumbUrls,
  clearAllThumbs,
  deleteThumbBlobs,
  captureVideoWebpBlob,
  saveOfflineDownload,
  listOfflineDownloads,
  getOfflineDownloadBlob,
  deleteOfflineDownload,
} from '@/lib/historyStore';

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return 'Unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** idx).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function parseEpisodeMeta(filename = '', index = 0) {
  const clean = filename.replace(/\.[^.]+$/, '');
  const seMatch = clean.match(/S(\d{1,2})\s*[.\-_ ]*E(\d{1,3})/i);
  const seasonNum = seMatch ? Number(seMatch[1]) : 1;
  const epNumber = seMatch ? Number(seMatch[2]) : index + 1;
  const beforeSe = seMatch ? clean.slice(0, seMatch.index) : clean.replace(/\b(1080p|720p|2160p|4k|web-dl|webrip|hdrip).*$/i, '');
  const showName = beforeSe.replace(/[._-]+/g, ' ').trim() || 'Series';
  const afterSe = seMatch ? clean.slice(seMatch.index + seMatch[0].length) : '';
  const tags = afterSe
    .replace(/[._]+/g, ' ')
    .replace(/-[A-Za-z0-9]+$/, '')
    .trim();

  return {
    code: seMatch
      ? `S${seMatch[1].padStart(2, '0')}E${seMatch[2].padStart(2, '0')}`
      : `EP${String(index + 1).padStart(2, '0')}`,
    seasonNum,
    epNumber,
    epNum: String(epNumber).padStart(2, '0'),
    showName,
    tags,
    title: clean.replace(/[._]+/g, ' ').trim(),
  };
}

function detectAudioLabelFromName(filename = '') {
  const upper = filename.toUpperCase();
  const parts = [];
  if (upper.includes('HIN') || upper.includes('HINDI')) parts.push('HIN');
  if (upper.includes('ENG') || upper.includes('ENGLISH')) parts.push('ENG');
  if (upper.includes('KOR') || upper.includes('KOREAN')) parts.push('KOR');
  if (upper.includes('DDP5.1') || upper.includes('DDP5 1') || upper.includes('5.1')) {
    parts.push('5.1');
  } else if (upper.includes('DDP2.0') || upper.includes('DDP2 0')) {
    parts.push('DDP 2.0');
  } else if (upper.includes('AAC')) {
    parts.push('AAC');
  }
  return parts.length > 0 ? parts.join(' · ') : 'Default Audio';
}

function buildZipEntryUrl(sourceUrl, entry, asVtt = false) {
  const params = new URLSearchParams({
    url: sourceUrl,
    offset: String(entry.localHeaderOffset),
    compSize: String(entry.compressedSize),
    uncompSize: String(entry.uncompressedSize),
    method: String(entry.compressionMethod),
    name: entry.shortName || entry.name,
  });
  if (asVtt) params.set('vtt', '1');
  return `/api/zip-stream?${params.toString()}`;
}

function srtTextToVtt(srtText) {
  const normalized = srtText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const converted = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${converted}`;
}

function parseVttTime(ts) {
  const parts = ts.trim().replace(',', '.').split(':');
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  return 0;
}

function parseVttCues(vttText) {
  if (!vttText) return [];
  const blocks = vttText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter(Boolean);
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const [startStr, endStr] = lines[timeLineIdx].split('-->');
    const start = parseVttTime(startStr);
    const end = parseVttTime((endStr || '').trim().split(/\s+/)[0]);
    const text = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '');
    if (text && Number.isFinite(start) && Number.isFinite(end)) {
      cues.push({ start, end, text });
    }
  }
  return cues;
}

function findCueAtTime(cues, time) {
  if (!cues || cues.length === 0) return '';
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid];
    if (time < c.start) {
      hi = mid - 1;
    } else if (time > c.end) {
      lo = mid + 1;
    } else {
      return c.text;
    }
  }
  // Fallback linear scan nearby in case cues slightly overlap
  for (let i = Math.max(0, lo - 3); i < Math.min(cues.length, lo + 3); i++) {
    if (time >= cues[i].start && time <= cues[i].end) return cues[i].text;
  }
  return '';
}

const PLAYBACK_MODES = ['direct', 'remux', 'audio_transcode', 'full_transcode'];
const PLAYABLE_AUDIO_ALLOWLIST = new Set(['AAC', 'MP3', 'OPUS', 'VORBIS', 'FLAC']);
const HLS_COPY_AUDIO_ALLOWLIST = new Set(['AAC', 'MP3']);

function buildVideoCodecMime(video) {
  if (!video?.codec) return '';
  const c = video.codec.toUpperCase();
  const prof = (video.profile || '').toLowerCase();
  const pixFmt = (video.pixFmt || '').toLowerCase();
  const is10Bit = pixFmt.includes('10') || prof.includes('10');
  const lvl = typeof video.level === 'number' && video.level > 0 ? video.level : null;

  if (c === 'H264' || c === 'AVC1') {
    if (is10Bit) return 'avc1.6E0028';
    const profHex = prof.includes('baseline')
      ? '42E0'
      : prof.includes('main')
      ? '4D40'
      : '6400';
    const lvlHex = lvl ? lvl.toString(16).toUpperCase().padStart(2, '0') : '28';
    return `avc1.${profHex}${lvlHex}`;
  }
  if (c === 'HEVC' || c === 'H265') {
    const lvlNum = lvl && lvl > 10 ? lvl : 93;
    return is10Bit ? `hvc1.2.4.L${lvlNum}.B0` : `hvc1.1.6.L${lvlNum}.B0`;
  }
  if (c === 'AV1' || c === 'AV01') {
    return is10Bit ? 'av01.0.08M.10' : 'av01.0.08M.08';
  }
  if (c === 'VP9') {
    return is10Bit ? 'vp09.02.41.10' : 'vp09.00.41.08';
  }
  if (c === 'VP8') return 'vp8';
  return '';
}

function buildAudioCodecMime(audio) {
  if (!audio?.codec) return '';
  const c = audio.codec.toUpperCase();
  if (c === 'AAC') {
    const prof = (audio.profile || '').toLowerCase();
    return prof.includes('he-aac') ? 'mp4a.40.5' : 'mp4a.40.2';
  }
  if (c === 'MP3') return 'mp3';
  if (c === 'OPUS') return 'opus';
  if (c === 'VORBIS') return 'vorbis';
  if (c === 'FLAC') return 'flac';
  return '';
}

function canPlayCodecMime(videoEl, containerMime, codecMime) {
  const fullMime = codecMime ? `${containerMime}; codecs="${codecMime}"` : containerMime;
  const mseOk =
    typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function'
      ? MediaSource.isTypeSupported(fullMime)
      : false;
  const elOk = Boolean(videoEl?.canPlayType?.(fullMime));
  return mseOk || elOk;
}

function choosePlaybackMode({
  probedData,
  mediaInfo,
  audioIndex = 0,
  videoEl,
  useSeekCache = false,
  failedModes = new Set(),
}) {
  const video = probedData?.video || null;
  const audio = probedData?.audioTracks?.[audioIndex] || probedData?.audioTracks?.[0] || null;
  const vCodec = (video?.codec || '').toUpperCase();
  const aCodec = (audio?.codec || '').toUpperCase();
  const container = (probedData?.container || '').toLowerCase();
  const pixFmt = (video?.pixFmt || '').toLowerCase();
  const prof = (video?.profile || '').toLowerCase();
  const is10Bit = pixFmt.includes('10') || prof.includes('10');
  const isHdr =
    video?.colorTransfer === 'smpte2084' || video?.colorTransfer === 'arib-std-b67';

  const vMime = buildVideoCodecMime(video);
  const aMime = buildAudioCodecMime(audio);
  const isFmp4Codec = vCodec === 'HEVC' || vCodec === 'H265' || vCodec === 'AV1' || vCodec === 'AV01' || vCodec === 'VP9';
  const isNativeContainer =
    container.includes('mp4') ||
    container.includes('mov') ||
    container.includes('webm') ||
    container.includes('ogg');
  const nativeMime = container.includes('webm') ? 'video/webm' : 'video/mp4';

  const audioPlayableDirect = !audio || (PLAYABLE_AUDIO_ALLOWLIST.has(aCodec) && (!aMime || canPlayCodecMime(videoEl, nativeMime, aMime)));
  const videoPlayableDirect = Boolean(
    vMime &&
      !(vCodec === 'H264' && is10Bit) &&
      canPlayCodecMime(videoEl, nativeMime, vMime)
  );

  const hlsMime = isFmp4Codec ? 'video/mp4' : 'video/mp2t';
  const videoPlayableInHls = Boolean(
    vMime &&
      !(vCodec === 'H264' && is10Bit) &&
      (vCodec === 'H264' || vCodec === 'AVC1' || isFmp4Codec) &&
      canPlayCodecMime(videoEl, hlsMime, vMime)
  );
  const audioCopyableInHls =
    !audio ||
    (HLS_COPY_AUDIO_ALLOWLIST.has(aCodec) &&
      (audio.channels || 2) <= 2 &&
      (!aMime || canPlayCodecMime(videoEl, hlsMime, aMime)));

  for (const mode of PLAYBACK_MODES) {
    if (failedModes.has(mode)) continue;
    if (mode === 'direct') {
      if (!useSeekCache && audioIndex === 0 && isNativeContainer && videoPlayableDirect && audioPlayableDirect) {
        return { mode: 'direct', fmp4: false, copyAudio: true, videoCodec: vCodec, isHdr };
      }
    } else if (mode === 'remux') {
      if (videoPlayableInHls && audioCopyableInHls) {
        return { mode: 'remux', fmp4: isFmp4Codec, copyAudio: true, videoCodec: vCodec, isHdr };
      }
    } else if (mode === 'audio_transcode') {
      if (videoPlayableInHls) {
        return { mode: 'audio_transcode', fmp4: isFmp4Codec, copyAudio: false, videoCodec: vCodec, isHdr };
      }
    } else if (mode === 'full_transcode') {
      return { mode: 'full_transcode', fmp4: false, copyAudio: false, videoCodec: vCodec, isHdr };
    }
  }

  return { mode: 'full_transcode', fmp4: false, copyAudio: false, videoCodec: vCodec, isHdr };
}

export default function OttPlayerPage() {
  // Source & Media State
  const [urlInput, setUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [mediaInfo, setMediaInfo] = useState(null);
  const [entries, setEntries] = useState([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [useSeekCache, setUseSeekCache] = useState(false);
  const [cacheStatus, setCacheStatus] = useState(null);

  // Playback State
  const [playing, setPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [showSpinner, setShowSpinner] = useState(false);
  const spinnerTimerRef = useRef(null);
  const [duration, setDuration] = useState(0);
  const playbackTimeRef = useRef({ currentTime: 0, bufferedEnd: 0 });
  const playbackListenersRef = useRef(new Set());
  const playbackTimeStore = useMemo(
    () => ({
      subscribe: (cb) => {
        playbackListenersRef.current.add(cb);
        return () => playbackListenersRef.current.delete(cb);
      },
      getSnapshot: () => playbackTimeRef.current,
    }),
    []
  );
  const notifyPlaybackTime = useCallback((currentTime, bufferedEnd) => {
    const prev = playbackTimeRef.current;
    if (prev.currentTime === currentTime && prev.bufferedEnd === bufferedEnd) return;
    playbackTimeRef.current = { currentTime, bufferedEnd };
    playbackListenersRef.current.forEach((cb) => cb());
  }, []);
  useEffect(() => {
    if (spinnerTimerRef.current) {
      clearTimeout(spinnerTimerRef.current);
      spinnerTimerRef.current = null;
    }
    if (isBuffering) {
      spinnerTimerRef.current = setTimeout(() => setShowSpinner(true), 200);
    } else {
      setShowSpinner(false);
    }
    return () => {
      if (spinnerTimerRef.current) {
        clearTimeout(spinnerTimerRef.current);
        spinnerTimerRef.current = null;
      }
    };
  }, [isBuffering]);
  const thumbCaptureInFlightRef = useRef(false);
  const lastThumbAttemptAtRef = useRef(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [autoSkip, setAutoSkip] = useState(true);

  // Seek Pill Overlay (Image 2 style)
  const [seekOverlay, setSeekOverlay] = useState(null); // { time, deltaLabel }

  // OTT Menus & Controls State
  const [controlsVisible, setControlsVisible] = useState(true);
  const [activeMenu, setActiveMenu] = useState(null); // 'audio' | 'screen' | 'quality' | 'subtitles' | 'episodes' | null
  const [toast, setToast] = useState('');

  // Real Audio / Video / Subtitle Properties
  const [dialogueBoost, setDialogueBoost] = useState(false);
  const [enhanceVideo, setEnhanceVideo] = useState(false);
  const [probedInfo, setProbedInfo] = useState(null); // { duration, video, audioTracks, subtitleTracks }
  const [probingTracks, setProbingTracks] = useState(false);
  const [selectedAudioIdx, setSelectedAudioIdx] = useState(0);
  const [useTransmux, setUseTransmux] = useState(false);
  const [forceTranscode, setForceTranscode] = useState(false);
  const [playbackMode, setPlaybackMode] = useState('direct'); // 'direct' | 'remux' | 'audio_transcode' | 'full_transcode'
  const [hlsOptions, setHlsOptions] = useState({ copyAudio: false, fmp4: false, videoCodec: '', isHdr: false });
  const [probeReady, setProbeReady] = useState(false);
  const failedModesRef = useRef(new Set());
  const [transmuxOffset, setTransmuxOffset] = useState(0);
  const [hlsSessionStart, setHlsSessionStart] = useState(0);
  const transmuxOffsetRef = useRef(0);
  useEffect(() => {
    transmuxOffsetRef.current = transmuxOffset;
  }, [transmuxOffset]);
  const edgeWaitTimerRef = useRef(null);
  const seekSeqRef = useRef(0);
  const [detectedResolution, setDetectedResolution] = useState('');
  const [screenFit, setScreenFit] = useState('Fit');
  const [aspectRatio, setAspectRatio] = useState('Default');
  const [cropRatio, setCropRatio] = useState('None');
  const [subtitleEnabled, setSubtitleEnabled] = useState(true);
  const [showSubStyle, setShowSubStyle] = useState(false);
  const [subFont, setSubFont] = useState('Default');
  const [subFontSize, setSubFontSize] = useState(115);
  const [subBgOpacity, setSubBgOpacity] = useState(0);
  const [subShadowBlur, setSubShadowBlur] = useState(0);
  const [subOutlineWidth, setSubOutlineWidth] = useState(2.5);
  const [subFromBottom, setSubFromBottom] = useState(0);
  const [liveBadge, setLiveBadge] = useState(null); // { prefix: 'SPD' | 'SCR' | 'VOL' | 'AUD', value: string }
  const [customSubTrack, setCustomSubTrack] = useState(null); // { name, url }
  const [selectedSubUrl, setSelectedSubUrl] = useState('');
  const [parsedCues, setParsedCues] = useState([]);
  const [loadingSubs, setLoadingSubs] = useState(false);
  const [watchHistory, setWatchHistory] = useState([]);
  const [historyThumbs, setHistoryThumbs] = useState({}); // { [url]: objectUrl }
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historySelectMode, setHistorySelectMode] = useState(false);
  const [selectedHistoryUrls, setSelectedHistoryUrls] = useState([]);
  // Dashboard, Multi-Link Playlist, Watch Party, Cloud Sync, PWA
  const [inputMode, setInputMode] = useState('single'); // 'single' | 'playlist'
  const [playlistInput, setPlaylistInput] = useState('');
  const [trendingItems, setTrendingItems] = useState([]);
  const [dashSearch, setDashSearch] = useState('');
  const [historyMetaMap, setHistoryMetaMap] = useState({});
  const [watchlist, setWatchlist] = useState([]);
  const [installPrompt, setInstallPrompt] = useState(null);
  const [isStandalone, setIsStandalone] = useState(false);
  const [installModalOpen, setInstallModalOpen] = useState(false);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [syncCode, setSyncCode] = useState('');
  const [syncPin, setSyncPin] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMsg, setSyncMsg] = useState('');
  const [activeDownload, setActiveDownload] = useState(null); // { label, loaded, total, pct }
  const downloadAbortRef = useRef(null);
  const [offlineDownloads, setOfflineDownloads] = useState([]);
  const [dashFilter, setDashFilter] = useState('all'); // 'all' | 'watchlist' | 'zip' | 'offline'
  const activeOfflineUrlRef = useRef('');
  const [hoverSeek, setHoverSeek] = useState(null); // { pct, time }
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [volHudPct, setVolHudPct] = useState(null); // number | null for vertical HUD
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [forceLandscape, setForceLandscape] = useState(false);
  const forceLandscapeRef = useRef(false);
  const [bufferMode, setBufferMode] = useState('auto'); // 'auto' (~2m smooth) | 'saver' (~45s data saver)
  const [pendingVisualTime, setPendingVisualTime] = useState(null);
  const [downloadChoice, setDownloadChoice] = useState('current'); // 'current' | 'zip' | 'ep:<index>'
  const [dlDropdownOpen, setDlDropdownOpen] = useState(false);
  const [shareQrDataUrl, setShareQrDataUrl] = useState('');
  const [touchSeekZone, setTouchSeekZone] = useState(null); // { side: 'left' | 'right', seconds: number }
  const [seekBtnKick, setSeekBtnKick] = useState({ back: 0, fwd: 0 });
  const [btnKick, setBtnKick] = useState({});
  const kickBtn = useCallback((id) => {
    setBtnKick((prev) => ({ ...prev, [id]: (prev[id] || 0) + 1 }));
  }, []);
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [seriesMeta, setSeriesMeta] = useState({ checked: false, showName: '', map: {} });
  const [epFrameThumbs, setEpFrameThumbs] = useState({});
  const [epProgress, setEpProgress] = useState({});

  const stageRef = useRef(null);
  const videoRef = useRef(null);
  const seekBarRef = useRef(null);
  const subFileInputRef = useRef(null);
  const hideTimerRef = useRef(null);
  const seekTimerRef = useRef(null);
  const liveBadgeTimerRef = useRef(null);
  const toastTimerRef = useRef(null);
  const volHudTimerRef = useRef(null);
  const audioCtxRef = useRef(null);
  const boostFilterRef = useRef(null);
  const connectedVideoRef = useRef(null);
  const pendingRestoreTimeRef = useRef(0);
  const nativeSeekWatchdogRef = useRef(null);
  const thumbCanvasRef = useRef(null);
  const lastProgressWriteRef = useRef(0);
  const seekAccumRef = useRef(0);
  const sessionBrightThumbRef = useRef(false);
  const pendingSeekAbortRef = useRef(null);
  const knownDurationRef = useRef(0);
  const transmuxSeekTimerRef = useRef(null);
  const virtualSeekBaseRef = useRef(null);
  const hlsRef = useRef(null);
  const hlsSessionIdRef = useRef('');
  const bufferModeRef = useRef('auto');
  const manualBufferLockRef = useRef(false);
  const autoSwitchedSaverRef = useRef(false);
  const stallTimesRef = useRef([]);
  const lastUserSeekAtRef = useRef(0);
  const lastIntendedSeekRef = useRef({ time: 0, at: 0 });
  const isScrubbingRef = useRef(false);
  const seekingCacheRef = useRef(false);
  const pendingVisualTimerRef = useRef(null);
  const touchSeekTimerRef = useRef(null);
  const touchSeekRef = useRef(null);
  const singleTapTimerRef = useRef(null);
  const lastTapRef = useRef({ time: 0, side: null });
  const lastTouchTimeRef = useRef(0);
  const touchDragRef = useRef(null);
  const autoLoadedQueryRef = useRef(false);
  const subStartSecRef = useRef(0);
  const netRetryRef = useRef(0);
  const epFrameThumbsRef = useRef({});
  const pushedPlayerHistoryRef = useRef(false);
  const epListRef = useRef(null);
  const activeEpCardRef = useRef(null);
  const drawerElRef = useRef(null);
  const drawerDragRef = useRef({
    active: false,
    pointerId: null,
    startY: 0,
    lastY: 0,
    lastTime: 0,
    vy: 0,
    baseY: 0,
    currentY: 0,
    rafId: 0,
  });

  const showToast = useCallback((msg) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(''), 3200);
  }, []);

  const playableEntries = useMemo(
    () =>
      entries
        .filter((e) => e.kind === 'video' || e.kind === 'audio')
        .map((item, idx) => ({
          ...item,
          meta: parseEpisodeMeta(item.shortName || item.name, idx),
          globalIndex: idx,
        })),
    [entries]
  );

  const subtitleEntries = useMemo(
    () => entries.filter((e) => e.kind === 'subtitle'),
    [entries]
  );

  const activeEntry =
    mediaInfo?.kind === 'zip' || mediaInfo?.kind === 'playlist'
      ? playableEntries[activeIndex] || null
      : null;

  const activeFilename = activeEntry
    ? activeEntry.shortName || activeEntry.name
    : mediaInfo?.filename || '';

  const baseStreamPath = useMemo(() => {
    if (!mediaInfo) return '';
    if (mediaInfo.kind === 'zip') {
      if (!activeEntry) return '';
      return buildZipEntryUrl(mediaInfo.url, activeEntry, false);
    }
    if (mediaInfo.kind === 'playlist') {
      if (!activeEntry?.directUrl) return '';
      return `/api/proxy?url=${encodeURIComponent(activeEntry.directUrl)}&name=${encodeURIComponent(
        activeEntry.shortName || activeEntry.name || 'video.mp4'
      )}`;
    }
    const cacheParam = useSeekCache ? '&cache=1' : '';
    return `/api/proxy?url=${encodeURIComponent(mediaInfo.url)}&name=${encodeURIComponent(
      mediaInfo.filename || 'video.mp4'
    )}${cacheParam}`;
  }, [mediaInfo, activeEntry, useSeekCache]);

  const isHlsMode = Boolean(
    baseStreamPath &&
      (mediaInfo?.kind === 'hls' || (probeReady && (useTransmux || forceTranscode)))
  );

  const streamUrl = useMemo(() => {
    if (mediaInfo?.kind === 'offline') return mediaInfo.url;
    if (!baseStreamPath || isHlsMode) return '';
    if (mediaInfo?.kind !== 'hls' && !probeReady) return '';
    return baseStreamPath;
  }, [baseStreamPath, isHlsMode, mediaInfo, probeReady]);

  // Manage hls.js MSE playback for YouTube-grade instant seeking & buffer control
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !isHlsMode || !baseStreamPath) return;

    let cancelled = false;
    const ac = new AbortController();
    setIsBuffering(true);

    const stopCurrentHls = () => {
      if (hlsRef.current) {
        try {
          hlsRef.current.destroy();
        } catch {
          // ignore
        }
        hlsRef.current = null;
      }
    };

    const attachPlaylist = (playlistUrl, startPosition = 0) => {
      if (cancelled || !videoRef.current) return;
      stopCurrentHls();

      if (Hls.isSupported()) {
        const mode = bufferModeRef.current;
        const hls = new Hls({
          maxBufferLength: mode === 'saver' ? 45 : 120,
          maxMaxBufferLength: mode === 'saver' ? 60 : 180,
          backBufferLength: 90,
          enableWorker: true,
          startFragPrefetch: true,
          lowLatencyMode: false,
          maxBufferHole: 0.5,
          nudgeOffset: 0.2,
          nudgeMaxRetry: 5,
          fragLoadingTimeOut: 30000,
          manifestLoadingTimeOut: 20000,
          startPosition: Number.isFinite(startPosition) && startPosition > 0 ? startPosition : -1,
        });
        hlsRef.current = hls;
        hls.loadSource(playlistUrl);
        hls.attachMedia(videoRef.current);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (cancelled) return;
          videoRef.current?.play().catch(() => {});
        });

        hls.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
          if (cancelled) return;
          const levelDur = data?.details?.totalduration;
          if (Number.isFinite(levelDur) && levelDur > 5) {
            const fullDur = transmuxOffset + levelDur;
            if (fullDur > knownDurationRef.current) {
              knownDurationRef.current = fullDur;
              setDuration(fullDur);
            }
          }
        });

        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          if (cancelled || seekingCacheRef.current) return;
          if (videoRef.current && videoRef.current.readyState >= 3) {
            setIsBuffering(false);
          }
        });

        let mediaRecoveries = 0;
        let netRecoveries = 0;
        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data?.fatal || cancelled) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 2) {
            mediaRecoveries++;
            hls.recoverMediaError();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            const curPos = transmuxOffsetRef.current + (videoRef.current?.currentTime || 0);
            if (!advancePlaybackModeFallback(curPos)) {
              setIsBuffering(false);
              showToast('Stream playback failed — unsupported browser codec');
            }
          } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRecoveries < 3) {
            netRecoveries++;
            setTimeout(() => {
              if (!cancelled && hlsRef.current === hls) {
                hls.startLoad();
              }
            }, 400);
          } else {
            setIsBuffering(false);
            showToast('Stream interrupted — tap play or seek slightly to resume');
          }
        });
      } else if (videoRef.current.canPlayType('application/vnd.apple.mpegurl')) {
        videoRef.current.src = playlistUrl;
        videoRef.current.play().catch(() => {});
      }
    };

    (async () => {
      if (mediaInfo?.kind === 'hls' && !useTransmux && !forceTranscode) {
        attachPlaylist(mediaInfo.url);
        return;
      }

      let hlsStarted = false;
      for (let attempt = 0; attempt < 3 && !cancelled && !ac.signal.aborted; attempt++) {
        try {
          const res = await fetch('/api/hls/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: ac.signal,
            body: JSON.stringify({
              streamPath: baseStreamPath,
              audioIndex: selectedAudioIdx,
              start: Math.floor(hlsSessionStart),
              transcode: forceTranscode,
              copyAudio: hlsOptions.copyAudio,
              fmp4: hlsOptions.fmp4,
              videoCodec: hlsOptions.videoCodec,
              isHdr: hlsOptions.isHdr,
              mode: bufferModeRef.current,
              prevSessionId: hlsSessionIdRef.current,
            }),
          });
          const data = await res.json();
          if (!res.ok || !data?.playlistUrl) {
            throw new Error(data?.error || 'HLS start failed');
          }
          if (cancelled) {
            fetch(`/api/hls/start?sessionId=${encodeURIComponent(data.sessionId)}`, {
              method: 'DELETE',
            }).catch(() => {});
            return;
          }
          hlsSessionIdRef.current = data.sessionId;
          const actualStart =
            typeof data.actualStart === 'number' && Number.isFinite(data.actualStart)
              ? data.actualStart
              : hlsSessionStart;
          const reqStart =
            typeof data.requestedStart === 'number' && Number.isFinite(data.requestedStart)
              ? data.requestedStart
              : hlsSessionStart;
          setTransmuxOffset(actualStart);
          const startPos = Math.max(0, reqStart - actualStart);
          attachPlaylist(data.playlistUrl, startPos);
          hlsStarted = true;
          break;
        } catch (err) {
          if (cancelled || ac.signal.aborted) return;
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          if (!hlsStarted) {
            setIsBuffering(false);
            showToast(err?.message || 'Stream load failed');
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
      stopCurrentHls();
    };
  }, [baseStreamPath, isHlsMode, mediaInfo, useTransmux, forceTranscode, hlsOptions, selectedAudioIdx, hlsSessionStart, showToast]);

  // Probe BEFORE attaching video when container/codec is uncertain, then pick cheapest mode
  useEffect(() => {
    if (!baseStreamPath) {
      setProbedInfo(null);
      setProbeReady(false);
      return;
    }
    let cancelled = false;
    failedModesRef.current = new Set();
    setProbingTracks(true);
    setProbeReady(mediaInfo?.kind === 'hls');
    setIsBuffering(true);
    setProbedInfo(null);
    setSelectedAudioIdx(0);
    setUseTransmux(false);
    setForceTranscode(false);
    setPlaybackMode('direct');
    setHlsOptions({ copyAudio: false, fmp4: false, videoCodec: '', isHdr: false });
    setTransmuxOffset(0);
    setHlsSessionStart(0);

    fetch('/api/media-tracks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        streamPath: baseStreamPath,
        directUrl: mediaInfo?.kind !== 'zip' ? mediaInfo?.url : '',
        supportsRange: mediaInfo?.supportsRange !== false,
      }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data && !data.error) {
          setProbedInfo(data);
          const v = videoRef.current;
          const decision = choosePlaybackMode({
            probedData: data,
            mediaInfo,
            audioIndex: 0,
            videoEl: v,
            useSeekCache,
            failedModes: failedModesRef.current,
          });
          setPlaybackMode(decision.mode);
          setHlsOptions({
            copyAudio: decision.copyAudio,
            fmp4: decision.fmp4,
            videoCodec: decision.videoCodec,
            isHdr: decision.isHdr,
          });
          if (decision.mode !== 'direct') {
            const recentSeek =
              Date.now() - lastIntendedSeekRef.current.at < 25000
                ? lastIntendedSeekRef.current.time
                : 0;
            const pos = Math.floor(
              pendingRestoreTimeRef.current > 0
                ? pendingRestoreTimeRef.current
                : recentSeek > 0
                ? recentSeek
                : v
                ? v.currentTime || 0
                : 0
            );
            pendingRestoreTimeRef.current = 0;
            setTransmuxOffset(pos);
            setHlsSessionStart(pos);
            setForceTranscode(decision.mode === 'full_transcode');
            setUseTransmux(true);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          setProbingTracks(false);
          setProbeReady(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [baseStreamPath]);

  const availableSubTracks = useMemo(() => {
    const list = [];
    if (customSubTrack) list.push(customSubTrack);
    if (mediaInfo?.kind === 'zip') {
      for (const s of subtitleEntries) {
        list.push({
          name: s.shortName || s.name,
          url: buildZipEntryUrl(mediaInfo.url, s, true),
        });
      }
    }
    if (probedInfo?.subtitleTracks?.length && baseStreamPath) {
      for (const s of probedInfo.subtitleTracks) {
        if (!s.isTextBased) continue;
        list.push({
          name: `${s.label} (${s.codec})`,
          code: s.code,
          url: `/api/extract-sub?streamPath=${encodeURIComponent(
            baseStreamPath
          )}&subIndex=${s.index}`,
        });
      }
    }
    return list;
  }, [customSubTrack, subtitleEntries, mediaInfo, probedInfo, baseStreamPath]);

  const unsupportedSubTracks = useMemo(() => {
    if (!probedInfo?.subtitleTracks?.length) return [];
    return probedInfo.subtitleTracks
      .filter((s) => !s.isTextBased)
      .map((s) => ({
        key: `unsup-${s.index}-${s.codec}`,
        name: `${s.label} (${s.codec || 'IMAGE'})`,
      }));
  }, [probedInfo]);

  const activeSubTrack = useMemo(() => {
    if (availableSubTracks.length === 0) return null;
    if (selectedSubUrl) {
      const baseSelected = selectedSubUrl.split('&start=')[0];
      const found = availableSubTracks.find((t) => t.url === baseSelected);
      if (found) return { ...found, url: selectedSubUrl };
    }
    if (activeEntry) {
      const base = activeEntry.shortName.replace(/\.[^.]+$/, '').toLowerCase();
      const matched = availableSubTracks.find((t) =>
        t.name.replace(/\.[^.]+$/, '').toLowerCase() === base
      );
      if (matched) return matched;
    }
    return availableSubTracks[0];
  }, [availableSubTracks, selectedSubUrl, activeEntry]);

  const activeAudioLabel = useMemo(() => {
    const tracks = probedInfo?.audioTracks || [];
    if (tracks.length > 0) {
      const found = tracks.find((t) => t.index === selectedAudioIdx) || tracks[0];
      return found.code || found.label;
    }
    return detectAudioLabelFromName(activeFilename);
  }, [probedInfo, selectedAudioIdx, activeFilename]);

  // Stream-read active subtitle VTT cues incrementally so cues appear immediately
  useEffect(() => {
    if (!subtitleEnabled || !activeSubTrack?.url) {
      setParsedCues([]);
      setLoadingSubs(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setLoadingSubs(true);
    setParsedCues([]);

    (async () => {
      try {
        let fetchUrl = activeSubTrack.url;
        if (fetchUrl.startsWith('/api/extract-sub') && !fetchUrl.includes('&start=')) {
          const v = videoRef.current;
          const livePos =
            pendingRestoreTimeRef.current > 0
              ? pendingRestoreTimeRef.current
              : transmuxOffset > 0
              ? transmuxOffset + (v?.currentTime || 0)
              : v?.currentTime || 0;
          if (livePos > 30) {
            const startVal = Math.max(0, Math.floor(livePos - 15));
            fetchUrl = `${fetchUrl}&start=${startVal}`;
            subStartSecRef.current = startVal;
          } else {
            subStartSecRef.current = 0;
          }
        } else {
          const m = fetchUrl.match(/[?&]start=(\d+)/);
          subStartSecRef.current = m ? Number(m[1]) : 0;
        }
        const res = await fetch(fetchUrl, { signal: controller.signal });
        if (!res.ok || !res.body) {
          if (!cancelled) setLoadingSubs(false);
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let accumulated = '';
        let lastParseAt = 0;
        let parsedFirstChunk = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          accumulated += decoder.decode(value, { stream: true });
          const now = performance.now();
          if (!parsedFirstChunk || now - lastParseAt > 1200) {
            parsedFirstChunk = true;
            lastParseAt = now;
            setParsedCues(parseVttCues(accumulated));
          }
        }

        if (!cancelled) {
          accumulated += decoder.decode();
          setParsedCues(parseVttCues(accumulated));
        }
      } catch {
        // aborted or network error
      } finally {
        if (!cancelled) setLoadingSubs(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [subtitleEnabled, activeSubTrack]);

  // Auto-play directly from ?url=... OR restore active session across page refresh
  useEffect(() => {
    if (autoLoadedQueryRef.current) return;
    autoLoadedQueryRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const sharedUrl = (params.get('url') || '').trim();
    if (sharedUrl && /^https?:\/\//i.test(sharedUrl)) {
      const sharedEp = Number(params.get('ep') || '0');
      const sharedTime = Number(params.get('t') || '0');
      loadStreamFromUrl(
        sharedUrl,
        Number.isFinite(sharedEp) && sharedEp >= 0 ? sharedEp : 0,
        Number.isFinite(sharedTime) && sharedTime >= 0 ? sharedTime : 0
      );
      return;
    }

    try {
      const rawSess = sessionStorage.getItem('streamvault_active_session');
      if (!rawSess) return;
      const sess = JSON.parse(rawSess);
      if (sess?.url && /^https?:\/\//i.test(sess.url)) {
        loadStreamFromUrl(
          sess.url,
          Number.isFinite(Number(sess.ep)) ? Number(sess.ep) : 0,
          Number.isFinite(Number(sess.t)) ? Number(sess.t) : 0
        );
      }
    } catch {
      // ignore
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Register PWA Service Worker, Install prompt, and local Watchlist/SyncCode
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => reg.update().catch(() => {}))
        .catch(() => {});
    }
    const standalone =
      window.matchMedia?.('(display-mode: standalone)')?.matches ||
      window.navigator?.standalone === true;
    setIsStandalone(Boolean(standalone));
    const onBip = (e) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', onBip);
    try {
      const wl = JSON.parse(localStorage.getItem('streamvault_watchlist') || '[]');
      if (Array.isArray(wl)) setWatchlist(wl);
      const sc = localStorage.getItem('streamvault_sync_code') || '';
      if (sc) setSyncCode(sc);
    } catch {
      // ignore
    }
    listOfflineDownloads().then((rows) => setOfflineDownloads(rows));
    return () => window.removeEventListener('beforeinstallprompt', onBip);
  }, []);

  // Enrich Continue Watching cards when on Launcher
  useEffect(() => {
    if (mediaInfo) return;
    let cancelled = false;
    const toEnrich = watchHistory.slice(0, 8).filter((h) => !historyMetaMap[h.url]);
    for (const item of toEnrich) {
      const q = (item.title || '')
        .replace(/S\d{1,2}E\d{1,3}.*/i, '')
        .replace(/\b(1080p|720p|480p|4k|web-dl|x264|x265|hevc|hindi|eng)\b.*/i, '')
        .trim();
      if (q.length < 2) continue;
      fetch(`/api/series-meta?q=${encodeURIComponent(q)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!cancelled && d?.matched) {
            setHistoryMetaMap((prev) => ({ ...prev, [item.url]: d }));
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [mediaInfo, watchHistory, historyMetaMap]);

  // Generate QR code for StreamVault direct-play Share link
  useEffect(() => {
    if (activeMenu !== 'share' || !mediaInfo?.url) {
      return;
    }
    const sp = new URLSearchParams({ url: mediaInfo.url });
    if (mediaInfo.kind === 'zip' || mediaInfo.kind === 'playlist') sp.set('ep', String(activeIndex));
    const sharePlayUrl = `${window.location.origin}/?${sp.toString()}`;
    let cancelled = false;
    QRCode.toDataURL(sharePlayUrl, {
      width: 220,
      margin: 2,
      color: { dark: '#0a0b10', light: '#ffffff' },
    })
      .then((dataUrl) => {
        if (!cancelled) setShareQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setShareQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [activeMenu, mediaInfo, activeIndex]);

  // Media Session API (lock-screen & Bluetooth headphone controls)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !mediaInfo) {
      return;
    }
    const title = activeEntry?.meta?.title || mediaInfo.filename || 'StreamVault';
    const artworkSrc = seriesMeta?.poster || '';
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist: activeEntry?.meta?.code || 'StreamVault OTT Player',
        album: seriesMeta?.showName || 'StreamVault',
        ...(artworkSrc ? { artwork: [{ src: artworkSrc, sizes: '210x295', type: 'image/jpeg' }] } : {}),
      });
      navigator.mediaSession.setActionHandler('play', () => videoRef.current?.play().catch(() => {}));
      navigator.mediaSession.setActionHandler('pause', () => videoRef.current?.pause());
      navigator.mediaSession.setActionHandler('seekbackward', () => seekBy(-10));
      navigator.mediaSession.setActionHandler('seekforward', () => seekBy(10));
      navigator.mediaSession.setActionHandler('previoustrack', activeIndex > 0 ? goPrevEpisode : null);
      navigator.mediaSession.setActionHandler(
        'nexttrack',
        activeIndex + 1 < playableEntries.length ? goNextEpisode : null
      );
    } catch {
      // ignore if browser restricts mediaSession handlers
    }
  }, [mediaInfo, activeEntry, seriesMeta, activeIndex, playableEntries.length]);

  // Load Watch History from localStorage & migrate away any legacy base64 thumbs
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('streamvault_history') || '[]');
      if (Array.isArray(saved)) {
        const cleaned = saved.map(({ thumbnail, ...rest }) => rest);
        setWatchHistory(cleaned);
        if (saved.some((s) => s.thumbnail)) {
          localStorage.setItem('streamvault_history', JSON.stringify(cleaned));
        }
      }
    } catch {
      // ignore
    }
  }, []);

  // Load async WebP Blob thumbnails from IndexedDB when on launcher
  useEffect(() => {
    if (mediaInfo || watchHistory.length === 0) return;
    let cancelled = false;
    let loadedUrls = {};
    loadThumbUrls(watchHistory.map((h) => h.url)).then((map) => {
      if (cancelled) {
        Object.values(map).forEach((u) => URL.revokeObjectURL(u));
        return;
      }
      loadedUrls = map;
      setHistoryThumbs(map);
    });
    return () => {
      cancelled = true;
      Object.values(loadedUrls).forEach((u) => URL.revokeObjectURL(u));
    };
  }, [mediaInfo, watchHistory]);

  // Save current watch item metadata to localStorage history (lightweight, no base64)
  useEffect(() => {
    if (!mediaInfo?.url) return;
    const rawName = activeEntry
      ? activeEntry.meta.title
      : (mediaInfo.filename || 'Video Stream').replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ').trim();
    const cleanTitle = rawName || 'Untitled Stream';
    const epLabel = activeEntry ? activeEntry.meta.code : '';

    setWatchHistory((prev) => {
      const existing = prev.find((item) => item.url === mediaInfo.url);
      const filtered = prev.filter((item) => item.url !== mediaInfo.url);
      const next = [
        {
          url: mediaInfo.url,
          title: cleanTitle,
          kind: mediaInfo.kind,
          episodeIndex: activeEntry ? activeIndex : 0,
          episodeLabel: epLabel,
          lastTime: existing?.episodeIndex === activeIndex ? existing?.lastTime || 0 : 0,
          duration: existing?.duration || 0,
          updatedAt: Date.now(),
        },
        ...filtered,
      ].slice(0, 15);
      try {
        localStorage.setItem('streamvault_history', JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, [mediaInfo, activeEntry, activeIndex]);

  const persistProgressAndThumb = useCallback(
    async (captureThumb = false) => {
      const v = videoRef.current;
      if (!mediaInfo?.url) return;
      const pos = v ? (useTransmux ? transmuxOffset + v.currentTime : v.currentTime) : 0;
      const dur = v
        ? useTransmux
          ? probedInfo?.duration || 0
          : Number.isFinite(v.duration)
          ? v.duration
          : probedInfo?.duration || 0
        : 0;

      if (v && Number.isFinite(pos) && pos >= 0) {
        try {
          sessionStorage.setItem(
            'streamvault_active_session',
            JSON.stringify({
              url: mediaInfo.url,
              ep: mediaInfo.kind === 'zip' ? activeIndex : 0,
              t: Math.floor(pos),
            })
          );
        } catch {
          // ignore
        }

        if (mediaInfo.kind === 'zip') {
          setEpProgress((prev) => {
            const nextMap = {
              ...prev,
              [activeIndex]: {
                lastTime: Math.floor(pos),
                duration: Math.floor(dur || prev[activeIndex]?.duration || 0),
              },
            };
            try {
              const store = JSON.parse(
                localStorage.getItem('streamvault_ep_progress') || '{}'
              );
              store[mediaInfo.url] = nextMap;
              localStorage.setItem('streamvault_ep_progress', JSON.stringify(store));
            } catch {
              // ignore
            }
            return nextMap;
          });
        }

        setWatchHistory((prev) => {
          const next = prev.map((item) =>
            item.url === mediaInfo.url
              ? {
                  ...item,
                  lastTime: Math.floor(pos),
                  duration: Math.floor(dur || item.duration || 0),
                  updatedAt: Date.now(),
                }
              : item
          );
          try {
            localStorage.setItem('streamvault_history', JSON.stringify(next));
          } catch {
            // ignore
          }
          return next;
        });
      }

      if (captureThumb && !sessionBrightThumbRef.current) {
        const nowTs = Date.now();
        if (thumbCaptureInFlightRef.current || nowTs - lastThumbAttemptAtRef.current < 30000) {
          return;
        }
        thumbCaptureInFlightRef.current = true;
        lastThumbAttemptAtRef.current = nowTs;
        try {
          let blob = v ? await captureVideoWebpBlob(v, thumbCanvasRef) : null;
          if (!blob && !sessionBrightThumbRef.current && baseStreamPath) {
            try {
              const r = await fetch(
                `/api/frame-thumb?streamPath=${encodeURIComponent(baseStreamPath)}&t=60`
              );
              if (r.ok) {
                blob = await r.blob();
              }
            } catch {
              // ignore
            }
          }
          if (blob) {
            sessionBrightThumbRef.current = true;
            await saveThumbBlob(mediaInfo.url, blob);
            const objUrl = URL.createObjectURL(blob);
            setHistoryThumbs((prev) => {
              if (prev[mediaInfo.url]) {
                URL.revokeObjectURL(prev[mediaInfo.url]);
              }
              return { ...prev, [mediaInfo.url]: objUrl };
            });
            if (mediaInfo.kind === 'zip') {
              const epThumbUrl = URL.createObjectURL(blob);
              setEpFrameThumbs((prev) => {
                if (prev[activeIndex]) {
                  URL.revokeObjectURL(prev[activeIndex]);
                }
                return { ...prev, [activeIndex]: epThumbUrl };
              });
            }
          }
        } finally {
          thumbCaptureInFlightRef.current = false;
        }
      }
    },
    [mediaInfo, activeIndex, useTransmux, transmuxOffset, probedInfo, baseStreamPath]
  );

  useEffect(() => {
    epFrameThumbsRef.current = epFrameThumbs;
  }, [epFrameThumbs]);

  // Fetch series episode details + load saved per-episode progress for .zip archives
  useEffect(() => {
    if (mediaInfo?.kind !== 'zip' || playableEntries.length === 0) {
      setSeriesMeta({ checked: false, showName: '', map: {} });
      Object.values(epFrameThumbsRef.current).forEach((u) => {
        if (typeof u === 'string' && u.startsWith('blob:')) URL.revokeObjectURL(u);
      });
      setEpFrameThumbs({});
      setEpProgress({});
      return;
    }

    try {
      const store = JSON.parse(localStorage.getItem('streamvault_ep_progress') || '{}');
      setEpProgress(store[mediaInfo.url] || {});
    } catch {
      setEpProgress({});
    }

    const showQuery = playableEntries[0]?.meta?.showName || '';
    if (!showQuery || showQuery === 'Series') {
      setSeriesMeta({ checked: true, showName: '', map: {} });
      return;
    }

    let cancelled = false;
    setSeriesMeta({ checked: false, showName: showQuery, map: {} });

    fetch(`/api/series-meta?q=${encodeURIComponent(showQuery)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        const map = {};
        if (data?.matched && Array.isArray(data.episodes)) {
          for (const ep of data.episodes) {
            map[`${ep.season}:${ep.number}`] = ep;
          }
        }
        setSeriesMeta({
          checked: true,
          showName: data?.showName || showQuery,
          map,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setSeriesMeta({ checked: true, showName: showQuery, map: {} });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [mediaInfo, playableEntries]);

  // Extract real WebP thumbnails (2 at a time) for ZIP episodes missing external stills when drawer opens
  useEffect(() => {
    if (activeMenu !== 'episodes' || mediaInfo?.kind !== 'zip' || !seriesMeta.checked) return;

    const missing = playableEntries.filter((item) => {
      const tvEp = seriesMeta.map[`${item.meta.seasonNum}:${item.meta.epNumber}`];
      return !tvEp?.image && !epFrameThumbs[item.globalIndex];
    });
    if (missing.length === 0) return;

    let cancelled = false;
    let cursor = 0;

    const worker = async () => {
      while (!cancelled && cursor < missing.length) {
        const item = missing[cursor++];
        const streamPath = buildZipEntryUrl(mediaInfo.url, item, false);
        const thumbUrl = `/api/frame-thumb?streamPath=${encodeURIComponent(streamPath)}&t=65`;
        try {
          let res = await fetch(thumbUrl);
          if (!res.ok && !cancelled) {
            res = await fetch(`/api/frame-thumb?streamPath=${encodeURIComponent(streamPath)}&t=12`);
          }
          if (!res.ok) continue;
          const blob = await res.blob();
          if (cancelled || blob.size < 200) continue;
          const objUrl = URL.createObjectURL(blob);
          setEpFrameThumbs((prev) =>
            prev[item.globalIndex] ? prev : { ...prev, [item.globalIndex]: objUrl }
          );
        } catch {
          // ignore
        }
      }
    };

    const timer = setTimeout(() => {
      worker();
    }, 1500);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeMenu, mediaInfo, playableEntries, seriesMeta, epFrameThumbs]);

  // Save exact resume time, WebP thumbnail, and stop background cache if user closes/reloads tab
  useEffect(() => {
    if (!mediaInfo?.url) return;
    const onPageHide = () => {
      persistProgressAndThumb(true);
      if (useSeekCache) {
        fetch(`/api/cache-status?url=${encodeURIComponent(mediaInfo.url)}`, {
          method: 'DELETE',
          keepalive: true,
        }).catch(() => {});
      }
      if (hlsSessionIdRef.current) {
        fetch(`/api/hls/start?sessionId=${encodeURIComponent(hlsSessionIdRef.current)}`, {
          method: 'DELETE',
          keepalive: true,
        }).catch(() => {});
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [mediaInfo, useSeekCache, persistProgressAndThumb]);

  // Auto-hide controls while playing
  const wakeControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (playing && !activeMenu) {
      hideTimerRef.current = setTimeout(() => setControlsVisible(false), 2800);
    }
  }, [playing, activeMenu]);

  useEffect(() => {
    wakeControls();
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [playing, activeMenu, wakeControls]);

  // Poll Smart Seek Cache status
  useEffect(() => {
    if (!mediaInfo || mediaInfo.kind === 'zip' || !useSeekCache) {
      setCacheStatus(null);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(
          `/api/cache-status?url=${encodeURIComponent(mediaInfo.url)}`
        );
        const data = await res.json();
        if (!cancelled && data.active) setCacheStatus(data);
      } catch {
        // ignore
      }
    };
    poll();
    const t = setInterval(poll, 1500);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [mediaInfo, useSeekCache]);

  // Next-level Cinema Dialogue + Background Clarity Web Audio chain (works in Direct & HLS modes)
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || (!streamUrl && !isHlsMode)) return;

    const applyBoostSettings = (ctx, nodes, enabled) => {
      const now = ctx.currentTime;
      const tau = 0.04;
      nodes.highpass.frequency.setTargetAtTime(enabled ? 45 : 20, now, tau);
      nodes.warmBass.gain.setTargetAtTime(enabled ? 2.5 : 0, now, tau);
      nodes.mudCut.gain.setTargetAtTime(enabled ? -2.0 : 0, now, tau);
      nodes.presence.gain.setTargetAtTime(enabled ? 5.5 : 0, now, tau);
      nodes.detail.gain.setTargetAtTime(enabled ? 3.0 : 0, now, tau);
      nodes.air.gain.setTargetAtTime(enabled ? 3.5 : 0, now, tau);
      nodes.comp.threshold.setTargetAtTime(enabled ? -22 : 0, now, tau);
      nodes.comp.ratio.setTargetAtTime(enabled ? 3.2 : 1, now, tau);
      nodes.limiter.threshold.setTargetAtTime(enabled ? -2.5 : 0, now, tau);
      nodes.limiter.ratio.setTargetAtTime(enabled ? 20 : 1, now, tau);
      nodes.gain.gain.setTargetAtTime(enabled ? 1.28 : 1.0, now, tau);
    };

    if (dialogueBoost && connectedVideoRef.current !== vid) {
      try {
        if (audioCtxRef.current) {
          audioCtxRef.current.close().catch(() => {});
          audioCtxRef.current = null;
          boostFilterRef.current = null;
        }
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const ctx = new AudioCtx();
        const src = ctx.createMediaElementSource(vid);

        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 45;

        const warmBass = ctx.createBiquadFilter();
        warmBass.type = 'lowshelf';
        warmBass.frequency.value = 90;

        const mudCut = ctx.createBiquadFilter();
        mudCut.type = 'peaking';
        mudCut.frequency.value = 280;
        mudCut.Q.value = 1.2;

        const presence = ctx.createBiquadFilter();
        presence.type = 'peaking';
        presence.frequency.value = 2200;
        presence.Q.value = 0.85;

        const detail = ctx.createBiquadFilter();
        detail.type = 'peaking';
        detail.frequency.value = 5200;
        detail.Q.value = 0.9;

        const air = ctx.createBiquadFilter();
        air.type = 'highshelf';
        air.frequency.value = 10500;

        const comp = ctx.createDynamicsCompressor();
        comp.knee.value = 20;
        comp.attack.value = 0.008;
        comp.release.value = 0.24;

        const limiter = ctx.createDynamicsCompressor();
        limiter.knee.value = 0;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.08;

        const gain = ctx.createGain();

        src.connect(highpass);
        highpass.connect(warmBass);
        warmBass.connect(mudCut);
        mudCut.connect(presence);
        presence.connect(detail);
        detail.connect(air);
        air.connect(comp);
        comp.connect(limiter);
        limiter.connect(gain);
        gain.connect(ctx.destination);

        const nodes = { highpass, warmBass, mudCut, presence, detail, air, comp, limiter, gain };
        applyBoostSettings(ctx, nodes, true);

        audioCtxRef.current = ctx;
        boostFilterRef.current = nodes;
        connectedVideoRef.current = vid;
      } catch {
        // ignore if AudioContext unavailable
      }
    } else if (boostFilterRef.current && audioCtxRef.current) {
      applyBoostSettings(audioCtxRef.current, boostFilterRef.current, dialogueBoost);
      if (dialogueBoost && audioCtxRef.current.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
    }
  }, [dialogueBoost, streamUrl, isHlsMode]);

  // Cleanup timers & blob URLs on unmount
  useEffect(() => {
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      if (seekTimerRef.current) clearTimeout(seekTimerRef.current);
      if (liveBadgeTimerRef.current) clearTimeout(liveBadgeTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (volHudTimerRef.current) clearTimeout(volHudTimerRef.current);
      if (transmuxSeekTimerRef.current) clearTimeout(transmuxSeekTimerRef.current);
      if (pendingVisualTimerRef.current) clearTimeout(pendingVisualTimerRef.current);
      if (touchSeekTimerRef.current) clearTimeout(touchSeekTimerRef.current);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      if (audioCtxRef.current) audioCtxRef.current.close().catch(() => {});
    };
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    if (!mediaInfo) return;
    const onKey = (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowRight') {
        seekBy(10);
      } else if (e.code === 'ArrowLeft') {
        seekBy(-10);
      } else if (e.code === 'ArrowUp') {
        e.preventDefault();
        stepVolume(0.05);
      } else if (e.code === 'ArrowDown') {
        e.preventDefault();
        stepVolume(-0.05);
      } else if (e.key.toLowerCase() === 'f') {
        toggleFullscreen();
      } else if (e.key.toLowerCase() === 'm') {
        toggleMute();
      } else if (e.key === 'Escape') {
        setActiveMenu(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      setIsFullscreen(fs);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  useEffect(() => {
    const updateOrientation = () => {
      const shouldRotate =
        isFullscreen && typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
      forceLandscapeRef.current = shouldRotate;
      setForceLandscape(shouldRotate);
    };
    updateOrientation();
    window.addEventListener('resize', updateOrientation);
    window.addEventListener('orientationchange', updateOrientation);
    return () => {
      window.removeEventListener('resize', updateOrientation);
      window.removeEventListener('orientationchange', updateOrientation);
    };
  }, [isFullscreen]);

  function triggerSeekOverlay(targetTime, deltaLabel) {
    setSeekOverlay({ time: targetTime, deltaLabel });
    if (seekTimerRef.current) clearTimeout(seekTimerRef.current);
    seekTimerRef.current = setTimeout(() => {
      seekAccumRef.current = 0;
      virtualSeekBaseRef.current = null;
      setSeekOverlay(null);
    }, 1400);
  }

  const exitToLauncher = useCallback(async (fromPopState = false) => {
    await Promise.race([
      persistProgressAndThumb(true),
      new Promise((r) => setTimeout(r, 150)),
    ]);
    if (pendingSeekAbortRef.current) pendingSeekAbortRef.current.abort();
    if (mediaInfo?.url && useSeekCache) {
      fetch(`/api/cache-status?url=${encodeURIComponent(mediaInfo.url)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    if (hlsSessionIdRef.current) {
      fetch(`/api/hls/start?sessionId=${encodeURIComponent(hlsSessionIdRef.current)}`, {
        method: 'DELETE',
      }).catch(() => {});
      hlsSessionIdRef.current = '';
    }
    try {
      sessionStorage.removeItem('streamvault_active_session');
    } catch {
      // ignore
    }
    pushedPlayerHistoryRef.current = false;
    setMediaInfo(null);
    setEntries([]);
    setActiveMenu(null);
    if (!fromPopState && window.location.search) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [mediaInfo, useSeekCache, persistProgressAndThumb]);

  // Mobile / Browser Back button support: close drawer/modal first, then exit to Launcher
  useEffect(() => {
    if (!mediaInfo) {
      pushedPlayerHistoryRef.current = false;
      return;
    }
    if (!pushedPlayerHistoryRef.current) {
      pushedPlayerHistoryRef.current = true;
      try {
        window.history.pushState({ svPlayer: true }, '');
      } catch {
        // ignore
      }
    }
    const onPopState = () => {
      if (activeMenu) {
        setActiveMenu(null);
        try {
          window.history.pushState({ svPlayer: true }, '');
        } catch {
          // ignore
        }
        return;
      }
      exitToLauncher(true);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [mediaInfo, activeMenu, exitToLauncher]);

  async function loadStreamFromUrl(rawUrl, resumeIndex = 0, resumeTime = 0) {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) return;
    if (mediaInfo?.url && useSeekCache) {
      fetch(`/api/cache-status?url=${encodeURIComponent(mediaInfo.url)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    if (hlsSessionIdRef.current) {
      fetch(`/api/hls/start?sessionId=${encodeURIComponent(hlsSessionIdRef.current)}`, {
        method: 'DELETE',
      }).catch(() => {});
      hlsSessionIdRef.current = '';
    }
    if (pendingSeekAbortRef.current) pendingSeekAbortRef.current.abort();
    seekAccumRef.current = 0;
    touchSeekRef.current = null;
    setTouchSeekZone(null);
    clearVisualSeekTime();
    setUrlInput(trimmed);
    setHistoryOpen(false);
    setLoading(true);
    setError('');
    setMediaInfo(null);
    setEntries([]);
    setActiveIndex(0);
    setActiveMenu(null);
    setProbedInfo(null);
    setSelectedAudioIdx(0);
    setSelectedSubUrl('');
    setParsedCues([]);
    setCustomSubTrack(null);
    notifyPlaybackTime(0, 0);
    setDuration(0);
    setUseTransmux(false);
    setForceTranscode(false);
    setTransmuxOffset(0);
    setHlsSessionStart(0);
    setDetectedResolution('');
    manualBufferLockRef.current = false;
    autoSwitchedSaverRef.current = false;
    stallTimesRef.current = [];
    netRetryRef.current = 0;
    subStartSecRef.current = 0;
    lastIntendedSeekRef.current = { time: 0, at: 0 };
    seekingCacheRef.current = false;
    sessionBrightThumbRef.current = false;
    knownDurationRef.current = 0;
    pendingRestoreTimeRef.current = resumeTime > 2 ? resumeTime : 0;

    try {
      const res = await fetch('/api/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
        signal: AbortSignal.timeout(45000),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to inspect URL');

      setMediaInfo(data.meta);
      try {
        sessionStorage.setItem(
          'streamvault_active_session',
          JSON.stringify({
            url: data.meta.url,
            ep: data.meta.kind === 'zip' ? resumeIndex : 0,
            t: resumeTime > 2 ? Math.floor(resumeTime) : 0,
          })
        );
      } catch {
        // ignore
      }
      setUseSeekCache(data.meta.kind !== 'zip' && !data.meta.supportsRange);
      const list = data.entries || [];
      setEntries(list);

      if (data.meta.kind === 'zip') {
        const playables = list.filter((item) => item.kind === 'video' || item.kind === 'audio');
        if (playables.length === 0) {
          throw new Error('No playable video files found inside this .zip archive.');
        }
        const safeIdx =
          resumeIndex >= 0 && resumeIndex < playables.length ? resumeIndex : 0;
        setActiveIndex(safeIdx);
      }
    } catch (err) {
      const msg = err?.message || 'Unable to load link';
      const isExpired = /HTTP\s*(400|401|403|404|410)|expired/i.test(msg);
      if (isExpired) {
        setError('This link has expired. Please enter a new link.');
        setUrlInput('');
        setWatchHistory((prev) => {
          const remaining = prev.filter((item) => item.url !== trimmed);
          if (remaining.length === 0) {
            localStorage.removeItem('streamvault_history');
            clearAllThumbs();
          } else {
            localStorage.setItem('streamvault_history', JSON.stringify(remaining));
            deleteThumbBlobs([trimmed]);
          }
          return remaining;
        });
        setHistoryThumbs((prev) => {
          if (!prev[trimmed]) return prev;
          const next = { ...prev };
          URL.revokeObjectURL(next[trimmed]);
          delete next[trimmed];
          return next;
        });
        try {
          const rawSess = sessionStorage.getItem('streamvault_active_session');
          if (rawSess && JSON.parse(rawSess)?.url === trimmed) {
            sessionStorage.removeItem('streamvault_active_session');
          }
        } catch {
          // ignore
        }
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleInspect(e) {
    e.preventDefault();
    await loadStreamFromUrl(urlInput, 0);
  }

  function handleLaunchPlaylist(e) {
    e.preventDefault();
    const lines = playlistInput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^https?:\/\//i.test(l));
    if (lines.length === 0) {
      setError('Paste at least one valid http/https video link (one per line).');
      return;
    }
    setError('');
    const listEntries = lines.map((u, idx) => {
      let name = `Video ${idx + 1}.mp4`;
      try {
        const seg = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() || '');
        if (seg) name = seg;
      } catch {
        // ignore
      }
      return {
        name,
        shortName: name,
        directUrl: u,
        kind: 'video',
        compressionMethod: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        localHeaderOffset: 0,
      };
    });
    setMediaInfo({
      kind: 'playlist',
      url: lines[0],
      filename: `Playlist (${lines.length} items)`,
      size: 0,
      supportsRange: true,
    });
    setEntries(listEntries);
    setActiveIndex(0);
    setUseSeekCache(false);
    setControlsVisible(true);
    setIsBuffering(true);
  }

  async function playOfflineItem(item) {
    const blob = await getOfflineDownloadBlob(item.id);
    if (!blob) {
      showToast('Offline file not found');
      return;
    }
    if (activeOfflineUrlRef.current) {
      URL.revokeObjectURL(activeOfflineUrlRef.current);
    }
    const objUrl = URL.createObjectURL(blob);
    activeOfflineUrlRef.current = objUrl;
    setMediaInfo({
      kind: 'offline',
      url: objUrl,
      filename: item.name,
      size: item.size || blob.size,
      supportsRange: true,
    });
    setEntries([]);
    setActiveIndex(0);
    setProbeReady(true);
    setUseSeekCache(false);
    setControlsVisible(true);
  }

  function toggleWatchlistItem(item) {
    setWatchlist((prev) => {
      const exists = prev.some((w) => w.url === item.url);
      const next = exists ? prev.filter((w) => w.url !== item.url) : [item, ...prev].slice(0, 40);
      try {
        localStorage.setItem('streamvault_watchlist', JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }

  async function handleCloudSync(action) {
    setSyncBusy(true);
    setSyncMsg('');
    try {
      let epProg = {};
      try {
        epProg = JSON.parse(localStorage.getItem('streamvault_ep_progress') || '{}');
      } catch {
        epProg = {};
      }
      const res = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          code: syncCode,
          pin: syncPin,
          payload:
            action === 'push'
              ? { watchHistory, epProgress, watchlist }
              : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Sync failed');
      if (data.code) {
        setSyncCode(data.code);
        try {
          localStorage.setItem('streamvault_sync_code', data.code);
        } catch {
          // ignore
        }
      }
      if (action === 'pull' && data.payload) {
        const mergedHist = [...(data.payload.watchHistory || []), ...watchHistory].filter(
          (v, idx, arr) => arr.findIndex((x) => x.url === v.url) === idx
        ).slice(0, 30);
        setWatchHistory(mergedHist);
        localStorage.setItem('streamvault_history', JSON.stringify(mergedHist));
        if (data.payload.epProgress) {
          localStorage.setItem(
            'streamvault_ep_progress',
            JSON.stringify({ ...epProg, ...data.payload.epProgress })
          );
        }
        if (Array.isArray(data.payload.watchlist)) {
          setWatchlist(data.payload.watchlist);
          localStorage.setItem('streamvault_watchlist', JSON.stringify(data.payload.watchlist));
        }
        setSyncMsg(`Synced & merged from ${data.code}!`);
      } else {
        setSyncMsg(`Saved to Cloud Code: ${data.code}`);
      }
    } catch (err) {
      setSyncMsg(err?.message || 'Sync failed');
    } finally {
      setSyncBusy(false);
    }
  }

  function togglePlay() {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  }

  function toggleMute() {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
    showLiveBadge('VOL', v.muted ? 'MUTED' : `${Math.round(volume * 100)}%`);
  }

  function showVerticalVolHud(pct) {
    setVolHudPct(pct);
    if (volHudTimerRef.current) clearTimeout(volHudTimerRef.current);
    volHudTimerRef.current = setTimeout(() => setVolHudPct(null), 1400);
  }

  function stepVolume(delta) {
    const base = muted ? 0 : volume;
    const next = Math.max(0, Math.min(1, Math.round((base + delta) * 20) / 20));
    setVolume(next);
    if (videoRef.current) {
      videoRef.current.volume = next;
      videoRef.current.muted = next === 0;
      setMuted(next === 0);
    }
    showVerticalVolHud(Math.round(next * 100));
  }

  function handleVolumeChange(val) {
    const num = Math.max(0, Math.min(1, Math.round(Number(val) * 20) / 20));
    setVolume(num);
    if (videoRef.current) {
      videoRef.current.volume = num;
      videoRef.current.muted = num === 0;
      setMuted(num === 0);
    }
    showVerticalVolHud(Math.round(num * 100));
  }

  function getCacheBufferedLimitSec(totalDur) {
    if (!useSeekCache || !cacheStatus || cacheStatus.done) return totalDur;
    if (!cacheStatus.totalBytes || !totalDur) return 0;
    return totalDur * (cacheStatus.downloadedBytes / cacheStatus.totalBytes);
  }

  function isTimeInVideoBuffer(v, localSec) {
    if (!v || !v.buffered) return false;
    for (let i = 0; i < v.buffered.length; i++) {
      if (localSec >= v.buffered.start(i) && localSec <= v.buffered.end(i) - 0.25) {
        return true;
      }
    }
    return false;
  }

  async function seekAheadInCache(targetSec, totalDur) {
    const totalBytes = cacheStatus?.totalBytes || mediaInfo?.size || 0;
    if (!mediaInfo?.url || !totalDur) return;
    if (!totalBytes) {
      scheduleTransmuxSeek(targetSec);
      return;
    }
    if (pendingSeekAbortRef.current) pendingSeekAbortRef.current.abort();
    const ac = new AbortController();
    pendingSeekAbortRef.current = ac;

    const targetByte = Math.min(
      totalBytes,
      Math.floor((targetSec / totalDur) * totalBytes) + 3 * 1024 * 1024
    );
    seekingCacheRef.current = true;
    videoRef.current?.pause();
    setIsBuffering(true);
    showToast(`Seeking to ${formatTime(targetSec)}...`);

    try {
      await fetch('/api/cache-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: mediaInfo.url, targetByte }),
        signal: ac.signal,
      });

      while (!ac.signal.aborted) {
        const res = await fetch(
          `/api/cache-status?url=${encodeURIComponent(mediaInfo.url)}`,
          { signal: ac.signal }
        );
        const st = await res.json();
        if (st.active) setCacheStatus(st);
        if (!st.active || st.done || st.downloadedBytes >= targetByte || st.failed) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      if (!ac.signal.aborted) {
        seekingCacheRef.current = false;
        const floored = Math.floor(targetSec);
        if (useTransmux && floored === Math.floor(transmuxOffset)) {
          setIsBuffering(false);
          videoRef.current?.play().catch(() => {});
        } else {
          setTransmuxOffset(floored);
          setHlsSessionStart(floored);
          setUseTransmux(true);
        }
      }
    } catch {
      // cancelled by newer seek or exit
    } finally {
      if (pendingSeekAbortRef.current === ac) {
        seekingCacheRef.current = false;
      }
    }
  }

  function cancelPendingSeekTimers() {
    if (transmuxSeekTimerRef.current) {
      clearTimeout(transmuxSeekTimerRef.current);
      transmuxSeekTimerRef.current = null;
    }
    if (nativeSeekWatchdogRef.current) {
      clearTimeout(nativeSeekWatchdogRef.current);
      nativeSeekWatchdogRef.current = null;
    }
    if (edgeWaitTimerRef.current) {
      clearInterval(edgeWaitTimerRef.current);
      edgeWaitTimerRef.current = null;
    }
  }

  function startHlsAt(sec, { force = false } = {}) {
    const floored = Math.max(0, Math.floor(sec));
    setIsBuffering(true);
    setTransmuxOffset(floored);
    setHlsSessionStart(floored);
    if (force) setForceTranscode(true);
    setUseTransmux(true);
  }

  function tryHlsEdgeSeek(v, localTarget, target, seq) {
    const hls = hlsRef.current;
    const details = hls?.latestLevelDetails;
    if (!hls || !details || !Number.isFinite(details.edge) || localTarget < 0) {
      return 'restart';
    }
    const edge = details.edge;
    if (localTarget <= edge) {
      v.currentTime = localTarget;
      setIsBuffering(false);
      return 'seeked';
    }
    // If target is only a few seconds past the edge and FFmpeg is still producing segments, wait for it
    if (localTarget <= edge + 10 && details.live) {
      setIsBuffering(true);
      const startedAt = Date.now();
      edgeWaitTimerRef.current = setInterval(() => {
        if (seekSeqRef.current !== seq) {
          clearInterval(edgeWaitTimerRef.current);
          edgeWaitTimerRef.current = null;
          return;
        }
        const curHls = hlsRef.current;
        const curDetails = curHls?.latestLevelDetails;
        const curEdge = curDetails?.edge;
        if (Number.isFinite(curEdge) && localTarget <= curEdge) {
          clearInterval(edgeWaitTimerRef.current);
          edgeWaitTimerRef.current = null;
          if (videoRef.current) {
            videoRef.current.currentTime = localTarget;
          }
          setIsBuffering(false);
          return;
        }
        if (!curDetails?.live || Date.now() - startedAt > 8000) {
          clearInterval(edgeWaitTimerRef.current);
          edgeWaitTimerRef.current = null;
          startHlsAt(target);
        }
      }, 150);
      return 'waiting';
    }
    return 'restart';
  }

  function scheduleTransmuxSeek(targetSec) {
    cancelPendingSeekTimers();
    const floored = Math.max(0, Math.floor(targetSec));
    setIsBuffering(true);
    transmuxSeekTimerRef.current = setTimeout(() => {
      startHlsAt(floored);
    }, 320);
  }

  function lockVisualSeekTime(targetSec) {
    setPendingVisualTime(targetSec);
    if (pendingVisualTimerRef.current) clearTimeout(pendingVisualTimerRef.current);
    pendingVisualTimerRef.current = setTimeout(() => {
      setPendingVisualTime(null);
    }, 6000);
  }

  function clearVisualSeekTime() {
    if (pendingVisualTimerRef.current) clearTimeout(pendingVisualTimerRef.current);
    setPendingVisualTime(null);
  }

  function canVideoSeekNatively(v, target) {
    if (!v || v.readyState < 1 || !v.seekable || v.seekable.length === 0) {
      return false;
    }
    for (let i = 0; i < v.seekable.length; i++) {
      if (target >= v.seekable.start(i) && target <= v.seekable.end(i)) {
        return true;
      }
    }
    return false;
  }

  function getEffectiveDuration() {
    return Math.max(
      probedInfo?.duration || 0,
      knownDurationRef.current,
      !useTransmux && Number.isFinite(duration) ? duration : 0
    );
  }

  function seekBy(seconds) {
    lastUserSeekAtRef.current = Date.now();
    const seq = ++seekSeqRef.current;
    cancelPendingSeekTimers();
    const v = videoRef.current;
    if (!v || Number.isNaN(v.currentTime)) return;
    const totalDur = getEffectiveDuration();
    const livePos = useTransmux ? transmuxOffset + v.currentTime : v.currentTime;
    const basePos =
      virtualSeekBaseRef.current !== null ? virtualSeekBaseRef.current : livePos;
    const next = Math.max(0, basePos + seconds);
    const target = totalDur > 0 ? Math.min(totalDur, next) : next;
    virtualSeekBaseRef.current = target;
    lastIntendedSeekRef.current = { time: target, at: Date.now() };
    lockVisualSeekTime(target);

    // 1) If target is already in browser's RAM buffer or current HLS playlist edge, seek in 0ms!
    const localTarget = useTransmux ? target - transmuxOffset : target;
    if (localTarget >= 0 && isTimeInVideoBuffer(v, localTarget)) {
      v.currentTime = localTarget;
    } else if (useTransmux && tryHlsEdgeSeek(v, localTarget, target, seq) !== 'restart') {
      // Handled via HLS edge seek or waiting for upcoming segment
    } else if (useSeekCache && !cacheStatus?.done) {
      const limitSec = getCacheBufferedLimitSec(totalDur);
      if (target > limitSec) {
        transmuxSeekTimerRef.current = setTimeout(() => {
          if (seekSeqRef.current === seq) {
            seekAheadInCache(target, totalDur);
          }
        }, 260);
      } else {
        scheduleTransmuxSeek(target);
      }
    } else if (useTransmux) {
      scheduleTransmuxSeek(target);
    } else if (v.readyState < 1) {
      pendingRestoreTimeRef.current = target;
    } else if (canVideoSeekNatively(v, target)) {
      v.currentTime = target;
      nativeSeekWatchdogRef.current = setTimeout(() => {
        if (seekSeqRef.current !== seq) return;
        const cur = videoRef.current;
        if (!cur || useTransmux) return;
        if (Math.abs((cur.currentTime || 0) - target) > 8) {
          startHlsAt(target);
        }
      }, 3000);
    } else {
      scheduleTransmuxSeek(target);
    }
    seekAccumRef.current += seconds;
    const totalDelta = seekAccumRef.current;
    triggerSeekOverlay(target, totalDelta >= 0 ? `+${totalDelta}s` : `${totalDelta}s`);
    wakeControls();
  }

  function triggerTouchSeek(side) {
    if (touchSeekRef.current && touchSeekRef.current.side !== side) {
      seekAccumRef.current = 0;
    }
    seekBy(side === 'right' ? 10 : -10);
    const nextZone = { side, seconds: Math.abs(seekAccumRef.current) };
    touchSeekRef.current = nextZone;
    setTouchSeekZone(nextZone);
    if (touchSeekTimerRef.current) clearTimeout(touchSeekTimerRef.current);
    touchSeekTimerRef.current = setTimeout(() => {
      touchSeekRef.current = null;
      setTouchSeekZone(null);
    }, 1400);
  }

  useEffect(() => {
    if (activeMenu !== 'episodes') {
      setDrawerExpanded(false);
      if (drawerElRef.current) {
        drawerElRef.current.classList.remove('dragging');
        drawerElRef.current.style.transform = '';
      }
      return;
    }
    const listEl = epListRef.current;
    const activeEl = activeEpCardRef.current;
    if (!listEl || !activeEl) return;
    const id = requestAnimationFrame(() => {
      listEl.scrollTo({
        top: Math.max(0, activeEl.offsetTop - listEl.offsetTop - 8),
        behavior: 'smooth',
      });
    });
    return () => cancelAnimationFrame(id);
  }, [activeMenu, activeIndex]);

  function handleDrawerPointerDown(e) {
    if (e.target.closest('button')) return;
    const el = drawerElRef.current;
    if (!el || isFullscreen) return;
    e.stopPropagation();
    const h = el.offsetHeight || window.innerHeight * 0.92;
    const baseY = drawerExpanded ? 0 : Math.round(h * (26 / 92));
    drawerDragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: performance.now(),
      vy: 0,
      baseY,
      currentY: baseY,
      rafId: 0,
    };
    el.classList.add('dragging');
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }

  function handleDrawerPointerMove(e) {
    const d = drawerDragRef.current;
    const el = drawerElRef.current;
    if (!d.active || d.pointerId !== e.pointerId || !el) return;
    const now = performance.now();
    const dt = Math.max(1, now - d.lastTime);
    d.vy = (e.clientY - d.lastY) / dt;
    d.lastY = e.clientY;
    d.lastTime = now;

    const h = el.offsetHeight || window.innerHeight * 0.92;
    const nextY = Math.max(0, Math.min(h, d.baseY + (e.clientY - d.startY)));
    d.currentY = nextY;

    if (!d.rafId) {
      d.rafId = requestAnimationFrame(() => {
        d.rafId = 0;
        if (drawerElRef.current && d.active) {
          drawerElRef.current.style.transform = `translate3d(0, ${d.currentY}px, 0)`;
        }
      });
    }
  }

  function handleDrawerPointerEnd(e) {
    const d = drawerDragRef.current;
    const el = drawerElRef.current;
    if (!d.active || d.pointerId !== e.pointerId) return;
    d.active = false;
    if (d.rafId) {
      cancelAnimationFrame(d.rafId);
      d.rafId = 0;
    }

    const h = el ? el.offsetHeight || window.innerHeight * 0.92 : window.innerHeight * 0.92;
    const defaultY = Math.round(h * (26 / 92));
    const endY = d.currentY;
    const vy = d.vy;

    if (el) {
      el.classList.remove('dragging');
      el.style.transform = '';
    }

    if (vy > 0.45) {
      if (drawerExpanded && endY < defaultY + 40) {
        setDrawerExpanded(false);
      } else {
        setActiveMenu(null);
      }
    } else if (vy < -0.45) {
      setDrawerExpanded(true);
    } else if (endY > defaultY + 95) {
      setActiveMenu(null);
    } else if (endY < defaultY * 0.5) {
      setDrawerExpanded(true);
    } else {
      setDrawerExpanded(false);
    }
  }

  function handleVideoPointerDown(e) {
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
    if (activeMenu) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const xRatio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    touchDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startVol: muted ? 0 : volume,
      side: xRatio >= 0.55 ? 'right' : 'left',
      active: false,
    };
  }

  function handleVideoPointerMove(e) {
    const drag = touchDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId || drag.side !== 'right') return;
    const dy = drag.startY - e.clientY;
    const dx = Math.abs(e.clientX - drag.startX);

    if (!drag.active) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > dx) {
        drag.active = true;
        if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } else {
        return;
      }
    }

    const next = Math.max(
      0,
      Math.min(1, Math.round((drag.startVol + dy / 180) * 20) / 20)
    );
    setVolume(next);
    if (videoRef.current) {
      videoRef.current.volume = next;
      videoRef.current.muted = next === 0;
      setMuted(next === 0);
    }
    showVerticalVolHud(Math.round(next * 100));
  }

  function handleVideoPointerCancel(e) {
    if (touchDragRef.current?.pointerId === e.pointerId) {
      touchDragRef.current = null;
    }
  }

  function handleVideoPointerUp(e) {
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
    lastTouchTimeRef.current = Date.now();
    if (touchDragRef.current?.active) {
      touchDragRef.current = null;
      return;
    }
    touchDragRef.current = null;
    if (activeMenu) {
      setActiveMenu(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const xRatio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    const activeSide = touchSeekRef.current?.side || null;
    const side = activeSide
      ? xRatio < 0.5
        ? 'left'
        : 'right'
      : xRatio <= 0.42
      ? 'left'
      : xRatio >= 0.58
      ? 'right'
      : 'center';

    const now = Date.now();
    const prev = lastTapRef.current;

    // Continuous YouTube tap-streak while zone is already active
    if (activeSide && side !== 'center' && activeSide === side) {
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      lastTapRef.current = { time: now, side };
      triggerTouchSeek(side);
      return;
    }

    // Double-tap on left (<=42%) or right (>=58%)
    if (side !== 'center' && prev.side === side && now - prev.time < 450) {
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      lastTapRef.current = { time: now, side };
      triggerTouchSeek(side);
      return;
    }

    lastTapRef.current = { time: now, side };
    if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);

    if (side === 'center') {
      if (controlsVisible) {
        setControlsVisible(false);
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      } else {
        wakeControls();
      }
      return;
    }

    singleTapTimerRef.current = setTimeout(() => {
      if (controlsVisible) {
        setControlsVisible(false);
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      } else {
        wakeControls();
      }
    }, 280);
  }

  function handleVideoDoubleClick(e) {
    if (Date.now() - lastTouchTimeRef.current < 500) return;
    if (activeMenu) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const xRatio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    if (xRatio >= 0.58) {
      triggerTouchSeek('right');
    } else if (xRatio <= 0.42) {
      triggerTouchSeek('left');
    }
  }

  function handleVideoClick() {
    if (Date.now() - lastTouchTimeRef.current < 500) return;
    if (activeMenu) {
      setActiveMenu(null);
      return;
    }
    togglePlay();
  }

  function computeSeekFromPointer(clientX, clientY) {
    const bar = seekBarRef.current;
    const totalDur = getEffectiveDuration();
    if (!bar || !totalDur) return null;
    const rect = bar.getBoundingClientRect();
    const ratio = forceLandscapeRef.current
      ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
      : Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return { pct: ratio * 100, time: ratio * totalDur };
  }

  function applySeekToTime(target, deltaLabel = 'Seek') {
    lastUserSeekAtRef.current = Date.now();
    const seq = ++seekSeqRef.current;
    cancelPendingSeekTimers();
    const v = videoRef.current;
    if (!v) return;
    const totalDur = getEffectiveDuration();
    const localTarget = useTransmux ? target - transmuxOffset : target;
    lastIntendedSeekRef.current = { time: target, at: Date.now() };
    lockVisualSeekTime(target);

    if (localTarget >= 0 && isTimeInVideoBuffer(v, localTarget)) {
      v.currentTime = localTarget;
    } else if (useTransmux && tryHlsEdgeSeek(v, localTarget, target, seq) !== 'restart') {
      // Handled via HLS edge seek or waiting for upcoming segment
    } else if (useSeekCache && !cacheStatus?.done) {
      const limitSec = getCacheBufferedLimitSec(totalDur);
      if (target > limitSec) {
        seekAheadInCache(target, totalDur);
      } else {
        const floored = Math.floor(target);
        if (floored !== Math.floor(hlsSessionStart) || !useTransmux) {
          startHlsAt(floored);
        }
      }
    } else if (useTransmux) {
      const floored = Math.floor(target);
      if (floored !== Math.floor(hlsSessionStart)) {
        startHlsAt(floored);
      } else {
        v.currentTime = Math.max(0, target - transmuxOffset);
      }
    } else if (v.readyState < 1) {
      pendingRestoreTimeRef.current = target;
    } else if (canVideoSeekNatively(v, target)) {
      v.currentTime = target;
      nativeSeekWatchdogRef.current = setTimeout(() => {
        if (seekSeqRef.current !== seq) return;
        const cur = videoRef.current;
        if (!cur || useTransmux) return;
        if (Math.abs((cur.currentTime || 0) - target) > 8) {
          startHlsAt(target);
        }
      }, 3000);
    } else {
      startHlsAt(target);
    }
    triggerSeekOverlay(target, deltaLabel);
    wakeControls();
  }

  function handleSeekPointerDown(e) {
    e.preventDefault();
    wakeControls();
    const res = computeSeekFromPointer(e.clientX, e.clientY);
    if (!res) return;
    isScrubbingRef.current = true;
    setIsScrubbing(true);
    setHoverSeek(res);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }

  function handleSeekPointerMove(e) {
    const res = computeSeekFromPointer(e.clientX, e.clientY);
    if (!res) return;
    setHoverSeek(res);
  }

  function handleSeekPointerUp(e) {
    if (!isScrubbingRef.current) return;
    isScrubbingRef.current = false;
    setIsScrubbing(false);
    const res = computeSeekFromPointer(e.clientX, e.clientY);
    if (res) {
      const v = videoRef.current;
      const currentPos = v ? (useTransmux ? transmuxOffset + v.currentTime : v.currentTime) : 0;
      const deltaSec = Math.round(res.time - currentPos);
      const label = deltaSec >= 0 ? `+${deltaSec}s` : `${deltaSec}s`;
      seekAccumRef.current = 0;
      applySeekToTime(res.time, label);
    }
    if (e.pointerType !== 'mouse') {
      setHoverSeek(null);
    }
  }

  function handleSeekPointerCancel() {
    isScrubbingRef.current = false;
    setIsScrubbing(false);
    setHoverSeek(null);
  }

  const showLiveBadge = useCallback((prefix, value) => {
    setLiveBadge({ prefix, value });
    if (liveBadgeTimerRef.current) clearTimeout(liveBadgeTimerRef.current);
    liveBadgeTimerRef.current = setTimeout(() => setLiveBadge(null), 1600);
  }, []);

  function setSpeedValue(speed) {
    setPlaybackRate(speed);
    if (videoRef.current) videoRef.current.playbackRate = speed;
    showLiveBadge('SPD', speed === 1 ? 'Normal' : `${speed}×`);
    setActiveMenu(null);
  }

  function showScreenModePill(fitVal, arVal, cropVal) {
    const ratioPart = cropVal !== 'None' ? cropVal : arVal !== 'Default' ? arVal : '';
    const label = ratioPart ? `${fitVal.toUpperCase()} · ${ratioPart}` : fitVal.toUpperCase();
    showLiveBadge('SCR', label);
  }

  function resetSubtitleDefaults() {
    setSubFont('Default');
    setSubFontSize(115);
    setSubBgOpacity(0);
    setSubShadowBlur(0);
    setSubOutlineWidth(2.5);
    setSubFromBottom(0);
  }

  async function togglePiP() {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (v.requestPictureInPicture) {
        await v.requestPictureInPicture();
      }
    } catch {
      showToast('Picture-in-Picture is not supported here');
    }
  }

  function toggleFullscreen() {
    const el = stageRef.current;
    if (!el) return;
    const lockLandscape = () => {
      try {
        window.screen?.orientation
          ?.lock?.('landscape')
          .catch(() => window.screen?.orientation?.lock?.('landscape-primary').catch(() => {}));
      } catch {
        // ignore
      }
    };
    if (isFullscreen || document.fullscreenElement || document.webkitFullscreenElement) {
      try {
        window.screen?.orientation?.unlock?.();
      } catch {
        // ignore
      }
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
      setIsFullscreen(false);
    } else if (el.requestFullscreen) {
      el.requestFullscreen()
        .then(() => {
          setIsFullscreen(true);
          lockLandscape();
        })
        .catch(() => {
          setIsFullscreen(true);
          lockLandscape();
        });
    } else if (el.webkitRequestFullscreen) {
      el.webkitRequestFullscreen();
      setIsFullscreen(true);
      lockLandscape();
    } else {
      // Fallback for iOS Safari / browsers where div.requestFullscreen is unsupported:
      // CSS .is-fullscreen.force-landscape renders full-viewport landscape cleanly
      setIsFullscreen(true);
      lockLandscape();
    }
  }

  async function copyTextValue(text, successMsg) {
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast(successMsg);
    } catch {
      showToast('Copy failed — clipboard access was blocked by the browser');
    }
  }

  function copyVlcUrl() {
    const target = streamUrl || baseStreamPath;
    if (!target) return;
    const full = `${window.location.origin}${target}`;
    copyTextValue(full, 'VLC Stream URL copied!');
    setActiveMenu(null);
  }

  async function showPwaNotification(title, body, tag = 'streamvault-dl') {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    try {
      let perm = Notification.permission;
      if (perm === 'default') {
        perm = await Notification.requestPermission();
      }
      if (perm !== 'granted') return;
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.ready.catch(() => null);
        if (reg?.showNotification) {
          await reg.showNotification(title, {
            body,
            icon: '/icon.svg',
            badge: '/icon.svg',
            tag,
          });
          return;
        }
      }
      new Notification(title, { body, icon: '/icon.svg', tag });
    } catch {
      // ignore if notifications are blocked by OS/browser
    }
  }

  async function triggerDownloadUrl(downloadUrl, label) {
    setActiveMenu(null);
    const cleanName = (label || 'streamvault-video.mp4').replace(/[\\/:*?"<>|]/g, '_');

    // Ask notification permission proactively on user download click
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }

    if (downloadAbortRef.current) {
      downloadAbortRef.current.abort();
    }
    const ac = new AbortController();
    downloadAbortRef.current = ac;

    // Path A: File System Access API (streams any size, even 10GB+, directly to disk with live progress)
    if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: cleanName });
        const writable = await handle.createWritable();
        showToast(`Downloading ${cleanName}...`);
        showPwaNotification('StreamVault Download Started', cleanName);

        const res = await fetch(downloadUrl, { signal: ac.signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const total = Number(res.headers.get('content-length') || 0);
        const reader = res.body.getReader();
        let loaded = 0;
        let lastNotifyPct = -25;
        setActiveDownload({ label: cleanName, loaded: 0, total, pct: 0 });

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await writable.write(value);
          loaded += value.byteLength;
          const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          setActiveDownload({ label: cleanName, loaded, total, pct });
          if (total > 0 && pct - lastNotifyPct >= 25 && pct < 100) {
            lastNotifyPct = pct;
            showPwaNotification(`Downloading (${pct}%)`, `${cleanName} · ${formatBytes(loaded)} / ${formatBytes(total)}`);
          }
        }
        await writable.close();
        setActiveDownload(null);
        showToast(`Saved ${cleanName}!`);
        showPwaNotification('Download Complete', `${cleanName} saved successfully.`);
        return;
      } catch (err) {
        if (err?.name === 'AbortError') {
          setActiveDownload(null);
          showToast('Download cancelled');
          return;
        }
        // If user cancelled picker or API failed, fall through only if not user-aborted
        if (err?.message?.includes('aborted')) {
          setActiveDownload(null);
          return;
        }
      }
    }

    // Path B: In-app ReadableStream progress for <= 1.2GB, or native anchor + PWA notification for larger files
    try {
      const res = await fetch(downloadUrl, { signal: ac.signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length') || 0);
      if (total > 1.2 * 1024 * 1024 * 1024) {
        ac.abort();
        const a = document.createElement('a');
        a.href = downloadUrl;
        a.download = cleanName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast(`Downloading ${cleanName} in background...`);
        showPwaNotification('StreamVault Download Started', `${cleanName} (${formatBytes(total)})`);
        return;
      }

      showToast(`Downloading ${cleanName}...`);
      showPwaNotification('StreamVault Download Started', cleanName);
      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      let lastNotifyPct = -25;
      setActiveDownload({ label: cleanName, loaded: 0, total, pct: 0 });

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
        setActiveDownload({ label: cleanName, loaded, total, pct });
        if (total > 0 && pct - lastNotifyPct >= 25 && pct < 100) {
          lastNotifyPct = pct;
          showPwaNotification(`Downloading (${pct}%)`, `${cleanName} · ${formatBytes(loaded)} / ${formatBytes(total)}`);
        }
      }

      const blob = new Blob(chunks);
      await saveOfflineDownload({
        id: downloadUrl,
        name: cleanName,
        size: blob.size,
        savedAt: Date.now(),
        blob,
      });
      listOfflineDownloads().then((rows) => setOfflineDownloads(rows));
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = cleanName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      setActiveDownload(null);
      showToast(`Saved ${cleanName} (Offline & Downloads)!`);
      showPwaNotification('Download Complete', `${cleanName} saved to Downloads & StreamVault Offline.`);
    } catch (err) {
      setActiveDownload(null);
      if (err?.name === 'AbortError') {
        showToast('Download cancelled');
        return;
      }
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = cleanName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast(`Downloading ${cleanName}...`);
      showPwaNotification('StreamVault Download Started', cleanName);
    }
  }

  function advancePlaybackModeFallback(curPos = 0) {
    failedModesRef.current.add(playbackMode);
    const nextMode = PLAYBACK_MODES.find((m) => !failedModesRef.current.has(m));
    if (!nextMode) return false;
    const floored = Math.max(0, Math.floor(curPos));
    const vCodec = (probedInfo?.video?.codec || '').toUpperCase();
    const isFmp4 = ['HEVC', 'H265', 'AV1', 'AV01', 'VP9'].includes(vCodec);
    const isHdr =
      probedInfo?.video?.colorTransfer === 'smpte2084' ||
      probedInfo?.video?.colorTransfer === 'arib-std-b67';
    setPlaybackMode(nextMode);
    setHlsOptions({
      copyAudio: nextMode === 'remux',
      fmp4: nextMode !== 'full_transcode' && isFmp4,
      videoCodec: vCodec,
      isHdr,
    });
    setIsBuffering(true);
    setTransmuxOffset(floored);
    setHlsSessionStart(floored);
    setForceTranscode(nextMode === 'full_transcode');
    setUseTransmux(nextMode !== 'direct');
    showToast(
      nextMode === 'full_transcode'
        ? 'Converting video codec (Live H.264)...'
        : nextMode === 'audio_transcode'
        ? 'Transcoding audio stream...'
        : 'Optimizing stream container...'
    );
    return true;
  }

  function selectAudioTrack(track) {
    if (track.index === selectedAudioIdx && (useTransmux || track.index === 0)) {
      setActiveMenu(null);
      return;
    }
    const v = videoRef.current;
    const currentPos = v ? (useTransmux ? transmuxOffset + v.currentTime : v.currentTime) : 0;
    setIsBuffering(true);
    setSelectedAudioIdx(track.index);
    const decision = choosePlaybackMode({
      probedData: probedInfo,
      mediaInfo,
      audioIndex: track.index,
      videoEl: v,
      useSeekCache,
      failedModes: failedModesRef.current,
    });
    setPlaybackMode(decision.mode);
    setHlsOptions({
      copyAudio: decision.copyAudio,
      fmp4: decision.fmp4,
      videoCodec: decision.videoCodec,
      isHdr: decision.isHdr,
    });
    if (decision.mode === 'direct') {
      pendingRestoreTimeRef.current = currentPos;
      setTransmuxOffset(0);
      setHlsSessionStart(0);
      setForceTranscode(false);
      setUseTransmux(false);
    } else {
      pendingRestoreTimeRef.current = 0;
      const floored = Math.max(0, Math.floor(currentPos));
      setTransmuxOffset(floored);
      setHlsSessionStart(floored);
      setForceTranscode(decision.mode === 'full_transcode');
      setUseTransmux(true);
    }
    showLiveBadge('AUD', track.code || track.label);
    setActiveMenu(null);
  }

  const applyBufferMode = useCallback(
    (nextMode, { badgeText = '', closeMenu = false } = {}) => {
      if (nextMode === bufferModeRef.current) {
        if (closeMenu) setActiveMenu(null);
        return;
      }
      const v = videoRef.current;
      const currentPos = v ? (useTransmux ? transmuxOffset + v.currentTime : v.currentTime) : 0;

      // Update dynamic byte window (~2m for Auto, ~45s for Data Saver) based on real bitrate
      if (mediaInfo?.url && useSeekCache) {
        const activeBytes = activeEntry ? activeEntry.uncompressedSize : mediaInfo.size || 0;
        const dur = knownDurationRef.current || probedInfo?.duration || (v && Number.isFinite(v.duration) ? v.duration : 0);
        const bytesPerSec =
          probedInfo?.video?.bitrate > 0
            ? probedInfo.video.bitrate / 8
            : activeBytes > 0 && dur > 0
            ? activeBytes / dur
            : 350 * 1024;
        const targetSec = nextMode === 'saver' ? 45 : 120;
        const maxAheadBytes = Math.max(
          6 * 1024 * 1024,
          Math.min(60 * 1024 * 1024, Math.round(bytesPerSec * targetSec))
        );
        fetch('/api/cache-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: mediaInfo.url, maxAheadBytes }),
        }).catch(() => {});
      }

      if (hlsRef.current) {
        hlsRef.current.config.maxBufferLength = nextMode === 'saver' ? 45 : 120;
        hlsRef.current.config.maxMaxBufferLength = nextMode === 'saver' ? 60 : 180;
      } else if (!useTransmux && !forceTranscode && currentPos > 0.5) {
        pendingRestoreTimeRef.current = currentPos;
      }

      bufferModeRef.current = nextMode;
      setBufferMode(nextMode);
      showLiveBadge(
        'BUF',
        badgeText || (nextMode === 'saver' ? 'DATA SAVER · 45s' : 'AUTO · 2m')
      );
      if (closeMenu) setActiveMenu(null);
    },
    [mediaInfo, activeEntry, useSeekCache, useTransmux, forceTranscode, transmuxOffset, probedInfo, showLiveBadge]
  );

  function selectBufferMode(nextMode) {
    manualBufferLockRef.current = true;
    autoSwitchedSaverRef.current = false;
    applyBufferMode(nextMode, { closeMenu: true });
  }

  // Auto-switch to Data Saver when signal/network is weak (and restore when strong)
  useEffect(() => {
    if (!mediaInfo) return;
    const conn =
      typeof navigator !== 'undefined'
        ? navigator.connection || navigator.mozConnection || navigator.webkitConnection
        : null;
    if (!conn) return;

    const evaluateNetwork = () => {
      if (manualBufferLockRef.current) return;
      const eff = String(conn.effectiveType || '').toLowerCase();
      const poor =
        conn.saveData === true ||
        eff === 'slow-2g' ||
        eff === '2g' ||
        eff === '3g' ||
        (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.5) ||
        (typeof conn.rtt === 'number' && conn.rtt > 350);

      const strong =
        !conn.saveData &&
        eff === '4g' &&
        (typeof conn.downlink !== 'number' || conn.downlink >= 2.5) &&
        (typeof conn.rtt !== 'number' || conn.rtt <= 250);

      if (poor && bufferModeRef.current !== 'saver') {
        autoSwitchedSaverRef.current = true;
        applyBufferMode('saver', { badgeText: 'DATA SAVER · WEAK SIGNAL' });
      } else if (strong && autoSwitchedSaverRef.current && bufferModeRef.current === 'saver') {
        autoSwitchedSaverRef.current = false;
        applyBufferMode('auto', { badgeText: 'AUTO · GOOD SIGNAL' });
      }
    };

    evaluateNetwork();
    conn.addEventListener?.('change', evaluateNetwork);
    return () => conn.removeEventListener?.('change', evaluateNetwork);
  }, [mediaInfo, applyBufferMode]);

  function selectEpisode(idx) {
    if (idx < 0 || idx >= playableEntries.length || idx === activeIndex) return;
    if (pendingSeekAbortRef.current) pendingSeekAbortRef.current.abort();
    if (hlsSessionIdRef.current) {
      fetch(`/api/hls/start?sessionId=${encodeURIComponent(hlsSessionIdRef.current)}`, {
        method: 'DELETE',
      }).catch(() => {});
      hlsSessionIdRef.current = '';
    }
    seekAccumRef.current = 0;
    touchSeekRef.current = null;
    setTouchSeekZone(null);
    clearVisualSeekTime();
    pendingRestoreTimeRef.current = 0;
    subStartSecRef.current = 0;
    netRetryRef.current = 0;
    stallTimesRef.current = [];
    lastIntendedSeekRef.current = { time: 0, at: 0 };
    seekingCacheRef.current = false;
    setIsBuffering(true);
    notifyPlaybackTime(0, 0);
    setDuration(0);
    knownDurationRef.current = 0;
    setSelectedSubUrl('');
    setParsedCues([]);
    setSelectedAudioIdx(0);
    setUseTransmux(false);
    setForceTranscode(false);
    setTransmuxOffset(0);
    setHlsSessionStart(0);
    setDetectedResolution('');
    setActiveIndex(idx);
  }

  function goPrevEpisode() {
    if (activeIndex > 0) selectEpisode(activeIndex - 1);
  }

  function goNextEpisode() {
    if (activeIndex + 1 < playableEntries.length) selectEpisode(activeIndex + 1);
  }

  function handleSubtitleUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      const vtt = file.name.toLowerCase().endsWith('.srt') ? srtTextToVtt(text) : text;
      const blob = new Blob([vtt], { type: 'text/vtt' });
      const blobUrl = URL.createObjectURL(blob);
      setCustomSubTrack((prev) => {
        if (prev?.url?.startsWith('blob:')) URL.revokeObjectURL(prev.url);
        return { name: file.name, url: blobUrl };
      });
      setSubtitleEnabled(true);
      showToast(`Subtitle loaded: ${file.name}`);
    };
    reader.readAsText(file);
    e.target.value = '';
  }

  const { frameStyle, videoStyle } = useMemo(() => {
    const ratioMap = {
      Default: null,
      '4:3': '4 / 3',
      '16:9': '16 / 9',
      '16:10': '16 / 10',
      '21:9': '21 / 9',
      '5:4': '5 / 4',
    };

    const activeRatio =
      cropRatio !== 'None' ? ratioMap[cropRatio] : ratioMap[aspectRatio];

    const fStyle = activeRatio
      ? {
          aspectRatio: activeRatio,
          width: '100%',
          height: '100%',
        }
      : {
          width: '100%',
          height: '100%',
        };

    let objectFit = 'contain';
    let transform = 'none';

    if (cropRatio !== 'None') {
      objectFit = 'cover';
    } else if (screenFit === 'Crop') {
      objectFit = 'cover';
      if (!activeRatio) transform = 'scale(1.16)';
    } else if (screenFit === 'Stretch') {
      objectFit = 'fill';
      if (!activeRatio) transform = 'scale(1.15, 1.0)';
    } else {
      objectFit = activeRatio ? 'fill' : 'contain';
    }

    const isSafariOnly =
      typeof navigator !== 'undefined' &&
      /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
    return {
      frameStyle: fStyle,
      videoStyle: {
        width: '100%',
        height: '100%',
        objectFit,
        transform,
        filter: enhanceVideo
          ? isSafariOnly
            ? 'contrast(1.10) saturate(1.18) brightness(1.03)'
            : 'url(#ott-video-enhance) contrast(1.10) saturate(1.18) brightness(1.03)'
          : undefined,
      },
    };
  }, [screenFit, aspectRatio, cropRatio, enhanceVideo]);

  const subFontFamilyCss = useMemo(() => {
    switch (subFont) {
      case 'Sans':
        return 'Arial, Helvetica, sans-serif';
      case 'Serif':
        return 'Georgia, Times New Roman, serif';
      case 'Mono':
        return 'Consolas, Courier New, monospace';
      case 'Rounded':
        return 'ui-rounded, Trebuchet MS, sans-serif';
      default:
        return 'inherit';
    }
  }, [subFont]);

  if (!mediaInfo) {
    return (
      <main
        className="launcher"
        onClick={() => {
          if (historyOpen) {
            setHistoryOpen(false);
            setHistorySelectMode(false);
            setSelectedHistoryUrls([]);
          }
        }}
      >
        <div className="launcher-top-right" onClick={(e) => e.stopPropagation()}>
          {!isStandalone && (
            <button
              type="button"
              className="history-btn"
              onClick={async () => {
                if (installPrompt) {
                  try {
                    await installPrompt.prompt();
                    setInstallPrompt(null);
                    return;
                  } catch {
                    // fallback to guide modal
                  }
                }
                setInstallModalOpen(true);
              }}
            >
              <span>Install App</span>
            </button>
          )}
          <button
            type="button"
            className="history-btn"
            onClick={() => {
              setSyncMsg('');
              setSyncModalOpen(true);
            }}
          >
            <span>Sync Devices</span>
          </button>
          <button
            type="button"
            className="history-btn"
            onClick={() => {
              setHistoryOpen((v) => {
                if (v) {
                  setHistorySelectMode(false);
                  setSelectedHistoryUrls([]);
                }
                return !v;
              });
            }}
          >
            <IconHistory size={16} />
            <span>History</span>
          </button>

          {historyOpen && (
            <div className="history-panel">
              <div className="pop-header">
                <span>RECENTLY WATCHED</span>
                {watchHistory.length > 0 && (
                  <div className="history-hdr-actions">
                    {!historySelectMode ? (
                      <button
                        type="button"
                        className="history-hdr-btn"
                        onClick={() => {
                          setHistorySelectMode(true);
                          setSelectedHistoryUrls([]);
                        }}
                      >
                        Select
                      </button>
                    ) : (
                      <>
                        {selectedHistoryUrls.length > 0 && (
                          <button
                            type="button"
                            className="history-hdr-btn amber"
                            onClick={() => {
                              const delSet = new Set(selectedHistoryUrls);
                              const remaining = watchHistory.filter((h) => !delSet.has(h.url));
                              setWatchHistory(remaining);
                              setHistoryThumbs((prev) => {
                                const next = { ...prev };
                                for (const u of selectedHistoryUrls) {
                                  if (next[u]) {
                                    URL.revokeObjectURL(next[u]);
                                    delete next[u];
                                  }
                                }
                                return next;
                              });
                              if (remaining.length === 0) {
                                localStorage.removeItem('streamvault_history');
                                clearAllThumbs();
                              } else {
                                localStorage.setItem(
                                  'streamvault_history',
                                  JSON.stringify(remaining)
                                );
                                deleteThumbBlobs(selectedHistoryUrls);
                              }
                              setSelectedHistoryUrls([]);
                              setHistorySelectMode(false);
                            }}
                          >
                            Clear ({selectedHistoryUrls.length})
                          </button>
                        )}

                        <button
                          type="button"
                          className="history-hdr-btn"
                          onClick={() => {
                            setHistorySelectMode(false);
                            setSelectedHistoryUrls([]);
                          }}
                        >
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
              {watchHistory.length === 0 ? (
                <div className="pop-item" style={{ color: 'var(--muted)', cursor: 'default' }}>
                  <span>No watch history yet</span>
                </div>
              ) : (
                <div className="history-list">
                  {watchHistory.map((item) => {
                    const thumbUrl = historyThumbs[item.url];
                    const isChecked = selectedHistoryUrls.includes(item.url);
                    const progressPct =
                      item.duration > 0 && item.lastTime > 0
                        ? Math.min(100, Math.round((item.lastTime / item.duration) * 100))
                        : 0;
                    return (
                      <button
                        key={item.url}
                        type="button"
                        className={`history-item ${historySelectMode && isChecked ? 'selected' : ''}`}
                        onClick={() => {
                          if (historySelectMode) {
                            setSelectedHistoryUrls((prev) =>
                              prev.includes(item.url)
                                ? prev.filter((u) => u !== item.url)
                                : [...prev, item.url]
                            );
                            return;
                          }
                          loadStreamFromUrl(
                            item.url,
                            item.episodeIndex || 0,
                            item.lastTime || 0
                          );
                        }}
                      >
                        {historySelectMode && (
                          <span className={`history-check ${isChecked ? 'checked' : ''}`}>
                            {isChecked ? '✓' : ''}
                          </span>
                        )}
                        <div className="history-thumb">
                          {thumbUrl ? (
                            <img src={thumbUrl} alt={item.title} />
                          ) : (
                            <IconPlay size={16} />
                          )}
                          {progressPct > 0 && (
                            <div className="history-progress-track">
                              <div
                                className="history-progress-fill"
                                style={{ width: `${progressPct}%` }}
                              />
                            </div>
                          )}
                        </div>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="history-item-title">{item.title}</div>
                          <div className="history-item-meta">
                            <span className="history-badge">
                              {item.kind === 'zip' ? 'ZIP SERIES' : 'VIDEO'}
                            </span>
                            {item.episodeLabel && <span>· {item.episodeLabel}</span>}
                            {item.lastTime > 0 && (
                              <span>· {formatTime(item.lastTime)}</span>
                            )}
                            <span>· {formatRelativeTime(item.updatedAt)}</span>
                          </div>
                        </div>
                        {!historySelectMode && <IconPlay size={14} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="launcher-card">
          <div className="launcher-brand">
            <div className="launcher-logo">
              <IconPlay size={20} />
            </div>
            <div>
              <h1>StreamVault OTT Player</h1>
              <p>Direct Movie, Series &amp; .ZIP Cloud Streaming (Seekable)</p>
            </div>
          </div>

          <div className="launcher-tabs">
            <button
              type="button"
              className={`launcher-tab ${inputMode === 'single' ? 'active' : ''}`}
              onClick={() => setInputMode('single')}
            >
              Single Link
            </button>
            <button
              type="button"
              className={`launcher-tab ${inputMode === 'playlist' ? 'active' : ''}`}
              onClick={() => setInputMode('playlist')}
            >
              Multi-Link Playlist
            </button>
          </div>

          {inputMode === 'single' ? (
            <form className="launcher-form" onSubmit={handleInspect}>
              <div className="launcher-input-wrap">
                <input
                  className="launcher-input"
                  type="url"
                  placeholder="Paste direct link (.mp4, .mkv, .avi, .webm, .mov, .zip)..."
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  required
                />
                {urlInput && (
                  <span
                    role="button"
                    tabIndex={0}
                    className="launcher-clear-x"
                    title="Clear"
                    aria-label="Clear URL"
                    onClick={() => {
                      setUrlInput('');
                      setError('');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setUrlInput('');
                        setError('');
                      }
                    }}
                  >
                    ✕
                  </span>
                )}
              </div>
              <button className="launcher-btn" type="submit" disabled={loading}>
                {loading ? 'Loading...' : 'Watch Now'}
              </button>
            </form>
          ) : (
            <form className="launcher-form" onSubmit={handleLaunchPlaylist} style={{ flexDirection: 'column' }}>
              <textarea
                className="launcher-textarea"
                placeholder="Paste multiple episode or movie URLs (one per line)..."
                value={playlistInput}
                onChange={(e) => setPlaylistInput(e.target.value)}
              />
              <button className="launcher-btn" type="submit">
                Watch Playlist
              </button>
            </form>
          )}

          {error && <div className="launcher-error">{error}</div>}

          <div className="launcher-tips">
            • Stream direct video links, multi-link playlists, and .zip series archives instantly.<br />
            • Smart Seek Cache activates automatically if the source server does not support seeking.
          </div>
        </div>

        {(watchHistory.length > 0 || offlineDownloads.length > 0) && (() => {
          const heroItem = watchHistory[0] || null;
          const heroMeta = heroItem ? historyMetaMap[heroItem.url] : null;
          const heroThumb = heroItem
            ? heroMeta?.backdrop || heroMeta?.poster || historyThumbs[heroItem.url] || ''
            : '';
          const heroPct =
            heroItem && heroItem.duration > 0 && heroItem.lastTime > 0
              ? Math.min(100, Math.round((heroItem.lastTime / heroItem.duration) * 100))
              : 0;
          const heroRemMin =
            heroItem && heroItem.duration > heroItem.lastTime
              ? Math.max(1, Math.round((heroItem.duration - heroItem.lastTime) / 60))
              : 0;

          const filteredHistory = watchHistory.filter((h) => {
            if (dashSearch && !h.title.toLowerCase().includes(dashSearch.toLowerCase())) return false;
            if (dashFilter === 'watchlist') return watchlist.some((w) => w.url === h.url);
            if (dashFilter === 'zip') return h.kind === 'zip';
            return true;
          });

          const filteredOffline = offlineDownloads.filter(
            (o) => !dashSearch || o.name.toLowerCase().includes(dashSearch.toLowerCase())
          );

          return (
            <div className="dash-section">
              {heroItem && dashFilter === 'all' && !dashSearch && (
                <div
                  className="dash-hero"
                  role="button"
                  tabIndex={0}
                  onClick={() =>
                    loadStreamFromUrl(heroItem.url, heroItem.episodeIndex || 0, heroItem.lastTime || 0)
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      loadStreamFromUrl(heroItem.url, heroItem.episodeIndex || 0, heroItem.lastTime || 0);
                    }
                  }}
                >
                  {heroThumb && <img className="dash-hero-bg" src={heroThumb} alt={heroItem.title} />}
                  <div className="dash-hero-grad" />
                  <div className="dash-hero-content">
                    <div className="dash-hero-badges">
                      <span className="dash-hero-tag">RESUME</span>
                      {heroItem.episodeLabel && <span>{heroItem.episodeLabel}</span>}
                      {heroMeta?.rating && <span style={{ color: '#fbbf24' }}>★ {heroMeta.rating}</span>}
                      {heroRemMin > 0 && <span style={{ color: '#9ca3af' }}>{heroRemMin}m left</span>}
                    </div>
                    <div className="dash-hero-title">{heroMeta?.showName || heroItem.title}</div>
                    {heroMeta?.overview && <div className="dash-hero-desc">{heroMeta.overview}</div>}
                    <div className="dash-hero-actions">
                      <button type="button" className="dash-hero-btn">
                        <IconPlay size={14} /> Resume Watching
                      </button>
                    </div>
                  </div>
                  {heroPct > 0 && (
                    <div className="history-progress-track">
                      <div className="history-progress-fill" style={{ width: `${heroPct}%` }} />
                    </div>
                  )}
                </div>
              )}

              <div className="dash-header">
                <div className="dash-filters">
                  {[
                    { id: 'all', label: 'Continue Watching' },
                    { id: 'watchlist', label: `Watchlist (${watchlist.length})` },
                    { id: 'zip', label: 'ZIP Series' },
                    { id: 'offline', label: `Offline (${offlineDownloads.length})` },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      className={`dash-filter-pill ${dashFilter === tab.id ? 'active' : ''}`}
                      onClick={() => setDashFilter(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <input
                  className="dash-search"
                  type="search"
                  placeholder="Search..."
                  value={dashSearch}
                  onChange={(e) => setDashSearch(e.target.value)}
                />
              </div>

              <div className="dash-grid">
                {dashFilter === 'offline' ? (
                  filteredOffline.length === 0 ? (
                    <div style={{ color: 'var(--muted)', fontSize: 12, padding: '12px 4px' }}>
                      No offline downloads yet. Download any episode/video (&le;1.2 GB) to play offline here.
                    </div>
                  ) : (
                    filteredOffline.map((off) => (
                      <div
                        key={off.id}
                        className="dash-card"
                        role="button"
                        tabIndex={0}
                        onClick={() => playOfflineItem(off)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') playOfflineItem(off);
                        }}
                      >
                        <div className="dash-card-media">
                          <IconPlay size={22} />
                          <span className="dash-card-ep">OFFLINE</span>
                          <span className="dash-card-rating">{formatBytes(off.size)}</span>
                        </div>
                        <div className="dash-card-body">
                          <div className="dash-card-title">{off.name}</div>
                          <div className="dash-card-sub">
                            Saved {formatRelativeTime(off.savedAt)} · Ready offline
                          </div>
                        </div>
                        <button
                          type="button"
                          className="dash-card-del"
                          title="Delete offline file"
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteOfflineDownload(off.id).then(() =>
                              listOfflineDownloads().then((rows) => setOfflineDownloads(rows))
                            );
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    ))
                  )
                ) : (
                  filteredHistory.slice(0, 10).map((item) => {
                    const meta = historyMetaMap[item.url];
                    const thumb = meta?.backdrop || meta?.poster || historyThumbs[item.url] || '';
                    const pct =
                      item.duration > 0 && item.lastTime > 0
                        ? Math.min(100, Math.round((item.lastTime / item.duration) * 100))
                        : 0;
                    const remMin =
                      item.duration > item.lastTime
                        ? Math.max(1, Math.round((item.duration - item.lastTime) / 60))
                        : 0;
                    const saved = watchlist.some((w) => w.url === item.url);
                    return (
                      <div
                        key={item.url}
                        className="dash-card"
                        role="button"
                        tabIndex={0}
                        onClick={() => loadStreamFromUrl(item.url, item.episodeIndex || 0, item.lastTime || 0)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') loadStreamFromUrl(item.url, item.episodeIndex || 0, item.lastTime || 0);
                        }}
                      >
                        <div className="dash-card-media">
                          {thumb ? <img src={thumb} alt={item.title} /> : <IconPlay size={22} />}
                          {item.episodeLabel && <span className="dash-card-ep">{item.episodeLabel}</span>}
                          {meta?.rating && <span className="dash-card-rating">★ {meta.rating}</span>}
                          {pct > 0 && (
                            <div className="history-progress-track">
                              <div className="history-progress-fill" style={{ width: `${pct}%` }} />
                            </div>
                          )}
                        </div>
                        <div className="dash-card-body">
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            <div className="dash-card-title">{meta?.showName || item.title}</div>
                            <button
                              type="button"
                              className="history-hdr-btn"
                              style={{ padding: '2px 6px', fontSize: 10 }}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleWatchlistItem(item);
                              }}
                            >
                              {saved ? '★' : '☆'}
                            </button>
                          </div>
                          <div className="dash-card-sub">
                            {remMin > 0 ? `${remMin}m left · ` : ''}
                            {meta?.overview || `${item.kind === 'zip' ? 'ZIP Series' : 'Video'} · ${formatRelativeTime(item.updatedAt)}`}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="dash-card-del"
                          title="Remove from history"
                          onClick={(e) => {
                            e.stopPropagation();
                            const remaining = watchHistory.filter((h) => h.url !== item.url);
                            setWatchHistory(remaining);
                            localStorage.setItem('streamvault_history', JSON.stringify(remaining));
                            deleteThumbBlobs([item.url]);
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          );
        })()}

        {installModalOpen && (
          <div className="ott-modal-backdrop" onClick={() => setInstallModalOpen(false)}>
            <div className="ott-dl-modal" onClick={(e) => e.stopPropagation()}>
              <div className="pop-header">
                <span>INSTALL STREAMVAULT APP</span>
                <button type="button" className="pop-close" onClick={() => setInstallModalOpen(false)}>
                  <IconClose />
                </button>
              </div>
              <div className="dl-body" style={{ fontSize: 13, lineHeight: 1.55, color: '#cbd5e1' }}>
                <div style={{ marginBottom: 8 }}>
                  <strong style={{ color: '#fff' }}>Android (Chrome / Edge):</strong> Tap browser menu{' '}
                  <code>⋮</code> → <strong>Install app</strong> / <strong>Add to Home screen</strong>.
                </div>
                <div style={{ marginBottom: 8 }}>
                  <strong style={{ color: '#fff' }}>iPhone / iPad (Safari):</strong> Tap{' '}
                  <strong>Share</strong> (<code>□↑</code>) → <strong>Add to Home Screen</strong>.
                </div>
                <div>
                  <strong style={{ color: '#fff' }}>PC / Mac (Chrome / Edge):</strong> Click the{' '}
                  <strong>Install</strong> icon on the right side of the address bar.
                </div>
              </div>
              <div className="dl-footer">
                <button type="button" className="dl-btn-primary" onClick={() => setInstallModalOpen(false)}>
                  Got it
                </button>
              </div>
            </div>
          </div>
        )}

        {syncModalOpen && (
          <div className="ott-modal-backdrop" onClick={() => setSyncModalOpen(false)}>
            <div className="ott-dl-modal" onClick={(e) => e.stopPropagation()}>
              <div className="pop-header">
                <span>CLOUD WATCHLIST &amp; DEVICE SYNC</span>
                <button type="button" className="pop-close" onClick={() => setSyncModalOpen(false)}>
                  <IconClose />
                </button>
              </div>
              <div className="dl-body">
                <span className="share-field-label">Sync Code (leave blank on Push to generate)</span>
                <input
                  className="launcher-input"
                  style={{ marginBottom: 10 }}
                  placeholder="e.g. SV-4K9M"
                  value={syncCode}
                  onChange={(e) => setSyncCode(e.target.value.toUpperCase())}
                />
                <span className="share-field-label">Optional PIN</span>
                <input
                  className="launcher-input"
                  type="password"
                  placeholder="Optional 4-digit PIN"
                  value={syncPin}
                  onChange={(e) => setSyncPin(e.target.value)}
                />
                {syncMsg && (
                  <div style={{ marginTop: 10, fontSize: 12, color: '#ff9000' }}>{syncMsg}</div>
                )}
              </div>
              <div className="dl-footer">
                <button
                  type="button"
                  className="dl-btn-cancel"
                  disabled={syncBusy}
                  onClick={() => handleCloudSync('pull')}
                >
                  Pull from Cloud
                </button>
                <button
                  type="button"
                  className="dl-btn-primary"
                  disabled={syncBusy}
                  onClick={() => handleCloudSync('push')}
                >
                  {syncBusy ? 'Syncing...' : 'Push to Cloud'}
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    );
  }

  const displayTitle = activeEntry
    ? activeEntry.meta.title
    : (mediaInfo.filename || 'Video Stream').replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ');

  const seMatch = (activeFilename || '').match(/S(\d{1,2})\s*[.\-_ ]*E(\d{1,3})/i);
  const episodeTag = seMatch
    ? `S${seMatch[1].padStart(2, '0')}E${seMatch[2].padStart(2, '0')}`
    : activeEntry
    ? activeEntry.meta.code
    : '';

  const probedLanguages =
    probedInfo?.audioTracks?.length > 0
      ? Array.from(
          new Set(probedInfo.audioTracks.map((t) => t.language).filter(Boolean))
        ).join(', ')
      : '';
  const headerAudioDisplay = probedLanguages || activeAudioLabel;

  const subMeta = episodeTag
    ? episodeTag
    : `${formatBytes(mediaInfo.size)}${
        cacheStatus?.totalBytes
          ? ` · Buffered ${Math.round(
              (cacheStatus.downloadedBytes / cacheStatus.totalBytes) * 100
            )}%`
          : ''
      }`;

  const totalDuration = Math.max(
    probedInfo?.duration || 0,
    knownDurationRef.current,
    !useTransmux && duration && Number.isFinite(duration) ? duration : 0
  );

  const seekPillPct =
    seekOverlay && totalDuration > 0
      ? Math.min(100, (seekOverlay.time / totalDuration) * 100)
      : 0;

  const realResolution =
    detectedResolution ||
    (probedInfo?.video?.height ? `${probedInfo.video.height}p` : '1080p');
  const realCodec = probedInfo?.video?.codec || 'SOURCE';
  const activeSizeBytes = activeEntry ? activeEntry.uncompressedSize : mediaInfo?.size || 0;
  const rawBitrate =
    probedInfo?.video?.bitrate > 0
      ? probedInfo.video.bitrate
      : activeSizeBytes > 0 && totalDuration > 0
      ? (activeSizeBytes * 8) / totalDuration
      : 0;
  const realBitrateMbps = rawBitrate > 0 ? (rawBitrate / 1_000_000).toFixed(1) : null;

  return (
    <div
      ref={stageRef}
      className={`ott-stage ${isFullscreen ? 'is-fullscreen' : ''} ${forceLandscape ? 'force-landscape' : ''}`}
      onMouseMove={() => {
        if (Date.now() - lastTouchTimeRef.current < 600) return;
        wakeControls();
      }}
      onClick={() => {
        if (activeMenu) setActiveMenu(null);
      }}
    >
      <svg
        width="0"
        height="0"
        style={{ position: 'absolute', pointerEvents: 'none' }}
        aria-hidden="true"
      >
        <defs>
          <filter id="ott-video-enhance" colorInterpolationFilters="sRGB">
            <feConvolveMatrix
              order="3"
              kernelMatrix="0 -0.22 0 -0.22 1.88 -0.22 0 -0.22 0"
              preserveAlpha="true"
            />
          </filter>
        </defs>
      </svg>
      <div
        className="ott-video-box"
        onPointerDown={handleVideoPointerDown}
        onPointerMove={handleVideoPointerMove}
        onPointerUp={handleVideoPointerUp}
        onPointerCancel={handleVideoPointerCancel}
        onClick={handleVideoClick}
        onDoubleClick={handleVideoDoubleClick}
      >
        <div className="ott-video-frame" style={frameStyle}>
          <video
            ref={videoRef}
            className="ott-video"
            style={videoStyle}
            src={isHlsMode ? undefined : streamUrl || undefined}
            autoPlay
            playsInline
            onLoadStart={() => setIsBuffering(true)}
            onPlay={() => setPlaying(true)}
            onPause={() => {
              setPlaying(false);
              persistProgressAndThumb(false);
            }}
            onWaiting={() => {
              setIsBuffering(true);
              const now = Date.now();
              if (
                !manualBufferLockRef.current &&
                bufferModeRef.current === 'auto' &&
                now - lastUserSeekAtRef.current > 3500
              ) {
                const recent = stallTimesRef.current.filter((t) => now - t < 20000);
                recent.push(now);
                stallTimesRef.current = recent;
                if (recent.length >= 2) {
                  stallTimesRef.current = [];
                  autoSwitchedSaverRef.current = true;
                  applyBufferMode('saver', { badgeText: 'DATA SAVER · SLOW NET' });
                }
              }
            }}
            onSeeking={() => setIsBuffering(true)}
            onSeeked={(e) => {
              const v = e.currentTarget;
              if (nativeSeekWatchdogRef.current) {
                clearTimeout(nativeSeekWatchdogRef.current);
                nativeSeekWatchdogRef.current = null;
              }
              const nowPos = useTransmux ? transmuxOffset + v.currentTime : v.currentTime;
              if (
                !useTransmux &&
                !v.seeking &&
                pendingVisualTime !== null &&
                Math.abs(nowPos - pendingVisualTime) > 12
              ) {
                startHlsAt(pendingVisualTime);
                return;
              }
              setIsBuffering(false);
              if (pendingVisualTime === null || Math.abs(nowPos - pendingVisualTime) < 3) {
                clearVisualSeekTime();
              }
              if (
                subtitleEnabled &&
                activeSubTrack?.url?.startsWith('/api/extract-sub') &&
                subStartSecRef.current > 0 &&
                nowPos < subStartSecRef.current - 5
              ) {
                const base = activeSubTrack.url.split('&start=')[0];
                const newStart = nowPos > 25 ? Math.max(0, Math.floor(nowPos - 10)) : 0;
                setSelectedSubUrl(newStart > 0 ? `${base}&start=${newStart}` : base);
              }
            }}
            onLoadedData={() => {
              setIsBuffering(false);
              if (!sessionBrightThumbRef.current) {
                setTimeout(() => persistProgressAndThumb(true), 1200);
              }
            }}
            onCanPlay={(e) => {
              if (!seekingCacheRef.current) setIsBuffering(false);
              if (useTransmux && !seekingCacheRef.current && e.currentTarget.paused) {
                e.currentTarget.play().catch(() => {});
              }
            }}
            onPlaying={() => {
              if (!seekingCacheRef.current) setIsBuffering(false);
              clearVisualSeekTime();
            }}
            onTimeUpdate={(e) => {
              const v = e.currentTarget;
              if (!seekingCacheRef.current && isBuffering && v.readyState >= 3 && !v.paused) {
                setIsBuffering(false);
              }
              if (pendingVisualTime !== null) {
                const nowDisplay = useTransmux ? transmuxOffset + v.currentTime : v.currentTime;
                if (Math.abs(nowDisplay - pendingVisualTime) < 2.5) {
                  clearVisualSeekTime();
                }
              }
              let nextBufEnd = playbackTimeRef.current.bufferedEnd;
              if (v.buffered.length > 0) {
                let matchedEnd = null;
                for (let i = 0; i < v.buffered.length; i++) {
                  if (
                    v.currentTime >= v.buffered.start(i) - 0.5 &&
                    v.currentTime <= v.buffered.end(i) + 0.5
                  ) {
                    matchedEnd = v.buffered.end(i);
                    break;
                  }
                }
                const endSec = matchedEnd !== null ? matchedEnd : v.currentTime;
                if (Math.abs(endSec - nextBufEnd) >= 0.4 || endSec === 0) {
                  nextBufEnd = endSec;
                }
              }
              notifyPlaybackTime(v.currentTime, nextBufEnd);
              if (!sessionBrightThumbRef.current && v.currentTime > 12) {
                persistProgressAndThumb(true);
              }
              const now = Date.now();
              if (now - lastProgressWriteRef.current > 10000) {
                lastProgressWriteRef.current = now;
                persistProgressAndThumb(false);
              }
            }}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (!useTransmux && Number.isFinite(v.duration) && v.duration > 5) {
                setDuration(v.duration);
                knownDurationRef.current = v.duration;
              } else if (!useTransmux && Number.isFinite(v.duration)) {
                setDuration(v.duration);
              }
              v.playbackRate = playbackRate;
              if (pendingRestoreTimeRef.current > 0 && !useTransmux) {
                v.currentTime = pendingRestoreTimeRef.current;
                pendingRestoreTimeRef.current = 0;
              }
              if (v.videoHeight) {
                setDetectedResolution(`${v.videoHeight}p`);
              }
            }}
            onEnded={() => {
              if (autoSkip && mediaInfo.kind === 'zip' && activeIndex + 1 < playableEntries.length) {
                goNextEpisode();
              }
            }}
            onError={(e) => {
              const v = e.currentTarget;
              const errCode = v?.error?.code;
              if (errCode === 2 && !useTransmux && netRetryRef.current < 2) {
                netRetryRef.current++;
                pendingRestoreTimeRef.current = v.currentTime || pendingRestoreTimeRef.current;
                setIsBuffering(true);
                showToast('Network drop — retrying stream...');
                setTimeout(() => {
                  v?.load?.();
                }, 450);
                return;
              }
              if (errCode === 3 || errCode === 4) {
                const curPos = useTransmux
                  ? transmuxOffsetRef.current + (v?.currentTime || 0)
                  : v?.currentTime || 0;
                if (advancePlaybackModeFallback(curPos)) {
                  return;
                }
              }
              setIsBuffering(false);
              showToast(
                'Unsupported browser codec — use Download → Share to copy the VLC stream URL.'
              );
            }}
          />
        </div>
      </div>

      {/* Synced Custom Subtitle Overlay */}
      <SubtitleOverlay
        store={playbackTimeStore}
        subtitleEnabled={subtitleEnabled}
        parsedCues={parsedCues}
        useTransmux={useTransmux}
        transmuxOffset={transmuxOffset}
        findCueAtTime={findCueAtTime}
        style={{
          bottom: `${11 + subFromBottom}%`,
          fontFamily: subFontFamilyCss,
          fontSize: `${Math.round((subFontSize / 100) * 19)}px`,
          background: `rgba(0, 0, 0, ${subBgOpacity / 100})`,
          color: '#fff',
          textShadow: `0 0 ${subShadowBlur}px rgba(0,0,0,0.95), 0 0 ${subOutlineWidth}px #000, 0 1px ${subOutlineWidth}px #000`,
        }}
      />

      {/* Gradients */}
      <div className={`ott-grad-top ${controlsVisible ? '' : 'ott-hidden'}`} />
      <div className={`ott-grad-bottom ${controlsVisible ? '' : 'ott-hidden'}`} />

      {toast && <div className="ott-toast">{toast}</div>}

      {activeDownload && (
        <div className="dl-toast-card" onClick={(e) => e.stopPropagation()}>
          <div className="dl-toast-top">
            <span className="dl-toast-name">{activeDownload.label}</span>
            <button
              type="button"
              className="history-hdr-btn"
              style={{ padding: '2px 7px', fontSize: 10 }}
              onClick={() => {
                downloadAbortRef.current?.abort();
                setActiveDownload(null);
              }}
            >
              Cancel
            </button>
          </div>
          <div className="dl-toast-meta">
            <span>
              {formatBytes(activeDownload.loaded)}
              {activeDownload.total > 0 ? ` / ${formatBytes(activeDownload.total)}` : ''}
            </span>
            <span>{activeDownload.total > 0 ? `${activeDownload.pct}%` : 'Downloading...'}</span>
          </div>
          <div className="dl-toast-bar">
            <div className="dl-toast-fill" style={{ width: `${activeDownload.pct || 12}%` }} />
          </div>
        </div>
      )}

      {/* Top Header */}
      <div
        className={`ott-top ${controlsVisible ? '' : 'ott-hidden'}`}
        onPointerDown={wakeControls}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ott-top-left">
          <button
            type="button"
            className="circle-btn"
            data-tip="Back"
            data-tip-pos="bottom"
            data-tip-align="left"
            onClick={() => exitToLauncher(false)}
          >
            <IconBack />
          </button>
          <div className="ott-title-wrap">
            <div className="ott-title">{displayTitle}</div>
            <div className="ott-sub">
              {subMeta} · <span>{headerAudioDisplay}</span>
            </div>
          </div>
        </div>

        <div className="ott-top-right">
          <button
            type="button"
            className="circle-btn"
            data-tip="View All Episodes"
            data-tip-pos="bottom"
            data-tip-align="right"
            onClick={() => {
              kickBtn('epTop');
              setActiveMenu(activeMenu === 'episodes' ? null : 'episodes');
            }}
          >
            <span
              key={`epTop-${btnKick.epTop || 0}`}
              className={btnKick.epTop ? 'anim-origin-drop' : undefined}
            >
              <IconEpisodes />
            </span>
          </button>
          <button
            type="button"
            className="circle-btn"
            data-tip="Download & Share"
            data-tip-pos="bottom"
            data-tip-align="right"
            onClick={() => {
              kickBtn('dl');
              setDownloadChoice('current');
              setDlDropdownOpen(false);
              setActiveMenu(activeMenu === 'download' ? null : 'download');
            }}
          >
            <span
              key={`dl-${btnKick.dl || 0}`}
              className={btnKick.dl ? 'anim-origin-drop' : undefined}
            >
              <IconDownload />
            </span>
          </button>
        </div>
      </div>

      {/* CENTERED DOWNLOAD MODAL */}
      {activeMenu === 'download' && (() => {
        const isZip = mediaInfo.kind === 'zip';
        let selectedName = displayTitle;
        let selectedSize = mediaInfo.size;
        let selectedUrl = `/api/proxy?url=${encodeURIComponent(
          mediaInfo.url
        )}&name=${encodeURIComponent(mediaInfo.filename || 'video.mp4')}&download=1`;

        let selectedTag = 'FILE';
        let selectedLabel = displayTitle;
        if (isZip) {
          if (downloadChoice === 'zip') {
            selectedTag = 'ZIP';
            selectedName = mediaInfo.filename || 'Full .ZIP Archive';
            selectedLabel = 'Full .ZIP Archive';
            selectedSize = mediaInfo.size;
            selectedUrl = `/api/proxy?url=${encodeURIComponent(
              mediaInfo.url
            )}&name=${encodeURIComponent(mediaInfo.filename || 'archive.zip')}&download=1`;
          } else {
            const epIdx = downloadChoice.startsWith('ep:')
              ? Number(downloadChoice.slice(3))
              : activeIndex;
            const ep = playableEntries[epIdx] || activeEntry || playableEntries[0];
            if (ep) {
              selectedTag = ep.meta.code || 'EP';
              selectedName = `${ep.meta.code} · ${ep.meta.title}`;
              selectedLabel = ep.meta.title || ep.name;
              selectedSize = ep.uncompressedSize;
              selectedUrl = `${buildZipEntryUrl(mediaInfo.url, ep, false)}&download=1`;
            }
          }
        }

        return (
          <div
            className="ott-modal-backdrop"
            onClick={(e) => {
              e.stopPropagation();
              setDlDropdownOpen(false);
              setActiveMenu(null);
            }}
          >
            <div
              className="ott-dl-modal"
              onClick={(e) => {
                e.stopPropagation();
                if (dlDropdownOpen) setDlDropdownOpen(false);
              }}
            >
              <div className="pop-header">
                <span>DOWNLOAD</span>
                <button
                  type="button"
                  className="pop-close"
                  onClick={() => {
                    setDlDropdownOpen(false);
                    setActiveMenu(null);
                  }}
                >
                  <IconClose />
                </button>
              </div>

              <div className="dl-body">
                {isZip && (
                  <>
                    <div className="dl-label-row">
                      <span>Select Episode or Archive</span>
                      <span>{playableEntries.length} Episodes</span>
                    </div>
                    <div
                      className="dl-dropdown-wrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className={`dl-trigger ${dlDropdownOpen ? 'open' : ''}`}
                        onClick={() => setDlDropdownOpen((v) => !v)}
                      >
                        <div className="dl-trigger-left">
                          <span className="dl-tag">{selectedTag}</span>
                          <span className="dl-trigger-text">{selectedLabel}</span>
                        </div>
                        <div className="dl-trigger-right">
                          <span className="dl-trigger-size">{formatBytes(selectedSize)}</span>
                          <span className="dl-trigger-chev">
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </span>
                        </div>
                      </button>

                      {dlDropdownOpen && (
                        <div className="dl-menu">
                          <div className="dl-menu-scroll">
                            {activeEntry && (
                              <button
                                type="button"
                                className={`dl-option ${downloadChoice === 'current' ? 'active' : ''}`}
                                onClick={() => {
                                  setDownloadChoice('current');
                                  setDlDropdownOpen(false);
                                }}
                              >
                                <div className="dl-option-left">
                                  <span className="dl-opt-code">{activeEntry.meta.code}</span>
                                  <span className="dl-opt-title">Current Episode</span>
                                </div>
                                <div className="dl-option-right">
                                  <span className="dl-opt-size">
                                    {formatBytes(activeEntry.uncompressedSize)}
                                  </span>
                                  {downloadChoice === 'current' && (
                                    <span className="dl-opt-check">✓</span>
                                  )}
                                </div>
                              </button>
                            )}

                            <button
                              type="button"
                              className={`dl-option ${downloadChoice === 'zip' ? 'active' : ''}`}
                              onClick={() => {
                                setDownloadChoice('zip');
                                setDlDropdownOpen(false);
                              }}
                            >
                              <div className="dl-option-left">
                                <span className="dl-opt-code">ZIP</span>
                                <span className="dl-opt-title">Full .ZIP Archive</span>
                              </div>
                              <div className="dl-option-right">
                                <span className="dl-opt-size">{formatBytes(mediaInfo.size)}</span>
                                {downloadChoice === 'zip' && (
                                  <span className="dl-opt-check">✓</span>
                                )}
                              </div>
                            </button>

                            <div className="dl-menu-divider" />

                            {playableEntries.map((item) => {
                              const val = `ep:${item.globalIndex}`;
                              const isSel = downloadChoice === val;
                              return (
                                <button
                                  key={item.name}
                                  type="button"
                                  className={`dl-option ${isSel ? 'active' : ''}`}
                                  onClick={() => {
                                    setDownloadChoice(val);
                                    setDlDropdownOpen(false);
                                  }}
                                >
                                  <div className="dl-option-left">
                                    <span className="dl-opt-code">{item.meta.code}</span>
                                    <span className="dl-opt-title">{item.meta.title}</span>
                                  </div>
                                  <div className="dl-option-right">
                                    <span className="dl-opt-size">
                                      {formatBytes(item.uncompressedSize)}
                                    </span>
                                    {isSel && <span className="dl-opt-check">✓</span>}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                )}

                <div className="dl-summary-box">
                  <div className="dl-summary-meta">
                    <span className="dl-summary-sub">Ready to Download</span>
                    <span className="dl-summary-name">{selectedName}</span>
                  </div>
                  <span className="dl-summary-size">{formatBytes(selectedSize)}</span>
                </div>
              </div>

              <div className="dl-footer">
                <button
                  type="button"
                  className="dl-btn-share"
                  onClick={() => {
                    setDlDropdownOpen(false);
                    setActiveMenu('share');
                  }}
                >
                  <IconShare size={15} />
                  <span>Share</span>
                </button>

                <div className="dl-footer-right">
                  <button
                    type="button"
                    className="dl-btn-cancel"
                    onClick={() => {
                      setDlDropdownOpen(false);
                      setActiveMenu(null);
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="dl-btn-primary"
                    onClick={() => {
                      setDlDropdownOpen(false);
                      triggerDownloadUrl(selectedUrl, selectedName);
                    }}
                  >
                    Download Now
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* CENTERED SHARE & QR MODAL */}
      {activeMenu === 'share' && (() => {
        const sp = new URLSearchParams({ url: mediaInfo.url });
        if (mediaInfo.kind === 'zip' || mediaInfo.kind === 'playlist') sp.set('ep', String(activeIndex));
        const sharePlayUrl =
          typeof window !== 'undefined' ? `${window.location.origin}/?${sp.toString()}` : '';

        return (
          <div
            className="ott-modal-backdrop"
            onClick={(e) => {
              e.stopPropagation();
              setActiveMenu(null);
            }}
          >
            <div className="ott-dl-modal" onClick={(e) => e.stopPropagation()}>
              <div className="pop-header">
                <span>SHARE &amp; QR CODE</span>
                <button
                  type="button"
                  className="pop-close"
                  onClick={() => setActiveMenu(null)}
                >
                  <IconClose />
                </button>
              </div>

              <div className="dl-body">
                {shareQrDataUrl && (
                  <div className="share-qr-wrap">
                    <div className="share-qr-frame">
                      <img src={shareQrDataUrl} alt="Scan QR to play on StreamVault" />
                    </div>
                    <div className="share-qr-hint">
                      Scan with your phone camera to open in Chrome and play directly on StreamVault
                      {typeof window !== 'undefined' &&
                        (window.location.hostname === 'localhost' ||
                          window.location.hostname === '127.0.0.1') && (
                          <div style={{ color: '#ff9000', marginTop: 4 }}>
                            Note: QR uses localhost — open via your Render URL or LAN IP to scan from mobile.
                          </div>
                        )}
                    </div>
                  </div>
                )}

                <span className="share-field-label">Entered Link</span>
                <div className="share-link-row">
                  <input
                    className="share-link-input"
                    type="text"
                    readOnly
                    value={mediaInfo.url}
                    onClick={(e) => e.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="share-copy-btn"
                    onClick={() => copyTextValue(mediaInfo.url, 'Entered link copied!')}
                  >
                    Copy
                  </button>
                </div>

                <span className="share-field-label">StreamVault Direct-Play Link</span>
                <div className="share-link-row">
                  <input
                    className="share-link-input"
                    type="text"
                    readOnly
                    value={sharePlayUrl}
                    onClick={(e) => e.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="share-copy-btn"
                    onClick={() =>
                      copyTextValue(sharePlayUrl, 'StreamVault direct-play link copied!')
                    }
                  >
                    Copy
                  </button>
                </div>
              </div>

              <div className="dl-footer">
                <button
                  type="button"
                  className="dl-btn-cancel"
                  onClick={copyVlcUrl}
                >
                  Copy VLC URL
                </button>
                <div className="dl-footer-right">
                  <button
                    type="button"
                    className="dl-btn-cancel"
                    onClick={() => setActiveMenu('download')}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    className="dl-btn-primary"
                    onClick={() =>
                      copyTextValue(sharePlayUrl, 'StreamVault direct-play link copied!')
                    }
                  >
                    Copy Play Link
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* YouTube-Style Touch Double-Tap Seek Overlay (Left / Right) */}
      {touchSeekZone && (
        <div className={`yt-seek-zone ${touchSeekZone.side}`}>
          <div className="yt-seek-chevrons">
            {touchSeekZone.side === 'right' ? (
              <>
                <svg className="yt-chev" viewBox="0 0 12 20" fill="currentColor">
                  <path d="M2 2l8 8-8 8z" />
                </svg>
                <svg className="yt-chev" viewBox="0 0 12 20" fill="currentColor">
                  <path d="M2 2l8 8-8 8z" />
                </svg>
                <svg className="yt-chev" viewBox="0 0 12 20" fill="currentColor">
                  <path d="M2 2l8 8-8 8z" />
                </svg>
              </>
            ) : (
              <>
                <svg className="yt-chev" viewBox="0 0 12 20" fill="currentColor">
                  <path d="M10 2L2 10l8 8z" />
                </svg>
                <svg className="yt-chev" viewBox="0 0 12 20" fill="currentColor">
                  <path d="M10 2L2 10l8 8z" />
                </svg>
                <svg className="yt-chev" viewBox="0 0 12 20" fill="currentColor">
                  <path d="M10 2L2 10l8 8z" />
                </svg>
              </>
            )}
          </div>
          <span className="yt-seek-label">
            {touchSeekZone.side === 'right' ? '+' : '-'}
            {touchSeekZone.seconds} seconds
          </span>
        </div>
      )}

      {/* Buffering Spinner (shown after 200ms) OR Center Play/Pause */}
      {showSpinner ? (
        <div className="ott-loader-wrap">
          <div className="ott-spinner" />
          <div className="ott-loading-text">
            Loading
            <span className="ott-dot">.</span>
            <span className="ott-dot">.</span>
            <span className="ott-dot">.</span>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className={`ott-center-play ${controlsVisible || !playing ? '' : 'ott-hidden'}`}
          onClick={(e) => {
            e.stopPropagation();
            togglePlay();
          }}
        >
          {playing ? <IconPause size={44} /> : <IconPlay size={44} />}
        </button>
      )}

      {/* Live Alert Pill (SPD 1.75x / SCR STRETCH · 16:9 / VOL 80%) */}
      {liveBadge && (
        <div className="scr-toast-pill">
          <span>{liveBadge.prefix}</span>
          <span>{liveBadge.value}</span>
        </div>
      )}

      {/* Vertical Volume HUD (Image 2 style on ArrowUp / ArrowDown) */}
      {volHudPct !== null && (
        <div className="ott-vol-hud">
          <span className="ott-vol-hud-pct">{volHudPct}%</span>
          <div className="ott-vol-hud-track">
            <div className="ott-vol-hud-fill" style={{ height: `${volHudPct}%` }} />
          </div>
          <span className="ott-vol-hud-label">VOL</span>
        </div>
      )}

      {/* Seek / Forward Pill ONLY when seeking */}
      {seekOverlay && (
        <div className="seek-toast-pill">
          <span className="seek-pill-time">{formatTime(seekOverlay.time)}</span>
          <div className="seek-pill-bar">
            <div className="seek-pill-fill" style={{ width: `${seekPillPct}%` }} />
            <div className="seek-pill-dot" style={{ left: `${seekPillPct}%` }} />
          </div>
          <span className="seek-pill-delta">{seekOverlay.deltaLabel}</span>
        </div>
      )}

      {/* Bottom Controls */}
      <div
        className={`ott-bottom ${controlsVisible ? '' : 'ott-hidden'}`}
        onPointerDown={wakeControls}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ott-pills-row">
          <button
            type="button"
            className="pill-btn"
            disabled={(mediaInfo.kind !== 'zip' && mediaInfo.kind !== 'playlist') || activeIndex <= 0}
            onClick={goPrevEpisode}
          >
            <IconPrev /> Prev
          </button>

          <div className="ott-pills-right">
            <button
              type="button"
              className="pill-btn"
              onClick={() => setAutoSkip((v) => !v)}
            >
              <span className={autoSkip ? 'dot-amber' : 'dot-muted'} />
              Auto skip
            </button>
            <button
              type="button"
              className="pill-btn"
              disabled={
                (mediaInfo.kind !== 'zip' && mediaInfo.kind !== 'playlist') || activeIndex + 1 >= playableEntries.length
              }
              onClick={goNextEpisode}
            >
              Next <IconNext />
            </button>
          </div>
        </div>

        <TimeDisplay
          store={playbackTimeStore}
          isScrubbing={isScrubbing}
          hoverSeek={hoverSeek}
          pendingVisualTime={pendingVisualTime}
          useTransmux={useTransmux}
          transmuxOffset={transmuxOffset}
          totalDuration={totalDuration}
          formatTime={formatTime}
        />

        <SeekBar
          store={playbackTimeStore}
          seekBarRef={seekBarRef}
          handleSeekPointerDown={handleSeekPointerDown}
          handleSeekPointerMove={handleSeekPointerMove}
          handleSeekPointerUp={handleSeekPointerUp}
          handleSeekPointerCancel={handleSeekPointerCancel}
          onPointerLeave={() => {
            if (!isScrubbing) setHoverSeek(null);
          }}
          hoverSeek={hoverSeek}
          isScrubbing={isScrubbing}
          pendingVisualTime={pendingVisualTime}
          useTransmux={useTransmux}
          transmuxOffset={transmuxOffset}
          totalDuration={totalDuration}
          isHlsMode={isHlsMode}
          cacheStatus={cacheStatus}
          formatTime={formatTime}
        />

        <div className="ott-controls">
          <div className="ott-ctrl-left">
            <button
              type="button"
              className="ctrl-btn"
              data-tip={playing ? 'Pause' : 'Play'}
              data-tip-align="left"
              onClick={() => {
                kickBtn('play');
                togglePlay();
              }}
            >
              <span
                key={`play-${btnKick.play || 0}`}
                className={btnKick.play ? 'anim-origin-drop' : undefined}
              >
                {playing ? <IconPause size={17} /> : <IconPlay size={17} />}
              </span>
            </button>

            <div className="vol-wrap">
              <button
                type="button"
                className="ctrl-btn"
                data-tip={muted || volume === 0 ? 'Unmute' : 'Mute'}
                onClick={() => {
                  kickBtn('mute');
                  toggleMute();
                }}
              >
                <span
                  key={`mute-${btnKick.mute || 0}`}
                  className={btnKick.mute ? 'anim-origin-drop' : undefined}
                >
                  {muted || volume === 0 ? <IconMute /> : <IconVolume />}
                </span>
              </button>
              <div className="vol-slider-box">
                <input
                  className="vol-slider"
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={muted ? 0 : volume}
                  onChange={(e) => handleVolumeChange(e.target.value)}
                />
              </div>
            </div>

            <button
              type="button"
              className="ctrl-btn ctrl-hide-portrait"
              data-tip="Rewind 10s"
              onClick={() => {
                setSeekBtnKick((k) => ({ ...k, back: k.back + 1 }));
                triggerTouchSeek('left');
              }}
            >
              <span
                key={`back-${seekBtnKick.back}`}
                className={seekBtnKick.back > 0 ? 'ctrl-seek-kick-back' : undefined}
              >
                <IconSeekBack10 size={19} />
              </span>
            </button>
            <button
              type="button"
              className="ctrl-btn ctrl-hide-portrait"
              data-tip="Forward 10s"
              onClick={() => {
                setSeekBtnKick((k) => ({ ...k, fwd: k.fwd + 1 }));
                triggerTouchSeek('right');
              }}
            >
              <span
                key={`fwd-${seekBtnKick.fwd}`}
                className={seekBtnKick.fwd > 0 ? 'ctrl-seek-kick-fwd' : undefined}
              >
                <IconSeekFwd10 size={19} />
              </span>
            </button>
          </div>

          <div className="ott-ctrl-right">
            <button
              type="button"
              className="ctrl-btn ctrl-hide-portrait"
              data-tip="Picture-in-Picture"
              onClick={() => {
                kickBtn('pip');
                togglePiP();
              }}
            >
              <span
                key={`pip-${btnKick.pip || 0}`}
                className={btnKick.pip ? 'anim-origin-drop' : undefined}
              >
                <IconPiP />
              </span>
            </button>
            <button
              type="button"
              className="ctrl-btn ctrl-hide-portrait"
              data-tip="Screen & Aspect"
              onClick={() => {
                kickBtn('screen');
                setActiveMenu(activeMenu === 'screen' ? null : 'screen');
              }}
            >
              <span
                key={`screen-${btnKick.screen || 0}`}
                className={btnKick.screen ? 'anim-crop' : undefined}
              >
                {screenFit === 'Crop' || cropRatio !== 'None' ? (
                  <IconCropMarks />
                ) : screenFit === 'Stretch' ? (
                  <IconStretch />
                ) : (
                  <IconScreen />
                )}
              </span>
            </button>
            <button
              type="button"
              className="ctrl-btn"
              data-tip="Playback Speed"
              onClick={() => {
                kickBtn('speed');
                setActiveMenu(activeMenu === 'speed' ? null : 'speed');
              }}
            >
              <span
                key={`speed-${btnKick.speed || 0}`}
                className={btnKick.speed ? 'anim-origin-drop' : undefined}
              >
                {playbackRate}×
              </span>
            </button>
            {mediaInfo.kind === 'zip' && (
              <button
                type="button"
                className="ctrl-btn"
                data-tip="View All Episodes"
                onClick={() => {
                  kickBtn('episodes');
                  setActiveMenu(activeMenu === 'episodes' ? null : 'episodes');
                }}
              >
                <span
                  key={`ep-${btnKick.episodes || 0}`}
                  className={btnKick.episodes ? 'anim-origin-drop' : undefined}
                >
                  <IconChevronUp />
                </span>{' '}
                EPISODES
              </button>
            )}
            <button
              type="button"
              className="ctrl-btn amber"
              data-tip="Audio & Boost"
              onClick={() => {
                kickBtn('audio');
                setActiveMenu(activeMenu === 'audio' ? null : 'audio');
              }}
            >
              <span
                key={`audio-${btnKick.audio || 0}`}
                className={btnKick.audio ? 'anim-mic' : undefined}
              >
                <IconAudio />
              </span>{' '}
              <span className="ctrl-label-hide-portrait">{activeAudioLabel}</span>
            </button>
            <button
              type="button"
              className={`ctrl-btn ${activeSubTrack && subtitleEnabled ? 'amber' : ''}`}
              data-tip="Subtitles"
              onClick={() => {
                kickBtn('cc');
                setActiveMenu(activeMenu === 'subtitles' ? null : 'subtitles');
              }}
            >
              <span
                key={`cc-${btnKick.cc || 0}`}
                className={btnKick.cc ? 'anim-cc' : undefined}
              >
                <IconCC />
              </span>{' '}
              <span className="ctrl-label-hide-portrait">
                {activeSubTrack && subtitleEnabled ? activeSubTrack.code || 'ON' : 'OFF'}
              </span>
            </button>
            <button
              type="button"
              className="ctrl-btn ctrl-hide-portrait"
              data-tip="Quality & Buffer"
              onClick={() => {
                kickBtn('quality');
                setActiveMenu(activeMenu === 'quality' ? null : 'quality');
              }}
            >
              <span
                key={`qual-${btnKick.quality || 0}`}
                className={btnKick.quality ? 'anim-origin-drop' : undefined}
              >
                <IconDoubleChevronUp />
              </span>{' '}
              {bufferMode === 'saver' ? 'Data Saver' : 'Auto'} · {realResolution}
            </button>
            <button
              type="button"
              className="ctrl-btn"
              data-tip={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
              data-tip-align="right"
              onClick={() => {
                kickBtn('fs');
                toggleFullscreen();
              }}
            >
              <span
                key={`fs-${btnKick.fs || 0}`}
                className={btnKick.fs ? 'anim-origin-drop' : undefined}
              >
                {isFullscreen ? <IconExitFullscreen /> : <IconFullscreen />}
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* AUDIO POPOVER (Real Audio Properties Only) */}
      {activeMenu === 'audio' && (
        <div className="ott-popover" onClick={(e) => e.stopPropagation()}>
          <div className="pop-header">
            <span>AUDIO</span>
            <button
              type="button"
              className="pop-close"
              onClick={() => setActiveMenu(null)}
            >
              <IconClose />
            </button>
          </div>
          <button
            type="button"
            className={`pop-item ${dialogueBoost ? 'active' : ''}`}
            onClick={() => {
              const next = !dialogueBoost;
              setDialogueBoost(next);
              showLiveBadge('AUD', next ? 'BOOST ON' : 'BOOST OFF');
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <IconAudio size={15} /> Dialogue Boost
            </span>
            <span className="pop-item-right">{dialogueBoost ? 'ON' : 'OFF'}</span>
          </button>
          <div className="pop-section" style={{ paddingBottom: 4 }}>
            <span className="pop-label">
              {probingTracks ? 'SCANNING AUDIO TRACKS...' : 'TRACKS'}
            </span>
          </div>
          {probedInfo?.audioTracks?.length > 0 ? (
            probedInfo.audioTracks.map((t) => (
              <button
                key={t.index}
                type="button"
                className={`pop-item ${selectedAudioIdx === t.index ? 'active' : ''}`}
                onClick={() => selectAudioTrack(t)}
              >
                <span>{t.label}</span>
                <span className="pop-item-right">
                  {t.code} · {t.codec} {selectedAudioIdx === t.index ? '✓' : ''}
                </span>
              </button>
            ))
          ) : (
            <div className="pop-item active" style={{ cursor: 'default' }}>
              <span>{detectAudioLabelFromName(activeFilename)}</span>
              <span className="pop-item-right">✓</span>
            </div>
          )}
        </div>
      )}

      {/* PLAYBACK SPEED POPOVER (Image 6 style) */}
      {activeMenu === 'speed' && (
        <div className="ott-popover" onClick={(e) => e.stopPropagation()}>
          <div className="pop-header">
            <span>PLAYBACK SPEED</span>
            <button
              type="button"
              className="pop-close"
              onClick={() => setActiveMenu(null)}
            >
              <IconClose />
            </button>
          </div>
          {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((sp) => (
            <button
              key={sp}
              type="button"
              className={`pop-item ${playbackRate === sp ? 'active' : ''}`}
              onClick={() => setSpeedValue(sp)}
            >
              <span>{sp === 1 ? 'Normal' : `${sp}×`}</span>
              <span className="pop-item-right">{playbackRate === sp ? '✓' : ''}</span>
            </button>
          ))}
        </div>
      )}

      {/* SCREEN POPOVER */}
      {activeMenu === 'screen' && (
        <div className="ott-popover wide" onClick={(e) => e.stopPropagation()}>
          <div className="pop-header">
            <span>SCREEN · {aspectRatio === 'Default' ? '16:9' : aspectRatio}</span>
            <button
              type="button"
              className="pop-close"
              onClick={() => setActiveMenu(null)}
            >
              <IconClose />
            </button>
          </div>
          <button
            type="button"
            className={`pop-item ${enhanceVideo ? 'active' : ''}`}
            onClick={() => {
              const next = !enhanceVideo;
              setEnhanceVideo(next);
              showLiveBadge('VID', next ? 'Enhance ON' : 'Enhance OFF');
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <IconScreen />
              <span>Enhance Video</span>
            </span>
            <span className="pop-item-right">{enhanceVideo ? 'ON' : 'OFF'}</span>
          </button>
          <div className="pop-section">
            <span className="pop-label">Display</span>
            <div className="seg-group">
              {['Fit', 'Crop', 'Stretch'].map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`seg-btn ${screenFit === mode ? 'active' : ''}`}
                  onClick={() => {
                    setScreenFit(mode);
                    showScreenModePill(mode, aspectRatio, cropRatio);
                  }}
                >
                  {mode}
                </button>
              ))}
            </div>

            <span className="pop-label">Aspect ratio</span>
            <div className="seg-group">
              {['Default', '4:3', '16:9', '16:10', '21:9', '5:4'].map((ar) => (
                <button
                  key={ar}
                  type="button"
                  className={`seg-btn ${aspectRatio === ar ? 'active' : ''}`}
                  onClick={() => {
                    setAspectRatio(ar);
                    showScreenModePill(screenFit, ar, cropRatio);
                  }}
                >
                  {ar}
                </button>
              ))}
            </div>

            <span className="pop-label">Crop</span>
            <div className="seg-group">
              {['None', '4:3', '16:9', '16:10', '21:9', '5:4'].map((cr) => (
                <button
                  key={cr}
                  type="button"
                  className={`seg-btn ${cropRatio === cr ? 'active' : ''}`}
                  onClick={() => {
                    setCropRatio(cr);
                    showScreenModePill(screenFit, aspectRatio, cr);
                  }}
                >
                  {cr}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* QUALITY POPOVER (Auto ~2m Smooth vs Data Saver ~45s Max) */}
      {activeMenu === 'quality' && (
        <div className="ott-popover" onClick={(e) => e.stopPropagation()}>
          <div className="pop-header">
            <span>QUALITY &amp; BUFFER</span>
            <button
              type="button"
              className="pop-close"
              onClick={() => setActiveMenu(null)}
            >
              <IconClose />
            </button>
          </div>
          <button
            type="button"
            className={`pop-item ${bufferMode === 'auto' ? 'active' : ''}`}
            onClick={() => selectBufferMode('auto')}
          >
            <span>Auto</span>
            <span className="pop-item-right">
              {realResolution.toUpperCase()} · {realCodec} · 2M {bufferMode === 'auto' ? '✓' : ''}
            </span>
          </button>
          <button
            type="button"
            className={`pop-item ${bufferMode === 'saver' ? 'active' : ''}`}
            onClick={() => selectBufferMode('saver')}
          >
            <span>Data Saver</span>
            <span className="pop-item-right">
              {realResolution.toUpperCase()} · MAX 45S {bufferMode === 'saver' ? '✓' : ''}
            </span>
          </button>
          <div className="pop-item" style={{ cursor: 'default', borderTop: '1px solid var(--border)' }}>
            <span>Stream Bitrate</span>
            <span className="pop-item-right">
              {realBitrateMbps ? `${realBitrateMbps} MBPS` : 'ORIGINAL'}
            </span>
          </div>
        </div>
      )}

      {/* SUBTITLES POPOVER (Tracks + Image 4/5 SUBTITLE STYLE) */}
      {activeMenu === 'subtitles' && (
        <div className="ott-popover" onClick={(e) => e.stopPropagation()}>
          <div className="pop-header">
            <span>{showSubStyle ? 'SUBTITLE STYLE' : 'SUBTITLES'}</span>
            <button
              type="button"
              className="pop-close"
              onClick={() => {
                setShowSubStyle(false);
                setActiveMenu(null);
              }}
            >
              <IconClose />
            </button>
          </div>

          {!showSubStyle ? (
            <>
              <div className="pop-scroll">
                <button
                  type="button"
                  className={`pop-item ${!subtitleEnabled || !activeSubTrack ? 'active' : ''}`}
                  onClick={() => {
                    setSubtitleEnabled(false);
                    setActiveMenu(null);
                  }}
                >
                  <span>Off</span>
                  <span className="pop-item-right">
                    {!subtitleEnabled || !activeSubTrack ? '✓' : ''}
                  </span>
                </button>
                {availableSubTracks.map((tr) => (
                    <button
                      key={tr.url}
                      type="button"
                      className={`pop-item ${
                        subtitleEnabled && activeSubTrack?.url?.split('&start=')[0] === tr.url
                          ? 'active'
                          : ''
                      }`}
                      onClick={() => {
                        const curPos = useTransmux
                          ? transmuxOffset + playbackTimeRef.current.currentTime
                          : playbackTimeRef.current.currentTime;
                        const jumpStart = curPos > 15 ? Math.max(0, Math.floor(curPos) - 5) : 0;
                        const finalUrl =
                          tr.url.startsWith('/api/extract-sub') && jumpStart > 0
                            ? `${tr.url}&start=${jumpStart}`
                            : tr.url;
                        setSelectedSubUrl(finalUrl);
                        setSubtitleEnabled(true);
                        setActiveMenu(null);
                      }}
                    >
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: 210,
                        }}
                      >
                        {tr.name}
                      </span>
                      <span className="pop-item-right">
                        {subtitleEnabled && activeSubTrack?.url?.split('&start=')[0] === tr.url
                          ? loadingSubs && parsedCues.length === 0
                            ? '...'
                            : '✓'
                          : ''}
                      </span>
                    </button>
                  ))}
                {availableSubTracks.length === 0 && unsupportedSubTracks.length === 0 && (
                  <div
                    className="pop-item"
                    style={{ color: 'var(--muted)', cursor: 'default', fontSize: 12 }}
                  >
                    <span>No external .srt/.vtt (MKV embedded subs require VLC)</span>
                  </div>
                )}
                {unsupportedSubTracks.map((u) => (
                  <div
                    key={u.key}
                    className="pop-item"
                    style={{ opacity: 0.45, cursor: 'not-allowed' }}
                    title="Image-based subtitles (PGS/VobSub) are not supported"
                  >
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        maxWidth: 165,
                      }}
                    >
                      {u.name}
                    </span>
                    <span className="pop-item-right" style={{ fontSize: 10 }}>
                      Unsupported
                    </span>
                  </div>
                ))}
              </div>

              <input
                ref={subFileInputRef}
                type="file"
                accept=".srt,.vtt"
                style={{ display: 'none' }}
                onChange={handleSubtitleUpload}
              />
              <button
                type="button"
                className="pop-item"
                onClick={() => subFileInputRef.current?.click()}
              >
                <span style={{ color: 'var(--amber)' }}>+ Load .SRT / .VTT file</span>
                <span className="pop-item-right">LOCAL</span>
              </button>

              <div className="pop-section" style={{ borderTop: '1px solid var(--border)' }}>
                <span className="pop-label">APPEARANCE</span>
                <button
                  type="button"
                  className="pop-item"
                  style={{ padding: '6px 0' }}
                  onClick={() => setShowSubStyle(true)}
                >
                  <span>Customize style</span>
                  <span className="pop-item-right">SLIDERS</span>
                </button>
              </div>
            </>
          ) : (
            <div className="sub-style-scroll">
              <button
                type="button"
                className="sub-back-btn"
                onClick={() => setShowSubStyle(false)}
              >
                ← Back to tracks
              </button>

              <span className="pop-label">FONT</span>
              <div className="font-pills">
                {['Default', 'Sans', 'Serif', 'Mono', 'Rounded'].map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={`font-pill ${subFont === f ? 'active' : ''}`}
                    onClick={() => setSubFont(f)}
                  >
                    {f}
                  </button>
                ))}
              </div>

              <span className="pop-label">SIZE</span>
              <div className="slider-row">
                <div className="slider-head">
                  <span>Font size</span>
                  <span>{subFontSize}%</span>
                </div>
                <input
                  className="amber-slider"
                  type="range"
                  min="75"
                  max="200"
                  step="5"
                  value={subFontSize}
                  onChange={(e) => setSubFontSize(Number(e.target.value))}
                />
              </div>

              <span className="pop-label">BACKGROUND</span>
              <div className="slider-row">
                <div className="slider-head">
                  <span>Fill opacity</span>
                  <span>{subBgOpacity}%</span>
                </div>
                <input
                  className="amber-slider"
                  type="range"
                  min="0"
                  max="100"
                  step="5"
                  value={subBgOpacity}
                  onChange={(e) => setSubBgOpacity(Number(e.target.value))}
                />
              </div>

              <span className="pop-label">SHADOW</span>
              <div className="slider-row">
                <div className="slider-head">
                  <span>Shadow blur</span>
                  <span>{subShadowBlur}px</span>
                </div>
                <input
                  className="amber-slider"
                  type="range"
                  min="0"
                  max="12"
                  step="1"
                  value={subShadowBlur}
                  onChange={(e) => setSubShadowBlur(Number(e.target.value))}
                />
              </div>

              <span className="pop-label">STROKE</span>
              <div className="slider-row">
                <div className="slider-head">
                  <span>Outline width</span>
                  <span>{subOutlineWidth}px</span>
                </div>
                <input
                  className="amber-slider"
                  type="range"
                  min="0"
                  max="5"
                  step="0.5"
                  value={subOutlineWidth}
                  onChange={(e) => setSubOutlineWidth(Number(e.target.value))}
                />
              </div>

              <span className="pop-label">POSITION</span>
              <div className="slider-row">
                <div className="slider-head">
                  <span>From bottom</span>
                  <span>{subFromBottom}%</span>
                </div>
                <input
                  className="amber-slider"
                  type="range"
                  min="0"
                  max="30"
                  step="1"
                  value={subFromBottom}
                  onChange={(e) => setSubFromBottom(Number(e.target.value))}
                />
              </div>

              <button
                type="button"
                className="sub-back-btn"
                style={{ color: '#fff', paddingTop: 4 }}
                onClick={resetSubtitleDefaults}
              >
                Reset to defaults
              </button>
            </div>
          )}
        </div>
      )}

      {/* EPISODES DRAWER (2/3 Bottom Sheet in Portrait, Smooth Right Slide in Landscape/Fullscreen) */}
      <aside
        ref={drawerElRef}
        className={`ott-drawer ${activeMenu === 'episodes' ? 'open' : ''} ${
          drawerExpanded ? 'expanded' : ''
        }`}
        aria-hidden={activeMenu !== 'episodes'}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
          <div
            className="drawer-handle-wrap"
            onPointerDown={handleDrawerPointerDown}
            onPointerMove={handleDrawerPointerMove}
            onPointerUp={handleDrawerPointerEnd}
            onPointerCancel={handleDrawerPointerEnd}
          >
            <div className="drawer-handle-bar" />
          </div>
          <div
            className="drawer-tabs"
            onPointerDown={handleDrawerPointerDown}
            onPointerMove={handleDrawerPointerMove}
            onPointerUp={handleDrawerPointerEnd}
            onPointerCancel={handleDrawerPointerEnd}
          >
            <div className="drawer-tab-btns">
              <div className="drawer-tab active" style={{ textAlign: 'left', flex: 'none' }}>
                EPISODES
              </div>
            </div>
            <button
              type="button"
              className="pop-close"
              onClick={() => setActiveMenu(null)}
            >
              <IconClose />
            </button>
          </div>

          <div className="drawer-sub" style={{ paddingTop: 12 }}>
            {mediaInfo.kind === 'zip'
              ? `${playableEntries.length} episodes`
              : '1 video'}
          </div>

          <div className="ep-list" ref={epListRef}>
            {mediaInfo.kind === 'zip' || mediaInfo.kind === 'playlist' ? (
              playableEntries.map((item) => {
                const isActive = item.globalIndex === activeIndex;
                const tvEp = seriesMeta.map[`${item.meta.seasonNum}:${item.meta.epNumber}`];
                const thumbSrc = tvEp?.image || epFrameThumbs[item.globalIndex] || '';
                const savedEp = epProgress[item.globalIndex];
                const epTime = isActive
                  ? useTransmux
                    ? transmuxOffset + playbackTimeRef.current.currentTime
                    : playbackTimeRef.current.currentTime
                  : savedEp?.lastTime || 0;
                const realDurSec = isActive
                  ? totalDuration || savedEp?.duration || 0
                  : savedEp?.duration || 0;
                const epDurSec = realDurSec || (tvEp?.runtime ? tvEp.runtime * 60 : 0);
                const epPct =
                  epDurSec > 0 && epTime > 0
                    ? Math.min(100, Math.round((epTime / epDurSec) * 100))
                    : 0;
                const epHeading =
                  tvEp?.name || `Episode ${item.meta.epNumber}`;
                const runtimeLabel =
                  realDurSec > 0
                    ? `${Math.max(1, Math.round(realDurSec / 60))}m`
                    : tvEp?.runtime > 0
                    ? `${tvEp.runtime}m`
                    : formatBytes(item.uncompressedSize);
                const descText = tvEp?.summary
                  ? `${seriesMeta.showName || item.meta.showName} · Season ${item.meta.seasonNum} · Episode ${item.meta.epNumber}${tvEp.airdate ? ` · ${tvEp.airdate}` : ''} — ${tvEp.summary}`
                  : `${item.meta.showName} · Season ${item.meta.seasonNum} · Episode ${item.meta.epNumber} · ${formatBytes(item.uncompressedSize)}${item.meta.tags ? ` · ${item.meta.tags}` : ''}`;

                return (
                  <button
                    key={item.name}
                    ref={isActive ? activeEpCardRef : undefined}
                    type="button"
                    className={`ep-card ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      selectEpisode(item.globalIndex);
                      setActiveMenu(null);
                    }}
                  >
                    <div className="ep-thumb">
                      {thumbSrc ? (
                        <img
                          className="ep-thumb-img"
                          src={thumbSrc}
                          alt={epHeading}
                        />
                      ) : (
                        <>
                          <IconPlay size={14} />
                          <span>{item.meta.code}</span>
                        </>
                      )}
                      {epPct > 0 && (
                        <div className="ep-thumb-prog">
                          <div
                            className="ep-thumb-prog-fill"
                            style={{ width: `${epPct}%` }}
                          />
                        </div>
                      )}
                    </div>
                    <div className="ep-info">
                      <div className="ep-head-row">
                        <div className="ep-title-group">
                          <span className="ep-num">{item.meta.epNum}</span>
                          <span className="ep-name">{epHeading}</span>
                        </div>
                        <span className="ep-dur">{runtimeLabel}</span>
                      </div>
                      <div className="ep-desc">{descText}</div>
                    </div>
                  </button>
                );
              })
            ) : (
              <div className="ep-card active">
                <div className="ep-thumb">
                  <IconPlay size={14} />
                  <span>LIVE</span>
                </div>
                <div className="ep-info">
                  <div className="ep-name">{displayTitle}</div>
                  <div className="ep-desc">{formatBytes(mediaInfo.size)}</div>
                </div>
              </div>
            )}
          </div>
        </aside>
    </div>
  );
}
