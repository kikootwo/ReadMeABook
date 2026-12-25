import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('@/lib/db', () => ({
  prisma: {
    configuration: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  },
}));

import { FileOrganizer } from '@/lib/utils/file-organizer';

describe('FileOrganizer: series pack cover scoping', () => {
  let tmpRoot: string;
  let packDir: string;
  let mediaDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rmab-pack-cover-'));
    packDir = path.join(tmpRoot, 'downloads', 'Mistborn Pack');
    mediaDir = path.join(tmpRoot, 'media');
    await fs.mkdir(path.join(packDir, '01 - The Final Empire'), { recursive: true });
    await fs.mkdir(path.join(packDir, '02 - The Well of Ascension'), { recursive: true });
    await fs.mkdir(path.join(packDir, '03 - The Hero of Ages'), { recursive: true });
    await fs.mkdir(mediaDir, { recursive: true });

    await fs.writeFile(path.join(packDir, '01 - The Final Empire', 'book1.mp3'), 'audio-1');
    await fs.writeFile(path.join(packDir, '01 - The Final Empire', 'cover.jpg'), 'COVER-BOOK-1');
    await fs.writeFile(path.join(packDir, '02 - The Well of Ascension', 'book2.mp3'), 'audio-2');
    // Book 2 has NO cover.jpg in its folder
    await fs.writeFile(path.join(packDir, '03 - The Hero of Ages', 'book3.mp3'), 'audio-3');
    await fs.writeFile(path.join(packDir, '03 - The Hero of Ages', 'cover.jpg'), 'COVER-BOOK-3');
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('copies only the selected subfolder cover.jpg and never another book cover', async () => {
    const organizer = new FileOrganizer(mediaDir);

    const res1 = await organizer.organize(
      packDir,
      { title: 'The Final Empire', author: 'Brandon Sanderson', series: 'Mistborn', seriesPart: '1' },
      '{author}/{title}',
      undefined,
      undefined,
      ['01 - The Final Empire/book1.mp3'],
      { metadataTaggingEnabled: false, writeOpf: false }
    );

    expect(res1.success).toBe(true);
    expect(res1.coverArtFile).toBeDefined();
    const cover1 = await fs.readFile(res1.coverArtFile!, 'utf8');
    expect(cover1).toBe('COVER-BOOK-1');

    const res2 = await organizer.organize(
      packDir,
      { title: 'The Well of Ascension', author: 'Brandon Sanderson', series: 'Mistborn', seriesPart: '2' },
      '{author}/{title}',
      undefined,
      undefined,
      ['02 - The Well of Ascension/book2.mp3'],
      { metadataTaggingEnabled: false, writeOpf: false }
    );

    expect(res2.success).toBe(true);
    expect(res2.coverArtFile).toBeUndefined();
    const existsCover2 = await fs.stat(path.join(res2.targetPath, 'cover.jpg')).then(() => true).catch(() => false);
    expect(existsCover2).toBe(false);
  });
});
