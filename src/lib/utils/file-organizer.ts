/**
 * Component: File Organization System
 * Documentation: documentation/phase3/file-organization.md
 */

import fs from 'fs/promises';
import path from 'path';
import axios from 'axios';
import { RMAB_USER_AGENT } from './user-agent';
import { tagMultipleFiles, checkFfmpegAvailable, addMp4FreeformTags, buildMp4FreeformTags, type MetadataTaggingOptions, type Mp4FreeformMetadata } from './metadata-tagger';
import { RMABLogger } from './logger';
import { hasCover, publishCover, type CoverPlacement } from './cover-placement';
import { placeAudio, placeFile, isVerifiedStatus, type AudioPlacement } from './organize-copy';
import { walkFiles, ORGANIZER_EBOOK_FORMATS, type ImportInventory, type PlacementRecord } from './import-inventory';
import { getMediaDir } from './media-dir';
import { orderDiscImport } from './disc-layout-fs';
import { probeStreamDurationMs } from './audio-duration';
import { checkTaggedChapters, CHAPTER_TABLE_CHANGED } from './chapter-guard';
import { MAX_COVER_ART_BYTES, MAX_COVER_ART_REDIRECTS, cachedThumbnailPath, isAllowedRemoteCoverUrl, isLibraryCoverSource } from './cover-art-url';
import { FILE_PLACEMENT_LABELS, isLinkPlacement, type FilePlacement } from './library-placement';
import type { LinkRefusal } from './link-file';
import { createdFolders, placeOpf, runLinkPass, undoRefusedImport } from './organize-link-pass';
import type { OpfOutcome } from './opf-sidecar';
import { createMergeRunDir, prepareMergeTempDir, removeMergeRunDir, removeTagCopies, tagCopyPaths } from './organize-run-temp';

const moduleLogger = RMABLogger.create('FileOrganizer');
import {
  detectChapterFiles,
  analyzeChapterFiles,
  mergeChapters,
  formatDuration,
  estimateOutputSize,
  checkDiskSpace,
} from './chapter-merger';
import { prisma } from '../db';
import { substituteTemplate, buildRenamedFilename, type TemplateVariables } from './path-template.util';
import { capFilenameBytes, capGraphemeUnits, MAX_COMPONENT_BYTES, TAG_TEMP_SUFFIX } from './path-component';
import { AUDIO_EXTENSIONS, COERCION_CANDIDATE_EXTENSIONS } from '../constants/audio-formats';

/** Character cap (UTF-16 units) on one sanitized name, before the 255-byte cap */
const PATH_NAME_UNITS = 200;

export interface AudiobookMetadata {
  title: string;
  author: string;
  narrator?: string;
  year?: number;
  coverArtUrl?: string;
  asin?: string;
  series?: string;
  seriesPart?: string;
  description?: string; // Metadata tags only (not used in path templates)
  genres?: string[]; // Metadata tags only (not used in path templates)
  publisher?: string; // Metadata tags only (not used in path templates)
  subtitle?: string; // Metadata tags only (not used in path templates)
  language?: string; // Metadata tags only (not used in path templates)
}

export interface OrganizationResult {
  success: boolean;
  targetPath: string;
  filesMovedCount: number;
  errors: string[];
  audioFiles: string[];
  coverArtFile?: string;
  /** One record per original audio source: where it went and whether that is proven. */
  records?: PlacementRecord[];
  coverRecord?: PlacementRecord;
  /** Every audio file found in the source (before file selection). */
  inventory?: ImportInventory;
  /** Files placed whose permissions could not be set (logged once per job by the caller). */
  permissionWarnings?: string[];
  /** Audio files this run hard-linked to the download. */
  linkedCount?: number;
  /** Hard link (copy if not possible): why the book was copied instead. */
  linkFallback?: LinkRefusal;
  /** Hard link only: why nothing was imported. */
  linkRefused?: LinkRefusal;
  /** Names of this run's links (or metadata.opf) that could not be removed after the link pass failed. */
  linkLeftBehind?: string[];
  /** metadata.opf could not be written (error code). */
  opfError?: string;
}

export interface PlacementOptions {
  /** Compare same-size existing targets byte-for-byte; only worth it when a delete depends on it. */
  compareExisting?: boolean;
  /** The caller's read of `metadata_tagging_enabled`; read here when omitted. */
  metadataTaggingEnabled?: boolean;
  /** Manual/Bulk Import: stop a multi-disc import whose source is its own target folder. */
  stopInPlaceDiscLayout?: boolean;
  /** Chapter merge progress (MergeOptions.onProgress), e.g. the request's merge progress reporter (#216). */
  onMergeProgress?: (percent: number) => void;
  /**
   * Audiobookshelf File placement (default copy). A hard-link placement links the audio to the
   * download, and the downloaded file is never written: no tags, no merge, no chmod, whatever
   * else is passed or stored.
   */
  filePlacement?: FilePlacement;
  /** Write metadata.opf into the book folder, before the audio. */
  writeOpf?: boolean;
}

export interface EbookOrganizationResult {
  success: boolean;
  targetPath: string;
  errors: string[];
  format?: string;
  /** The ebook file that was read (may be a temp copy when a fixed EPUB was organized). */
  sourceFile?: string;
  /** Placement of the ebook file (source is the file that was read). */
  record?: PlacementRecord;
  /** Every ebook file found in the source. */
  inventory?: ImportInventory;
  /** Files placed whose permissions could not be set (logged once per job by the caller). */
  permissionWarnings?: string[];
}

export interface ValidationResult {
  isValid: boolean;
  issues: string[];
  path: string;
}

export interface LoggerConfig {
  jobId: string;
  context: string;
}

export class FileOrganizer {
  private mediaDir: string;
  private tempDir: string;
  private fileMode: number;
  private dirMode: number;

  constructor(mediaDir: string = '/media/audiobooks', tempDir: string = '/tmp/readmeabook', fileMode: number = 0o664, dirMode: number = 0o775) {
    this.mediaDir = mediaDir;
    this.tempDir = tempDir;
    this.fileMode = fileMode;
    this.dirMode = dirMode;
  }

