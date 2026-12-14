import { describe, expect, it, vi } from 'vitest';
import type { BatchProcessResult, SourceTrack, SyncBatch } from '../../src/domain/types.js';
import { createLogger } from '../../src/logger.js';
import { SyncQueue } from '../../src/sync/queue.js';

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

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function completedResult(batch: SyncBatch): BatchProcessResult {
  return {
    status: 'completed',
    summary: {
      batchId: batch.batchId,
      totalTracks: batch.tracks.length,
      matchedCount: batch.tracks.length,
      unmatchedCount: 0,
      uniqueContentIds: batch.tracks.length,
      addedCount: batch.tracks.length,
      repeatSkippedCount: 0,
      durationMs: 1,
    },
  };
}

describe('SyncQueue bounded slot and dedup hash', () => {
  it('retains only the latest pendingBatch during an active batch, logs batch_pending_replaced, and runs pending after active finishes', async () => {
    const { logger, stdoutLines } = createCapturingLogger();
    const firstGate = createDeferred<BatchProcessResult>();
    const processedTitles: string[][] = [];

    const processBatch = vi.fn(async (batch: SyncBatch): Promise<BatchProcessResult> => {
      processedTitles.push(batch.tracks.map((t) => t.title));
      if (processedTitles.length === 1) {
        return firstGate.promise;
      }
      return completedResult(batch);
    });

    const queue = new SyncQueue({
      worker: { processBatch },
      logger,
    });

    const r1 = queue.enqueue([{ title: 'Snapshot 1', artists: ['A'] }]);
    const r2 = queue.enqueue([{ title: 'Snapshot 2', artists: ['B'] }]);
    const r3 = queue.enqueue([{ title: 'Snapshot 3', artists: ['C'] }]);
    const r4 = queue.enqueue([{ title: 'Snapshot 4', artists: ['D'] }]);

    expect(r1.skippedDuplicateBatch).toBe(false);
    expect(r2.skippedDuplicateBatch).toBe(false);
    expect(r3.skippedDuplicateBatch).toBe(false);
    expect(r4.skippedDuplicateBatch).toBe(false);
    expect(r1.batchId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(r4.batchId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);

    // Release active batch
    firstGate.resolve(
      completedResult({ batchId: r1.batchId!, tracks: [{ title: 'Snapshot 1', artists: ['A'] }] }),
    );
    await queue.waitForIdle();

    // Only Snapshot 1 (active) and Snapshot 4 (latest pending) should run; 2 and 3 were dropped
    expect(processedTitles).toEqual([['Snapshot 1'], ['Snapshot 4']]);

    const replacedLogs = stdoutLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'batch_pending_replaced');
    expect(replacedLogs).toHaveLength(2);
    expect(replacedLogs[0]).toMatchObject({
      level: 'info',
      event: 'batch_pending_replaced',
      replacedBatchId: r2.batchId,
      newBatchId: r3.batchId,
    });
    expect(replacedLogs[1]).toMatchObject({
      level: 'info',
      event: 'batch_pending_replaced',
      replacedBatchId: r3.batchId,
      newBatchId: r4.batchId,
    });
  });

  it('skips duplicate snapshots matching activeBatch.hash, pendingBatch.hash, or lastCompletedHash (order-insensitive)', async () => {
    const { logger } = createCapturingLogger();
    const firstGate = createDeferred<BatchProcessResult>();
    const secondGate = createDeferred<BatchProcessResult>();

    let callCount = 0;
    const processBatch = vi.fn(async (batch: SyncBatch): Promise<BatchProcessResult> => {
      callCount += 1;
      if (callCount === 1) {
        return firstGate.promise;
      }
      if (callCount === 2) {
        return secondGate.promise;
      }
      return completedResult(batch);
    });

    const queue = new SyncQueue({
      worker: { processBatch },
      logger,
    });

    const snapA: SourceTrack[] = [
      { title: '稻香', artists: ['周杰伦'] },
      { title: '晴天', artists: ['周杰伦'] },
    ];
    const snapAReordered: SourceTrack[] = [
      { title: '晴天', artists: ['周杰伦'] },
      { title: '稻香', artists: ['周杰伦'] },
    ];
    const snapB: SourceTrack[] = [{ title: '春庭雪', artists: ['等什么君'] }];

    // 1. Enqueue snapA -> activeBatch
    const first = queue.enqueue(snapA);
    expect(first.skippedDuplicateBatch).toBe(false);

    // 2. Hit activeBatch.hash (reordered)
    const dupActive = queue.enqueue(snapAReordered);
    expect(dupActive.skippedDuplicateBatch).toBe(true);
    expect(dupActive.receivedCount).toBe(2);

    // 3. Enqueue snapB -> pendingBatch
    const second = queue.enqueue(snapB);
    expect(second.skippedDuplicateBatch).toBe(false);

    // 4. Hit pendingBatch.hash
    const dupPending = queue.enqueue([{ title: '  春庭雪  ', artists: ['等什么君'] }]);
    expect(dupPending.skippedDuplicateBatch).toBe(true);
    expect(dupPending.receivedCount).toBe(1);

    // Finish snapA and snapB -> lastCompletedHash becomes hash(snapB)
    firstGate.resolve(completedResult({ batchId: first.batchId!, tracks: snapA }));
    secondGate.resolve(completedResult({ batchId: second.batchId!, tracks: snapB }));
    await queue.waitForIdle();

    expect(processBatch).toHaveBeenCalledTimes(2);

    // 5. Hit lastCompletedHash (snapB)
    const dupCompleted = queue.enqueue(snapB);
    expect(dupCompleted.skippedDuplicateBatch).toBe(true);
    expect(dupCompleted.receivedCount).toBe(1);
    expect(processBatch).toHaveBeenCalledTimes(2);

    // 6. Enqueue snapA again now that lastCompletedHash is snapB -> accepted
    const reAccepted = queue.enqueue(snapA);
    expect(reAccepted.skippedDuplicateBatch).toBe(false);
    await queue.waitForIdle();
    expect(processBatch).toHaveBeenCalledTimes(3);
  });

  it('does not update lastCompletedHash and clears pendingBatch when aborted due to auth expiry, allowing same snapshot to rerun after recovery', async () => {
    const { logger } = createCapturingLogger();
    const firstGate = createDeferred<BatchProcessResult>();

    let callIndex = 0;
    const processBatch = vi.fn(async (batch: SyncBatch): Promise<BatchProcessResult> => {
      callIndex += 1;
      if (callIndex === 1) {
        return firstGate.promise;
      }
      return completedResult(batch);
    });

    const queue = new SyncQueue({
      worker: { processBatch },
      logger,
    });

    const snapA: SourceTrack[] = [{ title: '稻香', artists: ['周杰伦'] }];
    const snapB: SourceTrack[] = [{ title: '七里香', artists: ['周杰伦'] }];

    const r1 = queue.enqueue(snapA);
    expect(r1.skippedDuplicateBatch).toBe(false);

    // Queue snapB in pending slot while snapA is active
    const r2 = queue.enqueue(snapB);
    expect(r2.skippedDuplicateBatch).toBe(false);

    // Abort active batch due to auth expiry
    firstGate.resolve({ status: 'aborted_auth_expired' });
    await queue.waitForIdle();

    // pendingBatch (snapB) must have been cleared and NOT executed
    expect(processBatch).toHaveBeenCalledTimes(1);

    // After recovery, re-enqueuing snapA must NOT be treated as duplicate
    const retryA = queue.enqueue(snapA);
    expect(retryA.skippedDuplicateBatch).toBe(false);
    await queue.waitForIdle();

    expect(processBatch).toHaveBeenCalledTimes(2);
    expect(processBatch.mock.calls[1]?.[0]?.tracks).toEqual(snapA);
  });

  it('does not enqueue or refill pendingBatch once shuttingDown is true', async () => {
    const { logger } = createCapturingLogger();
    const processBatch = vi.fn(async (batch: SyncBatch) => completedResult(batch));
    let shuttingDown = true;

    const queue = new SyncQueue({
      worker: { processBatch },
      logger,
      isShuttingDown: () => shuttingDown,
    });

    const result = queue.enqueue([{ title: '晴天', artists: ['周杰伦'] }]);
    expect(result).toEqual({
      receivedCount: 1,
      skippedDuplicateBatch: false,
    });
    await queue.waitForIdle();
    expect(processBatch).not.toHaveBeenCalled();

    shuttingDown = false;
  });
});
