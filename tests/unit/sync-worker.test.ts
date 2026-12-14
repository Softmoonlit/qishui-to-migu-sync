import { describe, expect, it, vi } from 'vitest';
import type { CatalogMatchResult, SourceTrack } from '../../src/domain/types.js';
import { createLogger } from '../../src/logger.js';
import { SyncQueue } from '../../src/sync/queue.js';
import {
  SyncWorker,
  deduplicateSourceTracks,
  generateBatchId,
} from '../../src/sync/worker.js';

function createCapturingLogger() {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    format: 'json',
    stdout: (line) => stdoutLines.push(line),
    stderr: (line) => stderrLines.push(line),
  });
  return { logger, stdoutLines, stderrLines };
}

describe('deduplicateSourceTracks and generateBatchId', () => {
  it('deduplicates tracks by normalized title and sorted normalized artists while preserving first occurrence', () => {
    const input: SourceTrack[] = [
      { title: '春庭雪', artists: ['等什么君'] },
      { title: '  春庭雪  ', artists: ['等什么君'] },
      { title: 'Hello   World', artists: ['Bob', 'Alice'] },
      { title: 'hello world', artists: ['alice', ' bob '] },
      { title: '春庭雪（DJ版）', artists: ['等什么君'] },
      { title: '稻香', artists: ['周杰伦', ''] },
      { title: '稻香', artists: ['周杰伦'] },
    ];

    const deduped = deduplicateSourceTracks(input);
    expect(deduped).toEqual([
      { title: '春庭雪', artists: ['等什么君'] },
      { title: 'Hello   World', artists: ['Bob', 'Alice'] },
      { title: '春庭雪（DJ版）', artists: ['等什么君'] },
      { title: '稻香', artists: ['周杰伦', ''] },
    ]);
  });

  it('generates batchId in YYYYMMDD-HHmmss-<4 hex> format', () => {
    const fixed = new Date('2026-12-14T13:05:09.000Z');
    const batchId = generateBatchId(fixed);
    expect(batchId).toMatch(/^20261214-130509-[0-9a-f]{4}$/);
  });
});

