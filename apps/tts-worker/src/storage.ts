import fs from 'fs/promises';
import path from 'path';

export interface StoredAudio {
  path: string;
  size: number;
}

/**
 * Storage abstraction for generated audio files.
 * Implemented with local filesystem for Docker/self-hosted deployments;
 * swappable to S3/R2 on AWS without touching processor logic.
 */
export interface AudioStorage {
  save(key: string, data: Buffer): Promise<StoredAudio>;
  exists(key: string): Promise<boolean>;
  read(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  getPath(key: string): string;
}

export class LocalAudioStorage implements AudioStorage {
  constructor(private readonly baseDir: string) {}

  getPath(key: string): string {
    const safeKey = path.basename(key);
    return path.join(this.baseDir, safeKey);
  }

  async save(key: string, data: Buffer): Promise<StoredAudio> {
    await fs.mkdir(this.baseDir, { recursive: true });
    const filePath = this.getPath(key);
    await fs.writeFile(filePath, data);
    return {
      path: filePath,
      size: data.length,
    };
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.access(this.getPath(key));
      return true;
    } catch {
      return false;
    }
  }

  async read(key: string): Promise<Buffer> {
    return fs.readFile(this.getPath(key));
  }

  async delete(key: string): Promise<void> {
    try {
      await fs.unlink(this.getPath(key));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }
}
