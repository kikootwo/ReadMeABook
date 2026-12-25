import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { scanSeriesPack } from '@/lib/utils/series-pack-scanner';
import type { DiscoveredAudiobook } from '@/lib/utils/bulk-import-scanner';

describe('series-pack-scanner', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rmab-series-pack-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeGroup(overrides: Partial<DiscoveredAudiobook>): DiscoveredAudiobook {
    return {
      folderPath: tmpDir,
      folderName: path.basename(tmpDir),
      relativePath: '.',
      audioFileCount: 1,
      totalSizeBytes: 1000,
      metadata: {},
      searchTerm: 'Pack',
      metadataSource: 'folder_name',
      audioFiles: ['book.m4b'],
      groupingKey: 'k1',
      ...overrides,
    };
  }

  it('returns nested book folders directly when discoverAudiobooks finds multiple groups', async () => {
    const groups = [
      makeGroup({ folderPath: path.join(tmpDir, '01 - Book One'), folderName: '01 - Book One', audioFiles: ['b1.m4b'] }),
      makeGroup({ folderPath: path.join(tmpDir, '02 - Book Two'), folderName: '02 - Book Two', audioFiles: ['b2.m4b'] }),
    ];

    const res = await scanSeriesPack(tmpDir, {
      expectedBookCount: 2,
      discoverFn: async () => groups,
    });

    expect(res.groups).toHaveLength(2);
    expect(res.nestedArchivesFound).toBe(false);
    expect(res.singleOmnibusFile).toBe(false);
  });

  it('splits a flat folder of standalone M4B book files into individual groups', async () => {
    const files = [
      '01 - The Sorcerers Stone.m4b',
      '02 - The Chamber of Secrets.m4b',
      '03 - The Prisoner of Azkaban.m4b',
    ];
    for (const f of files) {
      await fs.writeFile(path.join(tmpDir, f), 'fake-audio');
    }

    const res = await scanSeriesPack(tmpDir, {
      expectedBookCount: 3,
      discoverFn: async () => [
        makeGroup({
          folderPath: tmpDir,
          audioFiles: files,
          audioFileCount: 3,
          metadataSource: 'folder_name',
        }),
      ],
      readDuration: async () => 36000, // 10 hours each
    });

    expect(res.groups).toHaveLength(3);
    expect(res.groups.map((g) => g.audioFiles)).toEqual([[files[0]], [files[1]], [files[2]]]);
    expect(res.singleOmnibusFile).toBe(false);
  });

  it('does NOT split a flat folder of MP3 chapter files', async () => {
    const files = ['Chapter 01.mp3', 'Chapter 02.mp3', 'Chapter 03.mp3'];
    for (const f of files) {
      await fs.writeFile(path.join(tmpDir, f), 'fake-audio');
    }

    const res = await scanSeriesPack(tmpDir, {
      expectedBookCount: 3,
      discoverFn: async () => [
        makeGroup({
          folderPath: tmpDir,
          audioFiles: files,
          audioFileCount: 3,
          metadataSource: 'folder_name',
        }),
      ],
      readDuration: async () => 900, // 15 min each
    });

    expect(res.groups).toHaveLength(1);
    expect(res.singleOmnibusFile).toBe(true);
  });

  it('flags singleOmnibusFile when only 1 group is found for multiple expected books', async () => {
    const res = await scanSeriesPack(tmpDir, {
      expectedBookCount: 7,
      discoverFn: async () => [makeGroup({ audioFiles: ['Harry Potter Complete 1-7.m4b'] })],
    });

    expect(res.groups).toHaveLength(1);
    expect(res.singleOmnibusFile).toBe(true);
  });

  it('detects nested archive files when no audio files are present', async () => {
    await fs.writeFile(path.join(tmpDir, 'Book1.zip'), 'zip');
    await fs.writeFile(path.join(tmpDir, 'Book2.rar'), 'rar');

    const res = await scanSeriesPack(tmpDir, {
      expectedBookCount: 2,
      discoverFn: async () => [],
    });

    expect(res.nestedArchivesFound).toBe(true);
    expect(res.archiveFiles).toEqual(['Book1.zip', 'Book2.rar']);
    expect(res.groups).toHaveLength(0);
  });

  it('splits a flat folder of standalone M4B books even when they share a series Album tag', async () => {
    const files = [
      '01 - The Final Empire.m4b',
      '02 - The Well of Ascension.m4b',
      '03 - The Hero of Ages.m4b',
    ];
    for (const f of files) {
      await fs.writeFile(path.join(tmpDir, f), 'fake-audio');
    }

    const res = await scanSeriesPack(tmpDir, {
      expectedBookCount: 3,
      discoverFn: async () => [
        makeGroup({
          folderPath: tmpDir,
          audioFiles: files,
          audioFileCount: 3,
          metadataSource: 'tags',
          metadata: { title: 'The Mistborn Saga', author: 'Brandon Sanderson' },
        }),
      ],
      readDuration: async () => 72000,
    });

    expect(res.groups).toHaveLength(3);
    expect(res.groups.map((g) => g.audioFiles)).toEqual([[files[0]], [files[1]], [files[2]]]);
    expect(res.singleOmnibusFile).toBe(false);
  });

  it('does NOT split a single book divided into named Part/Disc M4B files', async () => {
    const files = ['The Final Empire Part 1.m4b', 'The Final Empire Part 2.m4b'];
    for (const f of files) {
      await fs.writeFile(path.join(tmpDir, f), 'fake-audio');
    }

    const res = await scanSeriesPack(tmpDir, {
      expectedBookCount: 2,
      discoverFn: async () => [
        makeGroup({
          folderPath: tmpDir,
          audioFiles: files,
          audioFileCount: 2,
          metadataSource: 'tags',
          metadata: { title: 'The Final Empire' },
        }),
      ],
      readDuration: async () => 36000,
    });

    expect(res.groups).toHaveLength(1);
    expect(res.singleOmnibusFile).toBe(true);
  });
});
