'use client';

import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { fixEncodingIssues } from '@/lib/text-cleanup';
import { findActiveSentenceRanges, type HighlightableChunk } from '@/lib/sentence-timing';

interface ReadAlongViewProps {
  chapter: any;
  isLoading: boolean;
  onScrollProgress?: (percentage: number) => void;
  initialScrollPosition?: number;
  activeChunk?: HighlightableChunk | null;
  activeAudioTime?: number;
  isAudioPlaying?: boolean;
  highlightActive?: boolean;
}

export function ReadAlongView({
  chapter,
  isLoading,
  onScrollProgress,
  initialScrollPosition,
  activeChunk,
  activeAudioTime = 0,
  isAudioPlaying = false,
  highlightActive = false,
}: ReadAlongViewProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [isVisible, setIsVisible] = useState(false);
  const hasRestoredScroll = useRef(false);
  const restoreTimeouts = useRef<NodeJS.Timeout[]>([]);
  const lastScrolledSentenceRef = useRef<string | null>(null);

  const cleanedParagraphs = useMemo(() => {
    if (!Array.isArray(chapter?.paragraphs)) return [];
    return chapter.paragraphs.map((paragraph: any) => fixEncodingIssues(paragraph.text));
  }, [chapter?.paragraphs]);

  const activeRanges = useMemo(() => {
    if (!highlightActive || !chapter?.paragraphs || !activeChunk) {
      return [];
    }
    return findActiveSentenceRanges(chapter.paragraphs, activeChunk, activeAudioTime);
  }, [highlightActive, chapter?.paragraphs, activeChunk, activeAudioTime]);

  const activeRangeByParagraph = useMemo(() => {
    const map = new Map<number, { start: number; end: number; sentenceKey: string }>();
    for (const range of activeRanges) {
      map.set(range.paragraphIndex, range);
    }
    return map;
  }, [activeRanges]);

  const activeSentenceKey = activeRanges[0]?.sentenceKey ?? null;

  const handleScroll = useCallback(() => {
    if (!onScrollProgress) return;
    const { scrollTop, scrollHeight, clientHeight } = document.documentElement;
    const scrollable = scrollHeight - clientHeight;
    const percentage = scrollable > 0 ? (scrollTop / scrollable) * 100 : 0;
    onScrollProgress(percentage);
  }, [onScrollProgress]);

  useEffect(() => {
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [handleScroll]);

  useEffect(() => {
    if (
      initialScrollPosition !== undefined &&
      initialScrollPosition > 0 &&
      chapter &&
      !isLoading &&
      !hasRestoredScroll.current
    ) {
      hasRestoredScroll.current = true;
      restoreTimeouts.current.forEach(clearTimeout);
      restoreTimeouts.current = [];

      const restoreScroll = () => {
        const trackLength = document.documentElement.scrollHeight - window.innerHeight;
        if (trackLength > 0) {
          window.scrollTo({
            top: (initialScrollPosition / 100) * trackLength,
            behavior: 'instant',
          });
        }
      };

      restoreTimeouts.current = [setTimeout(restoreScroll, 100), setTimeout(restoreScroll, 300)];
    }

    return () => restoreTimeouts.current.forEach(clearTimeout);
  }, [chapter, initialScrollPosition, isLoading]);

  useEffect(() => {
    hasRestoredScroll.current = false;
    lastScrolledSentenceRef.current = null;
  }, [chapter]);

  useEffect(() => {
    if (!isAudioPlaying || !activeSentenceKey || !contentRef.current) {
      return;
    }
    if (lastScrolledSentenceRef.current === activeSentenceKey) {
      return;
    }
    lastScrolledSentenceRef.current = activeSentenceKey;

    const el = contentRef.current.querySelector('[data-active-sentence="true"]');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeSentenceKey, isAudioPlaying]);

  useEffect(() => {
    if (chapter && !isLoading) {
      setIsVisible(false);
      const timer = setTimeout(() => setIsVisible(true), 50);
      return () => clearTimeout(timer);
    }
  }, [chapter, isLoading]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <svg
          className="animate-spin h-6 w-6 text-muted-foreground"
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          viewBox="0 0 24 24"
        >
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="4"
          />
          <path
            className="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
          />
        </svg>
      </div>
    );
  }

  if (!chapter) {
    return (
      <div className="flex items-center justify-center py-20">
        <p className="text-muted-foreground">Chapter not found</p>
      </div>
    );
  }

  const hasParagraphs = Array.isArray(chapter.paragraphs) && chapter.paragraphs.length > 0;

  return (
    <main className="min-h-screen pb-48 bg-[hsl(var(--reader-bg))]">
      <article
        ref={contentRef}
        className={`reader-content max-w-[42rem] lg:max-w-[56rem] xl:max-w-5xl mx-auto px-6 sm:px-8 md:px-10 pt-24 pb-16 transition-opacity duration-500 ${
          isVisible ? 'opacity-100' : 'opacity-0'
        }`}
      >
        {chapter.title && (
          <header className="mb-12 animate-fade-in">
            <div className="flex items-center justify-center mb-6">
              <div className="h-px w-12 bg-gradient-to-r from-transparent via-foreground/20 to-transparent" />
            </div>

            <h1 className="text-3xl sm:text-4xl md:text-5xl font-serif font-semibold mb-4 text-center tracking-tight leading-tight text-[hsl(var(--reader-text))]">
              {chapter.title}
            </h1>

            <div className="flex items-center justify-center mt-6">
              <div className="h-px w-12 bg-gradient-to-r from-transparent via-foreground/20 to-transparent" />
            </div>
          </header>
        )}

        {hasParagraphs ? (
          <div className="space-y-6">
            {cleanedParagraphs.map((cleanedText: string, pIndex: number) => {
              const range = activeRangeByParagraph.get(pIndex);

              return (
                <p
                  key={pIndex}
                  className={`hyphenate text-[hsl(var(--reader-text))] animate-fade-in-stagger ${
                    pIndex === 0 && chapter.title ? 'drop-cap mt-8' : ''
                  }`}
                  style={{
                    animationDelay: `${Math.min(pIndex * 50, 400)}ms`,
                  }}
                  lang="en"
                >
                  {range ? (
                    <>
                      {cleanedText.slice(0, range.start)}
                      <mark
                        data-active-sentence="true"
                        className="rounded-sm bg-[hsl(var(--reader-accent))]/20 text-[hsl(var(--reader-text))] transition-colors duration-300 box-decoration-clone"
                      >
                        {cleanedText.slice(range.start, range.end)}
                      </mark>
                      {cleanedText.slice(range.end)}
                    </>
                  ) : (
                    cleanedText
                  )}
                </p>
              );
            })}
          </div>
        ) : (
          <div className="py-20 text-center">
            <p className="text-[hsl(var(--reader-text))]/50 text-base">
              No readable text in this section. Use the controls below to jump to the next chapter.
            </p>
          </div>
        )}

        <div
          className="flex items-center justify-center mt-16 mb-8 animate-fade-in"
          style={{ animationDelay: '600ms' }}
        >
          <div className="h-px w-24 bg-gradient-to-r from-transparent via-foreground/20 to-transparent" />
        </div>
      </article>
    </main>
  );
}
