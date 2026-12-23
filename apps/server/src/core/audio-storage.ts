import fs from 'fs/promises';
import path from 'path';
import { config } from './config';

/**
 * Storage abstraction for generated audio files.
 * Default implementation uses the local filesystem; designed for a drop-in swap to S3/R2.
 */
export interface AudioStorage {
  save(key: string, data: Buffer): Promise<string>;
  read(locationOrKey: string): Promise<Buffer>;
  delete(locationOrKey: string): Promise<void>;
  exists(locationOrKey: string): Promise<boolean>;
  getSize(locationOrKey: string): Promise<number>;
}

export class LocalAudioStorage implements AudioStorage {
  private readonly baseDir: string;

  constructor(baseDir: string = config.storage.audioPath) {
    this.baseDir = baseDir;
  }

  private resolvePath(locationOrKey: string): string {
    if (path.isAbsolute(locationOrKey)) {
      return locationOrKey;
    }
    return path.join(this.baseDir, locationOrKey);
  }

  async save(key: string, data: Buffer): Promise<string> {
    const filePath = this.resolvePath(key);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, data);
    return filePath;
  }

  async read(locationOrKey: string): Promise<Buffer> {
    const filePath = this.resolvePath(locationOrKey);
    return await fs.readFile(filePath);
  }

  async delete(locationOrKey: string): Promise<void> {
    const filePath = this.resolvePath(locationOrKey);
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }

  async exists(locationOrKey: string): Promise<boolean> {
    const filePath = this.resolvePath(locationOrKey);
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async getSize(locationOrKey: string): Promise<number> {
    const filePath = this.resolvePath(locationOrKey);
    const stats = await fs.stat(filePath);
    return stats.size;
  }
}

export const audioStorage: AudioStorage = new LocalAudioStorage(config.storage.audioPath);
