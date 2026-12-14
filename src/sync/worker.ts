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

type AttemptOutcome<T> =
  | { kind: 'ok'; result: T }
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

  private async sleepUnlessAborted(ms: number): Promise<AbortStatus | null> {
    const abortStatus = this.checkAbortStatus();
    if (abortStatus !== null) {
      return abortStatus;
    }
    await this.sleep(ms);
    return null;
  }

  private async runWithTransientRetry<T>(params: {
    retryDelaysMs: readonly number[];
    operation: () => Promise<T>;
    onNonRetryableOrExhausted: (error: unknown, attempts: number) => AttemptOutcome<T>;
  }): Promise<AttemptOutcome<T>> {
    const maxAttempts = 1 + params.retryDelaysMs.length;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const abortStatus = this.checkAbortStatus();
      if (abortStatus !== null) {
        return { kind: 'aborted', status: abortStatus };
      }

      try {
        const result = await params.operation();
        return { kind: 'ok', result };
      } catch (error) {
        const delayMs = params.retryDelaysMs[attempt];
        if (error instanceof MiguUpstreamTransientError && delayMs !== undefined) {
          const preSleepAbort = await this.sleepUnlessAborted(delayMs);
          if (preSleepAbort !== null) {
            return { kind: 'aborted', status: preSleepAbort };
          }
          continue;
        }

        return params.onNonRetryableOrExhausted(error, attempt + 1);
      }
    }

    return { kind: 'failed' };
  }

  private matchTrackWithRetry(
    batchId: string,
    track: SourceTrack,
  ): Promise<AttemptOutcome<CatalogMatchResult>> {
    return this.runWithTransientRetry({
      retryDelaysMs: TRACK_RETRY_DELAYS_MS,
      operation: () => this.matcher.matchTrack(track),
      onNonRetryableOrExhausted: (error, attempts) => {
        this.logger.warn('track_match_failed', {
          batchId,
          title: track.title,
          attempts,
          error,
        });
        return { kind: 'failed' };
      },
    });
  }

  private addChunkWithRetry(
    batchId: string,
    chunkIndex: number,
    chunk: readonly string[],
  ): Promise<AttemptOutcome<Pick<AddSongToMyListResult, 'successNum' | 'fail2RepeatContentIdList'>>> {
    return this.runWithTransientRetry({
      retryDelaysMs: CHUNK_RETRY_DELAYS_MS,
      operation: () => this.addSongToMyList(this.targetPlaylistId, chunk),
      onNonRetryableOrExhausted: (error, attempts) => {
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

        this.logger.error('chunk_add_failed', {
          batchId,
          chunkIndex,
          chunkSize: chunk.length,
          attempts,
          error,
        });
        return { kind: 'failed' };
      },
    });
  }

  async processBatch(batch: SyncBatch): Promise<BatchProcessResult> {
    const startedAt = Date.now();
    let matchedCount = 0;
    let unmatchedCount = 0;

    const uniqueContentIds: string[] = [];
    const seenContentIds = new Set<string>();

    for (const [index, track] of batch.tracks.entries()) {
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

      if (index < batch.tracks.length - 1) {
        const abortStatus = await this.sleepUnlessAborted(computeTrackThrottleMs(this.random));
        if (abortStatus !== null) {
          return { status: abortStatus };
        }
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
        const abortStatus = await this.sleepUnlessAborted(CHUNK_THROTTLE_MS);
        if (abortStatus !== null) {
          return { status: abortStatus };
        }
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
