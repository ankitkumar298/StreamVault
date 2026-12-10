'use client';

import { useSyncExternalStore } from 'react';

export function usePlaybackTime(store) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function SubtitleOverlay({
  store,
  subtitleEnabled,
  parsedCues,
  useTransmux,
  transmuxOffset,
  findCueAtTime,
  style,
}) {
  const { currentTime } = usePlaybackTime(store);
  if (!subtitleEnabled || !parsedCues || parsedCues.length === 0) return null;
  const displayTime = useTransmux ? transmuxOffset + currentTime : currentTime;
  const activeCueText = findCueAtTime(parsedCues, displayTime);
  if (!activeCueText) return null;

  return (
    <div className="ott-subtitle-overlay" style={style}>
      {activeCueText}
    </div>
  );
}

export function TimeDisplay({
  store,
  isScrubbing,
  hoverSeek,
  pendingVisualTime,
  useTransmux,
  transmuxOffset,
  totalDuration,
  formatTime,
}) {
  const { currentTime } = usePlaybackTime(store);
  const displayTime = useTransmux ? transmuxOffset + currentTime : currentTime;
  const visualTime =
    isScrubbing && hoverSeek
      ? hoverSeek.time
      : pendingVisualTime !== null
      ? pendingVisualTime
      : displayTime;

  return (
    <div className="ott-time-row">
      <span>{formatTime(visualTime)}</span>
      <span>{formatTime(totalDuration)}</span>
    </div>
  );
}

export function SeekBar({
  store,
  seekBarRef,
  handleSeekPointerDown,
  handleSeekPointerMove,
  handleSeekPointerUp,
  handleSeekPointerCancel,
  onPointerLeave,
  hoverSeek,
  isScrubbing,
  pendingVisualTime,
  useTransmux,
  transmuxOffset,
  totalDuration,
  isHlsMode,
  cacheStatus,
  formatTime,
}) {
  const { currentTime, bufferedEnd } = usePlaybackTime(store);
  const displayTime = useTransmux ? transmuxOffset + currentTime : currentTime;
  const visualTime =
    isScrubbing && hoverSeek
      ? hoverSeek.time
      : pendingVisualTime !== null
      ? pendingVisualTime
      : displayTime;
  const playedPct = totalDuration > 0 ? Math.min(100, (visualTime / totalDuration) * 100) : 0;
  const bufferPct =
    totalDuration > 0 && (isHlsMode || !cacheStatus?.totalBytes)
      ? Math.min(100, ((useTransmux ? transmuxOffset + bufferedEnd : bufferedEnd) / totalDuration) * 100)
      : cacheStatus?.totalBytes > 0
      ? Math.min(100, (cacheStatus.downloadedBytes / cacheStatus.totalBytes) * 100)
      : 0;

  return (
    <div
      ref={seekBarRef}
      className="ott-seek-wrap"
      onPointerDown={handleSeekPointerDown}
      onPointerMove={handleSeekPointerMove}
      onPointerUp={handleSeekPointerUp}
      onPointerCancel={handleSeekPointerCancel}
      onPointerLeave={onPointerLeave}
    >
      {hoverSeek && (
        <div className="ott-seek-tooltip" style={{ left: `${hoverSeek.pct}%` }}>
          {formatTime(hoverSeek.time)}
        </div>
      )}
      <div className="ott-seek-track">
        <div className="ott-seek-buffer" style={{ width: `${bufferPct}%` }} />
        <div
          className="ott-seek-played"
          style={{ width: `${isScrubbing && hoverSeek ? hoverSeek.pct : playedPct}%` }}
        />
        <div
          className="ott-seek-thumb"
          style={{
            left: `${isScrubbing && hoverSeek ? hoverSeek.pct : playedPct}%`,
            opacity: isScrubbing ? 1 : undefined,
          }}
        />
      </div>
    </div>
  );
}
