/**
 * Component: Audio Tag Reader
 * Documentation: documentation/features/bulk-import.md
 *
 * Reads the tags Bulk Import and the multi-disc order need with music-metadata, in-process,
 * with one set of names for every tag format (ID3, iTunes MP4, Vorbis comments of Ogg/Opus/FLAC, APE, ASF).
 * ffprobe stays the fallback for a file music-metadata cannot read or finds no tags in.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { parseFile } from 'music-metadata';

// ffprobe runs via execFile with an argv array (never a shell): paths are untrusted.
const execFilePromise = promisify(execFile);

export interface AudioTags {
  album?: string;
  albumArtist?: string;
  composer?: string;
  artist?: string;
  title?: string;
  trackNumber?: number;
}

/** Same limit as the ffprobe read. */
const READ_TIMEOUT_MS = 15000;

const text = (value?: string | null): string | undefined => value?.trim() || undefined;

/**
 * Read the tags with music-metadata. Returns null when it cannot read the file
 * (unknown or damaged container, unreadable path, timeout).
 */
export async function readTagsWithMusicMetadata(filePath: string): Promise<AudioTags | null> {
  try {
    const { common } = await parseFile(filePath, {
      skipCovers: true,
      // Keep a `/` inside an ID3v2.3 name ("AC/DC") instead of splitting it into two artists
      id3v23Separator: '',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    const composers = common.composers?.map((name) => name.trim()).filter(Boolean) ?? [];
    return {
      album: text(common.album),
      albumArtist: text(common.albumArtist),
      composer: composers.length > 0 ? composers.join(', ') : undefined,
      artist: text(common.artist),
      title: text(common.title),
      trackNumber: common.trackNumber && common.trackNumber > 0 ? common.trackNumber : undefined,
    };
  } catch {
    return null;
  }
}

/** Read the container-level tags with ffprobe. Returns empty tags on any failure. */
async function readTagsWithFfprobe(filePath: string): Promise<AudioTags> {
  try {
    const args = ['-v', 'quiet', '-print_format', 'json', '-show_format', filePath];
    const { stdout } = await execFilePromise('ffprobe', args, { timeout: READ_TIMEOUT_MS });
    const tags = JSON.parse(stdout)?.format?.tags || {};

    // ffprobe tag names can be case-insensitive; check common variants
    return {
      album: tags.album || tags.ALBUM || tags.Album || undefined,
      albumArtist: tags.album_artist || tags.ALBUM_ARTIST || tags['Album Artist']
        || tags.albumartist || tags.ALBUMARTIST || undefined,
      composer: tags.composer || tags.COMPOSER || tags.Composer || undefined,
      artist: tags.artist || tags.ARTIST || tags.Artist
        || tags['Contributing artists'] || tags['CONTRIBUTING ARTISTS'] || undefined,
      title: tags.title || tags.TITLE || tags.Title || undefined,
    };
  } catch {
    return {};
  }
}

/** True when a read found none of the text tags Bulk Import uses. */
function hasNoTextTags(tags: AudioTags): boolean {
  return !tags.album && !tags.albumArtist && !tags.composer && !tags.artist && !tags.title;
}

/**
 * Read album, album artist, composer, artist and title: music-metadata first, ffprobe when
 * music-metadata cannot read the file or finds none of these tags. Never throws.
 */
export async function readAudioTags(filePath: string): Promise<AudioTags> {
  const tags = await readTagsWithMusicMetadata(filePath);
  if (tags && !hasNoTextTags(tags)) return tags;
  return readTagsWithFfprobe(filePath);
}
