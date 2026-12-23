import { describe, it, expect } from 'vitest';
import { TextChunker, createCacheHash } from './chunker';

describe('TextChunker', () => {
  describe('chunk', () => {
    it('should split text into chunks at paragraph boundaries', () => {
      const chunker = new TextChunker({ targetSize: 100 });
      const text = 'Paragraph 1.\n\nParagraph 2.\n\nParagraph 3.';

      const chunks = chunker.chunk(text);

      expect(chunks.length).toBeGreaterThan(0);
      chunks.forEach((chunk) => {
        expect(chunk).toHaveProperty('index');
        expect(chunk).toHaveProperty('text');
        expect(chunk).toHaveProperty('hash');
        expect(chunk).toHaveProperty('wordCount');
      });
    });

    it('should respect target size across paragraphs', () => {
      const chunker = new TextChunker({ targetSize: 50 });
      const text = [
        'First paragraph with enough text to fill a chunk.',
        'Second paragraph with enough text to fill another chunk.',
        'Third paragraph with enough text to fill a third chunk.',
      ].join('\n\n');

      const chunks = chunker.chunk(text);

      expect(chunks.length).toBeGreaterThan(1);
    });

    it('should handle very long paragraphs by splitting into sentences', () => {
      const chunker = new TextChunker({ targetSize: 100, maxSize: 200 });
      const longParagraph = 'Sentence one. '.repeat(50);

      const chunks = chunker.chunk(longParagraph);

      expect(chunks.length).toBeGreaterThan(1);
      chunks.forEach((chunk) => {
        // Sentences are joined with '\n\n', so length stays close to maxSize and well below the full paragraph
        expect(chunk.text.length).toBeLessThan(longParagraph.length);
        expect(chunk.text.length).toBeLessThanOrEqual(250);
      });
    });

    it('should create unique hashes for different chunks', () => {
      const chunker = new TextChunker({ targetSize: 50 });
      const text = 'Paragraph 1.\n\nParagraph 2.\n\nParagraph 3.';

      const chunks = chunker.chunk(text);

      const hashes = chunks.map((c) => c.hash);
      const uniqueHashes = new Set(hashes);

      expect(uniqueHashes.size).toBe(hashes.length);
    });

    it('should calculate positions correctly', () => {
      const chunker = new TextChunker({ targetSize: 50 });
      const text = 'First.\n\nSecond.\n\nThird.';

      const chunks = chunker.chunk(text, 1000);

      expect(chunks[0].startPosition).toBe(1000);
      expect(chunks[0].endPosition).toBeGreaterThan(chunks[0].startPosition);

      if (chunks.length > 1) {
        expect(chunks[1].startPosition).toBeGreaterThanOrEqual(chunks[0].endPosition);
      }
    });

    it('should count words correctly', () => {
      const chunker = new TextChunker();
      const text = 'Hello world this is a test';

      const chunks = chunker.chunk(text);

      expect(chunks[0].wordCount).toBe(6);
    });

    it('should handle empty text', () => {
      const chunker = new TextChunker();
      const chunks = chunker.chunk('');

      expect(chunks).toHaveLength(0);
    });

    it('should advance startPosition when a short paragraph precedes a long paragraph', () => {
      const chunker = new TextChunker({ targetSize: 100, maxSize: 150 });
      const shortPara = 'Short intro paragraph.';
      const longPara = 'Sentence one here. '.repeat(15).trim();
      const text = `${shortPara}\n\n${longPara}`;

      const chunks = chunker.chunk(text, 500);

      expect(chunks.length).toBeGreaterThan(2);
      expect(chunks[0].startPosition).toBe(500);
      expect(chunks[0].endPosition).toBe(500 + shortPara.length);
      expect(chunks[1].startPosition).toBeGreaterThanOrEqual(chunks[0].endPosition);
      expect(chunks[1].startPosition).toBe(500 + shortPara.length + 2);
    });

    it('should handle single paragraph', () => {
      const chunker = new TextChunker();
      const text = 'Just one paragraph here.';

      const chunks = chunker.chunk(text);

      expect(chunks).toHaveLength(1);
      expect(chunks[0].text).toBe(text);
    });

    it('should create chunks near target size', () => {
      const chunker = new TextChunker({ targetSize: 1000 });
      const paragraphs = Array(10)
        .fill('This is a test paragraph. '.repeat(20))
        .join('\n\n');

      const chunks = chunker.chunk(paragraphs);

      chunks.forEach((chunk) => {
        expect(chunk.text.length).toBeGreaterThan(500);
        expect(chunk.text.length).toBeLessThan(4000);
      });
    });

    it('should preserve paragraph structure within chunks', () => {
      const chunker = new TextChunker({ targetSize: 200 });
      const text = 'Para 1.\n\nPara 2.\n\nPara 3.';

      const chunks = chunker.chunk(text);

      chunks.forEach((chunk) => {
        expect(chunk.text).not.toContain('\n\n\n');
      });
    });
  });

  describe('createCacheHash', () => {
    it('should create consistent hashes for same input', () => {
      const hash1 = createCacheHash('Hello world', 'mock', 'mock-neutral', { speed: 1.0 });
      const hash2 = createCacheHash('Hello world', 'mock', 'mock-neutral', { speed: 1.0 });

      expect(hash1).toBe(hash2);
    });

    it('should be independent of settings key order', () => {
      const hash1 = createCacheHash('Hello world', 'openai', 'alloy', {
        speed: 1.2,
        model: 'tts-1',
      });
      const hash2 = createCacheHash('Hello world', 'openai', 'alloy', {
        model: 'tts-1',
        speed: 1.2,
      });

      expect(hash1).toBe(hash2);
    });

    it('should create different hashes for different providers', () => {
      const hash1 = createCacheHash('Hello', 'mock', 'voice-1', { speed: 1.0 });
      const hash2 = createCacheHash('Hello', 'http', 'voice-1', { speed: 1.0 });

      expect(hash1).not.toBe(hash2);
    });

    it('should create different hashes for different text', () => {
      const hash1 = createCacheHash('Hello world', 'mock', 'mock-neutral');
      const hash2 = createCacheHash('Goodbye world', 'mock', 'mock-neutral');

      expect(hash1).not.toBe(hash2);
    });

    it('should create different hashes for different voices', () => {
      const hash1 = createCacheHash('Hello', 'mock', 'mock-neutral');
      const hash2 = createCacheHash('Hello', 'mock', 'mock-warm');

      expect(hash1).not.toBe(hash2);
    });

    it('should create different hashes for different settings', () => {
      const hash1 = createCacheHash('Hello', 'mock', 'mock-neutral', { speed: 1.0 });
      const hash2 = createCacheHash('Hello', 'mock', 'mock-neutral', { speed: 1.5 });

      expect(hash1).not.toBe(hash2);
    });

    it('should treat omitted and empty settings identically', () => {
      const hash1 = createCacheHash('Hello', 'mock', 'mock-neutral');
      const hash2 = createCacheHash('Hello', 'mock', 'mock-neutral', {});

      expect(hash1).toBe(hash2);
    });
  });

  describe('realistic scenarios', () => {
    it('should chunk a typical book chapter', () => {
      const chunker = new TextChunker();

      const chapter = Array(50)
        .fill(
          'This is a typical paragraph in a book. It contains several sentences that form a cohesive thought. The paragraph discusses important topics and advances the narrative. '
        )
        .join('\n\n');

      const chunks = chunker.chunk(chapter);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.length).toBeLessThan(15);

      for (let i = 1; i < chunks.length; i++) {
        expect(chunks[i].startPosition).toBeGreaterThanOrEqual(
          chunks[i - 1].endPosition
        );
      }
    });

    it('should handle dialogue with many short paragraphs', () => {
      const chunker = new TextChunker({ targetSize: 500 });

      const dialogue = Array(30)
        .fill('"Hello," she said.\n\n"Goodbye," he replied.')
        .join('\n\n');

      const chunks = chunker.chunk(dialogue);

      expect(chunks.length).toBeGreaterThan(0);
      chunks.forEach((chunk) => {
        expect(chunk.wordCount).toBeGreaterThan(0);
      });
    });

    it('should handle very long single sentence', () => {
      const chunker = new TextChunker({ targetSize: 1000, maxSize: 2000 });

      const longSentence = 'This is ' + 'a very long sentence that goes on and on '.repeat(100) + '.';

      const chunks = chunker.chunk(longSentence);

      expect(chunks.length).toBeGreaterThan(0);
    });
  });
});
