import { fixEncodingIssues } from './text-cleanup';

export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
}

export interface SentenceSpan {
  text: string;
  start: number;
  end: number;
}

export interface TimedSentence extends SentenceSpan {
  startTime: number;
  endTime: number;
}

export interface HighlightRange {
  paragraphIndex: number;
  start: number;
  end: number;
  sentenceKey: string;
}

export interface HighlightableChunk {
  id: string;
  startPosition: number;
  endPosition: number;
  audioDuration: number;
  textContent?: string;
  wordTimestamps?: WordTimestamp[];
}

export interface ChapterParagraph {
  text: string;
  startPosition?: number;
}

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'fig',
  'ch',
  'no',
  'vol',
  'pp',
  'e.g',
  'i.e',
  'a.m',
  'p.m',
]);

const CLOSING_CHARS = new Set(['"', "'", '”', '’', ')', ']']);

function isAbbreviationBeforeDot(text: string, dotIndex: number): boolean {
  let start = dotIndex;
  while (start > 0 && /[A-Za-z.]/.test(text[start - 1])) {
    start--;
  }
  const token = text.slice(start, dotIndex).toLowerCase();
  if (!token) return false;
  if (ABBREVIATIONS.has(token)) return true;
  // Single capital initial like "J." or "A."
  if (token.length === 1 && /[A-Z]/.test(text[start])) return true;
  return false;
}

export function splitIntoSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  const len = text.length;
  let sentenceStart = 0;

  const pushSpan = (rawStart: number, rawEnd: number) => {
    let start = rawStart;
    let end = rawEnd;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end > start) {
      spans.push({ text: text.slice(start, end), start, end });
    }
  };

  for (let i = 0; i < len; i++) {
    const ch = text[i];

    // Paragraph breaks always delimit sentences (e.g., headings or list items)
    if (ch === '\n' && text[i + 1] === '\n') {
      pushSpan(sentenceStart, i);
      while (i + 1 < len && text[i + 1] === '\n') i++;
      sentenceStart = i + 1;
      continue;
    }

    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…') {
      continue;
    }

    // Wait for the end of repeated terminators (e.g., "?!", "...")
    if (ch === '.' && text[i + 1] === '.') {
      continue;
    }
    if (ch === '.' && isAbbreviationBeforeDot(text, i)) {
      continue;
    }

    let end = i + 1;
    while (end < len && CLOSING_CHARS.has(text[end])) {
      end++;
    }

    if (end === len || /\s/.test(text[end])) {
      pushSpan(sentenceStart, end);
      sentenceStart = end;
      i = end - 1;
    }
  }

  pushSpan(sentenceStart, len);
  return spans;
}

