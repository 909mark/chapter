import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useAudioPlayer, type AudioChunk } from './use-audio-player';

interface MockSourceNode {
  buffer: AudioBuffer | null;
  playbackRate: { value: number };
  onended: (() => void) | null;
  started: boolean;
  stopped: boolean;
  disconnected: boolean;
  onendedWasNullBeforeStop: boolean | null;
  start: (...args: any[]) => any;
  stop: (...args: any[]) => any;
  disconnect: (...args: any[]) => any;
  connect: (...args: any[]) => any;
}

class MockAudioContext {
  currentTime = 1.0;
  state: AudioContextState = 'running';
  onstatechange: (() => void) | null = null;
  destination = {};
  sources: MockSourceNode[] = [];
  activeSources = new Set<MockSourceNode>();
  decodeImpl: ((buf: ArrayBuffer) => Promise<AudioBuffer>) | null = null;

  createGain = vi.fn(() => ({
    gain: { value: 1 },
    connect: vi.fn(),
    disconnect: vi.fn(),
  }));

  createBufferSource = vi.fn(() => {
    const node: MockSourceNode = {
      buffer: null,
      playbackRate: { value: 1 },
      onended: null,
      started: false,
      stopped: false,
      disconnected: false,
      onendedWasNullBeforeStop: null,
      connect: vi.fn(),
      start: vi.fn(() => {
        node.started = true;
        this.activeSources.add(node);
      }),
      stop: vi.fn(() => {
        // Record whether caller cleared onended BEFORE calling stop()
        node.onendedWasNullBeforeStop = node.onended === null;
        node.stopped = true;
        this.activeSources.delete(node);
        // Simulate real Web Audio API: stop() asynchronously fires onended if still attached!
        const handler = node.onended;
        if (handler) {
          queueMicrotask(() => {
            handler();
          });
        }
      }),
      disconnect: vi.fn(() => {
        node.disconnected = true;
      }),
    };
    this.sources.push(node);
    return node as unknown as AudioBufferSourceNode;
  });

  decodeAudioData = vi.fn(async (buf: ArrayBuffer) => {
    if (this.decodeImpl) {
      return this.decodeImpl(buf);
    }
    return { duration: 10 } as AudioBuffer;
  });

  resume = vi.fn(async () => {
    this.state = 'running';
  });

  close = vi.fn(async () => {
    this.state = 'closed';
  });
}

function makeChunks(count: number, durationEach = 10): AudioChunk[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `chunk-${i}`,
    index: i,
    startPosition: i * 100,
    endPosition: (i + 1) * 100,
    audioDuration: durationEach,
    audioSize: 1024,
    voiceId: 'test-voice',
    textContent: `Chunk ${i} sentence one. Chunk ${i} sentence two.`,
  }));
}

