import { describe, expect, it, vi } from 'vitest';
import type { BatchProcessResult, CatalogMatchResult, SourceTrack, SyncBatch } from '../../src/domain/types.js';
import { createLogger } from '../../src/logger.js';
import {
  MiguAuthExpiredError,
  MiguUpstreamTransientError,
  UpstreamTimeoutError,
} from '../../src/migu/client.js';
import {
  SyncQueue,
  deduplicateSourceTracks,
  generateBatchId,
} from '../../src/sync/queue.js';
import { SyncWorker } from '../../src/sync/worker.js';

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
  it('matches tracks serially (concurrency = 1), applies 300~500ms track throttle and 500ms chunk throttle, chunks 45 into 20+20+5, and logs batch_completed', async () => {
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

    const sleepCalls: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      sleepCalls.push(ms);
    });
    const random = vi.fn(() => 0.5); // 400ms jitter

    const matchTrack = vi.fn(async (track: SourceTrack): Promise<CatalogMatchResult> => {
      inFlightMatches += 1;
      maxConcurrentMatches = Math.max(maxConcurrentMatches, inFlightMatches);
      await Promise.resolve();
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
      sleep,
      random,
    });

    const result = await worker.processBatch({
      batchId: '20261214-130509-abcd',
      tracks,
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') {
      throw new Error('Expected completed status');
    }

    expect(maxConcurrentMatches).toBe(1);
    expect(matchTrack).toHaveBeenCalledTimes(48);
    expect(addSongToMyList).toHaveBeenCalledTimes(3);
    expect(receivedChunks.map((chunk) => chunk.length)).toEqual([20, 20, 5]);
    expect(receivedChunks[0]?.[0]).toBe('600547019230000001');
    expect(receivedChunks[2]?.[4]).toBe('600547019230000045');

    // 47 track sleeps (between 48 tracks) + 2 chunk sleeps (between 3 chunks)
    expect(sleepCalls).toHaveLength(47 + 2);
    const trackSleeps = sleepCalls.slice(0, 47);
    const chunkSleeps = sleepCalls.slice(47);
    expect(trackSleeps.every((ms) => ms >= 300 && ms <= 500)).toBe(true);
    expect(chunkSleeps).toEqual([500, 500]);

    expect(result.summary).toMatchObject({
      batchId: '20261214-130509-abcd',
      totalTracks: 48,
      matchedCount: 47,
      unmatchedCount: 1,
      uniqueContentIds: 45,
      addedCount: 42,
      repeatSkippedCount: 3,
    });
    expect(typeof result.summary.durationMs).toBe('number');
    expect(result.summary.durationMs).toBeGreaterThanOrEqual(0);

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
      sleep: async () => {},
    });

    const result = await worker.processBatch({
      batchId: '20261214-130509-0000',
      tracks: [
        { title: 'Missing 1', artists: [] },
        { title: 'Missing 2', artists: [] },
      ],
    });

    expect(addSongToMyList).not.toHaveBeenCalled();
    expect(onBatchCompleted).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('completed');
    if (result.status !== 'completed') {
      throw new Error('Expected completed status');
    }
    expect(result.summary).toMatchObject({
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

  it('retries single track transient errors with 1s and 3s backoff and succeeds on 3rd attempt', async () => {
    const { logger } = createCapturingLogger();
    const sleepCalls: number[] = [];

    let attempts = 0;
    const matchTrack = vi.fn(async (): Promise<CatalogMatchResult> => {
      attempts += 1;
      if (attempts <= 2) {
        throw new MiguUpstreamTransientError('HTTP 503', { statusCode: 503 });
      }
      return {
        matched: true,
        coreTitle: '稻香',
        contentId: '600547019230000001',
        songName: '稻香',
        singers: ['周杰伦'],
      };
    });

    const addSongToMyList = vi.fn().mockResolvedValue({
      successNum: 1,
      fail2RepeatContentIdList: [],
    });

    const worker = new SyncWorker({
      matcher: { matchTrack },
      addSongToMyList,
      targetPlaylistId: '237996173',
      logger,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const result = await worker.processBatch({
      batchId: '20261214-130509-1111',
      tracks: [{ title: '稻香', artists: ['周杰伦'] }],
    });

    expect(result.status).toBe('completed');
    expect(matchTrack).toHaveBeenCalledTimes(3);
    expect(sleepCalls).toEqual([1000, 3000]);
    expect(addSongToMyList).toHaveBeenCalledTimes(1);
    expect(addSongToMyList).toHaveBeenCalledWith('237996173', ['600547019230000001']);
  });

  it('skips track after 3 consecutive timeouts with WARN log and continues processing remaining tracks', async () => {
    const { logger, stderrLines } = createCapturingLogger();
    const sleepCalls: number[] = [];

    const matchTrack = vi.fn(async (track: SourceTrack): Promise<CatalogMatchResult> => {
      if (track.title === 'Timeout Song') {
        throw new UpstreamTimeoutError('searchSong', 15000);
      }
      return {
        matched: true,
        coreTitle: track.title,
        contentId: '600547019230000002',
        songName: track.title,
        singers: track.artists,
      };
    });

    const addSongToMyList = vi.fn().mockResolvedValue({
      successNum: 1,
      fail2RepeatContentIdList: [],
    });

    const worker = new SyncWorker({
      matcher: { matchTrack },
      addSongToMyList,
      targetPlaylistId: '237996173',
      logger,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      random: () => 0, // 300ms min jitter
    });

    const result = await worker.processBatch({
      batchId: '20261214-130509-2222',
      tracks: [
        { title: 'Timeout Song', artists: ['A'] },
        { title: 'Good Song', artists: ['B'] },
      ],
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') {
      throw new Error('Expected completed status');
    }
    expect(result.summary.matchedCount).toBe(1);
    expect(result.summary.unmatchedCount).toBe(1);
    expect(result.summary.addedCount).toBe(1);
    expect(matchTrack).toHaveBeenCalledTimes(4); // 3 for Timeout Song + 1 for Good Song
    expect(sleepCalls).toEqual([1000, 3000, 300]); // 2 retries + 1 inter-track throttle

    const warnLogs = stderrLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.level === 'warn' && entry.event === 'track_match_failed');
    expect(warnLogs).toHaveLength(1);
  });

  it('aborts track loop before starting next track when miguAuth becomes expired or shutting down', async () => {
    const { logger } = createCapturingLogger();
    let authExpired = false;

    const matchTrack = vi.fn(async (track: SourceTrack): Promise<CatalogMatchResult> => {
      authExpired = true;
      return {
        matched: true,
        coreTitle: track.title,
        contentId: '600547019230000001',
        songName: track.title,
        singers: track.artists,
      };
    });
    const addSongToMyList = vi.fn();
    const onBatchCompleted = vi.fn();

    const worker = new SyncWorker({
      matcher: { matchTrack },
      addSongToMyList,
      targetPlaylistId: '237996173',
      logger,
      onBatchCompleted,
      isAuthExpired: () => authExpired,
      sleep: async () => {},
    });

    const result = await worker.processBatch({
      batchId: '20261214-130509-3333',
      tracks: [
        { title: 'Track 1', artists: ['A'] },
        { title: 'Track 2', artists: ['B'] },
      ],
    });

    expect(result.status).toBe('aborted_auth_expired');
    expect(matchTrack).toHaveBeenCalledTimes(1);
    expect(addSongToMyList).not.toHaveBeenCalled();
    expect(onBatchCompleted).not.toHaveBeenCalled();
  });

  it('retries chunk transient errors with 2s and 5s backoff, logs ERROR after 3 failures without marking auth expired', async () => {
    const { logger, stderrLines } = createCapturingLogger();
    const sleepCalls: number[] = [];

    const tracks: SourceTrack[] = [];
    for (let i = 1; i <= 21; i += 1) {
      tracks.push({ title: `Song ${i}`, artists: ['Singer'] });
    }

    const matchTrack = vi.fn(async (track: SourceTrack): Promise<CatalogMatchResult> => {
      const num = Number(track.title.replace('Song ', ''));
      return {
        matched: true,
        coreTitle: track.title,
        contentId: `600547019230${String(num).padStart(6, '0')}`,
        songName: track.title,
        singers: track.artists,
      };
    });

    let chunk1Calls = 0;
    const addSongToMyList = vi.fn(async (_playlistId: string, contentIds: readonly string[]) => {
      if (contentIds.length === 20) {
        chunk1Calls += 1;
        throw new MiguUpstreamTransientError('Upstream busy 199999', { code: '199999' });
      }
      return {
        successNum: contentIds.length,
        fail2RepeatContentIdList: [],
      };
    });

    const onAuthExpired = vi.fn();
    const onBatchCompleted = vi.fn();

    const worker = new SyncWorker({
      matcher: { matchTrack },
      addSongToMyList,
      targetPlaylistId: '237996173',
      logger,
      onAuthExpired,
      onBatchCompleted,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      random: () => 1, // 500ms max jitter
    });

    const result = await worker.processBatch({
      batchId: '20261214-130509-4444',
      tracks,
    });

    expect(result.status).toBe('completed');
    expect(chunk1Calls).toBe(3); // 1 initial + 2 retries
    expect(onAuthExpired).not.toHaveBeenCalled();
    expect(onBatchCompleted).toHaveBeenCalledTimes(1);

    // 20 track throttles (500ms each) + chunk1 retries [2000, 5000] + 1 inter-chunk throttle [500]
    expect(sleepCalls.slice(20)).toEqual([2000, 5000, 500]);

    const errorLogs = stderrLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.level === 'error' && entry.event === 'chunk_add_failed');
    expect(errorLogs).toHaveLength(1);
  });

  it('immediately aborts remaining chunks on MiguAuthExpiredError, triggers onAuthExpired, and skips onBatchCompleted', async () => {
    const { logger, stderrLines } = createCapturingLogger();
    const tracks: SourceTrack[] = [];
    for (let i = 1; i <= 45; i += 1) {
      tracks.push({ title: `Song ${i}`, artists: ['Singer'] });
    }

    const matchTrack = vi.fn(async (track: SourceTrack): Promise<CatalogMatchResult> => {
      const num = Number(track.title.replace('Song ', ''));
      return {
        matched: true,
        coreTitle: track.title,
        contentId: `600547019230${String(num).padStart(6, '0')}`,
        songName: track.title,
        singers: track.artists,
      };
    });

    let chunkCall = 0;
    const addSongToMyList = vi.fn(async () => {
      chunkCall += 1;
      if (chunkCall === 1) {
        return { successNum: 20, fail2RepeatContentIdList: [] };
      }
      throw new MiguAuthExpiredError('Migu auth expired (code=290001)', { code: '290001' });
    });

    const onAuthExpired = vi.fn();
    const onBatchCompleted = vi.fn();

    const worker = new SyncWorker({
      matcher: { matchTrack },
      addSongToMyList,
      targetPlaylistId: '237996173',
      logger,
      onAuthExpired,
      onBatchCompleted,
      sleep: async () => {},
    });

    const result = await worker.processBatch({
      batchId: '20261214-130509-5555',
      tracks,
    });

    expect(result.status).toBe('aborted_auth_expired');
    expect(addSongToMyList).toHaveBeenCalledTimes(2); // chunk 1 succeeded, chunk 2 expired, chunk 3 never called
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
    expect(onBatchCompleted).not.toHaveBeenCalled();

    const abortLogs = stderrLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.level === 'error' && entry.event === 'batch_aborted_auth_expired');
    expect(abortLogs).toHaveLength(1);
  });
});

describe('SyncQueue basic serial execution', () => {
  it('returns immediately on enqueue and runs batches serially without blocking caller', async () => {
    const { logger } = createCapturingLogger();
    const order: string[] = [];

    const processBatch = vi.fn(async (batch: SyncBatch): Promise<BatchProcessResult> => {
      order.push(`start:${batch.tracks[0]?.title}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
      order.push(`end:${batch.tracks[0]?.title}`);
      return {
        status: 'completed',
        summary: {
          batchId: batch.batchId,
          totalTracks: batch.tracks.length,
          matchedCount: 0,
          unmatchedCount: batch.tracks.length,
          uniqueContentIds: 0,
          addedCount: 0,
          repeatSkippedCount: 0,
          durationMs: 25,
        },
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