describe('SyncWorker', () => {
  it('matches tracks serially (concurrency = 1), deduplicates contentIds in order, chunks 45 into 20+20+5, and logs batch_completed', async () => {
    const { logger, stdoutLines } = createCapturingLogger();
    let inFlightMatches = 0;
    let maxConcurrentMatches = 0;

    // 48 tracks: 45 unique contentIds + 2 duplicate contentIds + 1 unmatched
    const tracks: SourceTrack[] = [];
    for (let i = 1; i <= 45; i += 1) {
      tracks.push({ title: `Track ${i}`, artists: [`Artist ${i}`] });
    }
    tracks.push({ title: 'Dup A', artists: ['Artist 1'] }); // maps to contentId 1
    tracks.push({ title: 'Dup B', artists: ['Artist 2'] }); // maps to contentId 2
    tracks.push({ title: 'No Match', artists: ['Unknown'] });

    const matchTrack = vi.fn(async (track: SourceTrack): Promise<CatalogMatchResult> => {
      inFlightMatches += 1;
      maxConcurrentMatches = Math.max(maxConcurrentMatches, inFlightMatches);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlightMatches -= 1;

      if (track.title === 'No Match') {
        return { matched: false, coreTitle: 'No Match', reason: 'empty_search' };
      }
      if (track.title === 'Dup A') {
        return {
          matched: true,
          coreTitle: 'Dup A',
          contentId: '600547019230000001',
          songName: 'Track 1',
          singers: ['Artist 1'],
        };
      }
      if (track.title === 'Dup B') {
        return {
          matched: true,
          coreTitle: 'Dup B',
          contentId: '600547019230000002',
          songName: 'Track 2',
          singers: ['Artist 2'],
        };
      }
      const num = Number(track.title.replace('Track ', ''));
      const contentId = `600547019230${String(num).padStart(6, '0')}`;
      return {
        matched: true,
        coreTitle: track.title,
        contentId,
        songName: track.title,
        singers: track.artists,
      };
    });

    const receivedChunks: string[][] = [];
    const addSongToMyList = vi.fn(async (playlistId: string, contentIds: readonly string[]) => {
      expect(playlistId).toBe('237996173');
      receivedChunks.push([...contentIds]);
      if (receivedChunks.length === 1) {
        return {
          successNum: 18,
          fail2RepeatContentIdList: [contentIds[0]!, contentIds[1]!],
        };
      }
      if (receivedChunks.length === 2) {
        return {
          successNum: 20,
          fail2RepeatContentIdList: [],
        };
      }
      return {
        successNum: 4,
        fail2RepeatContentIdList: [contentIds[0]!],
      };
    });

    const onBatchCompleted = vi.fn();

    const worker = new SyncWorker({
      matcher: { matchTrack },
      addSongToMyList,
      targetPlaylistId: '237996173',
      logger,
      onBatchCompleted,
    });

    const summary = await worker.processBatch({
      batchId: '20261214-130509-abcd',
      receivedCount: 48,
      tracks,
    });

    expect(maxConcurrentMatches).toBe(1);
    expect(matchTrack).toHaveBeenCalledTimes(48);
    expect(addSongToMyList).toHaveBeenCalledTimes(3);
    expect(receivedChunks.map((chunk) => chunk.length)).toEqual([20, 20, 5]);
    expect(receivedChunks[0]?.[0]).toBe('600547019230000001');
    expect(receivedChunks[2]?.[4]).toBe('600547019230000045');

    expect(summary).toMatchObject({
      batchId: '20261214-130509-abcd',
      totalTracks: 48,
      matchedCount: 47,
      unmatchedCount: 1,
      uniqueContentIds: 45,
      addedCount: 42,
      repeatSkippedCount: 3,
    });
    expect(typeof summary.durationMs).toBe('number');
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);

    expect(onBatchCompleted).toHaveBeenCalledTimes(1);
    const [completedAt] = onBatchCompleted.mock.calls[0]!;
    expect(completedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const completedLogs = stdoutLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'batch_completed');
    expect(completedLogs).toHaveLength(1);
    expect(completedLogs[0]).toMatchObject({
      level: 'info',
      event: 'batch_completed',
      batchId: '20261214-130509-abcd',
      totalTracks: 48,
      matchedCount: 47,
      unmatchedCount: 1,
      uniqueContentIds: 45,
      addedCount: 42,
      repeatSkippedCount: 3,
    });
    expect(typeof completedLogs[0]?.durationMs).toBe('number');
  });

  it('completes normally without calling addSongToMyList when no track matches', async () => {
    const { logger, stdoutLines } = createCapturingLogger();
    const matchTrack = vi.fn().mockResolvedValue({
      matched: false,
      coreTitle: 'Missing Song',
      reason: 'empty_search',
    } satisfies CatalogMatchResult);
    const addSongToMyList = vi.fn();
    const onBatchCompleted = vi.fn();

    const worker = new SyncWorker({
      matcher: { matchTrack },
      addSongToMyList,
      targetPlaylistId: '237996173',
      logger,
      onBatchCompleted,
    });

    const summary = await worker.processBatch({
      batchId: '20261214-130509-0000',
      receivedCount: 2,
      tracks: [
        { title: 'Missing 1', artists: [] },
        { title: 'Missing 2', artists: [] },
      ],
    });

    expect(addSongToMyList).not.toHaveBeenCalled();
    expect(onBatchCompleted).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      batchId: '20261214-130509-0000',
      totalTracks: 2,
      matchedCount: 0,
      unmatchedCount: 2,
      uniqueContentIds: 0,
      addedCount: 0,
      repeatSkippedCount: 0,
    });

    const completedLogs = stdoutLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'batch_completed');
    expect(completedLogs).toHaveLength(1);
  });
});

describe('SyncQueue', () => {
  it('returns immediately on enqueue and runs batches serially without blocking caller', async () => {
    const { logger } = createCapturingLogger();
    const order: string[] = [];

    const processBatch = vi.fn(async (batch: { batchId: string; tracks: SourceTrack[] }) => {
      order.push(`start:${batch.tracks[0]?.title}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
      order.push(`end:${batch.tracks[0]?.title}`);
      return {
        batchId: batch.batchId,
        totalTracks: batch.tracks.length,
        matchedCount: 0,
        unmatchedCount: batch.tracks.length,
        uniqueContentIds: 0,
        addedCount: 0,
        repeatSkippedCount: 0,
        durationMs: 25,
      };
    });

    const queue = new SyncQueue({
      worker: { processBatch },
      logger,
    });

    const startTime = Date.now();
    const r1 = queue.enqueue([
      { title: 'Song A', artists: ['Artist A'] },
      { title: 'Song A', artists: ['Artist A'] },
    ]);
    const r2 = queue.enqueue([{ title: 'Song B', artists: ['Artist B'] }]);
    const enqueueElapsed = Date.now() - startTime;

    expect(enqueueElapsed).toBeLessThan(20);
    expect(r1.receivedCount).toBe(2);
    expect(r1.skippedDuplicateBatch).toBe(false);
    expect(r1.batchId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(r2.receivedCount).toBe(1);

    await queue.waitForIdle();

    expect(processBatch).toHaveBeenCalledTimes(2);
    expect(processBatch.mock.calls[0]?.[0]?.tracks).toHaveLength(1);
    expect(order).toEqual(['start:Song A', 'end:Song A', 'start:Song B', 'end:Song B']);
  });
});
