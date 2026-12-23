import crypto from 'crypto';
import type { TTSSettings } from '@chapter/types';

export interface TextChunk {
  index: number;
  text: string;
  startPosition: number;
  endPosition: number;
  hash: string;
  wordCount: number;
}

export interface ChunkOptions {
  targetSize?: number; // Target characters per chunk (default: 800)
  maxSize?: number; // Maximum characters per chunk (default: 1200)
  minSize?: number; // Minimum characters per chunk (default: 400)
}

export class TextChunker {
  private targetSize: number;
  private maxSize: number;
  private minSize: number;

  constructor(options: ChunkOptions = {}) {
    this.targetSize = options.targetSize || 800; // Smaller chunks for faster generation
    this.maxSize = options.maxSize || 1200;
    this.minSize = options.minSize || 400;
  }

  chunk(text: string, globalStartPosition: number = 0): TextChunk[] {
    const paragraphs = this.splitParagraphs(text);

    const chunks: TextChunk[] = [];
    let currentChunk: string[] = [];
    let currentLength = 0;
    let searchCursor = 0;

    const flushChunk = (pieces: string[]) => {
      if (pieces.length === 0) return;

      const firstStart = text.indexOf(pieces[0], searchCursor);
      const localStart = firstStart >= 0 ? firstStart : searchCursor;

      let localCursor = localStart;
      for (const piece of pieces) {
        const idx = text.indexOf(piece, localCursor);
        localCursor = idx >= 0 ? idx + piece.length : localCursor + piece.length;
      }

      searchCursor = localCursor;

      const joined = pieces.join('\n\n');
      chunks.push({
        index: chunks.length,
        text: joined,
        startPosition: globalStartPosition + localStart,
        endPosition: globalStartPosition + localCursor,
        hash: this.createHash(joined),
        wordCount: this.countWords(joined),
      });
    };

    for (let i = 0; i < paragraphs.length; i++) {
      const paragraph = paragraphs[i];
      const paragraphLength = paragraph.length;

      if (paragraphLength > this.maxSize) {
        if (currentChunk.length > 0) {
          flushChunk(currentChunk);
          currentChunk = [];
          currentLength = 0;
        }

        const sentences = this.splitSentences(paragraph);
        let sentenceChunk: string[] = [];
        let sentenceLength = 0;

        for (const sentence of sentences) {
          const segments =
            sentence.length > this.maxSize ? this.splitLongSentence(sentence) : [sentence];

          for (const segment of segments) {
            if (sentenceLength + segment.length > this.maxSize && sentenceChunk.length > 0) {
              flushChunk(sentenceChunk);
              sentenceChunk = [];
              sentenceLength = 0;
            }

            sentenceChunk.push(segment);
            sentenceLength += segment.length;
          }
        }

        if (sentenceChunk.length > 0) {
          flushChunk(sentenceChunk);
        }

        continue;
      }

      if (currentLength + paragraphLength > this.targetSize && currentChunk.length > 0) {
        flushChunk(currentChunk);
        currentChunk = [];
        currentLength = 0;
      }

      currentChunk.push(paragraph);
      currentLength += paragraphLength;
    }

    if (currentChunk.length > 0) {
      flushChunk(currentChunk);
    }

    return chunks;
  }

  private splitParagraphs(text: string): string[] {
    return text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
  }

  private splitSentences(text: string): string[] {
    const sentences = text.match(/[^.!?]+[.!?]+/g) || [text];
    return sentences.map((s) => s.trim()).filter((s) => s.length > 0);
  }

  private splitLongSentence(sentence: string): string[] {
    const clauses = sentence
      .split(/(?<=[,;:])\s+/)
      .map((c) => c.trim())
      .filter((c) => c.length > 0);

    const results: string[] = [];
    for (const clause of clauses) {
      if (clause.length <= this.maxSize) {
        results.push(clause);
        continue;
      }
      const words = clause.split(/\s+/);
      let buf = '';
      for (const word of words) {
        const candidate = buf ? `${buf} ${word}` : word;
        if (candidate.length > this.maxSize && buf) {
          results.push(buf);
          buf = word;
        } else {
          buf = candidate;
        }
      }
      if (buf) {
        results.push(buf);
      }
    }
    return results.length > 0 ? results : [sentence];
  }

  private countWords(text: string): number {
    return text.split(/\s+/).filter((w) => w.length > 0).length;
  }

  private createHash(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex').substring(0, 16);
  }
}

export function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeJson(v);
    }
  }
  return sorted;
}

export function createCacheHash(
  text: string,
  providerId: string,
  voiceId: string,
  settings: TTSSettings = {}
): string {
  const combined = JSON.stringify(
    canonicalizeJson({
      providerId,
      voiceId,
      text,
      settings: settings ?? {},
    })
  );

  return crypto.createHash('sha256').update(combined).digest('hex');
}

export const chunker = new TextChunker();

export function createChunkerForMaxChars(maxChars?: number): TextChunker {
  if (typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0 && maxChars < 1200) {
    const maxSize = Math.max(100, Math.floor(maxChars));
    const targetSize = Math.max(80, Math.floor(maxSize * 0.75));
    const minSize = Math.max(40, Math.floor(maxSize * 0.35));
    return new TextChunker({ targetSize, maxSize, minSize });
  }
  return chunker;
}
