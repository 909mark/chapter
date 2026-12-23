import { describe, it, expect, beforeEach } from 'vitest';
import {
  splitIntoSentences,
  estimateSentenceTiming,
  alignSentencesWithWordTimestamps,
  findActiveSentenceRanges,
  __getTimingCacheStats,
  __resetTimingCaches,
} from './sentence-timing';

describe('sentence-timing', () => {
  beforeEach(() => {
    __resetTimingCaches();
  });
  describe('splitIntoSentences', () => {
    it('splits regular sentences and keeps exact offsets', () => {
      const text = 'First sentence. Second sentence! Third sentence?';
      const sentences = splitIntoSentences(text);

      expect(sentences.map((s) => s.text)).toEqual([
        'First sentence.',
        'Second sentence!',
        'Third sentence?',
      ]);

      for (const s of sentences) {
        expect(text.slice(s.start, s.end)).toBe(s.text);
      }
    });

    it('avoids splitting on common abbreviations and initials', () => {
      const text = 'Dr. Smith met J. K. Rowling at 3.14 p.m. today. Next line.';
      const sentences = splitIntoSentences(text);

      expect(sentences.map((s) => s.text)).toEqual([
        'Dr. Smith met J. K. Rowling at 3.14 p.m. today.',
        'Next line.',
      ]);
    });

    it('splits on paragraph breaks even without punctuation', () => {
      const text = 'Chapter One\n\nIt began quietly.';
      const sentences = splitIntoSentences(text);

      expect(sentences.map((s) => s.text)).toEqual(['Chapter One', 'It began quietly.']);
    });
  });

  describe('estimateSentenceTiming', () => {
    it('allocates timings covering the full duration proportionally', () => {
      const text = 'Hi. This is a noticeably longer second sentence.';
      const timed = estimateSentenceTiming(text, 10);

      expect(timed).toHaveLength(2);
      expect(timed[0].startTime).toBe(0);
      expect(timed[0].endTime).toBe(timed[1].startTime);
      expect(timed[1].endTime).toBe(10);
      expect(timed[1].endTime - timed[1].startTime).toBeGreaterThan(
        timed[0].endTime - timed[0].startTime
      );
    });
  });

  describe('findActiveSentenceRanges', () => {
    it('highlights the spoken sentence inside the right paragraph', () => {
      const paragraphs = [
        { text: 'Opening line. Second line.', startPosition: 0 },
        { text: 'Another paragraph starts here. And ends here.', startPosition: 27 },
      ];
      const chunk = {
        id: 'chunk-1',
        startPosition: 0,
        endPosition: 72,
        audioDuration: 10,
        textContent: 'Opening line. Second line.\n\nAnother paragraph starts here. And ends here.',
      };

      const early = findActiveSentenceRanges(paragraphs, chunk, 0.2);
      expect(early).toHaveLength(1);
      expect(early[0].paragraphIndex).toBe(0);
      expect(paragraphs[0].text.slice(early[0].start, early[0].end)).toBe('Opening line.');

      const late = findActiveSentenceRanges(paragraphs, chunk, 9.5);
      expect(late).toHaveLength(1);
      expect(late[0].paragraphIndex).toBe(1);
      expect(paragraphs[1].text.slice(late[0].start, late[0].end)).toBe('And ends here.');
    });

    it('still aligns correctly even if chunk.startPosition is drifted', () => {
      const paragraphs = [
        { text: 'Yes.', startPosition: 0 },
        { text: 'Intro paragraph.', startPosition: 5 },
        { text: 'Yes. Different context follows.', startPosition: 22 },
      ];
      const chunk = {
        id: 'chunk-2',
        startPosition: 0, // Intentionally wrong (drifted by chunker bug)
        endPosition: 31,
        audioDuration: 5,
        textContent: 'Yes. Different context follows.',
      };

      const ranges = findActiveSentenceRanges(paragraphs, chunk, 0.1);
      expect(ranges).toHaveLength(1);
      expect(ranges[0].paragraphIndex).toBe(2);
      expect(paragraphs[2].text.slice(ranges[0].start, ranges[0].end)).toBe('Yes.');
    });

    it('memoizes chapter normalization and chunk timing across repeated playback ticks', () => {
      const paragraphs = [
        { text: 'First sentence in chapter. Second sentence here.', startPosition: 0 },
        { text: 'Third sentence in paragraph two. Final sentence.', startPosition: 49 },
      ];
      const chunk = {
        id: 'chunk-memo-1',
        startPosition: 0,
        endPosition: 97,
        audioDuration: 12,
        textContent:
          'First sentence in chapter. Second sentence here.\n\nThird sentence in paragraph two. Final sentence.',
      };

      const r1 = findActiveSentenceRanges(paragraphs, chunk, 0.1);
      const r2 = findActiveSentenceRanges(paragraphs, chunk, 0.3);
      const r3 = findActiveSentenceRanges(paragraphs, chunk, 4.5);
      const r4 = findActiveSentenceRanges(paragraphs, chunk, 8.5);
      const r5 = findActiveSentenceRanges(paragraphs, chunk, 11.5);

      const stats = __getTimingCacheStats();
      expect(stats.chapterBuildCount).toBe(1);
      expect(stats.chunkTimingBuildCount).toBe(1);

      // Same sentence returns cached range array reference
      expect(r1).toBe(r2);
      expect(paragraphs[r1[0].paragraphIndex].text.slice(r1[0].start, r1[0].end)).toBe(
        'First sentence in chapter.'
      );
      expect(paragraphs[r3[0].paragraphIndex].text.slice(r3[0].start, r3[0].end)).toBe(
        'Second sentence here.'
      );
      expect(paragraphs[r4[0].paragraphIndex].text.slice(r4[0].start, r4[0].end)).toBe(
        'Third sentence in paragraph two.'
      );
      expect(paragraphs[r5[0].paragraphIndex].text.slice(r5[0].start, r5[0].end)).toBe(
        'Final sentence.'
      );
    });

    it('uses optional wordTimestamps when provided and falls back cleanly when omitted', () => {
      const paragraphs = [
        { text: 'Short. Much longer second sentence here.', startPosition: 0 },
      ];

      // Suppose speaker spoke "Short." very slowly (0..7s) and the second sentence quickly (7..10s)
      const chunkWithWords = {
        id: 'chunk-words-1',
        startPosition: 0,
        endPosition: 40,
        audioDuration: 10,
        textContent: 'Short. Much longer second sentence here.',
        wordTimestamps: [
          { word: 'Short.', start: 0.0, end: 6.8 },
          { word: 'Much', start: 7.0, end: 7.5 },
          { word: 'longer', start: 7.5, end: 8.1 },
          { word: 'second', start: 8.1, end: 8.7 },
          { word: 'sentence', start: 8.7, end: 9.3 },
          { word: 'here.', start: 9.3, end: 10.0 },
        ],
      };

      // At t=5.0s, wordTimestamps say we are still on "Short."
      const at5WithWords = findActiveSentenceRanges(paragraphs, chunkWithWords, 5.0);
      expect(at5WithWords).toHaveLength(1);
      expect(paragraphs[0].text.slice(at5WithWords[0].start, at5WithWords[0].end)).toBe('Short.');

      // At t=7.2s, wordTimestamps move to the second sentence
      const at72WithWords = findActiveSentenceRanges(paragraphs, chunkWithWords, 7.2);
      expect(at72WithWords).toHaveLength(1);
      expect(paragraphs[0].text.slice(at72WithWords[0].start, at72WithWords[0].end)).toBe(
        'Much longer second sentence here.'
      );

      // Without wordTimestamps, proportional estimator places t=5.0s well inside the second sentence
      const chunkWithoutWords = {
        id: 'chunk-no-words-1',
        startPosition: 0,
        endPosition: 40,
        audioDuration: 10,
        textContent: 'Short. Much longer second sentence here.',
      };
      const at5Proportional = findActiveSentenceRanges(paragraphs, chunkWithoutWords, 5.0);
      expect(paragraphs[0].text.slice(at5Proportional[0].start, at5Proportional[0].end)).toBe(
        'Much longer second sentence here.'
      );
    });
  });

  describe('alignSentencesWithWordTimestamps', () => {
    it('returns null when wordTimestamps are empty so caller falls back', () => {
      expect(alignSentencesWithWordTimestamps('Hello world.', 5, [])).toBeNull();
      expect(alignSentencesWithWordTimestamps('Hello world.', 5, undefined)).toBeNull();
    });
  });
});
