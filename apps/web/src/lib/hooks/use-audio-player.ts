import { useState, useRef, useEffect, useCallback } from 'react';
import type { WordTimestamp } from '../sentence-timing';

function getApiUrl(): string {
  return process.env.NEXT_PUBLIC_API_URL || '/api';
}

function getAuthHeaders(): HeadersInit {
  if (typeof window === 'undefined') return {};
  try {
    const token = localStorage.getItem('chapter_token');
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

function stopSourceNode(source: AudioBufferSourceNode | null): void {
  if (!source) return;
  source.onended = null;
  try {
    source.stop();
  } catch {
    // Ignore InvalidStateError if already stopped or never started
  }
  try {
    source.disconnect();
  } catch {
    // Ignore if already disconnected
  }
}

const UI_THROTTLE_MS = 100; // ~10Hz state & highlight updates
const CACHE_WINDOW_BEHIND = 1;
const CACHE_WINDOW_AHEAD = 2;

export interface AudioChunk {
  id: string;
  index: number;
  startPosition: number;
  endPosition: number;
  audioDuration: number;
  audioSize: number;
  voiceId: string;
  textContent?: string;
  wordTimestamps?: WordTimestamp[];
}

export interface AudioPlayerState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  buffered: number;
  isLoading: boolean;
  speed: number;
  volume: number;
  currentChunkIndex: number;
  error: string | null;
  // Chapter-level progress
  chapterCurrentTime: number;
  chapterDuration: number;
}

export interface UseAudioPlayerOptions {
  bookId: string;
  chapterId: string;
  chunks: AudioChunk[];
  onPositionChange?: (position: number, chunkId?: string) => void;
  onChunkChange?: (chunkIndex: number) => void;
  onChunkNeeded?: (chunkIndex: number) => Promise<void>;
  initialChunkId?: string;
  initialTime?: number;
}

export function useAudioPlayer({
  bookId: _bookId,
  chapterId,
  chunks,
  onPositionChange,
  onChunkChange,
  onChunkNeeded,
  initialChunkId,
  initialTime,
}: UseAudioPlayerOptions) {
  // Web Audio API refs
  const audioContextRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const currentSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const nextSourceRef = useRef<AudioBufferSourceNode | null>(null);

  // Bounded decoded audio buffer cache & deduplicated in-flight decode promises
  const decodedBuffersRef = useRef<Map<number, AudioBuffer>>(new Map());
  const inflightDecodesRef = useRef<Map<number, Promise<AudioBuffer | null>>>(new Map());

  // Monotonic playback session token to prevent overlapping/orphaned audio streams
  const playbackSessionIdRef = useRef<number>(0);
  const chapterEpochRef = useRef<number>(0);

  // Playback tracking
  const playbackStartTimeRef = useRef<number>(0); // AudioContext time when current segment started
  const chunkStartOffsetRef = useRef<number>(0); // Offset within current chunk when segment started
  const isPlayingRef = useRef<boolean>(false);
  const speedRef = useRef<number>(1.0);
  const volumeRef = useRef<number>(1.0);
  const currentChunkIndexRef = useRef<number>(0);
  const pendingChunkRef = useRef<number | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const lastEmitTimeRef = useRef<number>(0);
  const hasInitializedRef = useRef<boolean>(false);
  const chunksRef = useRef<AudioChunk[]>(chunks);

  // Latest callback refs so loops/closures never go stale or restart effects
  const onPositionChangeRef = useRef(onPositionChange);
  onPositionChangeRef.current = onPositionChange;
  const onChunkChangeRef = useRef(onChunkChange);
  onChunkChangeRef.current = onChunkChange;
  const onChunkNeededRef = useRef(onChunkNeeded);
  onChunkNeededRef.current = onChunkNeeded;

  const [state, setState] = useState<AudioPlayerState>({
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    buffered: 0,
    isLoading: false,
    speed: 1.0,
    volume: 1.0,
    currentChunkIndex: 0,
    error: null,
    chapterCurrentTime: 0,
    chapterDuration: 0,
  });

  // Keep chunks ref updated so closures always have latest
  chunksRef.current = chunks;

  // Calculate total chapter duration from all chunks
  const chapterDuration = chunks.reduce((total, chunk) => total + chunk.audioDuration, 0);

  // Calculate time elapsed before a chunk (reads chunksRef for freshness)
  const getTimeBeforeChunk = useCallback((chunkIndex: number) => {
    const currentChunks = chunksRef.current;
    let total = 0;
    const limit = Math.min(chunkIndex, currentChunks.length);
    for (let i = 0; i < limit; i++) {
      total += currentChunks[i].audioDuration;
    }
    return total;
  }, []);

  // Stop and disconnect any active AudioBufferSourceNodes
  const stopAllSources = useCallback(() => {
    stopSourceNode(currentSourceRef.current);
    currentSourceRef.current = null;
    stopSourceNode(nextSourceRef.current);
    nextSourceRef.current = null;
  }, []);

  // Keep only decoded buffers in [center - 1 .. center + 2] to bound PCM RAM usage
  const evictDistantBuffers = useCallback((centerIndex: number) => {
    const minKeep = centerIndex - CACHE_WINDOW_BEHIND;
    const maxKeep = centerIndex + CACHE_WINDOW_AHEAD;
    for (const key of decodedBuffersRef.current.keys()) {
      if (key < minKeep || key > maxKeep) {
        decodedBuffersRef.current.delete(key);
      }
    }
  }, []);

  // Initialize AudioContext (must be done after user gesture)
  const ensureAudioContext = useCallback(() => {
    if (!audioContextRef.current) {
      audioContextRef.current = new AudioContext();
      gainNodeRef.current = audioContextRef.current.createGain();
      gainNodeRef.current.gain.value = volumeRef.current;
      gainNodeRef.current.connect(audioContextRef.current.destination);
    }
    // Resume if suspended (browser autoplay policy)
    if (audioContextRef.current.state === 'suspended') {
      audioContextRef.current.resume().catch(() => {});
    }
    return audioContextRef.current;
  }, []);

  // Fetch and decode a chunk with deduplicated in-flight promise map
  const fetchAndDecodeChunk = useCallback(
    async (chunkIndex: number): Promise<AudioBuffer | null> => {
      const cached = decodedBuffersRef.current.get(chunkIndex);
      if (cached) {
        return cached;
      }

      const inflight = inflightDecodesRef.current.get(chunkIndex);
      if (inflight) {
        return inflight;
      }

      const chunk = chunksRef.current[chunkIndex];
      if (!chunk) return null;

      const ctx = ensureAudioContext();
      const epoch = chapterEpochRef.current;

      const decodePromise: Promise<AudioBuffer | null> = (async () => {
        try {
          const response = await fetch(`${getApiUrl()}/tts/audio/${chunk.id}`, {
            headers: getAuthHeaders(),
          });
          if (!response.ok) {
            throw new Error(`Failed to fetch audio (${response.status})`);
          }

          const arrayBuffer = await response.arrayBuffer();
          if (epoch !== chapterEpochRef.current) {
            return null;
          }

          const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
          if (epoch !== chapterEpochRef.current) {
            return null;
          }

          decodedBuffersRef.current.set(chunkIndex, audioBuffer);
          evictDistantBuffers(currentChunkIndexRef.current);
          return audioBuffer;
        } catch (error) {
          console.error(`[AudioPlayer] Failed to decode chunk ${chunkIndex}:`, error);
          return null;
        }
      })().finally(() => {
        if (inflightDecodesRef.current.get(chunkIndex) === decodePromise) {
          inflightDecodesRef.current.delete(chunkIndex);
        }
      });

      inflightDecodesRef.current.set(chunkIndex, decodePromise);
      return decodePromise;
    },
    [ensureAudioContext, evictDistantBuffers]
  );

  // Preload upcoming chunks within cache window
  const preloadChunks = useCallback(
    (fromIndex: number, count: number = CACHE_WINDOW_AHEAD) => {
      const totalChunks = chunksRef.current.length;
      const limit = Math.min(fromIndex + count, totalChunks);
      for (let i = fromIndex; i < limit; i++) {
        if (!decodedBuffersRef.current.has(i) && !inflightDecodesRef.current.has(i)) {
          void fetchAndDecodeChunk(i);
        }
      }
    },
    [fetchAndDecodeChunk]
  );

  // Preload new chunks when they arrive during playback
  const prevChunkCountRef = useRef(chunks.length);
  useEffect(() => {
    if (chunks.length > prevChunkCountRef.current && isPlayingRef.current) {
      preloadChunks(currentChunkIndexRef.current + 1, CACHE_WINDOW_AHEAD);
    }
    prevChunkCountRef.current = chunks.length;
  }, [chunks.length, preloadChunks]);

  // Schedule a chunk for playback
  const scheduleChunk = useCallback(
    (buffer: AudioBuffer, startOffset: number = 0, when: number = 0) => {
      const ctx = audioContextRef.current;
      const gainNode = gainNodeRef.current;
      if (!ctx || !gainNode) return null;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = speedRef.current;
      source.connect(gainNode);

      const startTime = when || ctx.currentTime;
      const safeOffset =
        buffer.duration > 0 ? Math.min(Math.max(0, startOffset), Math.max(0, buffer.duration - 0.001)) : 0;

      source.start(startTime, safeOffset);

      return { source, startTime, startOffset: safeOffset };
    },
    []
  );

  // Compute accurate current offset within the active chunk from AudioContext clock
  const getCurrentChunkTime = useCallback((): number => {
    const chunkIndex = currentChunkIndexRef.current;
    const chunk = chunksRef.current[chunkIndex];
    if (!chunk) return chunkStartOffsetRef.current;

    if (!isPlayingRef.current || !audioContextRef.current || !currentSourceRef.current || playbackStartTimeRef.current === 0) {
      return Math.min(Math.max(0, chunkStartOffsetRef.current), chunk.audioDuration);
    }

    const elapsedReal = Math.max(0, audioContextRef.current.currentTime - playbackStartTimeRef.current);
    const elapsedAudio = elapsedReal * speedRef.current;
    return Math.min(Math.max(0, chunkStartOffsetRef.current + elapsedAudio), chunk.audioDuration);
  }, []);

  // Play from a specific chunk and offset
  const playFromChunk = useCallback(
    async (chunkIndex: number, offsetWithinChunk: number = 0) => {
      const sessionId = ++playbackSessionIdRef.current;
      const ctx = ensureAudioContext();

      // Always silence & disconnect any existing source BEFORE async work
      stopAllSources();

      const targetChunk = chunksRef.current[chunkIndex];
      const clampedOffset = targetChunk
        ? Math.min(Math.max(0, offsetWithinChunk), targetChunk.audioDuration)
        : Math.max(0, offsetWithinChunk);
      const timeBefore = getTimeBeforeChunk(chunkIndex);

      currentChunkIndexRef.current = chunkIndex;
      chunkStartOffsetRef.current = clampedOffset;
      playbackStartTimeRef.current = 0;
      lastEmitTimeRef.current = 0;
      isPlayingRef.current = true;

      evictDistantBuffers(chunkIndex);

      setState((prev) => ({
        ...prev,
        isLoading: true,
        error: null,
        currentChunkIndex: chunkIndex,
        currentTime: clampedOffset,
        chapterCurrentTime: timeBefore + clampedOffset,
      }));

      // Fetch and decode current chunk
      const buffer = await fetchAndDecodeChunk(chunkIndex);

      // Bail out if another play/pause/seek/stop/chapter-change/unmount superseded us
      if (sessionId !== playbackSessionIdRef.current) {
        return;
      }

      if (!buffer) {
        isPlayingRef.current = false;
        setState((prev) => ({
          ...prev,
          isPlaying: false,
          isLoading: false,
          error: 'Failed to load audio',
        }));
        return;
      }

      // Defense-in-depth: ensure no stray source is active before starting new one
      stopAllSources();

      const scheduled = scheduleChunk(buffer, clampedOffset);
      if (!scheduled) return;

      // Re-verify session after scheduling
      if (sessionId !== playbackSessionIdRef.current) {
        stopSourceNode(scheduled.source);
        return;
      }

      currentSourceRef.current = scheduled.source;
      playbackStartTimeRef.current = scheduled.startTime;
      chunkStartOffsetRef.current = scheduled.startOffset;
      currentChunkIndexRef.current = chunkIndex;
      isPlayingRef.current = true;

      // Monitor AudioContext state changes - auto-resume if suspended during playback
      if (ctx.onstatechange === null) {
        ctx.onstatechange = () => {
          if (ctx.state === 'suspended' && isPlayingRef.current) {
            ctx.resume().catch(() => {});
          }
        };
      }

      const attachOnEnded = (source: AudioBufferSourceNode, activeSessionId: number) => {
        source.onended = () => {
          // Always disconnect ended node
          try {
            source.disconnect();
          } catch {
            // Ignore
          }

          // Stale session or paused -> bail out immediately
          if (activeSessionId !== playbackSessionIdRef.current || !isPlayingRef.current) {
            return;
          }

          if (currentSourceRef.current === source) {
            currentSourceRef.current = null;
          }

          const currentChunks = chunksRef.current;
          const nextIndex = currentChunkIndexRef.current + 1;

          if (nextIndex < currentChunks.length) {
            currentChunkIndexRef.current = nextIndex;
            chunkStartOffsetRef.current = 0;
            lastEmitTimeRef.current = 0;
            evictDistantBuffers(nextIndex);

            const nextBuffer = decodedBuffersRef.current.get(nextIndex);
            if (nextBuffer) {
              const nextScheduled = scheduleChunk(nextBuffer, 0, ctx.currentTime);
              if (nextScheduled) {
                if (activeSessionId !== playbackSessionIdRef.current) {
                  stopSourceNode(nextScheduled.source);
                  return;
                }
                currentSourceRef.current = nextScheduled.source;
                playbackStartTimeRef.current = nextScheduled.startTime;
                attachOnEnded(nextScheduled.source, activeSessionId);

                const nextTimeBefore = getTimeBeforeChunk(nextIndex);
                const nextChapterDuration = currentChunks.reduce((t, c) => t + c.audioDuration, 0);

                setState((prev) => ({
                  ...prev,
                  currentChunkIndex: nextIndex,
                  currentTime: 0,
                  duration: nextBuffer.duration,
                  chapterCurrentTime: nextTimeBefore,
                  chapterDuration: nextChapterDuration,
                }));

                onChunkChangeRef.current?.(nextIndex);
                const nextChunk = currentChunks[nextIndex];
                if (nextChunk) {
                  onPositionChangeRef.current?.(0, nextChunk.id);
                }

                preloadChunks(nextIndex + 1, CACHE_WINDOW_AHEAD);
              }
            } else {
              // Not yet buffered — load and start cleanly with a fresh session
              void playFromChunk(nextIndex, 0);
            }
          } else {
            // End of available chunks
            playbackSessionIdRef.current += 1;
            isPlayingRef.current = false;
            playbackStartTimeRef.current = 0;
            setState((prev) => ({ ...prev, isPlaying: false }));
          }
        };
      };

      attachOnEnded(scheduled.source, sessionId);

      const totalDuration = chunksRef.current.reduce((t, c) => t + c.audioDuration, 0);
      setState((prev) => ({
        ...prev,
        isPlaying: true,
        isLoading: false,
        currentChunkIndex: chunkIndex,
        currentTime: scheduled.startOffset,
        duration: buffer.duration,
        chapterCurrentTime: timeBefore + scheduled.startOffset,
        chapterDuration: totalDuration,
      }));

      onChunkChangeRef.current?.(chunkIndex);

      const currentChunk = chunksRef.current[chunkIndex];
      if (currentChunk) {
        onPositionChangeRef.current?.(scheduled.startOffset, currentChunk.id);
      }

      preloadChunks(chunkIndex + 1, CACHE_WINDOW_AHEAD);
    },
    [
      ensureAudioContext,
      stopAllSources,
      getTimeBeforeChunk,
      evictDistantBuffers,
      fetchAndDecodeChunk,
      scheduleChunk,
      preloadChunks,
    ]
  );

  // Run requestAnimationFrame ONLY while actively playing, throttling React state & callbacks to ~10Hz
  useEffect(() => {
    if (!state.isPlaying) {
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      return;
    }

    const updateTime = () => {
      if (!isPlayingRef.current) {
        animationFrameRef.current = null;
        return;
      }

      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - lastEmitTimeRef.current >= UI_THROTTLE_MS) {
        const ctx = audioContextRef.current;
        const chunkIndex = currentChunkIndexRef.current;
        const currentChunks = chunksRef.current;
        const chunk = currentChunks[chunkIndex];

        if (ctx && currentSourceRef.current && chunk && playbackStartTimeRef.current > 0) {
          const elapsedReal = Math.max(0, ctx.currentTime - playbackStartTimeRef.current);
          const elapsedAudio = elapsedReal * speedRef.current;
          const currentTime = Math.min(
            Math.max(0, chunkStartOffsetRef.current + elapsedAudio),
            chunk.audioDuration
          );

          const timeBeforeChunk = getTimeBeforeChunk(chunkIndex);
          const chapterCurrentTime = timeBeforeChunk + currentTime;
          const totalDuration = currentChunks.reduce((t, c) => t + c.audioDuration, 0);

          lastEmitTimeRef.current = now;

          setState((prev) => ({
            ...prev,
            currentTime,
            chapterCurrentTime,
            chapterDuration: totalDuration,
          }));

          onPositionChangeRef.current?.(currentTime, chunk.id);
        }
      }

      if (isPlayingRef.current) {
        animationFrameRef.current = requestAnimationFrame(updateTime);
      } else {
        animationFrameRef.current = null;
      }
    };

    animationFrameRef.current = requestAnimationFrame(updateTime);

    return () => {
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, [state.isPlaying, getTimeBeforeChunk]);

  // Toggle play/pause
  const togglePlay = useCallback(async () => {
    if (isPlayingRef.current) {
      // Capture accurate position before stopping
      const pausedOffset = getCurrentChunkTime();
      const timeBefore = getTimeBeforeChunk(currentChunkIndexRef.current);

      playbackSessionIdRef.current += 1;
      isPlayingRef.current = false;
      stopAllSources();

      chunkStartOffsetRef.current = pausedOffset;
      playbackStartTimeRef.current = 0;

      setState((prev) => ({
        ...prev,
        isPlaying: false,
        isLoading: false,
        currentTime: pausedOffset,
        chapterCurrentTime: timeBefore + pausedOffset,
      }));
    } else {
      await playFromChunk(currentChunkIndexRef.current, chunkStartOffsetRef.current);
    }
  }, [getCurrentChunkTime, getTimeBeforeChunk, stopAllSources, playFromChunk]);

  // Seek within current chunk
  const seek = useCallback(
    (time: number) => {
      const chunk = chunksRef.current[currentChunkIndexRef.current];
      const clampedTime = chunk ? Math.min(Math.max(0, time), chunk.audioDuration) : Math.max(0, time);

      if (isPlayingRef.current) {
        void playFromChunk(currentChunkIndexRef.current, clampedTime);
      } else {
        playbackSessionIdRef.current += 1;
        stopAllSources();
        chunkStartOffsetRef.current = clampedTime;
        const timeBefore = getTimeBeforeChunk(currentChunkIndexRef.current);
        setState((prev) => ({
          ...prev,
          currentTime: clampedTime,
          chapterCurrentTime: timeBefore + clampedTime,
        }));
        if (chunk) {
          onPositionChangeRef.current?.(clampedTime, chunk.id);
        }
      }
    },
    [playFromChunk, stopAllSources, getTimeBeforeChunk]
  );

  // Seek within entire chapter
  const seekChapter = useCallback(
    async (chapterTime: number) => {
      const currentChunks = chunksRef.current;
      if (currentChunks.length === 0) return;

      const totalDuration = currentChunks.reduce((t, c) => t + c.audioDuration, 0);
      const clampedChapterTime = Math.max(0, Math.min(chapterTime, totalDuration));

      let accumulatedTime = 0;
      let targetIndex = currentChunks.length - 1;
      let timeWithinChunk = currentChunks[targetIndex].audioDuration;

      for (let i = 0; i < currentChunks.length; i++) {
        if (i === currentChunks.length - 1 || accumulatedTime + currentChunks[i].audioDuration > clampedChapterTime) {
          targetIndex = i;
          timeWithinChunk = Math.min(
            Math.max(0, clampedChapterTime - accumulatedTime),
            currentChunks[i].audioDuration
          );
          break;
        }
        accumulatedTime += currentChunks[i].audioDuration;
      }

      if (isPlayingRef.current) {
        await playFromChunk(targetIndex, timeWithinChunk);
      } else {
        playbackSessionIdRef.current += 1;
        stopAllSources();
        currentChunkIndexRef.current = targetIndex;
        chunkStartOffsetRef.current = timeWithinChunk;
        setState((prev) => ({
          ...prev,
          currentChunkIndex: targetIndex,
          currentTime: timeWithinChunk,
          chapterCurrentTime: clampedChapterTime,
        }));
        const targetChunk = currentChunks[targetIndex];
        if (targetChunk) {
          onPositionChangeRef.current?.(timeWithinChunk, targetChunk.id);
        }
      }
    },
    [playFromChunk, stopAllSources]
  );

  // Set playback speed — rebase audio clock when playing to prevent timestamp jumps
  const setSpeed = useCallback((speed: number) => {
    if (
      isPlayingRef.current &&
      audioContextRef.current &&
      currentSourceRef.current &&
      playbackStartTimeRef.current > 0
    ) {
      const now = audioContextRef.current.currentTime;
      const elapsedReal = Math.max(0, now - playbackStartTimeRef.current);
      const currentOffset = chunkStartOffsetRef.current + elapsedReal * speedRef.current;

      chunkStartOffsetRef.current = currentOffset;
      playbackStartTimeRef.current = now;
      currentSourceRef.current.playbackRate.value = speed;
    } else if (currentSourceRef.current) {
      currentSourceRef.current.playbackRate.value = speed;
    }

    speedRef.current = speed;
    setState((prev) => ({ ...prev, speed }));
  }, []);

  // Set volume
  const setVolume = useCallback((volume: number) => {
    volumeRef.current = volume;
    setState((prev) => ({ ...prev, volume }));
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = volume;
    }
  }, []);

  // Navigation
  const nextChunk = useCallback(() => {
    if (currentChunkIndexRef.current < chunksRef.current.length - 1) {
      const nextIndex = currentChunkIndexRef.current + 1;
      if (isPlayingRef.current) {
        void playFromChunk(nextIndex, 0);
      } else {
        playbackSessionIdRef.current += 1;
        stopAllSources();
        currentChunkIndexRef.current = nextIndex;
        chunkStartOffsetRef.current = 0;
        const timeBefore = getTimeBeforeChunk(nextIndex);
        setState((prev) => ({
          ...prev,
          currentChunkIndex: nextIndex,
          currentTime: 0,
          chapterCurrentTime: timeBefore,
        }));
      }
    }
  }, [playFromChunk, stopAllSources, getTimeBeforeChunk]);

  const previousChunk = useCallback(() => {
    if (currentChunkIndexRef.current > 0) {
      const prevIndex = currentChunkIndexRef.current - 1;
      if (isPlayingRef.current) {
        void playFromChunk(prevIndex, 0);
      } else {
        playbackSessionIdRef.current += 1;
        stopAllSources();
        currentChunkIndexRef.current = prevIndex;
        chunkStartOffsetRef.current = 0;
        const timeBefore = getTimeBeforeChunk(prevIndex);
        setState((prev) => ({
          ...prev,
          currentChunkIndex: prevIndex,
          currentTime: 0,
          chapterCurrentTime: timeBefore,
        }));
      }
    }
  }, [playFromChunk, stopAllSources, getTimeBeforeChunk]);

  const loadChunk = useCallback(
    async (chunkIndex: number, autoPlay: boolean = false) => {
      if (!chunksRef.current[chunkIndex]) {
        if (onChunkNeededRef.current) {
          setState((prev) => ({ ...prev, isLoading: true }));
          pendingChunkRef.current = chunkIndex;
          try {
            await onChunkNeededRef.current(chunkIndex);
            return;
          } catch {
            pendingChunkRef.current = null;
            setState((prev) => ({ ...prev, isLoading: false, error: 'Failed to load chunk' }));
            return;
          }
        }
        return;
      }

      if (autoPlay) {
        await playFromChunk(chunkIndex, 0);
      } else {
        playbackSessionIdRef.current += 1;
        stopAllSources();
        isPlayingRef.current = false;
        currentChunkIndexRef.current = chunkIndex;
        chunkStartOffsetRef.current = 0;
        const timeBefore = getTimeBeforeChunk(chunkIndex);
        setState((prev) => ({
          ...prev,
          isPlaying: false,
          currentChunkIndex: chunkIndex,
          currentTime: 0,
          chapterCurrentTime: timeBefore,
        }));
        void fetchAndDecodeChunk(chunkIndex);
      }
    },
    [playFromChunk, stopAllSources, getTimeBeforeChunk, fetchAndDecodeChunk]
  );

  // Handle pending chunk loads
  useEffect(() => {
    const pendingIndex = pendingChunkRef.current;
    if (pendingIndex !== null && chunks[pendingIndex]) {
      pendingChunkRef.current = null;
      void loadChunk(pendingIndex);
    }
  }, [chunks, loadChunk]);

  // Reset when chapter changes
  const lastChapterIdRef = useRef<string>(chapterId);
  useEffect(() => {
    if (chapterId !== lastChapterIdRef.current) {
      lastChapterIdRef.current = chapterId;
      chapterEpochRef.current += 1;
      playbackSessionIdRef.current += 1;
      hasInitializedRef.current = false;

      stopAllSources();
      isPlayingRef.current = false;
      currentChunkIndexRef.current = 0;
      chunkStartOffsetRef.current = 0;
      playbackStartTimeRef.current = 0;
      lastEmitTimeRef.current = 0;

      // Clear decoded buffers & in-flight decodes for old chapter
      decodedBuffersRef.current.clear();
      inflightDecodesRef.current.clear();

      setState((prev) => ({
        ...prev,
        isPlaying: false,
        isLoading: false,
        currentChunkIndex: 0,
        currentTime: 0,
        chapterCurrentTime: 0,
      }));
    }
  }, [chapterId, stopAllSources]);

  // Initial load - only run once when chunks first become available
  useEffect(() => {
    if (chunks.length > 0 && !hasInitializedRef.current) {
      hasInitializedRef.current = true;

      let chunkIndex = 0;
      if (initialChunkId) {
        const foundIndex = chunks.findIndex((c) => c.id === initialChunkId);
        if (foundIndex !== -1) {
          chunkIndex = foundIndex;
        }
      }

      const startOffset = initialTime || 0;
      const timeBefore = getTimeBeforeChunk(chunkIndex);

      currentChunkIndexRef.current = chunkIndex;
      chunkStartOffsetRef.current = startOffset;

      setState((prev) => ({
        ...prev,
        currentChunkIndex: chunkIndex,
        currentTime: startOffset,
        chapterCurrentTime: timeBefore + startOffset,
        chapterDuration,
      }));

      // Preload first chunk + lookahead within cache window
      preloadChunks(chunkIndex, CACHE_WINDOW_AHEAD + 1);
    }
  }, [chunks, initialChunkId, initialTime, chapterDuration, getTimeBeforeChunk, preloadChunks]);

  // Update chapter duration when new chunks arrive
  useEffect(() => {
    if (chunks.length > 0) {
      setState((prev) => ({ ...prev, chapterDuration }));
    }
  }, [chunks.length, chapterDuration]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      playbackSessionIdRef.current += 1;
      chapterEpochRef.current += 1;
      isPlayingRef.current = false;
      stopAllSources();
      decodedBuffersRef.current.clear();
      inflightDecodesRef.current.clear();
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close().catch(() => {});
        audioContextRef.current = null;
      }
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, [stopAllSources]);

  // Apply volume when AudioContext gain node exists
  useEffect(() => {
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = state.volume;
    }
  }, [state.volume]);

  return {
    state,
    controls: {
      togglePlay,
      seek,
      seekChapter,
      setSpeed,
      setVolume,
      nextChunk,
      previousChunk,
      loadChunk,
    },
  };
}
