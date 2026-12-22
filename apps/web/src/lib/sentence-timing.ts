import { fixEncodingIssues } from './text-cleanup';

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

interface NormalizedParagraph {
  paragraphIndex: number;
  normalized: string;
  /** Maps normalized char index -> original cleaned paragraph char index */
  toOriginal: number[];
  /** Start offset inside the joined chapter normalized text */
  joinedStart: number;
  /** End offset (exclusive) inside the joined chapter normalized text */
  joinedEnd: number;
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

export function findActiveSentenceRanges(
  paragraphs: Array<{ text: string; startPosition?: number }>,
  chunk: HighlightableChunk | null | undefined,
  currentTime: number
): HighlightRange[] {
  if (!chunk?.textContent || chunk.audioDuration <= 0 || paragraphs.length === 0) {
    return [];
  }

  const timed = estimateSentenceTiming(chunk.textContent, chunk.audioDuration);
  if (timed.length === 0) {
    return [];
  }

  const clampedTime = Math.max(0, Math.min(currentTime, chunk.audioDuration));
  let activeIndex = timed.findIndex((s) => clampedTime < s.endTime);
  if (activeIndex === -1) {
    activeIndex = timed.length - 1;
  }

  const active = timed[activeIndex];
  const cleanedChunk = fixEncodingIssues(chunk.textContent);
  const activeBefore = normalizePlain(cleanedChunk.slice(0, active.start));
  const activeNorm = normalizePlain(fixEncodingIssues(active.text));
  if (!activeNorm) {
    return [];
  }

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
      joinedStart,
      joinedEnd,
    });

    joinedParts.push(normalized);
    joinedCursor = joinedEnd + 1;
  }

  const joined = joinedParts.join(' ');
  const chunkNorm = normalizePlain(cleanedChunk);

  // Locate the chunk in the joined chapter text (preferring the expected position)
  let chunkStartInJoined = -1;
  if (chunkNorm.length > 0) {
    const anchor = chunkNorm.slice(0, Math.min(80, chunkNorm.length));
    const firstParaStart = paragraphs[0].startPosition;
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
    return [];
  }

  const sentenceEndInJoined = sentenceStartInJoined + activeNorm.length;
  const ranges: HighlightRange[] = [];
  const sentenceKey = `${chunk.id}:${activeIndex}`;

  for (const para of normalizedParagraphs) {
    if (para.joinedEnd <= sentenceStartInJoined || para.joinedStart >= sentenceEndInJoined) {
      continue;
    }

    const normStart = Math.max(0, sentenceStartInJoined - para.joinedStart);
    const normEnd = Math.min(para.normalized.length, sentenceEndInJoined - para.joinedStart);
    if (normEnd <= normStart) continue;

    const origStart = para.toOriginal[normStart] ?? 0;
    const origLastChar = para.toOriginal[normEnd - 1];
    const origEnd =
      origLastChar !== undefined ? origLastChar + 1 : fixEncodingIssues(paragraphs[para.paragraphIndex].text).length;

    ranges.push({
      paragraphIndex: para.paragraphIndex,
      start: origStart,
      end: origEnd,
      sentenceKey,
    });
  }

  return ranges;
}
