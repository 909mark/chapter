import http from 'node:http';
import https from 'node:https';
import type {
  TTSConfigField,
  TTSProviderCapabilities,
  TTSVoice,
  WordTimestamp,
} from '@chapter/types';
import {
  estimateWavDuration,
  type TTSProvider,
  type TTSSynthesizeRequest,
  type TTSSynthesizeResult,
} from './types';

export interface HttpTTSProviderOptions {
  id: string;
  displayName: string;
  baseUrl: string;
  apiKey?: string;
  defaultVoiceId?: string;
  outputFormat?: string;
  maxChunkChars?: number;
  supportsWordTimestamps?: boolean;
  configSchema?: TTSConfigField[];
  timeoutMs?: number;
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

const DEFAULT_HTTP_CONFIG_SCHEMA: TTSConfigField[] = [
  {
    key: 'speed',
    label: 'Speed',
    type: 'number',
    description: 'Speaking speed multiplier',
    default: 1.0,
    min: 0.5,
    max: 2.0,
    step: 0.1,
  },
];

export function parseConfigSchemaEnv(raw?: string): TTSConfigField[] {
  if (!raw || !raw.trim()) {
    return DEFAULT_HTTP_CONFIG_SCHEMA;
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed as TTSConfigField[];
    }
  } catch {
    console.warn('⚠️  Invalid TTS_PROVIDER_CONFIG_SCHEMA JSON, using default config schema');
  }
  return DEFAULT_HTTP_CONFIG_SCHEMA;
}

export class HttpTTSProvider implements TTSProvider {
  readonly id: string;
  readonly displayName: string;
  readonly defaultVoiceId: string;
  readonly capabilities: TTSProviderCapabilities;

  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly outputFormat: string;
  private readonly timeoutMs: number;

  constructor(options: HttpTTSProviderOptions) {
    this.id = options.id || 'http';
    this.displayName = options.displayName || 'External TTS';
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.outputFormat = options.outputFormat || 'wav';
    this.defaultVoiceId = options.defaultVoiceId || 'default';
    this.timeoutMs = options.timeoutMs ?? 600000;
    this.capabilities = {
      supportsWordTimestamps: Boolean(options.supportsWordTimestamps),
      supportsStreaming: false,
      outputFormats: [this.outputFormat],
      maxChunkChars: options.maxChunkChars || 300,
      configSchema: options.configSchema ?? DEFAULT_HTTP_CONFIG_SCHEMA,
    };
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
        signal: AbortSignal.timeout(4000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async listVoices(): Promise<TTSVoice[]> {
    try {
      const response = await fetch(`${this.baseUrl}/voices`, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        return [{ id: this.defaultVoiceId, name: this.defaultVoiceId }];
      }

      const payload: any = await response.json();
      const rawList = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.voices)
          ? payload.voices
          : [];

      const voices: TTSVoice[] = rawList
        .map((item: any) => {
          if (typeof item === 'string') {
            return { id: item, name: item };
          }
          if (!item || typeof item !== 'object') return null;
          const id = String(item.id || item.voiceId || item.name || '');
          if (!id) return null;
          return {
            id,
            name: String(item.name || id),
            language: item.language ? String(item.language) : undefined,
            gender:
              item.gender === 'female' || item.gender === 'male' || item.gender === 'neutral'
                ? item.gender
                : undefined,
            description: item.description ? String(item.description) : undefined,
            metadata:
              item.metadata && typeof item.metadata === 'object' ? item.metadata : undefined,
          };
        })
        .filter((v: TTSVoice | null): v is TTSVoice => v !== null);

      return voices.length > 0 ? voices : [{ id: this.defaultVoiceId, name: this.defaultVoiceId }];
    } catch {
      return [{ id: this.defaultVoiceId, name: this.defaultVoiceId }];
    }
  }

  async synthesize(request: TTSSynthesizeRequest): Promise<TTSSynthesizeResult> {
    const body = JSON.stringify({
      text: request.text,
      voice: request.voiceId || this.defaultVoiceId,
      voiceId: request.voiceId || this.defaultVoiceId,
      settings: request.settings ?? {},
      ...(request.settings ?? {}),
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
      throw new Error(`HTTP TTS provider (${this.id}) request failed: ${msg}`);
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const errorText = response.body.toString('utf-8').trim();
      throw new Error(
        `HTTP TTS provider (${this.id}) error ${response.statusCode}: ${errorText || response.statusMessage}`
      );
    }

    const contentType = String(response.headers['content-type'] || '').toLowerCase();

    if (contentType.includes('application/json')) {
      const json: any = JSON.parse(response.body.toString('utf-8'));
      const base64 = json.audioBase64 || json.audio_base64 || json.audio || json.audioData;
      if (typeof base64 !== 'string') {
        throw new Error(`HTTP TTS provider (${this.id}) returned JSON without audio data`);
      }
      const audioData = Buffer.from(base64, 'base64');
      const format = String(json.format || this.outputFormat);
      const sampleRate = Number(json.sampleRate || json.sample_rate || 24000);
      const duration =
        typeof json.duration === 'number' && json.duration > 0
          ? json.duration
          : format === 'wav'
            ? estimateWavDuration(audioData, sampleRate)
            : Math.max(0.5, audioData.length / 16000);
      const wordTimestamps = Array.isArray(json.wordTimestamps)
        ? (json.wordTimestamps as WordTimestamp[])
        : Array.isArray(json.word_timestamps)
          ? (json.word_timestamps as WordTimestamp[])
          : undefined;

      return { audioData, format, sampleRate, duration, wordTimestamps };
    }

    const audioData = response.body;

    let format = this.outputFormat;
    if (contentType.includes('mpeg') || contentType.includes('mp3')) {
      format = 'mp3';
    } else if (contentType.includes('wav')) {
      format = 'wav';
    } else if (contentType.includes('ogg') || contentType.includes('opus')) {
      format = 'ogg';
    } else if (contentType.includes('flac')) {
      format = 'flac';
    }

    const headerDuration = parseFloat(String(response.headers['x-audio-duration'] || ''));
    const sampleRate = parseInt(String(response.headers['x-sample-rate'] || '24000'), 10) || 24000;
    const duration =
      Number.isFinite(headerDuration) && headerDuration > 0
        ? headerDuration
        : format === 'wav'
          ? estimateWavDuration(audioData, sampleRate)
          : Math.max(0.5, audioData.length / 16000);

    let wordTimestamps: WordTimestamp[] | undefined;
    const timestampsHeader = response.headers['x-word-timestamps'];
    if (typeof timestampsHeader === 'string' && timestampsHeader) {
      try {
        const parsed = JSON.parse(timestampsHeader);
        if (Array.isArray(parsed)) {
          wordTimestamps = parsed;
        }
      } catch {
        // ignore malformed header
      }
    }

    return {
      audioData,
      format,
      sampleRate,
      duration,
      wordTimestamps,
    };
  }
}