describe('useAudioPlayer', () => {
  let mockCtx: MockAudioContext;
  let fetchMock: ReturnType<typeof vi.fn<[url: string, init?: RequestInit], Promise<any>>>;
  let rafCallbacks: Map<number, FrameRequestCallback>;
  let nextRafId: number;

  beforeEach(() => {
    mockCtx = new MockAudioContext();
    vi.stubGlobal(
      'AudioContext',
      vi.fn(() => mockCtx)
    );

    fetchMock = vi.fn(async (url: string) => {
      const match = /chunk-(\d+)/.exec(String(url));
      const idx = match ? Number(match[1]) : 0;
      const buf = new ArrayBuffer(4);
      new Uint32Array(buf)[0] = idx;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => buf,
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    rafCallbacks = new Map();
    nextRafId = 1;
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafCallbacks.set(id, cb);
        return id;
      })
    );
    vi.stubGlobal(
      'cancelAnimationFrame',
      vi.fn((id: number) => {
        rafCallbacks.delete(id);
      })
    );

    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stops, nulls onended, and disconnects previous source on +15s seek with zero overlapping streams', async () => {
    const chunks = makeChunks(5, 10); // 50s total
    const { result } = renderHook(() =>
      useAudioPlayer({
        bookId: 'book-1',
        chapterId: 'ch-1',
        chunks,
      })
    );

    // Start playing chunk 0
    await act(async () => {
      await result.current.controls.togglePlay();
    });

    expect(result.current.state.isPlaying).toBe(true);
    expect(mockCtx.activeSources.size).toBe(1);
    const firstSource = mockCtx.sources[0];
    expect(firstSource.started).toBe(true);

    // Simulate +15s seek while playing (moves from chunk 0 @ 0s -> chunk 1 @ 5s)
    await act(async () => {
      await result.current.controls.seekChapter(15);
    });

    // Flush microtasks so any leaked onended callback would have fired
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Old source MUST have had onended cleared BEFORE stop(), stopped, and disconnected
    expect(firstSource.onendedWasNullBeforeStop).toBe(true);
    expect(firstSource.stopped).toBe(true);
    expect(firstSource.disconnected).toBe(true);

    // Strictly ONE active playing source — never two!
    expect(mockCtx.activeSources.size).toBe(1);
    expect(result.current.state.currentChunkIndex).toBe(1);
    expect(result.current.state.currentTime).toBeCloseTo(5, 2);
  });

  it('handles rapid consecutive seeks while async decodes are in flight without creating overlapping sources', async () => {
    const chunks = makeChunks(6, 10);
    const deferredDecodes = new Map<
      number,
      { promise: Promise<AudioBuffer>; resolve: (b: AudioBuffer) => void }
    >();

    const getDeferred = (idx: number) => {
      if (!deferredDecodes.has(idx)) {
        let resolve!: (b: AudioBuffer) => void;
        const promise = new Promise<AudioBuffer>((r) => {
          resolve = r;
        });
        deferredDecodes.set(idx, { promise, resolve });
      }
      return deferredDecodes.get(idx)!;
    };

    mockCtx.decodeImpl = async (buf: ArrayBuffer) => {
      const idx = new Uint32Array(buf)[0];
      return getDeferred(idx).promise;
    };

    const { result } = renderHook(() =>
      useAudioPlayer({
        bookId: 'book-1',
        chapterId: 'ch-1',
        chunks,
      })
    );

    // Resolve chunk 0 immediately and start playback
    getDeferred(0).resolve({ duration: 10 } as AudioBuffer);
    await act(async () => {
      await result.current.controls.togglePlay();
    });

    expect(mockCtx.activeSources.size).toBe(1);
    const initialSource = mockCtx.sources[0];

    // Fire 3 rapid +15s seeks while chunks 1, 3, 4 are still decoding!
    let seek1Promise!: Promise<void>;
    let seek2Promise!: Promise<void>;
    let seek3Promise!: Promise<void>;

    act(() => {
      seek1Promise = result.current.controls.seekChapter(15); // chunk 1 @ 5s
      seek2Promise = result.current.controls.seekChapter(30); // chunk 3 @ 0s
      seek3Promise = result.current.controls.seekChapter(45); // chunk 4 @ 5s
    });

    // Old source stopped immediately before any async decode finishes
    expect(initialSource.stopped).toBe(true);
    expect(initialSource.disconnected).toBe(true);
    expect(mockCtx.activeSources.size).toBe(0);

    // Resolve decodes OUT OF ORDER: seek 3 first, then stale seek 1, then stale seek 2!
    await act(async () => {
      getDeferred(4).resolve({ duration: 10 } as AudioBuffer);
      await seek3Promise;
    });

    expect(mockCtx.activeSources.size).toBe(1);
    const finalSource = Array.from(mockCtx.activeSources)[0];

    await act(async () => {
      getDeferred(1).resolve({ duration: 10 } as AudioBuffer);
      getDeferred(3).resolve({ duration: 10 } as AudioBuffer);
      await Promise.all([seek1Promise, seek2Promise]);
    });

    // Stale decodes MUST NOT have created or started any new AudioBufferSourceNode
    expect(mockCtx.activeSources.size).toBe(1);
    expect(Array.from(mockCtx.activeSources)[0]).toBe(finalSource);
    expect(result.current.state.currentChunkIndex).toBe(4);
    expect(result.current.state.currentTime).toBeCloseTo(5, 2);
  });

  it('does not run requestAnimationFrame when paused/idle and stops it on pause', async () => {
    const chunks = makeChunks(2, 10);
    const { result } = renderHook(() =>
      useAudioPlayer({
        bookId: 'book-1',
        chapterId: 'ch-1',
        chunks,
      })
    );

    // Idle/paused on mount -> zero rAF callbacks scheduled
    expect(rafCallbacks.size).toBe(0);

    // Start playing -> rAF scheduled
    await act(async () => {
      await result.current.controls.togglePlay();
    });
    expect(rafCallbacks.size).toBe(1);

    // Pause -> rAF cancelled immediately
    await act(async () => {
      await result.current.controls.togglePlay();
    });
    expect(rafCallbacks.size).toBe(0);
    expect(mockCtx.activeSources.size).toBe(0);
  });

  it('rebases playback clock on speed change without jumping elapsed time', async () => {
    const chunks = makeChunks(2, 20);
    mockCtx.decodeImpl = async () => ({ duration: 20 } as AudioBuffer);

    let perfNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => perfNow);

    const { result } = renderHook(() =>
      useAudioPlayer({
        bookId: 'book-1',
        chapterId: 'ch-1',
        chunks,
      })
    );

    mockCtx.currentTime = 10.0;
    await act(async () => {
      await result.current.controls.togglePlay();
    });

    // Play 4 real seconds at 1.0x -> 4.0s audio elapsed
    mockCtx.currentTime = 14.0;
    act(() => {
      result.current.controls.setSpeed(2.0);
    });

    // Play 2 more real seconds at 2.0x -> 4.0 + 2.0 * 2.0 = 8.0s audio elapsed (NOT 6 * 2 = 12s!)
    mockCtx.currentTime = 16.0;
    perfNow = 1200; // > 100ms throttle window

    act(() => {
      const cbs = Array.from(rafCallbacks.values());
      rafCallbacks.clear();
      cbs.forEach((cb) => cb(perfNow));
    });

    expect(result.current.state.currentTime).toBeCloseTo(8.0, 2);
    expect(result.current.state.chapterCurrentTime).toBeCloseTo(8.0, 2);
  });

  it('attaches Authorization Bearer token when chapter_token is present in localStorage', async () => {
    localStorage.setItem('chapter_token', 'secret-jwt-token');
    const chunks = makeChunks(1, 10);

    renderHook(() =>
      useAudioPlayer({
        bookId: 'book-1',
        chapterId: 'ch-1',
        chunks,
      })
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(init?.headers).toEqual({ Authorization: 'Bearer secret-jwt-token' });
  });
});
