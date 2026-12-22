import { describe, it, expect } from 'vitest';
import {
  splitIntoSentences,
  estimateSentenceTiming,
  findActiveSentenceRanges,
} from './sentence-timing';

describe('sentence-timing', () => {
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
  });
});
