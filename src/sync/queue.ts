import type { SourceTrack, SyncBatch } from '../domain/types.js';
import type { Logger } from '../logger.js';
import {
  deduplicateSourceTracks,
  generateBatchId,
  type SyncWorker,
} from './worker.js';

export interface EnqueueResult {
  batchId: string;
  receivedCount: number;
  skippedDuplicateBatch: boolean;
}

export interface SyncQueueOptions {
  worker: Pick<SyncWorker, 'processBatch'>;
  logger: Logger;
}

export class SyncQueue {
  private readonly worker: Pick<SyncWorker, 'processBatch'>;
  private readonly logger: Logger;
  private tail: Promise<void> = Promise.resolve();

  constructor(options: SyncQueueOptions) {
    this.worker = options.worker;
    this.logger = options.logger;
  }

  enqueue(tracks: readonly SourceTrack[]): EnqueueResult {
    const dedupedTracks = deduplicateSourceTracks(tracks);
    const batch: SyncBatch = {
      batchId: generateBatchId(),
      receivedCount: tracks.length,
      tracks: dedupedTracks,
    };

    this.tail = this.tail.then(async () => {
      try {
        await this.worker.processBatch(batch);
      } catch (error) {
        this.logger.error('batch_failed', {
          batchId: batch.batchId,
          error,
        });
      }
    });

    return {
      batchId: batch.batchId,
      receivedCount: tracks.length,
      skippedDuplicateBatch: false,
    };
  }

  async waitForIdle(): Promise<void> {
    await this.tail;
  }
}
