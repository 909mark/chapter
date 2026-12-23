'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '@/lib/hooks/use-auth';
import { useBook, useBookStructure, useChapter } from '@/lib/hooks/use-books';
import { useAudioChunks, useGenerateChunk, useBookAudioStatus } from '@/lib/hooks/use-tts';
import { useEvents } from '@/lib/hooks/use-events';
import { useProgress } from '@/lib/hooks/use-progress';
import { useSettingsStore } from '@/lib/stores/settings-store';
import { useOnlineStatus } from '@/lib/hooks/use-online-status';
import { ChapterNav } from '@/components/reader/chapter-nav';
import { AudioPlayer } from '@/components/reader/AudioPlayer';
import { ReaderMode } from '@/components/reader/ModeToggle';
import { ReadAlongView } from '@/components/reader/ReadAlongView';
import { UnifiedControls } from '@/components/reader/unified-controls';
import { GenerateAudioPromptModal } from '@/components/reader/GenerateAudioPromptModal';
import { ChapterSelectModal } from '@/components/reader/ChapterSelectModal';
import { readingToAudioPosition, audioToReadingPosition } from '@/lib/position-sync';
import { Headphones, AudioLines, X } from 'lucide-react';

export default function ReaderPage() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const bookId = params.bookId as string;
  const requestedChapterId = searchParams.get('chapterId');

  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const { data: book, isLoading: bookLoading } = useBook(bookId);
  const { data: structure } = useBookStructure(bookId);

  // Realtime SSE updates so audio status & chunks refresh live when generation finishes
  useEvents(isAuthenticated);

  const [currentChapter, setCurrentChapter] = useState(0);
  const [showNav, setShowNav] = useState(false);
  const [mode, setMode] = useState<ReaderMode>('reading');
  const [isProgressRestored, setIsProgressRestored] = useState(false);
  const [currentScrollProgress, setCurrentScrollProgress] = useState(0);
  const [currentAudioTime, setCurrentAudioTime] = useState(0);
  const [currentAudioChunk, setCurrentAudioChunk] = useState<string | null>(null);
  const [highlightTime, setHighlightTime] = useState(0);
  const [isAudioPlaying, setIsAudioPlaying] = useState(false);
  const [autoPlayAudio, setAutoPlayAudio] = useState(false);

  // Async audio generation modals & feedback banner
  const [showNoAudioPrompt, setShowNoAudioPrompt] = useState(false);
  const [showChapterSelect, setShowChapterSelect] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const promptedBooksRef = useRef<Set<string>>(new Set());

  const lastHighlightUpdateRef = useRef<{ chunkId: string | null; time: number }>({
    chunkId: null,
    time: 0,
  });

  const { progress, updateProgress, saveNow } = useProgress(bookId);
  const { data: chapter, isLoading: chapterLoading } = useChapter(bookId, currentChapter);
  const { isOnline } = useOnlineStatus();
  const { generateChunk } = useGenerateChunk();
  const { tts } = useSettingsStore();

  // Fetch book-level audio status (non-blocking; reading works even if TTS is offline)
  const { data: bookAudioStatus } = useBookAudioStatus(bookId);

  // Get chapter ID from structure
  const chapterId = structure?.chapters[currentChapter]?.id;
  const { data: audioChunks, refetch: refetchChunks } = useAudioChunks(bookId, chapterId || '');

  const currentChapterStatus = bookAudioStatus?.chapters?.find(
    (c) => c.chapterId === chapterId
  );
  const currentChapterHasAudio =
    (audioChunks && audioChunks.length > 0) || Boolean(currentChapterStatus?.hasAudio);
  const currentChapterJobActive =
    currentChapterStatus?.activeJobStatus === 'scheduled' ||
    currentChapterStatus?.activeJobStatus === 'processing';

  // Handle scroll progress updates (only in reading mode)
  const handleScrollProgress = useCallback(
    (percentage: number) => {
      setCurrentScrollProgress(percentage);
      if (mode === 'reading') {
        updateProgress({
          chapterIndex: currentChapter,
          chapterId: chapterId,
          scrollPosition: percentage,
          percentage:
            ((currentChapter + percentage / 100) / (structure?.chapters.length || 1)) * 100,
        });
      }
    },
    [currentChapter, chapterId, structure, updateProgress, mode]
  );

  const handlePositionChange = useCallback(
    (position: number, chunkId?: string) => {
      setCurrentAudioTime(position);
      if (chunkId) setCurrentAudioChunk(chunkId);

      const resolvedChunkId = chunkId ?? lastHighlightUpdateRef.current.chunkId;
      const chunkChanged = resolvedChunkId !== lastHighlightUpdateRef.current.chunkId;
      if (chunkChanged || Math.abs(position - lastHighlightUpdateRef.current.time) >= 0.08) {
        lastHighlightUpdateRef.current = { chunkId: resolvedChunkId, time: position };
        setHighlightTime(position);
      }

      updateProgress({
        chapterIndex: currentChapter,
        chapterId: chapterId,
        audioTimestamp: position,
        audioChunkId: chunkId,
      });
    },
    [currentChapter, chapterId, updateProgress]
  );

  // On-demand chunk generation when a chunk is needed during playback
  const handleChunkNeeded = useCallback(
    async (chunkIndex: number) => {
      if (!chapterId) return;
      await generateChunk({
        bookId,
        chapterId,
        chunkIndex,
        providerId: tts.providerId || undefined,
        voiceId: tts.voiceId,
        settings: tts.settings,
      });
      await refetchChunks();
    },
    [bookId, chapterId, generateChunk, refetchChunks, tts.providerId, tts.voiceId, tts.settings]
  );

  useEffect(() => {
    if (!authLoading && !isAuthenticated) {
      router.push('/login');
    }
  }, [isAuthenticated, authLoading, router]);

  // Support deep-link ?chapterId=... from Notifications / Audio Progress
  useEffect(() => {
    if (!requestedChapterId || !structure?.chapters?.length) return;
    const idx = structure.chapters.findIndex((c: any) => c.id === requestedChapterId);
    if (idx >= 0) {
      setCurrentChapter(idx);
      setIsProgressRestored(true);
    }
  }, [requestedChapterId, structure]);

  // Restore progress on mount (unless deep-linked to a specific chapter)
  useEffect(() => {
    if (requestedChapterId) return;
    if (progress && !isProgressRestored) {
      setCurrentChapter(progress.chapterIndex);
      setCurrentScrollProgress(progress.scrollPosition || 0);
      const restoredMode = progress.mode === 'audio' ? 'listening' : 'reading';
      setMode(restoredMode);

      if (restoredMode === 'listening' && progress.audioTimestamp !== undefined) {
        setCurrentAudioTime(progress.audioTimestamp);
        if (progress.audioChunkId) {
          setCurrentAudioChunk(progress.audioChunkId);
        }
      }

      setIsProgressRestored(true);
    }
  }, [progress, isProgressRestored, requestedChapterId]);

  // Prompt user once per book/session if book has no generated audio and no active jobs
  useEffect(() => {
    if (!isOnline || !bookAudioStatus || !structure?.chapters?.length) return;
    if (promptedBooksRef.current.has(bookId)) return;

    const sessionKey = `chapter_audio_prompted_${bookId}`;
    if (typeof window !== 'undefined' && sessionStorage.getItem(sessionKey) === '1') {
      promptedBooksRef.current.add(bookId);
      return;
    }

    const hasAnyActiveJob = bookAudioStatus.chapters.some(
      (c) => c.activeJobStatus === 'scheduled' || c.activeJobStatus === 'processing'
    );

    if (!bookAudioStatus.hasAudio && !hasAnyActiveJob) {
      promptedBooksRef.current.add(bookId);
      if (typeof window !== 'undefined') {
        sessionStorage.setItem(sessionKey, '1');
      }
      setShowNoAudioPrompt(true);
    }
  }, [bookId, bookAudioStatus, structure, isOnline]);

  // Save progress on unmount
  useEffect(() => {
    return () => {
      saveNow().catch(console.error);
    };
  }, [saveNow]);

  // Update document title with book name
  useEffect(() => {
    if (book?.title) {
      document.title = `${book.title} - Chapter`;
    }
    return () => {
      document.title = 'Chapter';
    };
  }, [book?.title]);

  // Clear stale chunk selection when changing chapters
  useEffect(() => {
    setCurrentAudioChunk(null);
    setCurrentAudioTime(0);
    setHighlightTime(0);
    setIsAudioPlaying(false);
    lastHighlightUpdateRef.current = { chunkId: null, time: 0 };
  }, [chapterId]);

  // Initialize currentAudioChunk when chunks become available
  useEffect(() => {
    if (mode === 'listening' && audioChunks && audioChunks.length > 0 && !currentAudioChunk) {
      setCurrentAudioChunk(audioChunks[0].id);
    }
  }, [mode, audioChunks, currentAudioChunk]);

  // Switch to reading mode if we go offline while listening
  useEffect(() => {
    if (!isOnline && mode === 'listening') {
      setMode('reading');
      setIsAudioPlaying(false);
    }
  }, [isOnline, mode]);

  // If restored in listening mode on a chapter with no audio yet, gracefully stay in reading mode
  useEffect(() => {
    if (mode === 'listening' && audioChunks !== undefined && audioChunks.length === 0) {
      setMode('reading');
      setIsAudioPlaying(false);
    }
  }, [mode, audioChunks]);

  const hasReadableText =
    Boolean(chapter?.textContent?.trim()) ||
    (Array.isArray(chapter?.paragraphs) && chapter.paragraphs.length > 0);

  const handleAutoPlayHandled = useCallback(() => {
    setAutoPlayAudio(false);
  }, []);

  const handleModeChange = useCallback(
    (newMode: ReaderMode) => {
      const oldMode = mode;

      if (newMode === 'listening') {
        // If current chapter has no generated audio yet, guide user via async flow
        if (!audioChunks || audioChunks.length === 0) {
          if (currentChapterJobActive) {
            setToastMessage('Audio is currently being generated for this chapter.');
          } else {
            setShowChapterSelect(true);
          }
          return;
        }
      } else {
        setIsAudioPlaying(false);
        setAutoPlayAudio(false);
      }

      setMode(newMode);

      const chapterText = chapter?.paragraphs?.map((p: any) => p.text).join('\n\n') || '';

      if (newMode === 'listening' && oldMode === 'reading') {
        if (audioChunks && audioChunks.length > 0 && chapterText) {
          const audioPos = readingToAudioPosition(
            currentScrollProgress,
            chapterText,
            audioChunks.map((chunk: any) => ({
              id: chunk.id,
              startPosition: chunk.startPosition,
              endPosition: chunk.endPosition,
              audioDuration: chunk.audioDuration,
            }))
          );

          if (audioPos) {
            updateProgress({
              chapterIndex: currentChapter,
              chapterId: chapterId,
              mode: 'audio',
              audioTimestamp: audioPos.timestamp,
              audioChunkId: audioPos.chunkId,
            });
            return;
          }
        }
      } else if (newMode === 'reading' && oldMode === 'listening') {
        if (audioChunks && audioChunks.length > 0 && progress?.audioChunkId) {
          const scrollPos = audioToReadingPosition(
            progress.audioChunkId,
            progress.audioTimestamp || 0,
            chapterText,
            audioChunks.map((chunk: any) => ({
              id: chunk.id,
              startPosition: chunk.startPosition,
              endPosition: chunk.endPosition,
              audioDuration: chunk.audioDuration,
            }))
          );

          updateProgress({
            chapterIndex: currentChapter,
            chapterId: chapterId,
            mode: 'reading',
            scrollPosition: scrollPos,
          });
          return;
        }
      }

      updateProgress({
        chapterIndex: currentChapter,
        chapterId: chapterId,
        mode: newMode === 'reading' ? 'reading' : 'audio',
      });
    },
    [
      mode,
      chapter,
      audioChunks,
      currentChapterJobActive,
      currentScrollProgress,
      currentChapter,
      chapterId,
      progress,
      updateProgress,
    ]
  );

  // Allow pressing Space in reading mode to switch to listening mode when audio exists
  useEffect(() => {
    if (mode !== 'reading') return;

    const isTypingTarget = (target: EventTarget | null) =>
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.repeat) return;
      if (
        (e.code === 'Space' || e.key === ' ') &&
        isOnline &&
        hasReadableText &&
        audioChunks &&
        audioChunks.length > 0
      ) {
        e.preventDefault();
        setAutoPlayAudio(true);
        handleModeChange('listening');
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (
        !isTypingTarget(e.target) &&
        (e.code === 'Space' || e.key === ' ') &&
        audioChunks &&
        audioChunks.length > 0
      ) {
        e.preventDefault();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [mode, isOnline, hasReadableText, audioChunks, handleModeChange]);

  if (authLoading || bookLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <p className="text-muted-foreground">Loading...</p>
      </div>
    );
  }

  if (!isAuthenticated || !book) {
    return null;
  }

  const goToPrevChapter = () => {
    if (currentChapter > 0) {
      const newChapter = currentChapter - 1;
      setCurrentChapter(newChapter);
      setCurrentScrollProgress(0);
      updateProgress({
        chapterIndex: newChapter,
        chapterId: structure?.chapters[newChapter]?.id,
        scrollPosition: 0,
        audioTimestamp: 0,
      });
    }
  };

  const goToNextChapter = () => {
    if (structure && currentChapter < structure.chapters.length - 1) {
      const newChapter = currentChapter + 1;
      setCurrentChapter(newChapter);
      setCurrentScrollProgress(0);
      updateProgress({
        chapterIndex: newChapter,
        chapterId: structure?.chapters[newChapter]?.id,
        scrollPosition: 0,
        audioTimestamp: 0,
      });
    }
  };

  const currentChapterData = structure?.chapters[currentChapter];
  const activeChunk =
    audioChunks && currentAudioChunk
      ? audioChunks.find((chunk: any) => chunk.id === currentAudioChunk) || null
      : null;

  const estimatedProgress = structure
    ? ((currentChapter + currentScrollProgress / 100) / structure.chapters.length) * 100
    : progress?.percentage || 0;

  return (
    <div className="min-h-screen bg-[hsl(var(--reader-bg))]">
      {showNav && structure && (
        <ChapterNav
          chapters={structure.chapters}
          currentChapter={currentChapter}
          onSelectChapter={(index) => {
            setCurrentChapter(index);
            setCurrentScrollProgress(0);
            setShowNav(false);
          }}
          onClose={() => setShowNav(false)}
          onGenerateAudio={isOnline ? () => setShowChapterSelect(true) : undefined}
        />
      )}

      {/* Subtle top-right action to generate audio if current chapter has none */}
      {isOnline &&
        mode === 'reading' &&
        hasReadableText &&
        !currentChapterHasAudio &&
        !chapterLoading && (
          <div className="fixed top-4 right-4 z-30">
            {currentChapterJobActive ? (
              <Link
                href="/audio-progress"
                className="inline-flex items-center gap-2 h-9 px-3.5 rounded-full bg-[hsl(var(--reader-bg))]/90 backdrop-blur-md border border-[hsl(var(--reader-text))]/15 text-xs font-medium text-[hsl(var(--reader-text))]/80 hover:text-[hsl(var(--reader-text))] shadow-lg transition-all"
              >
                <AudioLines className="w-3.5 h-3.5 text-amber-500 animate-pulse" />
                Generating audio...
              </Link>
            ) : (
              <button
                type="button"
                onClick={() => setShowChapterSelect(true)}
                className="inline-flex items-center gap-2 h-9 px-3.5 rounded-full bg-[hsl(var(--reader-bg))]/90 backdrop-blur-md border border-[hsl(var(--reader-text))]/15 text-xs font-medium text-[hsl(var(--reader-text))]/80 hover:text-[hsl(var(--reader-text))] hover:border-[hsl(var(--reader-text))]/30 shadow-lg transition-all"
              >
                <Headphones className="w-3.5 h-3.5" />
                Generate Audio
              </button>
            )}
          </div>
        )}

      {/* Subtle toast banner after queuing audio jobs */}
      {toastMessage && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-40 w-[calc(100%-2rem)] max-w-xl">
          <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-2xl bg-[#1a1410]/95 backdrop-blur-xl border border-white/15 text-white shadow-2xl">
            <div className="flex items-center gap-2.5 min-w-0">
              <AudioLines className="w-4 h-4 text-amber-400 shrink-0" />
              <p className="text-xs sm:text-sm text-white/90 leading-snug">{toastMessage}</p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <Link
                href="/audio-progress"
                className="inline-flex items-center text-xs sm:text-sm font-semibold text-amber-400 hover:text-amber-300 whitespace-nowrap leading-none transition-colors"
              >
                Audio Progress
              </Link>
              <button
                type="button"
                onClick={() => setToastMessage(null)}
                className="inline-flex items-center justify-center w-7 h-7 rounded-lg text-white/50 hover:text-white hover:bg-white/10 transition-colors"
                aria-label="Dismiss"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Unified reading content */}
      <div className="pb-24">
        <ReadAlongView
          chapter={chapter}
          isLoading={chapterLoading}
          onScrollProgress={handleScrollProgress}
          initialScrollPosition={isProgressRestored ? progress?.scrollPosition : undefined}
          activeChunk={activeChunk}
          activeAudioTime={highlightTime}
          isAudioPlaying={isAudioPlaying}
          highlightActive={mode === 'listening' && Boolean(activeChunk)}
        />
      </div>

      {/* Controls */}
      {mode === 'listening' && audioChunks && audioChunks.length > 0 ? (
        <AudioPlayer
          bookId={bookId}
          chapterId={chapterId || ''}
          chapterTitle={currentChapterData?.title || `Chapter ${currentChapter + 1}`}
          chunks={audioChunks}
          onPositionChange={handlePositionChange}
          onPlayingChange={setIsAudioPlaying}
          onChunkNeeded={handleChunkNeeded}
          autoPlay={autoPlayAudio}
          onAutoPlayHandled={handleAutoPlayHandled}
          initialChunkId={currentAudioChunk || undefined}
          initialTime={currentAudioTime || undefined}
          book={book}
          currentChapter={currentChapter}
          totalChapters={structure?.chapters.length || 0}
          onBack={() => router.push('/library')}
          onToggleNav={() => setShowNav(!showNav)}
          mode={mode}
          onModeChange={handleModeChange}
        />
      ) : (
        <UnifiedControls
          book={book}
          currentChapter={currentChapter}
          totalChapters={structure?.chapters.length || 0}
          bookProgress={estimatedProgress}
          onBack={() => router.push('/library')}
          onToggleNav={() => setShowNav(!showNav)}
          onPrevChapter={goToPrevChapter}
          onNextChapter={goToNextChapter}
          hasPrev={currentChapter > 0}
          hasNext={structure ? currentChapter < structure.chapters.length - 1 : false}
          mode={mode}
          onModeChange={handleModeChange}
          disableListening={!isOnline || !hasReadableText}
          disableListeningReason={
            !isOnline
              ? 'Listen mode requires an internet connection'
              : 'This section has no readable text'
          }
        />
      )}

      {/* No-Audio Confirmation Pop-up */}
      <GenerateAudioPromptModal
        isOpen={showNoAudioPrompt}
        bookTitle={book?.title}
        onConfirm={() => {
          setShowNoAudioPrompt(false);
          setShowChapterSelect(true);
        }}
        onDismiss={() => setShowNoAudioPrompt(false)}
      />

      {/* Chapter Selection Modal */}
      {structure && (
        <ChapterSelectModal
          isOpen={showChapterSelect}
          bookId={bookId}
          bookTitle={book?.title}
          chapters={structure.chapters}
          audioStatus={bookAudioStatus}
          onClose={() => setShowChapterSelect(false)}
          onJobsCreated={(count) => {
            setToastMessage(
              `Queued audio generation for ${count} chapter${count === 1 ? '' : 's'}.`
            );
          }}
        />
      )}
    </div>
  );
}