  /**
   * Organize completed download into proper directory structure
   */
  async organize(
    downloadPath: string,
    audiobook: AudiobookMetadata,
    template: string,
    loggerConfig?: LoggerConfig,
    renameConfig?: { enabled: boolean; template: string },
    selectedFiles?: string[],
    placement?: PlacementOptions
  ): Promise<OrganizationResult> {
    // Create logger if config provided
    const logger = loggerConfig ? RMABLogger.forJob(loggerConfig.jobId, loggerConfig.context) : null;

    const result: OrganizationResult = {
      success: false,
      targetPath: '',
      filesMovedCount: 0,
      errors: [],
      audioFiles: [],
      records: [],
    };

    // This run's own merge folder under TEMP_DIR, removed in the finally below
    let mergeRun: { dir: string; mergedName: string } | null = null;
    // This run's tagged copies beside the download, removed in the same finally
    let tagCopies: string[] = [];
    try {
      await logger?.info(`Organizing: ${downloadPath}`);

      // Find audiobook files
      const found = await this.findAudiobookFiles(downloadPath);
      let { audioFiles, coverFile } = found;
      const { coverFiles, isFile } = found;
      const baseForInventory = isFile ? path.dirname(downloadPath) : downloadPath;
      result.inventory = {
        kind: 'audio',
        files: audioFiles.map((f) => (isFile ? downloadPath : path.join(baseForInventory, f))),
        coverFile: coverFile ? path.join(baseForInventory, coverFile) : undefined,
        complete: found.complete,
      };
      if (!found.complete) {
        await logger?.warn('Some folders in the source could not be read; the source will not be removed');
      }

      // Filter to only selected files if specified (callers name them with '/' separators)
      if (selectedFiles && selectedFiles.length > 0) {
        const selectedSet = new Set(selectedFiles);
        audioFiles = audioFiles.filter((f) => selectedSet.has(f.split(path.sep).join('/')));
        await logger?.info(`Filtered to ${audioFiles.length} selected files`);

        // Scope coverFile to the directory(ies) of the selected audio files so a multi-book
        // series pack never copies another book's subfolder cover.jpg into this book.
        const selectedDirs = new Set(
          audioFiles.map((f) => path.posix.dirname(f.split(path.sep).join('/')))
        );
        const scopedCovers = coverFiles.filter((cf) => {
          const coverDir = path.posix.dirname(cf.split(path.sep).join('/'));
          for (const dir of selectedDirs) {
            if (coverDir === dir || (dir !== '.' && coverDir.startsWith(`${dir}/`))) {
              return true;
            }
          }
          return false;
        });
        coverFile = scopedCovers[scopedCovers.length - 1];
        result.inventory.coverFile = coverFile ? path.join(baseForInventory, coverFile) : undefined;
      }

      if (audioFiles.length === 0) {
        throw new Error('No audiobook files found in download');
      }

      await logger?.info(`Found ${audioFiles.length} audio files`);

      const targetPath = this.buildTargetPath(this.mediaDir, template, audiobook.author, audiobook.title,
        audiobook.narrator, audiobook.asin, audiobook.year, audiobook.series, audiobook.seriesPart);
      // Multi-disc sources import disc by disc (merge, copy, rename numbering, disc/track tags); checked before anything is written
      const discImport = isFile ? null : await orderDiscImport(downloadPath, audioFiles, {
        targetPath, stopInPlace: placement?.stopInPlaceDiscLayout, selectedFiles, logger: logger ?? undefined });
      if (discImport) audioFiles = discImport.order;

      const baseSourcePath = isFile ? path.dirname(downloadPath) : downloadPath;

      // A linked book is the download itself: never tagged, merged or chmod-ed, whatever is stored or passed
      const linking = isLinkPlacement(placement?.filePlacement);
      if (linking) await logger?.info(`File placement: ${FILE_PLACEMENT_LABELS[placement!.filePlacement!].toLowerCase()}; linked books are not tagged or merged`);
      const metadataTaggingEnabled = linking ? false : placement?.metadataTaggingEnabled ?? await prisma.configuration.findUnique({ where: { key: 'metadata_tagging_enabled' } }).then((c) => c?.value === 'true', async (error: unknown) => {
        const skipped = `Metadata tagging skipped: could not read setting (${error instanceof Error ? error.message : 'Unknown error'})`;
        await logger?.warn(skipped); result.errors.push(skipped); return false;
      }); // read once: merge disk-space check + tagging pass

      // The ASIN step always writes the ASIN; publisher/subtitle/language are metadata tags (tagging on only)
      const freeformMetadata: Mp4FreeformMetadata = metadataTaggingEnabled
        ? { asin: audiobook.asin, publisher: audiobook.publisher, subtitle: audiobook.subtitle, language: audiobook.language }
        : { asin: audiobook.asin };
      // What the ASIN step will write (sanitized, empty values left out), for the disk check and the log
      const freeformLabel = buildMp4FreeformTags(freeformMetadata)
        .map((tag) => (tag.name === 'ASIN' ? `ASIN ${tag.value}` : tag.name))
        .join(', ');

      // Track if we created a merged file that needs cleanup
      let tempMergedFile: string | null = null;
      // Original chapter files behind the merged file, and whether its duration was verified
      let mergedInputs: string[] = [];
      let mergeDurationVerified = false;

      // Check for chapter merging if multiple files (never for a linked book: the merge output is a new file)
      if (audioFiles.length > 1 && !linking) {
        await logger?.info(`Multiple audio files detected (${audioFiles.length} files) - checking chapter merge settings...`);

        try {
          const chapterMergingConfig = await prisma.configuration.findUnique({
            where: { key: 'chapter_merging_enabled' },
          });

          const chapterMergingEnabled = chapterMergingConfig?.value === 'true';

          if (!chapterMergingEnabled) {
            await logger?.info(`Chapter merging disabled in settings - organizing ${audioFiles.length} files individually`);
          } else {
            await logger?.info(`Chapter merging enabled - analyzing files...`);

            // Build full paths to source files
            const sourceFilePaths = audioFiles.map((audioFile) =>
              isFile ? downloadPath : path.join(downloadPath, audioFile)
            );

            const isChapterDownload = await detectChapterFiles(sourceFilePaths, logger ?? undefined);

            if (isChapterDownload) {
              // Check disk space: the merged file, the ASIN post-step's full copy (when it has tags to write), and the tagged copy when tagging
              const estimatedSize = (await estimateOutputSize(sourceFilePaths)) * (1 + (freeformLabel ? 1 : 0) + (metadataTaggingEnabled ? 1 : 0));
              // TEMP_DIR exists and holds no stale run folders before the check reads it
              await prepareMergeTempDir(this.tempDir, this.dirMode, logger);
              const availableSpace = await checkDiskSpace(this.tempDir);

              if (availableSpace !== null && availableSpace < estimatedSize) {
                await logger?.warn(`Insufficient disk space for merge (need ${Math.round(estimatedSize / 1024 / 1024)}MB, have ${Math.round(availableSpace / 1024 / 1024)}MB). Organizing files individually.`);
              } else {
                // Log disk space check passed
                if (availableSpace !== null) {
                  await logger?.info(`Disk space check passed: ${Math.round(availableSpace / 1024 / 1024)}MB available, ${Math.round(estimatedSize / 1024 / 1024)}MB needed`);
                }

                // Analyze and order chapter files
                const chapters = await analyzeChapterFiles(sourceFilePaths, logger ?? undefined, discImport !== null);

                // Validate that we have valid ordering
                if (chapters.length === 0) {
                  await logger?.warn(`Chapter analysis failed: No valid chapters found. Organizing files individually.`);
                } else {
                  // Output in this run's own folder (the basename can become the library name); the tagger writes `${name}.tmp` beside it, so leave room
                  const outputFilename = capFilenameBytes(
                    this.sanitizePath(audiobook.title),
                    '.m4b',
                    metadataTaggingEnabled ? MAX_COMPONENT_BYTES - TAG_TEMP_SUFFIX.length : MAX_COMPONENT_BYTES,
                  );
                  mergeRun = { dir: await createMergeRunDir(this.tempDir, loggerConfig?.jobId, logger), mergedName: outputFilename };
                  const outputPath = path.join(mergeRun.dir, outputFilename);

                  // Perform merge
                  const mergeResult = await mergeChapters(
                    chapters,
                    {
                      title: audiobook.title,
                      author: audiobook.author,
                      narrator: audiobook.narrator,
                      year: audiobook.year,
                      outputPath,
                      dirMode: this.dirMode,
                      onProgress: placement?.onMergeProgress,
                    },
                    logger ?? undefined
                  );

                  if (mergeResult.success && mergeResult.outputPath) {
                    // Replace audioFiles array with single merged file
                    audioFiles.length = 0;
                    audioFiles.push(mergeResult.outputPath);

                    // Mark for cleanup after copy
                    tempMergedFile = mergeResult.outputPath;
                    mergedInputs = chapters.map((c) => c.path);
                    mergeDurationVerified = mergeResult.durationVerified === true;

                    await logger?.info(`Chapter merge complete - organizing single M4B file`);
                  } else {
                    await logger?.warn(`Chapter merge failed: ${mergeResult.error}. Organizing ${audioFiles.length} files individually.`);
                    result.errors.push(`Chapter merge failed: ${mergeResult.error}`);
                    // Continue with original audioFiles array
                  }
                }
              }
            } else {
              // detectChapterFiles already logged the reason for skipping
              await logger?.info(`Organizing ${audioFiles.length} files individually`);
            }
          }
        } catch (error) {
          await logger?.error(`Chapter merging error: ${error instanceof Error ? error.message : 'Unknown error'}`);
          result.errors.push(`Chapter merging error: ${error instanceof Error ? error.message : 'Unknown error'}`);
          await logger?.warn(`Falling back to organizing ${audioFiles.length} files individually`);
          // Continue with original audioFiles array
        }
      } else if (!linking) {
        await logger?.info(`Single audio file detected - no chapter merging needed`);
      }

      // Tag metadata BEFORE moving files (prevents Plex race condition)
      // Map from original file path to tagged file path (for successful tags)
      const taggedFileMap = new Map<string, string>();

      try {
        if (metadataTaggingEnabled && audioFiles.length > 0) {
          await logger?.info(`Metadata tagging enabled, checking ffmpeg availability...`);

          const ffmpegAvailable = await checkFfmpegAvailable();

          if (ffmpegAvailable) {
            await logger?.info(`Tagging ${audioFiles.length} audio files with metadata (before move)...`);

            // Build full paths to source files for tagging
            // Handle merged files (absolute paths) vs original files (relative paths)
            const sourceFilePaths = audioFiles.map((audioFile) =>
              path.isAbsolute(audioFile)
                ? audioFile // Merged file - use path directly
                : isFile
                  ? downloadPath
                  : path.join(downloadPath, audioFile)
            );

            const tagValues: MetadataTaggingOptions = {
              title: audiobook.title,
              author: audiobook.author,
              narrator: audiobook.narrator,
              year: audiobook.year,
              asin: audiobook.asin,
              series: audiobook.series,
              seriesPart: audiobook.seriesPart,
              description: audiobook.description,
              genres: audiobook.genres,
              publisher: audiobook.publisher,
              subtitle: audiobook.subtitle,
              language: audiobook.language,
            };
            // A multi-disc layout's files also get their disc and track (merged files never do); each copy gets a name of this run's own
            const outputPaths = await tagCopyPaths(sourceFilePaths, tempMergedFile);
            tagCopies = outputPaths.filter((_, i) => sourceFilePaths[i] !== tempMergedFile);
            const taggingResults = await (discImport
              ? tagMultipleFiles(sourceFilePaths, tagValues, outputPaths, audioFiles.map((f) => discImport.tags.get(f)))
              : tagMultipleFiles(sourceFilePaths, tagValues, outputPaths));

            const successCount = taggingResults.filter((r) => r.success).length;
            const failCount = taggingResults.filter((r) => !r.success).length;

            if (successCount > 0) {
              await logger?.info(`Successfully tagged ${successCount} file(s) with metadata`);
            }

            if (failCount > 0) {
              await logger?.warn(`Failed to tag ${failCount} file(s): ${
                taggingResults
                  .filter((r) => !r.success)
                  .map((r) => `${path.basename(r.filePath)}: ${r.error}`)
                  .join(', ')
              }`);
              result.errors.push(`Failed to tag ${failCount} file(s) with metadata`);
            }

            // Build map of successfully tagged files
            for (const tagResult of taggingResults) {
              if (tagResult.success && tagResult.taggedFilePath) {
                taggedFileMap.set(tagResult.filePath, tagResult.taggedFilePath);
              }
            }
          } else {
            await logger?.warn(`Metadata tagging enabled but ffmpeg not available - skipping tagging`);
            result.errors.push('Metadata tagging skipped: ffmpeg not available');
          }
        } else {
          await logger?.info(`Metadata tagging disabled or no audio files to tag`);
        }
      } catch (error) {
        await logger?.error(`Metadata tagging failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        result.errors.push(`Metadata tagging failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        // Don't fail the whole operation if metadata tagging fails - continue with copying files
      }

      await logger?.info(`Target path: ${targetPath}`);

      // Create target directory (the folders this run creates, for a refused import's cleanup)
      const firstCreated = await fs.mkdir(targetPath, { recursive: true, mode: this.dirMode });
      const newFolders = linking ? createdFolders(targetPath, firstCreated) : [];

      const filenames = await this.planTargetFilenames(audioFiles, audiobook, renameConfig, logger);
      const sourcePathOf = (audioFile: string) =>
        path.isAbsolute(audioFile) ? audioFile : isFile ? downloadPath : path.join(downloadPath, audioFile);
      const compareExistingFor = (target: string) =>
        placement?.compareExisting === true || COERCION_CANDIDATE_EXTENSIONS.includes(path.extname(target).toLowerCase());

      // metadata.opf before any audio (organize-link-pass.ts)
      let opf: OpfOutcome | null = placement?.writeOpf ? await placeOpf(targetPath, audiobook, this.fileMode, result, logger) : null;

      // Link pass; a book that can't be linked has none of this run's links or OPF left
      let audioPlaced = false;
      if (linking) {
        const pass = await runLinkPass({
          placement: placement!.filePlacement as 'hardlink' | 'hardlink_only',
          sources: audioFiles.map(sourcePathOf), names: filenames, targetPath,
          fileMode: this.fileMode, compareExisting: compareExistingFor, result, logger, opf,
        });
        if (pass.kind === 'stop') {
          await undoRefusedImport(newFolders, null, logger);
          result.targetPath = targetPath;
          return result;
        }
        audioPlaced = pass.kind === 'linked';
        // The copy fallback is Copy mode: OPF first, then the copy loop for every file (in place: finds each one there)
        if (pass.kind === 'copy' && placement?.writeOpf) opf = await placeOpf(targetPath, audiobook, this.fileMode, result, logger);
      }

      // Copy audio files (do NOT delete originals - needed for seeding)
      for (let i = 0; i < audioFiles.length && !audioPlaced; i++) {
        const audioFile = audioFiles[i];
        const originalSourcePath = sourcePathOf(audioFile);
        const filename = filenames[i];
        const targetFilePath = path.join(targetPath, filename);

        // Tagged derivative (when tagging succeeded); the original stays untouched for seeding
        const taggedFilePath = taggedFileMap.get(originalSourcePath);
        // The one ASIN step (MP4 freeform tags), only on a file RMAB wrote: the tagged copy, else the merged file
        const ownOutput = taggedFilePath ?? (originalSourcePath === tempMergedFile ? tempMergedFile : undefined);
        const freeform = ownOutput ? await addMp4FreeformTags(ownOutput, path.extname(audioFile), freeformMetadata) : null;
        if (freeform?.warning) await logger?.warn(`${path.basename(audioFile)}: ${freeform.warning}`);
        if (freeform?.written) await logger?.info(`Embedded ${freeformLabel} in ${path.basename(audioFile)}`);

        // #511: the final tagged copy must keep the source's chapter table; if not, it is dropped (removed below)
        // and the original placed exactly as with tagging off
        const chapters = taggedFilePath ? await checkTaggedChapters(originalSourcePath, taggedFilePath, path.basename(audioFile)) : null;
        if (chapters && chapters.outcome !== 'kept') await logger?.warn(chapters.warning);
        const chaptersChanged = chapters?.outcome === 'changed';

        let placed: AudioPlacement = await placeAudio(originalSourcePath, chaptersChanged ? undefined : taggedFilePath, targetFilePath, {
          fileMode: this.fileMode,
          // Coercion renames only this import's content, so a retry must know whether a same-size
          // .mp4/.m4a already there is ours (identical) rather than just present
          compareExisting: compareExistingFor(targetFilePath),
          probeDuration: probeStreamDurationMs,
        });
        if (chaptersChanged && placed.status === 'copied') {
          placed = { ...placed, tagsDropped: CHAPTER_TABLE_CHANGED, reason: placed.reason ?? `${CHAPTER_TABLE_CHANGED}; original placed without metadata tags` };
        }

        // Records are keyed on the original source; a merged file stands for all its chapters
        const sources = tempMergedFile && originalSourcePath === tempMergedFile ? mergedInputs : [originalSourcePath];
        for (const source of sources) {
          result.records!.push({
            source,
            target: placed.target,
            status: placed.status,
            verified: placed.verified && (sources === mergedInputs ? mergeDurationVerified : true),
            tagsDropped: placed.tagsDropped,
            reason: placed.reason,
          });
        }

        if (taggedFilePath) {
          try {
            await fs.unlink(taggedFilePath);
            await logger?.info(`Cleaned up temp file: ${path.basename(taggedFilePath)}`);
          } catch {
            // Ignore cleanup errors
          }
        }

        if (placed.warning) (result.permissionWarnings ??= []).push(placed.warning);

        switch (placed.status) {
          case 'copied':
            result.audioFiles.push(placed.target);
            result.filesMovedCount++;
            await logger?.info(
              placed.usedDerivative ? `Copied tagged file: ${filename}` : `Copied: ${filename}`
            );
            if (placed.reason) {
              result.errors.push(`${filename}: ${placed.reason}`);
            }
            break;
          case 'identical':
            result.audioFiles.push(placed.target);
            await logger?.info(`Already in place, skipping copy: ${filename}`);
            break;
          case 'present':
            result.audioFiles.push(placed.target);
            moduleLogger.debug(`File already exists, skipping: ${filename}`);
            break;
          case 'differs':
            // The library already has a file by this name; it stays, and so does the source
            await logger?.warn(`Not imported, left untouched: ${filename} (${placed.reason})`);
            result.errors.push(`${filename} not imported: ${placed.reason}`);
            if ((await fs.lstat(placed.target).catch(() => null))?.isFile()) {
              result.audioFiles.push(placed.target);
            }
            break;
          default:
            await logger?.error(`Failed to copy ${filename}: ${placed.reason}`);
            result.errors.push(`Failed to copy ${audioFile}: ${placed.reason}`);
        }
      }

      // Handle cover art
      if (coverFile) {
        const sourcePath = path.join(baseSourcePath, coverFile);
        const targetCoverPath = path.join(targetPath, 'cover.jpg');
        const placedCover = await placeFile(sourcePath, targetCoverPath, {
          fileMode: this.fileMode,
          compareExisting: placement?.compareExisting === true,
        });
        if (placedCover.warning) (result.permissionWarnings ??= []).push(placedCover.warning);
        result.coverRecord = {
          source: sourcePath,
          target: placedCover.target,
          status: placedCover.status,
          verified: isVerifiedStatus(placedCover.status),
          reason: placedCover.reason,
        };
        if (placedCover.status === 'copied') {
          result.coverArtFile = targetCoverPath;
          result.filesMovedCount++;
          await logger?.info(`Copied cover art`);
        } else if (placedCover.status === 'failed') {
          await logger?.warn(`Failed to copy cover art: ${placedCover.reason}`);
          result.errors.push('Failed to copy cover art');
        } else {
          // Already in place (or the library keeps its own cover): never copied onto itself
          result.coverArtFile = targetCoverPath;
          await logger?.info(`Cover art already in place, skipping copy`);
        }
      } else if (audiobook.coverArtUrl && !isLibraryCoverSource(audiobook.coverArtUrl)) {
        // Display-only cover (e.g. a shelf-sync fallback host): never fetched into the library
        const message = 'Cover art is not from a cached thumbnail or known cover image host; skipping cover.jpg';
        if (logger) await logger.warn(message);
        else moduleLogger.warn(message);
      } else if (audiobook.coverArtUrl) {
        // Download cover art from Audible if not in torrent
        try {
          const cover = await this.downloadCoverArt(audiobook.coverArtUrl, targetPath);
          if (cover.warning) (result.permissionWarnings ??= []).push(cover.warning);
          result.coverArtFile = path.join(targetPath, 'cover.jpg');
          if (cover.outcome === 'kept') {
            // The library's own cover stays (a re-import with the same cover lands here too)
            if (logger) await logger.debug('cover.jpg already exists; keeping it');
            else moduleLogger.debug('cover.jpg already exists; keeping it');
          } else {
            await logger?.info(`Downloaded cover art from Audible`);
          }
        } catch (error) {
          await logger?.warn(`Failed to download cover art: ${error instanceof Error ? error.message : 'Unknown error'}`);
          result.errors.push('Failed to download cover art');
        }
      }

      // NOTE: E-book downloads are now handled via first-class ebook requests
      // The createEbookRequestIfEnabled() function in organize-files.processor.ts
      // creates a separate ebook request that goes through the full job queue flow.
      // This replaces the old inline ebook sidecar download that happened here.

      result.targetPath = targetPath;

      // Only mark as success if at least one audio file was placed in the target directory
      // (either freshly copied or already existed from a previous attempt)
      if (result.audioFiles.length > 0) {
        result.success = true;
      } else {
        result.errors.push('No audio files were successfully copied to the target directory');
        await logger?.error(`Organization failed: no audio files copied despite ${audioFiles.length} file(s) found`);
        // An OPF beside no audio would describe nothing (folders and cover stay as today)
        if (opf) await undoRefusedImport([], opf, logger);
      }

      // DO NOT clean up download directory - files needed for seeding
      // Cleanup will be handled by the seeding cleanup job after seeding requirements are met
      await logger?.info(`Organization complete: ${result.filesMovedCount} files copied (originals kept for seeding)`);

      return result;
    } catch (error) {
      await logger?.error(`Organization failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      result.errors.push(error instanceof Error ? error.message : 'Unknown error');
      return result;
    } finally {
      if (mergeRun) await removeMergeRunDir(this.tempDir, mergeRun.dir, mergeRun.mergedName, logger);
      await removeTagCopies(tagCopies, logger);
    }
  }

  /**
   * Find audiobook files in download directory or single file
   */
  private async findAudiobookFiles(
    downloadPath: string
  ): Promise<{ audioFiles: string[]; coverFile?: string; coverFiles: string[]; isFile: boolean; complete: boolean }> {
    const audioExtensions: readonly string[] = AUDIO_EXTENSIONS;
    const coverPatterns = [
      /cover\.(jpg|jpeg|png)$/i,
      /folder\.(jpg|jpeg|png)$/i,
      /art\.(jpg|jpeg|png)$/i,
    ];

    const audioFiles: string[] = [];
    const coverFiles: string[] = [];
    let coverFile: string | undefined;
    let isFile = false;
    let complete = true;

    try {
      // Check if downloadPath is a file or directory
      const stats = await fs.stat(downloadPath);

      if (stats.isFile()) {
        // Handle single file case
        isFile = true;
        const ext = path.extname(downloadPath).toLowerCase();

        if (audioExtensions.includes(ext)) {
          // Return just the filename (not full path)
          audioFiles.push(path.basename(downloadPath));
        }
      } else {
        // Handle directory case
        const walk = await walkFiles(downloadPath);
        complete = walk.complete;
        if (!walk.complete) {
          moduleLogger.error(`Some folders under ${downloadPath} could not be read`);
        }

        for (const file of walk.files) {
          const ext = path.extname(file).toLowerCase();

          // Check if it's an audio file
          if (audioExtensions.includes(ext)) {
            audioFiles.push(file);
          }

          // Check if it's cover art
          const basename = path.basename(file);
          if (coverPatterns.some((pattern) => pattern.test(basename))) {
            coverFile = file;
            coverFiles.push(file);
          }
        }
      }
    } catch (error) {
      moduleLogger.error('Error reading directory', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }

    return { audioFiles, coverFile, coverFiles, isFile, complete };
  }

  /**
   * Build target path using template-based path building
   * Uses the path template engine to substitute variables and sanitize paths
   */
  private buildTargetPath(
    baseDir: string,
    template: string,
    author: string,
    title: string,
    narrator?: string,
    asin?: string,
    year?: number,
    series?: string,
    seriesPart?: string
  ): string {
    const variables: TemplateVariables = {
      author,
      title,
      narrator,
      asin,
      year,
      series,
      seriesPart,
    };

    const relativePath = substituteTemplate(template, variables);
    return path.join(baseDir, relativePath);
  }

  /**
   * Remove invalid characters, trim dots and spaces, collapse spaces (no length cap)
   */
  private cleanPathName(name: string): string {
    return (
      name
        // Remove invalid filename characters
        .replace(/[<>:"/\\|?*]/g, '')
        // Remove leading/trailing dots and spaces
        .trim()
        .replace(/^\.+/, '')
        .replace(/\.+$/, '')
        // Collapse multiple spaces
        .replace(/\s+/g, ' ')
    );
  }

  /**
   * Sanitize path component: cleaned, then 200 UTF-16 units cut between
   * characters (#474); the 255-byte cap is applied where the name is used
   */
  private sanitizePath(name: string): string {
    return capGraphemeUnits(this.cleanPathName(name), PATH_NAME_UNITS);
  }

  /** Library file name per audio file (rename template, else folder-aware source names), unique within the book. */
  private async planTargetFilenames(
    audioFiles: string[],
    audiobook: AudiobookMetadata,
    renameConfig: { enabled: boolean; template: string } | undefined,
    logger: RMABLogger | null
  ): Promise<string[]> {
    const shouldRename = renameConfig?.enabled && renameConfig.template;
    const isMultiFile = audioFiles.length > 1;
    const duplicateBasenames = this.findDuplicateBasenames(audioFiles);
    const used = new Set<string>();
    if (shouldRename) {
      await logger?.info(`File renaming enabled with template: ${renameConfig.template}${isMultiFile ? ` (${audioFiles.length} files, indices will be appended)` : ''}`);
    } else if (duplicateBasenames.size > 0) {
      await logger?.info(`Detected ${duplicateBasenames.size} duplicate source filename(s); applying folder-aware naming to avoid collisions`);
    }
    return audioFiles.map((audioFile, i) => {
      if (!shouldRename) return this.buildSourceAwareFilename(audioFile, duplicateBasenames, used);
      const variables: TemplateVariables = {
        author: audiobook.author, title: audiobook.title, narrator: audiobook.narrator, asin: audiobook.asin,
        year: audiobook.year, series: audiobook.series, seriesPart: audiobook.seriesPart,
      };
      const name = buildRenamedFilename(renameConfig.template, variables, path.extname(audioFile), isMultiFile ? i + 1 : undefined);
      return this.makeUniqueFilename(name, used);
    });
  }

  private findDuplicateBasenames(files: string[]): Set<string> {
    const counts = new Map<string, number>();

    for (const file of files) {
      const basename = path.basename(file);
      counts.set(basename, (counts.get(basename) || 0) + 1);
    }

    return new Set(
      Array.from(counts.entries())
        .filter(([, count]) => count > 1)
        .map(([basename]) => basename)
    );
  }

  private buildSourceAwareFilename(
    sourcePath: string,
    duplicateBasenames: Set<string>,
    usedFilenames: Set<string>
  ): string {
    const basename = path.basename(sourcePath);
    const ext = path.extname(basename);
    const stem = path.basename(basename, ext);

    // Fit 255 bytes (#264); unchanged when it already fits
    let candidate = capFilenameBytes(stem, ext);

    // Preserve folder context for duplicate track names (e.g. CD1/Track01.mp3,
    // CD2/Track01.mp3) so each file keeps a unique target name.
    if (duplicateBasenames.has(basename) && !path.isAbsolute(sourcePath)) {
      const folder = path.dirname(sourcePath);
      if (folder !== '.') {
        const folderPrefix = folder
          .split(path.sep)
          .filter(Boolean)
          .map((segment) => this.sanitizePath(segment))
          .join('-');

        // Only the folder prefix is cut, so the track name and extension stay whole
        const trackPart = `-${candidate}`;
        if (folderPrefix && Buffer.byteLength(trackPart, 'utf8') < MAX_COMPONENT_BYTES) {
          candidate = capFilenameBytes(folderPrefix, trackPart);
        }
      }
    }

    return this.makeUniqueFilename(candidate, usedFilenames);
  }

  private makeUniqueFilename(filename: string, usedFilenames: Set<string>): string {
    if (!usedFilenames.has(filename)) {
      usedFilenames.add(filename);
      return filename;
    }

    const ext = path.extname(filename);
    const stem = path.basename(filename, ext);
    let suffix = 2;

    while (true) {
      const candidate = capFilenameBytes(stem, ` (${suffix})${ext}`);
      if (!usedFilenames.has(candidate)) {
        usedFilenames.add(candidate);
        return candidate;
      }
      suffix++;
    }
  }

  /**
   * Download cover art from URL or copy from local cache. An existing cover.jpg
   * is never replaced ('kept') and is not fetched for; an empty one is replaced. A warning is returned
   * when the cover was written but its permissions could not be set.
   */
  private async downloadCoverArt(url: string, targetDir: string): Promise<CoverPlacement> {
    const targetPath = path.join(targetDir, 'cover.jpg');

    try {
      if (await hasCover(targetPath)) {
        return { outcome: 'kept' };
      }
      // Cached thumbnail (plain file name inside the cache dir only)
      const cachedPath = cachedThumbnailPath(url);
      if (cachedPath) {
        const cover = await publishCover(targetPath, { file: cachedPath }, this.fileMode);
        moduleLogger.debug(`Cover art from cache ${path.basename(cachedPath)}: ${cover.outcome}`);
        return cover;
      } else if (isAllowedRemoteCoverUrl(url)) {
        // Known Audible/Amazon image host over https; every redirect hop must be one too
        const response = await axios.get(url, {
          responseType: 'arraybuffer',
          timeout: 30000,
          maxRedirects: MAX_COVER_ART_REDIRECTS,
          beforeRedirect: (redirect: { href?: string; protocol?: string; hostname?: string }) => {
            const next = redirect.href ?? `${redirect.protocol}//${redirect.hostname}/`;
            if (!isAllowedRemoteCoverUrl(next)) {
              throw new Error('Cover art redirected to a host that is not a known cover image host');
            }
          },
          maxContentLength: MAX_COVER_ART_BYTES,
          headers: { 'User-Agent': RMAB_USER_AGENT },
        });

        const data = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data);
        const cover = await publishCover(targetPath, { data }, this.fileMode);
        moduleLogger.debug(`Cover art from URL: ${cover.outcome}`);
        return cover;
      } else {
        throw new Error('Cover art URL is not a cached thumbnail or a known cover image host');
      }
    } catch (error) {
      moduleLogger.error('Failed to download cover art', { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  /**
   * Validate directory structure
   */
  async validate(basePath: string): Promise<ValidationResult> {
    const result: ValidationResult = {
      isValid: true,
      issues: [],
      path: basePath,
    };

    try {
      // Check if base path exists
      await fs.access(basePath);

      // Check if it's a directory
      const stats = await fs.stat(basePath);
      if (!stats.isDirectory()) {
        result.isValid = false;
        result.issues.push('Path is not a directory');
      }

      // Check if writable
      try {
        const testFile = path.join(basePath, '.test-write');
        await fs.writeFile(testFile, 'test');
        await fs.unlink(testFile);
      } catch {
        result.isValid = false;
        result.issues.push('Directory is not writable');
      }
    } catch (error) {
      result.isValid = false;
      result.issues.push(`Path does not exist or is not accessible: ${basePath}`);
    }

    return result;
  }

  /**
   * Organize ebook file into proper directory structure
   * Simplified compared to audiobooks - no metadata tagging, cover art, or chapter merging
   * Supports both direct file paths (Anna's Archive) and directories (indexer downloads)
   */
  async organizeEbook(
    downloadPath: string,
    metadata: { title: string; author: string; narrator?: string; asin?: string; year?: number; series?: string; seriesPart?: string },
    template: string,
    loggerConfig?: LoggerConfig,
    isIndexerDownload: boolean = false,
    renameConfig?: { enabled: boolean; template: string },
    placement?: PlacementOptions
  ): Promise<EbookOrganizationResult> {
    const logger = loggerConfig ? RMABLogger.forJob(loggerConfig.jobId, loggerConfig.context) : null;

    const result: EbookOrganizationResult = {
      success: false,
      targetPath: '',
      errors: [],
    };

    try {
      await logger?.info(`Organizing ebook: ${downloadPath}`);

      const ebookFormats = ORGANIZER_EBOOK_FORMATS;

      // Find ebook file (handle both file and directory cases)
      const { ebookFile, baseSourcePath, isFile, allEbookFiles, complete } = await this.findEbookFile(downloadPath, ebookFormats);
      result.inventory = {
        kind: 'ebook',
        files: allEbookFiles.map((f) => (isFile ? downloadPath : path.join(baseSourcePath, f))),
        complete,
      };

      if (!ebookFile) {
        throw new Error(`No ebook files found in download (looking for: ${ebookFormats.join(', ')})`);
      }

      // Build full path to source file
      const sourceFilePath = isFile ? downloadPath : path.join(baseSourcePath, ebookFile);
      result.sourceFile = sourceFilePath;
      await logger?.info(`Found ebook file: ${ebookFile}`);

      // Detect format from extension
      const ext = path.extname(ebookFile).toLowerCase().slice(1);
      result.format = ext;
      await logger?.info(`Detected ebook format: ${ext}`);

      // Build target directory using same template as audiobooks
      const targetDir = this.buildTargetPath(
        this.mediaDir,
        template,
        metadata.author,
        metadata.title,
        metadata.narrator,
        metadata.asin,
        metadata.year,
        metadata.series,
        metadata.seriesPart
      );

      await logger?.info(`Target directory: ${targetDir}`);

      // Create target directory
      await fs.mkdir(targetDir, { recursive: true, mode: this.dirMode });

      // Build target filename (apply rename template if enabled, otherwise sanitize source filename)
      const sourceFilename = path.basename(ebookFile);
      let targetFilename: string;
      if (renameConfig?.enabled && renameConfig.template) {
        const originalExt = path.extname(ebookFile);
        const variables: TemplateVariables = {
          author: metadata.author,
          title: metadata.title,
          narrator: metadata.narrator,
          asin: metadata.asin,
          year: metadata.year,
          series: metadata.series,
          seriesPart: metadata.seriesPart,
        };
        targetFilename = buildRenamedFilename(renameConfig.template, variables, originalExt);
        await logger?.info(`Renamed ebook file: ${sourceFilename} -> ${targetFilename}`);
      } else {
        // The 200-unit cap applies to the whole name, but cuts the stem only so the extension is kept (#474)
        const cleanName = this.cleanPathName(sourceFilename);
        const cleanExt = path.extname(cleanName);
        const fullStem = cleanName.slice(0, cleanName.length - cleanExt.length);
        const cutStem = capGraphemeUnits(fullStem, Math.max(0, PATH_NAME_UNITS - cleanExt.length));
        targetFilename = capFilenameBytes(cutStem === fullStem ? cutStem : cutStem.replace(/[ .]+$/, ''), cleanExt);
      }
      const targetPath = path.join(targetDir, targetFilename);

      const placed = await placeFile(sourceFilePath, targetPath, {
        fileMode: this.fileMode,
        compareExisting: placement?.compareExisting === true,
      });
      if (placed.warning) (result.permissionWarnings ??= []).push(placed.warning);
      result.record = {
        source: sourceFilePath,
        target: placed.target,
        status: placed.status,
        verified: isVerifiedStatus(placed.status),
        reason: placed.reason,
      };
      if (placed.status === 'failed') {
        throw new Error(`Failed to copy ebook ${targetFilename}: ${placed.reason}`);
      }
      if (placed.status === 'differs') {
        // Not a failure: the library keeps its own file, the source stays
        await logger?.warn(`Ebook not imported, left untouched: ${targetFilename} (${placed.reason})`);
        result.errors.push(`${targetFilename} not imported: ${placed.reason}`);
      } else {
        await logger?.info(
          placed.status === 'copied'
            ? `Copied ebook: ${targetFilename}`
            : `Ebook already exists at target, skipping copy: ${targetFilename}`
        );
      }

      // The source is never deleted here. Direct HTTP download files are removed
      // afterwards by the post-organize cleanup, behind the delete guard.
      if (isIndexerDownload) {
        await logger?.info(`Keeping source file for seeding: ${sourceFilename}`);
      }

      result.success = true;
      result.targetPath = targetDir;

      await logger?.info(`Ebook organization complete: ${targetFilename}`);

      return result;
    } catch (error) {
      await logger?.error(`Ebook organization failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      result.errors.push(error instanceof Error ? error.message : 'Unknown error');
      return result;
    }
  }

  /**
   * Find ebook file in download path (handles both single file and directory)
   */
  private async findEbookFile(
    downloadPath: string,
    ebookFormats: string[]
  ): Promise<{ ebookFile: string | null; baseSourcePath: string; isFile: boolean; allEbookFiles: string[]; complete: boolean }> {
    let ebookFile: string | null = null;
    let isFile = false;
    let allEbookFiles: string[] = [];
    let complete = true;

    try {
      const stats = await fs.stat(downloadPath);

      if (stats.isFile()) {
        // Handle single file case
        isFile = true;
        const ext = path.extname(downloadPath).toLowerCase().slice(1);

        if (ebookFormats.includes(ext)) {
          ebookFile = path.basename(downloadPath);
          allEbookFiles = [ebookFile];
        }
      } else {
        // Handle directory case - find ebook files inside
        const walk = await walkFiles(downloadPath);
        complete = walk.complete;

        // Filter to ebook files and sort by preference (epub > pdf > others)
        const ebookFiles = walk.files.filter(file => {
          const ext = path.extname(file).toLowerCase().slice(1);
          return ebookFormats.includes(ext);
        });

        if (ebookFiles.length > 0) {
          // Sort by format preference
          ebookFiles.sort((a, b) => {
            const extA = path.extname(a).toLowerCase().slice(1);
            const extB = path.extname(b).toLowerCase().slice(1);
            return ebookFormats.indexOf(extA) - ebookFormats.indexOf(extB);
          });

          ebookFile = ebookFiles[0];
          allEbookFiles = ebookFiles;
        }
      }
    } catch {
      // Path doesn't exist or inaccessible
    }

    return {
      ebookFile,
      baseSourcePath: downloadPath,
      isFile,
      allEbookFiles,
      complete,
    };
  }
}

/**
 * Get FileOrganizer instance configured from database settings
 * Reads media_dir, file_chmod, dir_chmod from database configuration
 */
export async function getFileOrganizer(): Promise<FileOrganizer> {
  const mediaDir = await getMediaDir();
  const tempDir = process.env.TEMP_DIR || '/tmp/readmeabook';

  // Read file/directory permission settings
  const { getConfigService } = await import('../services/config.service');
  const configService = getConfigService();
  const fileChmodStr = await configService.get('file_chmod') || '664';
  const dirChmodStr = await configService.get('dir_chmod') || '775';
  const fileMode = parseInt(fileChmodStr, 8);
  const dirMode = parseInt(dirChmodStr, 8);

  return new FileOrganizer(mediaDir, tempDir, fileMode, dirMode);
}

/**
 * Build audiobook path using template-based path building
 * Standalone function for use by other modules (e.g., fetch-ebook route, request-delete service)
 *
 * @param baseDir - Base directory for audiobooks (e.g., /media/audiobooks)
 * @param template - Path template string (e.g., "{author}/{title} {asin}")
 * @param variables - Object containing variable values (author, title, narrator, asin)
 * @returns Full path to audiobook directory
 *
 * @example
 * ```typescript
 * const path = buildAudiobookPath(
 *   '/media/audiobooks',
 *   '{author}/{title} {asin}',
 *   { author: 'Brandon Sanderson', title: 'Mistborn', asin: 'B002UZMLXM' }
 * );
 * // Returns: "/media/audiobooks/Brandon Sanderson/Mistborn B002UZMLXM"
 * ```
 */
export function buildAudiobookPath(
  baseDir: string,
  template: string,
  variables: { author: string; title: string; narrator?: string; asin?: string; year?: number; series?: string; seriesPart?: string }
): string {
  const templateVars: TemplateVariables = {
    author: variables.author,
    title: variables.title,
    narrator: variables.narrator,
    asin: variables.asin,
    year: variables.year,
    series: variables.series,
    seriesPart: variables.seriesPart,
  };

  const relativePath = substituteTemplate(template, templateVars);
  return path.join(baseDir, relativePath);
}
