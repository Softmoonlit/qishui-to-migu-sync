import crypto from 'node:crypto';
import type { SourceTrack, SyncBatch } from '../domain/types.js';
import type { Logger } from '../logger.js';
import type { SyncWorker } from './worker.js';

export interface EnqueueResult {
  batchId: string;
  receivedCount: number;
  skippedDuplicateBatch: boolean;
}

export interface SyncQueueOptions {
  worker: Pick<SyncWorker, 'processBatch'>;
  logger: Logger;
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
