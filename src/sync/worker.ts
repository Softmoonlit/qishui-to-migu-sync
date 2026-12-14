import type {
  BatchCompletionSummary,
  SyncBatch,
} from '../domain/types.js';
import type { Logger } from '../logger.js';
import type { CatalogMatcher } from '../matching/matcher.js';
import type { AddSongToMyListResult } from '../migu/client.js';

export const SYNC_CHUNK_SIZE = 20;

export interface SyncWorkerOptions {
  matcher: Pick<CatalogMatcher, 'matchTrack'>;
  addSongToMyList: (
    playlistId: string,
    contentIds: readonly string[],
  ) => Promise<Pick<AddSongToMyListResult, 'successNum' | 'fail2RepeatContentIdList'>>;
  targetPlaylistId: string;
  logger: Logger;
  onBatchCompleted?: (completedAt: string) => void;
}

export class SyncWorker {
  private readonly matcher: Pick<CatalogMatcher, 'matchTrack'>;
  private readonly addSongToMyList: SyncWorkerOptions['addSongToMyList'];
  private readonly targetPlaylistId: string;
  private readonly logger: Logger;
  private readonly onBatchCompleted?: SyncWorkerOptions['onBatchCompleted'];

  constructor(options: SyncWorkerOptions) {
    this.matcher = options.matcher;
    this.addSongToMyList = options.addSongToMyList;
    this.targetPlaylistId = options.targetPlaylistId;
    this.logger = options.logger;
    this.onBatchCompleted = options.onBatchCompleted;
  }

  async processBatch(batch: SyncBatch): Promise<BatchCompletionSummary> {
    const startedAt = Date.now();
    let matchedCount = 0;
    let unmatchedCount = 0;

    const uniqueContentIds: string[] = [];
    const seenContentIds = new Set<string>();

    for (const track of batch.tracks) {
      try {
        const result = await this.matcher.matchTrack(track);
        if (result.matched) {
          matchedCount += 1;
          if (!seenContentIds.has(result.contentId)) {
            seenContentIds.add(result.contentId);
            uniqueContentIds.push(result.contentId);
          }
        } else {
          unmatchedCount += 1;
        }
      } catch (error) {
        unmatchedCount += 1;
        this.logger.warn('track_match_failed', {
          batchId: batch.batchId,
          title: track.title,
          error,
        });
      }
    }

    let addedCount = 0;
    let repeatSkippedCount = 0;

    for (let offset = 0; offset < uniqueContentIds.length; offset += SYNC_CHUNK_SIZE) {
      const chunk = uniqueContentIds.slice(offset, offset + SYNC_CHUNK_SIZE);
      const res = await this.addSongToMyList(this.targetPlaylistId, chunk);
      addedCount += res.successNum;
      repeatSkippedCount += res.fail2RepeatContentIdList.length;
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

    return summary;
  }
}
