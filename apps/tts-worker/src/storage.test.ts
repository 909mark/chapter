import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { LocalAudioStorage } from './storage';

describe('LocalAudioStorage', () => {
  let tmpDir: string;
  let storage: LocalAudioStorage;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chapter-worker-storage-'));
    storage = new LocalAudioStorage(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('saves, checks existence, reads, and deletes audio files', async () => {
    const payload = Buffer.from('RIFFtestwavdata');
    expect(await storage.exists('chunk1.wav')).toBe(false);

    const saved = await storage.save('chunk1.wav', payload);
    expect(saved.size).toBe(payload.length);
    expect(saved.path).toBe(path.join(tmpDir, 'chunk1.wav'));
    expect(await storage.exists('chunk1.wav')).toBe(true);

    const readBack = await storage.read('chunk1.wav');
    expect(readBack.equals(payload)).toBe(true);

    await storage.delete('chunk1.wav');
    expect(await storage.exists('chunk1.wav')).toBe(false);
  });

  it('sanitizes path traversal in keys', async () => {
    const saved = await storage.save('../../evil.wav', Buffer.from('abc'));
    expect(path.dirname(saved.path)).toBe(tmpDir);
    expect(path.basename(saved.path)).toBe('evil.wav');
  });
});