function estimateSentenceWeight(sentence: string, followedByParagraphBreak: boolean): number {
  const cleaned = sentence.trim();
  if (!cleaned) return 1;

  // Approximate spoken length from alphanumeric chars + punctuation pauses
  const spokenChars = (cleaned.match(/[\p{L}\p{N}]/gu) || []).length;
  const baseWeight = Math.max(spokenChars, 1);

  const internalPauses = (cleaned.match(/[,;:—–]/g) || []).length * 2;
  const endPause = /[.!?…]["'”’)\]]*$/.test(cleaned) ? 4 : 0;
  const paragraphPause = followedByParagraphBreak ? 4 : 0;

  return baseWeight + internalPauses + endPause + paragraphPause;
}

export function estimateSentenceTiming(text: string, duration: number): TimedSentence[] {
  const sentences = splitIntoSentences(text);
  if (sentences.length === 0 || duration <= 0) {
    return [];
  }

  const weights = sentences.map((sentence, idx) => {
    const next = sentences[idx + 1];
    const gap = next ? text.slice(sentence.end, next.start) : '';
    const hasParagraphBreak = gap.includes('\n\n');
    return estimateSentenceWeight(sentence.text, hasParagraphBreak);
  });

  const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
  let elapsed = 0;

  return sentences.map((sentence, idx) => {
    const startTime = elapsed;
    const share = (weights[idx] / totalWeight) * duration;
    elapsed = idx === sentences.length - 1 ? duration : elapsed + share;
    return {
      ...sentence,
      startTime,
      endTime: elapsed,
    };
  });
}

function normalizeWordToken(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Align sentences using optional provider-supplied word timestamps.
 * Returns null if timestamps are missing or cannot be reliably aligned,
 * allowing callers to seamlessly fall back to proportional estimation.
 */
export function alignSentencesWithWordTimestamps(
  text: string,
  duration: number,
  wordTimestamps?: WordTimestamp[]
): TimedSentence[] | null {
  if (!wordTimestamps || wordTimestamps.length === 0 || duration <= 0) {
    return null;
  }

  const sentences = splitIntoSentences(text);
  if (sentences.length === 0) {
    return null;
  }

  const normalizedTimestamps = wordTimestamps
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end >= w.start)
    .map((w) => ({
      token: normalizeWordToken(w.word),
      start: Math.max(0, w.start),
      end: Math.max(0, w.end),
    }))
    .filter((w) => w.token.length > 0);

  if (normalizedTimestamps.length === 0) {
    return null;
  }

  let tsCursor = 0;
  let matchedSentences = 0;
  const rawBounds: Array<{ startTime: number; endTime: number } | null> = [];

  for (const sentence of sentences) {
    const words = sentence.text
      .split(/\s+/)
      .map(normalizeWordToken)
      .filter((w) => w.length > 0);

    if (words.length === 0) {
      rawBounds.push(null);
      continue;
    }

    let firstMatchStart: number | null = null;
    let lastMatchEnd: number | null = null;

    for (const word of words) {
      const searchLimit = Math.min(normalizedTimestamps.length, tsCursor + 6);
      let foundIdx = -1;
      for (let k = tsCursor; k < searchLimit; k++) {
        if (normalizedTimestamps[k].token === word) {
          foundIdx = k;
          break;
        }
      }
      if (foundIdx !== -1) {
        const entry = normalizedTimestamps[foundIdx];
        if (firstMatchStart === null) {
          firstMatchStart = entry.start;
        }
        lastMatchEnd = entry.end;
        tsCursor = foundIdx + 1;
      }
    }

    if (firstMatchStart !== null && lastMatchEnd !== null) {
      matchedSentences++;
      rawBounds.push({ startTime: firstMatchStart, endTime: lastMatchEnd });
    } else {
      rawBounds.push(null);
    }
  }

  // Require at least half of sentences to match word timestamps; otherwise fall back
  if (matchedSentences < Math.ceil(sentences.length / 2)) {
    return null;
  }

  // Fill any unmatched sentences and ensure monotonic, contiguous coverage over [0, duration]
  const timed: TimedSentence[] = [];
  for (let i = 0; i < sentences.length; i++) {
    const prevEnd = i === 0 ? 0 : timed[i - 1].endTime;
    const bound = rawBounds[i];

    let startTime = bound ? Math.max(prevEnd, bound.startTime) : prevEnd;
    let endTime: number;

    if (i === sentences.length - 1) {
      endTime = Math.max(duration, bound ? bound.endTime : startTime);
    } else {
      // Look ahead for next matched sentence start to bridge silence gaps cleanly
      let nextStart: number | null = null;
      for (let j = i + 1; j < sentences.length; j++) {
        if (rawBounds[j]) {
          nextStart = rawBounds[j]!.startTime;
          break;
        }
      }
      if (bound) {
        endTime = nextStart !== null ? Math.max(bound.endTime, nextStart) : bound.endTime;
      } else {
        const remaining = sentences.length - i;
        const target = nextStart !== null ? nextStart : duration;
        endTime = startTime + Math.max(0, target - startTime) / remaining;
      }
    }

    if (i === 0) {
      startTime = 0;
    }
    if (endTime < startTime) {
      endTime = startTime;
    }

    timed.push({
      ...sentences[i],
      startTime,
      endTime,
    });
  }

  return timed;
}

interface NormalizedParagraph {
  paragraphIndex: number;
  normalized: string;
  /** Maps normalized char index -> original cleaned paragraph char index */
  toOriginal: number[];
  cleanedLength: number;
  /** Start offset inside the joined chapter normalized text */
  joinedStart: number;
  /** End offset (exclusive) inside the joined chapter normalized text */
  joinedEnd: number;
}

interface ChapterIndex {
  normalizedParagraphs: NormalizedParagraph[];
  joined: string;
  firstParaStart?: number;
  chunkOffsetCache: Map<string, number>;
  sentenceRangeCache: Map<string, HighlightRange[]>;
}

interface CachedChunkTiming {
  textContent: string;
  audioDuration: number;
  wordTimestamps?: WordTimestamp[];
  timed: TimedSentence[];
  cleanedChunk: string;
  chunkNorm: string;
}

function normalizeWithMap(input: string): { normalized: string; toOriginal: number[] } {
  const chars: string[] = [];
  const toOriginal: number[] = [];
  let inWhitespace = true;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      if (!inWhitespace) {
        chars.push(' ');
        toOriginal.push(i);
        inWhitespace = true;
      }
    } else {
      chars.push(ch);
      toOriginal.push(i);
      inWhitespace = false;
    }
  }

  if (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    toOriginal.pop();
  }

  return { normalized: chars.join(''), toOriginal };
}

