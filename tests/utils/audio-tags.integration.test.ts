/**
 * Component: Audio Tag Reader Tests (real ffmpeg)
 * Documentation: documentation/features/bulk-import.md
 *
 * Files are tagged by ffmpeg, the way an Ogg/Opus rip arrives, then read by the app.
 */

import { execFile, spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readAudioTags, readTagsWithMusicMetadata } from '@/lib/utils/audio-tags';
import { readAudioMetadata } from '@/lib/utils/bulk-import-scanner';
import { orderDiscImport } from '@/lib/utils/disc-layout-fs';

const execFileP = promisify(execFile);

function encoders(): string {
  try {
    const run = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
    return run.status === 0 && spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0 ? run.stdout : '';
  } catch {
    return '';
  }
}

const available = encoders();
const has = (encoder: string) => new RegExp(`\\s${encoder}\\s`).test(available);
const skipOgg = !(has('libvorbis') && has('libopus'));

let workDir = '';

const BOOK_TAGS = {
  album: 'The Ogg Book',
  album_artist: 'Ann Author',
  composer: 'Ned Narrator',
  artist: 'Ann Author, Ned Narrator',
  title: 'Chapter 1',
};

async function makeTagged(rel: string, codec: string, tags: Record<string, string>, extra: string[] = []) {
  const out = path.join(workDir, rel);
  await fs.mkdir(path.dirname(out), { recursive: true });
  const metadata = Object.entries(tags).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);
  await execFileP('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000',
    '-c:a', codec, ...extra, ...metadata, out,
  ]);
  return out;
}

async function ffprobeFormatTags(filePath: string): Promise<Record<string, string>> {
  const { stdout } = await execFileP('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', filePath]);
  return (JSON.parse(stdout) as { format?: { tags?: Record<string, string> } }).format?.tags ?? {};
}

beforeAll(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rmab-audio-tags-'));
});

afterAll(async () => {
  if (workDir) await fs.rm(workDir, { recursive: true, force: true });
});

describe('Bulk Import reads the tags of Ogg and Opus files', () => {
  it.skipIf(skipOgg).each([
    ['.ogg', 'libvorbis'],
    ['.opus', 'libopus'],
  ])('%s: album, album artist, composer and artist are read', async (ext, codec) => {
    const file = await makeTagged(`book${ext}`, codec, BOOK_TAGS);

    // ffprobe keeps these tags on the stream, so the format holds none
    expect((await ffprobeFormatTags(file)).album).toBeUndefined();

    expect(await readAudioMetadata(file)).toEqual({
      title: 'The Ogg Book',
      author: 'Ann Author',
      narrator: 'Ned Narrator',
      contributingArtists: 'Ann Author, Ned Narrator',
      trackTitle: 'Chapter 1',
    });
  }, 60_000);
});

describe('readAudioTags on the formats ffprobe already read', () => {
  it.skipIf(!has('libmp3lame')).each([
    ['.mp3', 'libmp3lame', []],
    ['.mp3 (ID3v2.3)', 'libmp3lame', ['-id3v2_version', '3']],
  ])('%s: same values as before', async (label, codec, extra) => {
    const file = await makeTagged(`book-${label.replace(/\W+/g, '-')}.mp3`, codec, BOOK_TAGS, extra as string[]);
    expect(await readAudioTags(file)).toMatchObject({
      album: 'The Ogg Book', albumArtist: 'Ann Author', composer: 'Ned Narrator', title: 'Chapter 1',
    });
  }, 60_000);

  it.skipIf(!has('libmp3lame'))('keeps a "/" inside an ID3v2.3 artist', async () => {
    const file = await makeTagged('acdc.mp3', 'libmp3lame', { album: 'Live', artist: 'AC/DC', album_artist: 'AC/DC' }, ['-id3v2_version', '3']);
    expect(await readAudioTags(file)).toMatchObject({ artist: 'AC/DC', albumArtist: 'AC/DC' });
  }, 60_000);

  it.skipIf(!has('flac'))('.flac', async () => {
    const file = await makeTagged('book.flac', 'flac', BOOK_TAGS);
    expect(await readAudioTags(file)).toMatchObject({ album: 'The Ogg Book', albumArtist: 'Ann Author', composer: 'Ned Narrator' });
  }, 60_000);

  it.skipIf(!has('aac'))('.m4b', async () => {
    const file = await makeTagged('book.m4b', 'aac', BOOK_TAGS, ['-f', 'mp4']);
    expect(await readAudioTags(file)).toMatchObject({ album: 'The Ogg Book', albumArtist: 'Ann Author', composer: 'Ned Narrator' });
  }, 60_000);
});

describe('fallback', () => {
  it('a file without tags gives empty tags (ffprobe finds none either)', async () => {
    const file = path.join(workDir, 'empty.mp3');
    await fs.writeFile(file, '');
    expect(await readAudioTags(file)).toEqual({});
  });

  it('a missing file gives null from music-metadata and empty tags overall', async () => {
    const file = path.join(workDir, 'missing.ogg');
    expect(await readTagsWithMusicMetadata(file)).toBeNull();
    expect(await readAudioTags(file)).toEqual({});
  });
});

describe('multi-disc order reads Opus track numbers', () => {
  it.skipIf(skipOgg)('orders each disc by its TRACKNUMBER tag, not its file names', async () => {
    const src = path.join(workDir, 'Disc Book');
    const keys: string[] = [];
    for (let d = 1; d <= 2; d++) {
      for (let t = 1; t <= 3; t++) {
        const key = `CD${d}/t${t}.opus`;
        keys.push(key);
        await makeTagged(path.join('Disc Book', key), 'libopus', { album: 'Disc Book', track: String(4 - t) });
      }
    }
    const native = keys.map((key) => key.split('/').join(path.sep));

    const ordered = await orderDiscImport(src, native, { targetPath: path.join(workDir, 'media') });

    expect(ordered?.order).toEqual(['CD1/t3.opus', 'CD1/t2.opus', 'CD1/t1.opus', 'CD2/t3.opus', 'CD2/t2.opus', 'CD2/t1.opus']
      .map((key) => key.split('/').join(path.sep)));
  }, 60_000);
});
