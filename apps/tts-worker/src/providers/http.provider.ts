import http from 'node:http';
import https from 'node:https';
import { SynthesizeRequest, SynthesizeResult, TTSProvider, WordTimestamp } from './types';

interface HttpSynthesizeJsonResponse {
  audio?: string;
  audio_base64?: string;
  audioBase64?: string;
  audioData?: string;
  format?: string;
  sampleRate?: number;
  sample_rate?: number;
  duration?: number;
  wordTimestamps?: WordTimestamp[];
  word_timestamps?: WordTimestamp[];
}

export interface HttpTTSProviderOptions {
  baseUrl: string;
  displayName?: string;
  defaultVoiceId?: string;
  apiKey?: string;
  timeoutMs?: number;
  maxChunkChars?: number;
}

interface RawHttpResponse {
  statusCode: number;
  statusMessage: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function postJsonWithTimeout(
  urlString: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlString);
    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const payload = Buffer.from(body, 'utf-8');

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(payload.length),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            statusMessage: res.statusMessage ?? '',
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', (err) => {
          reject(err);
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.write(payload);
    req.end();
  });
}

/**
 * Generic HTTP TTS provider adapter.
 * Uses node:http/https for POST /synthesize so long-running CPU synthesis is not
 * capped by undici's default 300s headersTimeout.
 */
export class HttpTTSProvider implements TTSProvider {
  readonly id = 'http';
  readonly displayName: string;
  readonly defaultVoiceId: string;
  readonly maxChunkChars: number;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(options: HttpTTSProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.displayName = options.displayName || 'HTTP TTS';
    this.defaultVoiceId = options.defaultVoiceId || 'default';
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 600000;
    this.maxChunkChars = options.maxChunkChars ?? 300;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async synthesize(request: SynthesizeRequest): Promise<SynthesizeResult> {
    const settings = request.settings || {};
    const body = JSON.stringify({
      text: request.text,
      voice: request.voiceId || this.defaultVoiceId,
      voiceId: request.voiceId || this.defaultVoiceId,
      settings,
      ...settings,
    });

    let response: RawHttpResponse;
    try {
      response = await postJsonWithTimeout(
        `${this.baseUrl}/synthesize`,
        body,
        this.buildHeaders({ 'Content-Type': 'application/json' }),
        this.timeoutMs
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`HTTP TTS provider (${this.displayName}) request failed: ${msg}`);
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const errorText = response.body.toString('utf-8').trim();
      throw new Error(
        `HTTP TTS provider returned ${response.statusCode}: ${errorText || response.statusMessage}`
      );
    }

    const contentType = String(response.headers['content-type'] || '');
    if (contentType.includes('application/json')) {
      const payload = JSON.parse(response.body.toString('utf-8')) as HttpSynthesizeJsonResponse;
      const b64 = payload.audio_base64 || payload.audioBase64 || payload.audio || payload.audioData;
      if (!b64) {
        throw new Error('HTTP TTS provider JSON response missing audio data');
      }
      const audioData = Buffer.from(b64, 'base64');
      const format = payload.format || 'wav';
      const sampleRate = payload.sampleRate || payload.sample_rate || 24000;
      const duration =
        typeof payload.duration === 'number' && payload.duration > 0
          ? payload.duration
          : estimateAudioDuration(audioData, format, sampleRate);
      return {
        audioData,
        format,
        sampleRate,
        duration,
        wordTimestamps: payload.wordTimestamps || payload.word_timestamps,
      };
    }

    const audioData = response.body;
    const format = formatFromContentType(contentType);
    const sampleRateHeader = Number(response.headers['x-sample-rate'] || '24000');
    const sampleRate = Number.isFinite(sampleRateHeader) && sampleRateHeader > 0 ? sampleRateHeader : 24000;
    const headerDuration = Number(response.headers['x-audio-duration'] || '0');
    const duration =
      Number.isFinite(headerDuration) && headerDuration > 0
        ? headerDuration
        : estimateAudioDuration(audioData, format, sampleRate);

    return {
      audioData,
      format,
      sampleRate,
      duration,
    };
  }
}

function formatFromContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('ogg') || lower.includes('opus')) return 'ogg';
  if (lower.includes('flac')) return 'flac';
  if (lower.includes('aac')) return 'aac';
  return 'wav';
}

export function estimateAudioDuration(
  audioData: Buffer,
  format: string,
  sampleRate: number = 24000
): number {
  if (format === 'wav' && audioData.length > 44) {
    const byteRate = audioData.readUInt32LE(28);
    if (byteRate > 0) {
      return Number(((audioData.length - 44) / byteRate).toFixed(3));
    }
    return Number(((audioData.length - 44) / (sampleRate * 2)).toFixed(3));
  }
  // Rough fallback for compressed formats (~16 KB/s for 128 kbps)
  return Number(Math.max(0.5, audioData.length / 16000).toFixed(3));
}
