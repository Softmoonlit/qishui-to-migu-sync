import crypto from 'node:crypto';
import type { BatchProcessResult, SourceTrack, SyncBatch } from '../domain/types.js';
import type { Logger } from '../logger.js';
import { computeBatchHash } from './hash.js';

export interface EnqueueResult {
  batchId?: string;
  receivedCount: number;
  skippedDuplicateBatch: boolean;
}

export interface SyncBatchProcessor {
  processBatch(batch: SyncBatch): Promise<BatchProcessResult>;
}

export interface SyncQueueOptions {
  worker: SyncBatchProcessor;
  logger: Logger;
  isShuttingDown?: () => boolean;
}

interface QueuedBatch extends SyncBatch {
  hash: string;
}

function normalizeTrackField(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function buildTrackDedupKey(track: SourceTrack): string {
  const normTitle = normalizeTrackField(track.title);
  const normArtists = Array.from(
    new Set(
      track.artists
        .map((artist) => normalizeTrackField(artist))
        .filter((artist) => artist.length > 0),
    ),
  ).sort();
  return `${normTitle}\u0000${normArtists.join('\u0001')}`;
}

export function deduplicateSourceTracks(tracks: readonly SourceTrack[]): SourceTrack[] {
  const seen = new Set<string>();
  const result: SourceTrack[] = [];

  for (const track of tracks) {
    const key = buildTrackDedupKey(track);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(track);
  }

  return result;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function generateBatchId(now: Date = new Date()): string {
  const yyyy = String(now.getUTCFullYear());
  const mm = pad2(now.getUTCMonth() + 1);
  const dd = pad2(now.getUTCDate());
  const hh = pad2(now.getUTCHours());
  const mi = pad2(now.getUTCMinutes());
  const ss = pad2(now.getUTCSeconds());
  const randHex = crypto.randomBytes(2).toString('hex');
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}-${randHex}`;
}

export class SyncQueue {
  private readonly worker: SyncBatchProcessor;
  private readonly logger: Logger;
  private readonly isShuttingDown: () => boolean;
  private activeBatch: QueuedBatch | null = null;
  private pendingBatch: QueuedBatch | null = null;
  private lastCompletedHash: string | null = null;
  private drainPromise: Promise<void> | null = null;

  constructor(options: SyncQueueOptions) {
    this.worker = options.worker;
    this.logger = options.logger;
    this.isShuttingDown = options.isShuttingDown ?? (() => false);
  }

  enqueue(tracks: readonly SourceTrack[]): EnqueueResult {
    if (this.isShuttingDown()) {
      this.pendingBatch = null;
      return {
        receivedCount: tracks.length,
        skippedDuplicateBatch: false,
      };
    }

    const dedupedTracks = deduplicateSourceTracks(tracks);
    const batchHash = computeBatchHash(dedupedTracks);

    if (
      batchHash === this.lastCompletedHash ||
      batchHash === this.activeBatch?.hash ||
      batchHash === this.pendingBatch?.hash
    ) {
      return {
        receivedCount: tracks.length,
        skippedDuplicateBatch: true,
      };
    }

    const batch: QueuedBatch = {
      batchId: generateBatchId(),
      hash: batchHash,
      tracks: dedupedTracks,
    };

    if (this.activeBatch === null) {
      this.activeBatch = batch;
      this.drainPromise = Promise.resolve().then(() => this.drainLoop());
    } else {
      if (this.pendingBatch !== null) {
        this.logger.info('batch_pending_replaced', {
          activeBatchId: this.activeBatch.batchId,
          replacedBatchId: this.pendingBatch.batchId,
          newBatchId: batch.batchId,
        });
      }
      this.pendingBatch = batch;
    }

    return {
      batchId: batch.batchId,
      receivedCount: tracks.length,
      skippedDuplicateBatch: false,
    };
  }

  clearPending(): void {
    this.pendingBatch = null;
  }

  async waitForIdle(): Promise<void> {
    while (this.drainPromise !== null) {
      await this.drainPromise;
    }
  }

  private async drainLoop(): Promise<void> {
    try {
      while (this.activeBatch !== null) {
        const current = this.activeBatch;
        let result: BatchProcessResult;
        try {
          result = await this.worker.processBatch({
            batchId: current.batchId,
            tracks: current.tracks,
          });
        } catch (error) {
          this.logger.error('batch_failed', {
            batchId: current.batchId,
            error,
          });
          this.activeBatch = null;
          this.promotePendingIfReady();
          continue;
        }

        if (result.status === 'completed') {
          this.lastCompletedHash = current.hash;
          this.activeBatch = null;
          this.promotePendingIfReady();
          continue;
        }

        // aborted_auth_expired / aborted_shutdown:
        // preserve lastCompletedHash and clear pendingBatch
        this.activeBatch = null;
        this.pendingBatch = null;
        break;
      }
    } finally {
      this.drainPromise = null;
    }
  }

  private promotePendingIfReady(): void {
    if (this.pendingBatch !== null && !this.isShuttingDown()) {
      this.activeBatch = this.pendingBatch;
      this.pendingBatch = null;
    }
  }
}