function normalizePlain(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

// WeakMap cache for chapter normalization keyed by paragraphs array reference
const chapterIndexCache = new WeakMap<ChapterParagraph[], ChapterIndex>();

// Bounded cache for per-chunk sentence timing
const CHUNK_TIMING_CACHE_LIMIT = 64;
const chunkTimingCache = new Map<string, CachedChunkTiming>();

// Counters exported for testing memoization behavior
let chapterBuildCount = 0;
let chunkTimingBuildCount = 0;

export function __getTimingCacheStats() {
  return { chapterBuildCount, chunkTimingBuildCount };
}

export function __resetTimingCaches() {
  chunkTimingCache.clear();
  chapterBuildCount = 0;
  chunkTimingBuildCount = 0;
}

function getOrBuildChapterIndex(paragraphs: ChapterParagraph[]): ChapterIndex {
  const cached = chapterIndexCache.get(paragraphs);
  if (cached) {
    return cached;
  }

  chapterBuildCount++;
  const normalizedParagraphs: NormalizedParagraph[] = [];
  const joinedParts: string[] = [];
  let joinedCursor = 0;

  for (let i = 0; i < paragraphs.length; i++) {
    const cleanedPara = fixEncodingIssues(paragraphs[i].text);
    const { normalized, toOriginal } = normalizeWithMap(cleanedPara);
    const joinedStart = joinedCursor;
    const joinedEnd = joinedStart + normalized.length;

    normalizedParagraphs.push({
      paragraphIndex: i,
      normalized,
      toOriginal,
      cleanedLength: cleanedPara.length,
      joinedStart,
      joinedEnd,
    });

    joinedParts.push(normalized);
    joinedCursor = joinedEnd + 1;
  }

  const index: ChapterIndex = {
    normalizedParagraphs,
    joined: joinedParts.join(' '),
    firstParaStart: paragraphs[0]?.startPosition,
    chunkOffsetCache: new Map(),
    sentenceRangeCache: new Map(),
  };

  chapterIndexCache.set(paragraphs, index);
  return index;
}

function getOrBuildChunkTiming(chunk: HighlightableChunk): CachedChunkTiming | null {
  if (!chunk.textContent || chunk.audioDuration <= 0) {
    return null;
  }

  const cacheKey = `${chunk.id}|${chunk.audioDuration}|${chunk.textContent.length}|${chunk.wordTimestamps?.length ?? 0}`;
  const cached = chunkTimingCache.get(cacheKey);
  if (
    cached &&
    cached.textContent === chunk.textContent &&
    cached.audioDuration === chunk.audioDuration &&
    cached.wordTimestamps === chunk.wordTimestamps
  ) {
    return cached;
  }

  chunkTimingBuildCount++;
  const timed =
    alignSentencesWithWordTimestamps(chunk.textContent, chunk.audioDuration, chunk.wordTimestamps) ??
    estimateSentenceTiming(chunk.textContent, chunk.audioDuration);

  const cleanedChunk = fixEncodingIssues(chunk.textContent);
  const chunkNorm = normalizePlain(cleanedChunk);

  const entry: CachedChunkTiming = {
    textContent: chunk.textContent,
    audioDuration: chunk.audioDuration,
    wordTimestamps: chunk.wordTimestamps,
    timed,
    cleanedChunk,
    chunkNorm,
  };

  if (chunkTimingCache.size >= CHUNK_TIMING_CACHE_LIMIT) {
    const oldestKey = chunkTimingCache.keys().next().value;
    if (oldestKey !== undefined) {
      chunkTimingCache.delete(oldestKey);
    }
  }
  chunkTimingCache.set(cacheKey, entry);
  return entry;
}

/**
 * Binary search for the active sentence index in O(log S).
 */
function findActiveSentenceIndex(timed: TimedSentence[], clampedTime: number): number {
  let lo = 0;
  let hi = timed.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (clampedTime < timed[mid].endTime) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

function locateChunkInChapter(
  chapterIndex: ChapterIndex,
  chunk: HighlightableChunk,
  chunkNorm: string
): number {
  const offsetKey = `${chunk.id}|${chunk.startPosition}|${chunkNorm.length}`;
  const cachedOffset = chapterIndex.chunkOffsetCache.get(offsetKey);
  if (cachedOffset !== undefined) {
    return cachedOffset;
  }

  const { joined, firstParaStart } = chapterIndex;
  let chunkStartInJoined = -1;

  if (chunkNorm.length > 0) {
    const anchor = chunkNorm.slice(0, Math.min(80, chunkNorm.length));
    const relativeHint =
      typeof firstParaStart === 'number' ? Math.max(0, chunk.startPosition - firstParaStart) : -1;

    if (relativeHint >= 0) {
      const searchFrom = Math.max(0, relativeHint - 200);
      const nearMatch = joined.indexOf(anchor, searchFrom);
      if (nearMatch >= 0 && Math.abs(nearMatch - relativeHint) < 2000) {
        chunkStartInJoined = nearMatch;
      }
    }

    if (chunkStartInJoined === -1) {
      chunkStartInJoined = joined.indexOf(anchor);
    }
  }

  chapterIndex.chunkOffsetCache.set(offsetKey, chunkStartInJoined);
  return chunkStartInJoined;
}

export function findActiveSentenceRanges(
  paragraphs: ChapterParagraph[],
  chunk: HighlightableChunk | null | undefined,
  currentTime: number
): HighlightRange[] {
  if (!chunk?.textContent || chunk.audioDuration <= 0 || paragraphs.length === 0) {
    return [];
  }

  const chunkTiming = getOrBuildChunkTiming(chunk);
  if (!chunkTiming || chunkTiming.timed.length === 0) {
    return [];
  }

  const { timed, cleanedChunk, chunkNorm } = chunkTiming;
  const clampedTime = Math.max(0, Math.min(currentTime, chunk.audioDuration));
  const activeIndex = findActiveSentenceIndex(timed, clampedTime);

  const chapterIndex = getOrBuildChapterIndex(paragraphs);
  const sentenceKey = `${chunk.id}:${activeIndex}`;
  const rangeCacheKey = `${sentenceKey}|${chunk.audioDuration}|${chunk.textContent.length}|${chunk.wordTimestamps?.length ?? 0}`;

  const cachedRanges = chapterIndex.sentenceRangeCache.get(rangeCacheKey);
  if (cachedRanges) {
    return cachedRanges;
  }

  const active = timed[activeIndex];
  const activeNorm = normalizePlain(fixEncodingIssues(active.text));
  if (!activeNorm) {
    return [];
  }

  const activeBefore = normalizePlain(cleanedChunk.slice(0, active.start));
  const chunkStartInJoined = locateChunkInChapter(chapterIndex, chunk, chunkNorm);
  const { joined, normalizedParagraphs } = chapterIndex;

  // Locate the active sentence inside the chunk's region, or fall back to chapter search
  const expectedSentenceOffset =
    chunkStartInJoined >= 0 ? chunkStartInJoined + activeBefore.length : 0;

  let sentenceStartInJoined = -1;
  if (chunkStartInJoined >= 0) {
    const searchStart = Math.max(chunkStartInJoined, expectedSentenceOffset - 80);
    const found = joined.indexOf(activeNorm, searchStart);
    if (found >= 0 && found <= chunkStartInJoined + chunkNorm.length + 120) {
      sentenceStartInJoined = found;
    }
  }
  if (sentenceStartInJoined === -1) {
    sentenceStartInJoined = joined.indexOf(activeNorm, Math.max(0, expectedSentenceOffset - 200));
  }
  if (sentenceStartInJoined === -1) {
    sentenceStartInJoined = joined.indexOf(activeNorm);
  }
  if (sentenceStartInJoined === -1) {
    chapterIndex.sentenceRangeCache.set(rangeCacheKey, []);
    return [];
  }

  const sentenceEndInJoined = sentenceStartInJoined + activeNorm.length;
  const ranges: HighlightRange[] = [];

  for (const para of normalizedParagraphs) {
    if (para.joinedEnd <= sentenceStartInJoined) {
      continue;
    }
    if (para.joinedStart >= sentenceEndInJoined) {
      break;
    }

    const normStart = Math.max(0, sentenceStartInJoined - para.joinedStart);
    const normEnd = Math.min(para.normalized.length, sentenceEndInJoined - para.joinedStart);
    if (normEnd <= normStart) continue;

    const origStart = para.toOriginal[normStart] ?? 0;
    const origLastChar = para.toOriginal[normEnd - 1];
    const origEnd = origLastChar !== undefined ? origLastChar + 1 : para.cleanedLength;

    ranges.push({
      paragraphIndex: para.paragraphIndex,
      start: origStart,
      end: origEnd,
      sentenceKey,
    });
  }

  chapterIndex.sentenceRangeCache.set(rangeCacheKey, ranges);
  return ranges;
}
