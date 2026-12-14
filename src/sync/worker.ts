import type {
  BatchCompletionSummary,
  BatchProcessResult,
  CatalogMatchResult,
  SourceTrack,
  SyncBatch,
} from '../domain/types.js';
import type { Logger } from '../logger.js';
import type { CatalogMatcher } from '../matching/matcher.js';
import {
  MiguAuthExpiredError,
  MiguUpstreamTransientError,
  type AddSongToMyListResult,
} from '../migu/client.js';

export const SYNC_CHUNK_SIZE = 20;
export const TRACK_RETRY_DELAYS_MS = [1_000, 3_000] as const;
export const CHUNK_RETRY_DELAYS_MS = [2_000, 5_000] as const;
export const TRACK_THROTTLE_MIN_MS = 300;
export const TRACK_THROTTLE_MAX_MS = 500;
export const CHUNK_THROTTLE_MS = 500;

export type SleepFn = (ms: number) => Promise<void>;

export interface SyncWorkerOptions {
  matcher: Pick<CatalogMatcher, 'matchTrack'>;
  addSongToMyList: (
    playlistId: string,
    contentIds: readonly string[],
  ) => Promise<Pick<AddSongToMyListResult, 'successNum' | 'fail2RepeatContentIdList'>>;
  targetPlaylistId: string;
  logger: Logger;
  onBatchCompleted?: (completedAt: string) => void;
  isAuthExpired?: () => boolean;
  isShuttingDown?: () => boolean;
  onAuthExpired?: (error: MiguAuthExpiredError) => void;
  sleep?: SleepFn;
  random?: () => number;
}

type AbortStatus = 'aborted_auth_expired' | 'aborted_shutdown';

type TrackAttemptOutcome =
  | { kind: 'ok'; result: CatalogMatchResult }
  | { kind: 'failed' }
  | { kind: 'aborted'; status: AbortStatus };

type ChunkAttemptOutcome =
  | {
      kind: 'ok';
      result: Pick<AddSongToMyListResult, 'successNum' | 'fail2RepeatContentIdList'>;
    }
  | { kind: 'failed' }
  | { kind: 'aborted'; status: AbortStatus };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeTrackThrottleMs(random: () => number): number {
  const clamped = Math.min(1, Math.max(0, random()));
  return (
    TRACK_THROTTLE_MIN_MS +
    Math.round(clamped * (TRACK_THROTTLE_MAX_MS - TRACK_THROTTLE_MIN_MS))
  );
}

export class SyncWorker {
  private readonly matcher: Pick<CatalogMatcher, 'matchTrack'>;
  private readonly addSongToMyList: SyncWorkerOptions['addSongToMyList'];
  private readonly targetPlaylistId: string;
  private readonly logger: Logger;
  private readonly onBatchCompleted?: SyncWorkerOptions['onBatchCompleted'];
  private readonly isAuthExpired: () => boolean;
  private readonly isShuttingDown: () => boolean;
  private readonly onAuthExpired?: SyncWorkerOptions['onAuthExpired'];
  private readonly sleep: SleepFn;
  private readonly random: () => number;

  constructor(options: SyncWorkerOptions) {
    this.matcher = options.matcher;
    this.addSongToMyList = options.addSongToMyList;
    this.targetPlaylistId = options.targetPlaylistId;
    this.logger = options.logger;
    this.onBatchCompleted = options.onBatchCompleted;
    this.isAuthExpired = options.isAuthExpired ?? (() => false);
    this.isShuttingDown = options.isShuttingDown ?? (() => false);
    this.onAuthExpired = options.onAuthExpired;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  private checkAbortStatus(): AbortStatus | null {
    if (this.isAuthExpired()) {
      return 'aborted_auth_expired';
    }
    if (this.isShuttingDown()) {
      return 'aborted_shutdown';
    }
    return null;
  }

  private async matchTrackWithRetry(
    batchId: string,
    track: SourceTrack,
  ): Promise<TrackAttemptOutcome> {
    const maxAttempts = 1 + TRACK_RETRY_DELAYS_MS.length;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const abortStatus = this.checkAbortStatus();
      if (abortStatus !== null) {
        return { kind: 'aborted', status: abortStatus };
      }

      try {
        const result = await this.matcher.matchTrack(track);
        return { kind: 'ok', result };
      } catch (error) {
        const canRetry =
          error instanceof MiguUpstreamTransientError && attempt < TRACK_RETRY_DELAYS_MS.length;
        if (canRetry) {
          const delayMs = TRACK_RETRY_DELAYS_MS[attempt]!;
          const preSleepAbort = this.checkAbortStatus();
          if (preSleepAbort !== null) {
            return { kind: 'aborted', status: preSleepAbort };
          }
          await this.sleep(delayMs);
          continue;
        }

        this.logger.warn('track_match_failed', {
          batchId,
          title: track.title,
          attempts: attempt + 1,
          error,
        });
        return { kind: 'failed' };
      }
    }

    return { kind: 'failed' };
  }

