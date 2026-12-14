import { describe, expect, it } from 'vitest';
import { AsyncMutex } from '../../src/auth/async-mutex.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('AsyncMutex', () => {
  it('serializes concurrent tasks strictly in FIFO order', async () => {
    const mutex = new AsyncMutex();
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const task1 = mutex.runExclusive(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push('start-1');
      await delay(30);
      events.push('end-1');
      inFlight -= 1;
      return 'r1';
    });

    const task2 = mutex.runExclusive(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push('start-2');
      await delay(10);
      events.push('end-2');
      inFlight -= 1;
      return 'r2';
    });

    const task3 = mutex.runExclusive(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push('start-3');
      events.push('end-3');
      inFlight -= 1;
      return 'r3';
    });

    const results = await Promise.all([task1, task2, task3]);

    expect(results).toEqual(['r1', 'r2', 'r3']);
    expect(maxInFlight).toBe(1);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
  });

  it('releases the lock when a task rejects so subsequent tasks proceed', async () => {
    const mutex = new AsyncMutex();

    await expect(
      mutex.runExclusive(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const next = await mutex.runExclusive(async () => 'recovered');
    expect(next).toBe('recovered');
  });

  it('prevents an older token rotation call from overwriting a newer token', async () => {
    const mutex = new AsyncMutex();
    let currentToken = 'token-v0';
    const observedInputs: string[] = [];

    const first = mutex.runExclusive(async () => {
      observedInputs.push(currentToken);
      await delay(25);
      currentToken = 'token-v1';
      return currentToken;
    });

    const second = mutex.runExclusive(async () => {
      observedInputs.push(currentToken);
      await delay(5);
      currentToken = 'token-v2';
      return currentToken;
    });

    await Promise.all([first, second]);

    expect(observedInputs).toEqual(['token-v0', 'token-v1']);
    expect(currentToken).toBe('token-v2');
  });

  it('waitForIdle resolves immediately when idle and waits for all in-flight and queued tasks', async () => {
    const mutex = new AsyncMutex();
    await mutex.waitForIdle();

    const events: string[] = [];
    const t1 = mutex.runExclusive(async () => {
      events.push('t1-start');
      await delay(30);
      events.push('t1-end');
    });
    const t2 = mutex.runExclusive(async () => {
      events.push('t2-start');
      await delay(15);
      events.push('t2-end');
      throw new Error('t2-failed');
    });

    const idlePromise = mutex.waitForIdle().then(() => {
      events.push('idle');
    });

    await Promise.allSettled([t1, t2, idlePromise]);
    expect(events).toEqual(['t1-start', 't1-end', 't2-start', 't2-end', 'idle']);
  });
});
