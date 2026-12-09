/**
 * Component: Audio extension list tests (one list for detection, browse, import, hashing and delete guards)
 * Documentation: documentation/phase3/file-organization.md
 */

import { describe, expect, it } from 'vitest';
import {
  AUDIO_EXTENSIONS,
  CHAPTER_MERGE_FORMATS,
  METADATA_TAG_FORMATS,
  PLEX_COMPATIBLE_EXTENSIONS,
  TRANSCODE_REQUIRED_EXTENSIONS,
} from '@/lib/constants/audio-formats';
import { isAudioFile } from '@/lib/utils/import-inventory';
import { isAudioFilename } from '@/lib/utils/files-hash';

const list = AUDIO_EXTENSIONS as readonly string[];

describe('AUDIO_EXTENSIONS', () => {
  it('is the one list of detected audio formats, including Opus and raw AAC', () => {
    expect([...AUDIO_EXTENSIONS]).toEqual(['.m4b', '.m4a', '.mp3', '.mp4', '.aa', '.aax', '.flac', '.ogg', '.opus', '.aac']);
  });

  it('leaves out .wma (transcode-only, never imported)', () => {
    expect(list).not.toContain('.wma');
  });

  it('holds every format the chapter merger and the tagger can handle (no format the detector can never find)', () => {
    expect(CHAPTER_MERGE_FORMATS.filter((ext) => !list.includes(ext))).toEqual([]);
    expect(METADATA_TAG_FORMATS.filter((ext) => !list.includes(ext))).toEqual([]);
  });

  it('keeps Opus where Ogg is: not merged, not tagged, needs a transcode for Plex', () => {
    for (const ext of ['.ogg', '.opus']) {
      expect(CHAPTER_MERGE_FORMATS as readonly string[]).not.toContain(ext);
      expect(METADATA_TAG_FORMATS as readonly string[]).not.toContain(ext);
      expect(TRANSCODE_REQUIRED_EXTENSIONS as readonly string[]).toContain(ext);
      expect(PLEX_COMPATIBLE_EXTENSIONS as readonly string[]).not.toContain(ext);
    }
  });

  it('keeps raw AAC mergeable and Plex-compatible, but not tagged', () => {
    expect(CHAPTER_MERGE_FORMATS as readonly string[]).toContain('.aac');
    expect(PLEX_COMPATIBLE_EXTENSIONS as readonly string[]).toContain('.aac');
    expect(METADATA_TAG_FORMATS as readonly string[]).not.toContain('.aac');
  });

  it('decides what counts as an audio file for the import inventory and file hashing, case-insensitively', () => {
    const audio = ['01.opus', 'Book.OPUS', '02.aac', 'Track.AAC', 'a.ogg', 'b.m4b'];
    expect(audio.every(isAudioFile)).toBe(true);
    expect(audio.every(isAudioFilename)).toBe(true);
    const other = ['a.wma', 'cover.jpg', 'opus', 'aac', 'notes.txt'];
    expect(other.some(isAudioFile)).toBe(false);
    expect(other.some(isAudioFilename)).toBe(false);
  });
});