  private async addChunkWithRetry(
    batchId: string,
    chunkIndex: number,
    chunk: readonly string[],
  ): Promise<ChunkAttemptOutcome> {
    const maxAttempts = 1 + CHUNK_RETRY_DELAYS_MS.length;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const abortStatus = this.checkAbortStatus();
      if (abortStatus !== null) {
        return { kind: 'aborted', status: abortStatus };
      }

      try {
        const result = await this.addSongToMyList(this.targetPlaylistId, chunk);
        return { kind: 'ok', result };
      } catch (error) {
        if (error instanceof MiguAuthExpiredError) {
          this.onAuthExpired?.(error);
          this.logger.error('batch_aborted_auth_expired', {
            batchId,
            chunkIndex,
            chunkSize: chunk.length,
            code: error.code,
            statusCode: error.statusCode,
            reason: error.message,
          });
          return { kind: 'aborted', status: 'aborted_auth_expired' };
        }

        const canRetry =
          error instanceof MiguUpstreamTransientError && attempt < CHUNK_RETRY_DELAYS_MS.length;
        if (canRetry) {
          const delayMs = CHUNK_RETRY_DELAYS_MS[attempt]!;
          const preSleepAbort = this.checkAbortStatus();
          if (preSleepAbort !== null) {
            return { kind: 'aborted', status: preSleepAbort };
          }
          await this.sleep(delayMs);
          continue;
        }

        this.logger.error('chunk_add_failed', {
          batchId,
          chunkIndex,
          chunkSize: chunk.length,
          attempts: attempt + 1,
          error,
        });
        return { kind: 'failed' };
      }
    }

    return { kind: 'failed' };
  }

  async processBatch(batch: SyncBatch): Promise<BatchProcessResult> {
    const startedAt = Date.now();
    let matchedCount = 0;
    let unmatchedCount = 0;

    const uniqueContentIds: string[] = [];
    const seenContentIds = new Set<string>();

    for (let i = 0; i < batch.tracks.length; i += 1) {
      const track = batch.tracks[i]!;
      const outcome = await this.matchTrackWithRetry(batch.batchId, track);

      if (outcome.kind === 'aborted') {
        return { status: outcome.status };
      }

      if (outcome.kind === 'ok' && outcome.result.matched) {
        matchedCount += 1;
        if (!seenContentIds.has(outcome.result.contentId)) {
          seenContentIds.add(outcome.result.contentId);
          uniqueContentIds.push(outcome.result.contentId);
        }
      } else {
        unmatchedCount += 1;
      }

      if (i < batch.tracks.length - 1) {
        const abortStatus = this.checkAbortStatus();
        if (abortStatus !== null) {
          return { status: abortStatus };
        }
        await this.sleep(computeTrackThrottleMs(this.random));
      }
    }

    let addedCount = 0;
    let repeatSkippedCount = 0;
    const totalChunks = Math.ceil(uniqueContentIds.length / SYNC_CHUNK_SIZE);

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const offset = chunkIndex * SYNC_CHUNK_SIZE;
      const chunk = uniqueContentIds.slice(offset, offset + SYNC_CHUNK_SIZE);
      const outcome = await this.addChunkWithRetry(batch.batchId, chunkIndex, chunk);

      if (outcome.kind === 'aborted') {
        return { status: outcome.status };
      }

      if (outcome.kind === 'ok') {
        addedCount += outcome.result.successNum;
        repeatSkippedCount += outcome.result.fail2RepeatContentIdList.length;
      }

      if (chunkIndex < totalChunks - 1) {
        const abortStatus = this.checkAbortStatus();
        if (abortStatus !== null) {
          return { status: abortStatus };
        }
        await this.sleep(CHUNK_THROTTLE_MS);
      }
    }

    const durationMs = Date.now() - startedAt;
    const summary: BatchCompletionSummary = {
      batchId: batch.batchId,
      totalTracks: batch.tracks.length,
      matchedCount,
      unmatchedCount,
      uniqueContentIds: uniqueContentIds.length,
      addedCount,
      repeatSkippedCount,
      durationMs,
    };

    const completedAt = new Date().toISOString();
    this.onBatchCompleted?.(completedAt);

    this.logger.info('batch_completed', {
      batchId: summary.batchId,
      totalTracks: summary.totalTracks,
      matchedCount: summary.matchedCount,
      unmatchedCount: summary.unmatchedCount,
      uniqueContentIds: summary.uniqueContentIds,
      addedCount: summary.addedCount,
      repeatSkippedCount: summary.repeatSkippedCount,
      durationMs: summary.durationMs,
    });

    return { status: 'completed', summary };
  }
}
