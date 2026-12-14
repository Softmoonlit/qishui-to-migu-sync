import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_KEEPALIVE_RETRY_DELAYS_MS,
  KeepaliveManager,
} from '../../src/auth/keepalive.js';
import { createLogger } from '../../src/logger.js';
import {
  MiguAuthExpiredError,
  MiguUpstreamTransientError,
  type QueryUserInfoResult,
} from '../../src/migu/client.js';

function makeOkResult(newPacmToken: string | null = null): QueryUserInfoResult {
  return {
    code: '000000',
    info: 'ok',
    userInfoItem: { nickname: 'tester' },
    newPacmToken,
    savedUpdatedAt: newPacmToken ? '2026-12-14T13:00:00.000Z' : null,
  };
}

function createTestLogger(logs: string[]) {
  return createLogger({
    level: 'debug',
    format: 'json',
    stdout: (line) => logs.push(line),
    stderr: (line) => logs.push(line),
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('KeepaliveManager', () => {
  it('uses 30s and 2m as default transient retry delays', () => {
    expect(DEFAULT_KEEPALIVE_RETRY_DELAYS_MS).toEqual([30_000, 120_000]);
  });

  it('schedules periodic queryUserInfo and slides timer forward when resetIfActive is called', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const queryUserInfo = vi.fn().mockResolvedValue(makeOkResult());
    const onVerified = vi.fn();
    const onAuthExpired = vi.fn();

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      getCurrentToken: () => 'token-v1',
      queryUserInfo,
      onVerified,
      onAuthExpired,
      logger: createTestLogger(logs),
    });

    manager.startOrReset();

    // Advance 20 minutes: not due yet
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(queryUserInfo).not.toHaveBeenCalled();

    // External ckfetch rotated token -> slides next keepalive another 30 minutes
    manager.resetIfActive();

    // Advance another 20 minutes (40m total, 20m since reset): still not due
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(queryUserInfo).not.toHaveBeenCalled();

    // Advance final 10 minutes (30m since reset): fires once
    await vi.advanceTimersByTimeAsync(600_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(1);
    expect(queryUserInfo).toHaveBeenCalledWith('token-v1');
    expect(onVerified).toHaveBeenCalledTimes(1);

    // Next cycle fires 30 minutes later
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(2);

    manager.stop();
  });

  it('retries twice with 30s and 2m backoff on transient failure and stays alive waiting for next cycle', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const sleepDelays: number[] = [];
    const transientErr = new MiguUpstreamTransientError('upstream 503', { statusCode: 503 });

    const queryUserInfo = vi
      .fn()
      .mockRejectedValueOnce(transientErr)
      .mockRejectedValueOnce(transientErr)
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValueOnce(makeOkResult('rotated-after-recovery'));

    const onVerified = vi.fn();
    const onAuthExpired = vi.fn();

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      getCurrentToken: () => 'token-v1',
      queryUserInfo,
      onVerified,
      onAuthExpired,
      logger: createTestLogger(logs),
      sleep: async (ms) => {
        sleepDelays.push(ms);
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });

    manager.startOrReset();

    // Trigger first keepalive cycle
    await vi.advanceTimersByTimeAsync(1_800_000);
    // Run through 30s + 2m backoff retries
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(queryUserInfo).toHaveBeenCalledTimes(3);
    expect(sleepDelays).toEqual([30_000, 120_000]);
    expect(onAuthExpired).not.toHaveBeenCalled();
    expect(manager.isActive()).toBe(true);
    expect(logs.some((line) => line.includes('"level":"warn"') && line.includes('keepalive_transient_failed'))).toBe(true);

    // Wait next 30m cycle -> recovers
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(4);
    expect(onVerified).toHaveBeenCalledTimes(1);

    manager.stop();
  });

  it('aborts retries immediately, pauses keepalive, and notifies onAuthExpired on explicit auth expiry', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const sleep = vi.fn().mockResolvedValue(undefined);
    const expiredErr = new MiguAuthExpiredError('auth expired', { code: '850001' });

    const queryUserInfo = vi.fn().mockRejectedValue(expiredErr);
    const onVerified = vi.fn();
    const onAuthExpired = vi.fn();

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      getCurrentToken: () => 'token-expired',
      queryUserInfo,
      onVerified,
      onAuthExpired,
      logger: createTestLogger(logs),
      sleep,
    });

    manager.startOrReset();

    await vi.advanceTimersByTimeAsync(1_800_000);

    expect(queryUserInfo).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
    expect(onAuthExpired).toHaveBeenCalledWith(expiredErr);
    expect(manager.isActive()).toBe(false);
    expect(logs.some((line) => line.includes('"level":"error"') && line.includes('keepalive_auth_expired'))).toBe(true);

    // Further time passes -> keepalive stays paused
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(1);

    manager.stop();
  });

  it('verifyStartup retries transient failures without crashing and schedules keepalive', async () => {
    const logs: string[] = [];
    const sleepDelays: number[] = [];
    const transientErr = new MiguUpstreamTransientError('ETIMEDOUT', { code: 'ETIMEDOUT' });

    const queryUserInfo = vi
      .fn()
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValueOnce(makeOkResult('fresh-startup-token'));

    const onVerified = vi.fn();
    const onAuthExpired = vi.fn();

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      retryDelaysMs: [10, 20],
      getCurrentToken: () => 'initial-token',
      queryUserInfo,
      onVerified,
      onAuthExpired,
      logger: createTestLogger(logs),
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    const outcome = await manager.verifyStartup('initial-token');
    expect(outcome).toBe('ok');
    expect(queryUserInfo).toHaveBeenCalledTimes(2);
    expect(sleepDelays).toEqual([10]);
    expect(onVerified).toHaveBeenCalledTimes(1);
    expect(onAuthExpired).not.toHaveBeenCalled();
    expect(manager.isActive()).toBe(true);

    manager.stop();
  });

  it('verifyStartup returns transient_failed after exhausting retries without marking expired and starts keepalive', async () => {
    const logs: string[] = [];
    const sleepDelays: number[] = [];
    const transientErr = new MiguUpstreamTransientError('network down', { code: 'ECONNRESET' });

    const queryUserInfo = vi.fn().mockRejectedValue(transientErr);
    const onVerified = vi.fn();
    const onAuthExpired = vi.fn();

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      retryDelaysMs: [10, 20],
      getCurrentToken: () => 'initial-token',
      queryUserInfo,
      onVerified,
      onAuthExpired,
      logger: createTestLogger(logs),
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    const outcome = await manager.verifyStartup('initial-token');
    expect(outcome).toBe('transient_failed');
    expect(queryUserInfo).toHaveBeenCalledTimes(3);
    expect(sleepDelays).toEqual([10, 20]);
    expect(onAuthExpired).not.toHaveBeenCalled();
    expect(manager.isActive()).toBe(true);
    expect(logs.some((line) => line.includes('startup_auth_check_transient_failed'))).toBe(true);

    manager.stop();
  });

  it('verifyStartup aborts immediately on MiguAuthExpiredError and keeps keepalive paused', async () => {
    const logs: string[] = [];
    const sleep = vi.fn().mockResolvedValue(undefined);
    const expiredErr = new MiguAuthExpiredError('invalid token', { code: '290001' });

    const queryUserInfo = vi.fn().mockRejectedValue(expiredErr);
    const onVerified = vi.fn();
    const onAuthExpired = vi.fn();

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      retryDelaysMs: [10, 20],
      getCurrentToken: () => 'expired-token',
      queryUserInfo,
      onVerified,
      onAuthExpired,
      logger: createTestLogger(logs),
      sleep,
    });

    const outcome = await manager.verifyStartup('expired-token');
    expect(outcome).toBe('expired');
    expect(queryUserInfo).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
    expect(manager.isActive()).toBe(false);

    manager.stop();
  });

  it('cancels an in-progress backoff retry cycle when startOrReset is called (e.g. admin hot update)', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const transientErr = new MiguUpstreamTransientError('503', { statusCode: 503 });

    const queryUserInfo = vi
      .fn()
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValue(makeOkResult());

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      getCurrentToken: () => 'token-v1',
      queryUserInfo,
      onVerified: vi.fn(),
      onAuthExpired: vi.fn(),
      logger: createTestLogger(logs),
    });

    manager.startOrReset();

    // First cycle fails once and enters 30s backoff sleep
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(1);

    // Admin hot-updates token after 10s -> resets keepalive
    await vi.advanceTimersByTimeAsync(10_000);
    manager.startOrReset();

    // Original 30s backoff expires 20s later -> must NOT fire stale retry
    await vi.advanceTimersByTimeAsync(25_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(1);

    // Full new 30m interval after hot-update -> fires once
    await vi.advanceTimersByTimeAsync(1_800_000 - 25_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(2);

    manager.stop();
  });

  it('cancels backoff retry and slides timer when resetIfActive is called during retry sleep', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const transientErr = new MiguUpstreamTransientError('503', { statusCode: 503 });

    const queryUserInfo = vi
      .fn()
      .mockRejectedValueOnce(transientErr)
      .mockResolvedValue(makeOkResult());

    const manager = new KeepaliveManager({
      intervalMs: 1_800_000,
      getCurrentToken: () => 'token-v1',
      queryUserInfo,
      onVerified: vi.fn(),
      onAuthExpired: vi.fn(),
      logger: createTestLogger(logs),
    });

    manager.startOrReset();

    // First cycle fails once and enters 30s backoff sleep
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(1);

    // Another ckfetch rotated token after 10s -> slides timer and cancels stale retry
    await vi.advanceTimersByTimeAsync(10_000);
    manager.resetIfActive();

    // Original 30s backoff expires -> must NOT fire stale retry
    await vi.advanceTimersByTimeAsync(25_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(1);

    // Full new 30m interval after rotation -> fires once
    await vi.advanceTimersByTimeAsync(1_800_000 - 25_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(2);

    manager.stop();
  });
});
