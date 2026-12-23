'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Dialog } from '@base-ui/react/dialog';
import {
  X,
  Check,
  Volume2,
  AlertCircle,
  Loader2,
  CheckCircle2,
  Clock,
} from 'lucide-react';
import { useTTS } from '@/lib/hooks/use-tts';
import { useCreateAudioJobs } from '@/lib/hooks/use-audio-jobs';
import { useSettingsStore } from '@/lib/stores/settings-store';
import type { BookAudioStatus } from '@chapter/types';

export interface SelectableChapter {
  id: string;
  chapterNumber?: number;
  title?: string;
  wordCount?: number;
}

interface ChapterSelectModalProps {
  isOpen: boolean;
  bookId: string;
  bookTitle?: string;
  chapters: SelectableChapter[];
  audioStatus?: BookAudioStatus;
  onClose: () => void;
  onJobsCreated: (count: number) => void;
}

export function ChapterSelectModal({
  isOpen,
  bookId,
  bookTitle,
  chapters,
  audioStatus,
  onClose,
  onJobsCreated,
}: ChapterSelectModalProps) {
  const { activeProvider, isHealthy, isLoading: ttsLoading } = useTTS();
  const { tts } = useSettingsStore();
  const createAudioJobs = useCreateAudioJobs();

  const statusByChapterId = useMemo(() => {
    const map = new Map<
      string,
      { hasAudio: boolean; activeJobStatus: string | null }
    >();
    for (const ch of audioStatus?.chapters ?? []) {
      map.set(ch.chapterId, {
        hasAudio: ch.hasAudio,
        activeJobStatus: ch.activeJobStatus,
      });
    }
    return map;
  }, [audioStatus]);

  const readableChapterIds = useMemo(
    () =>
      chapters
        .filter((ch) => (ch.wordCount === undefined ? true : ch.wordCount > 0))
        .map((ch) => ch.id),
    [chapters]
  );

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Default all readable chapters selected whenever modal opens
  useEffect(() => {
    if (isOpen) {
      setSelectedIds(new Set(readableChapterIds));
      setSubmitError(null);
    }
  }, [isOpen, readableChapterIds]);

  const allReadableSelected =
    readableChapterIds.length > 0 &&
    readableChapterIds.every((id) => selectedIds.has(id));

  const toggleChapter = (chapterId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(chapterId)) {
        next.delete(chapterId);
      } else {
        next.add(chapterId);
      }
      return next;
    });
  };

  const handleSelectAll = () => {
    setSelectedIds(new Set(readableChapterIds));
  };

  const handleDeselectAll = () => {
    setSelectedIds(new Set());
  };

  const selectedVoice = activeProvider?.voices.find((v) => v.id === tts.voiceId);

  const handleConfirm = async () => {
    if (selectedIds.size === 0) return;
    setSubmitError(null);

    try {
      const chapterIds = chapters
        .filter((ch) => selectedIds.has(ch.id))
        .map((ch) => ch.id);

      const res = await createAudioJobs.mutateAsync({
        bookId,
        chapterIds,
        providerId: activeProvider?.id || tts.providerId || undefined,
        voiceId: tts.voiceId || activeProvider?.defaultVoiceId || undefined,
        settings: tts.settings,
      });

      onJobsCreated(res.jobs?.length ?? chapterIds.length);
      onClose();
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Failed to schedule audio generation'
      );
    }
  };

  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100%-2rem)] max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border border-white/10 bg-[#1a1410]/95 backdrop-blur-xl text-white shadow-2xl z-50">
          {/* Header */}
          <div className="p-5 border-b border-white/10 flex items-start justify-between gap-4 shrink-0">
            <div>
              <Dialog.Title className="text-lg font-semibold text-white">
                Select Chapters to Generate
              </Dialog.Title>
              <Dialog.Description className="text-xs text-white/55 mt-1">
                {bookTitle
                  ? `Choose which chapters of "${bookTitle}" to convert to audio.`
                  : 'Choose which chapters to convert to audio.'}
              </Dialog.Description>
            </div>
            <Dialog.Close
              onClick={onClose}
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-white/50 hover:text-white hover:bg-white/10 transition-colors shrink-0"
              aria-label="Close"
            >
              <X className="w-4 h-4" />
            </Dialog.Close>
          </div>

          {/* Selection toolbar */}
          <div className="px-5 py-3 border-b border-white/10 flex items-center justify-between gap-3 bg-white/[0.02] shrink-0">
            <span className="text-xs text-white/60">
              {selectedIds.size} of {readableChapterIds.length} readable chapter
              {readableChapterIds.length === 1 ? '' : 's'} selected
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSelectAll}
                disabled={allReadableSelected}
                className="text-xs font-medium px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-white/80 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                Select All
              </button>
              <button
                type="button"
                onClick={handleDeselectAll}
                disabled={selectedIds.size === 0}
                className="text-xs font-medium px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-white/80 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                Deselect All
              </button>
            </div>
          </div>

          {/* Chapter list */}
          <div className="flex-1 min-h-[min(240px,40vh)] overflow-y-auto divide-y divide-white/5 px-3 py-1.5">
            {chapters.map((chapter, index) => {
              const isReadable =
                chapter.wordCount === undefined ? true : chapter.wordCount > 0;
              const isChecked = selectedIds.has(chapter.id);
              const chStatus = statusByChapterId.get(chapter.id);

              return (
                <label
                  key={chapter.id}
                  className={`flex items-center gap-3 px-3 py-3 rounded-xl transition-colors ${
                    isReadable
                      ? 'cursor-pointer hover:bg-white/5'
                      : 'opacity-45 cursor-not-allowed'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={isChecked}
                    disabled={!isReadable}
                    onChange={() => isReadable && toggleChapter(chapter.id)}
                    className="sr-only"
                  />
                  <span
                    className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                      isChecked
                        ? 'bg-amber-500 border-amber-500 text-black'
                        : 'border-white/25 bg-white/5 text-transparent'
                    }`}
                  >
                    <Check className="w-3.5 h-3.5 stroke-[3]" />
                  </span>

                  <span className="text-xs font-mono text-white/40 w-6 shrink-0">
                    {String(index + 1).padStart(2, '0')}
                  </span>

                  <div className="flex-1 min-w-0">
                    <p
                      className="text-sm text-white/90 leading-snug line-clamp-2"
                      title={chapter.title || `Chapter ${index + 1}`}
                    >
                      {chapter.title || `Chapter ${index + 1}`}
                    </p>
                    <div className="flex items-center gap-2 mt-0.5 text-xs text-white/45">
                      {isReadable ? (
                        chapter.wordCount !== undefined && (
                          <span>{chapter.wordCount.toLocaleString()} words</span>
                        )
                      ) : (
                        <span>No readable text</span>
                      )}
                      {chStatus?.hasAudio && (
                        <span className="inline-flex items-center gap-1 text-emerald-400">
                          <CheckCircle2 className="w-3 h-3" />
                          Audio ready
                        </span>
                      )}
                      {(chStatus?.activeJobStatus === 'scheduled' ||
                        chStatus?.activeJobStatus === 'processing') && (
                        <span className="inline-flex items-center gap-1 text-amber-400 capitalize">
                          <Clock className="w-3 h-3" />
                          {chStatus.activeJobStatus}
                        </span>
                      )}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>

          {/* Footer: Provider/voice summary + actions */}
          <div className="p-5 border-t border-white/10 space-y-3 shrink-0 bg-black/20 rounded-b-2xl">
            <div className="flex items-center justify-between gap-3 text-xs bg-white/5 border border-white/10 rounded-xl px-3.5 py-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <Volume2 className="w-4 h-4 text-white/60 shrink-0" />
                {ttsLoading ? (
                  <span className="text-white/50">Loading TTS provider...</span>
                ) : activeProvider ? (
                  <span className="text-white/80 truncate">
                    <span className="text-white/50">Provider:</span>{' '}
                    <strong className="font-medium text-white">
                      {activeProvider.displayName}
                    </strong>
                    {selectedVoice && (
                      <>
                        {' '}
                        <span className="text-white/30">•</span>{' '}
                        <span className="text-white/50">Voice:</span>{' '}
                        <strong className="font-medium text-white">
                          {selectedVoice.name}
                        </strong>
                      </>
                    )}
                  </span>
                ) : (
                  <span className="text-amber-300">No TTS provider configured</span>
                )}
              </div>
              <Link
                href="/settings"
                className="inline-flex items-center justify-center px-2.5 py-1 rounded-lg text-xs font-medium text-amber-400 hover:text-amber-300 hover:bg-amber-400/10 shrink-0 transition-colors leading-none"
              >
                Change
              </Link>
            </div>

            {!ttsLoading && !isHealthy && (
              <div className="flex items-center gap-2 text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-xl px-3.5 py-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>
                  The active TTS provider is currently offline. Jobs can still be queued and
                  will be processed once the worker/provider is available.
                </span>
              </div>
            )}

            {submitError && (
              <div className="flex items-center gap-2 text-xs text-red-300 bg-red-500/10 border border-red-500/20 rounded-xl px-3.5 py-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{submitError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="h-10 px-4 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 text-white/80 text-sm font-medium transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={selectedIds.size === 0 || createAudioJobs.isPending}
                className="h-10 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed text-black text-sm font-semibold transition-colors inline-flex items-center gap-2"
              >
                {createAudioJobs.isPending && (
                  <Loader2 className="w-4 h-4 animate-spin" />
                )}
                Generate Audio ({selectedIds.size})
              </button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
