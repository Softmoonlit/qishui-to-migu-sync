import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/logger.js';
import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  createGracefulShutdown,
  registerShutdownSignals,
  type SignalTarget,
} from '../../src/shutdown.js';

interface ParsedLog {
  level: string;
  event: string;
  signal?: string;
  [key: string]: unknown;
}

function createTestLogger() {
  const stdoutLogs: ParsedLog[] = [];
  const stderrLogs: ParsedLog[] = [];
  const logger = createLogger({
    level: 'debug',
    format: 'json',
    stdout: (line) => stdoutLogs.push(JSON.parse(line) as ParsedLog),
    stderr: (line) => stderrLogs.push(JSON.parse(line) as ParsedLog),
  });
  return { logger, stdoutLogs, stderrLogs };
}

describe('GracefulShutdown', () => {
  it('uses a default grace period of 15 seconds', () => {
    expect(DEFAULT_SHUTDOWN_GRACE_MS).toBe(15_000);
  });

  it('executes shutdown steps in exact spec order and completes with exit code 0', async () => {
    const { logger, stdoutLogs, stderrLogs } = createTestLogger();
    const order: string[] = [];
    let releaseMutex!: () => void;
    const mutexGate = new Promise<void>((resolve) => {
      releaseMutex = resolve;
    });

    const shutdown = createGracefulShutdown({
      logger,
      gracePeriodMs: 1_000,
      onShutdownStart: () => {
        order.push('mark_shutting_down');
      },
      closeHttpServer: () => {
        order.push('close_http_server_initiated');
        return Promise.resolve().then(() => {
          order.push('close_http_server_done');
        });
      },
      stopKeepalive: () => {
        order.push('stop_keepalive');
      },
      stopCredentialWatcher: () => {
        order.push('stop_credential_watcher');
      },
      clearPendingBatch: () => {
        order.push('clear_pending_batch');
      },
      waitForInFlightMutex: async () => {
        order.push('wait_mutex_start');
        await mutexGate;
        order.push('wait_mutex_done');
      },
    });

    const promise = shutdown('SIGTERM');
    // Allow microtasks to run up to mutex wait
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(order.slice(0, 6)).toEqual([
      'mark_shutting_down',
      'close_http_server_initiated',
      'stop_keepalive',
      'stop_credential_watcher',
      'clear_pending_batch',
      'wait_mutex_start',
    ]);
    expect(stdoutLogs.map((l) => l.event)).toEqual(['shutdown_started']);
    expect(stdoutLogs[0]?.level).toBe('info');
    expect(stdoutLogs[0]?.signal).toBe('SIGTERM');

    releaseMutex();
    const result = await promise;

    expect(result).toEqual({
      exitCode: 0,
      timedOut: false,
      signal: 'SIGTERM',
    });
    expect(order).toContain('wait_mutex_done');
    expect(order).toContain('close_http_server_done');
    expect(stdoutLogs.map((l) => l.event)).toEqual(['shutdown_started', 'shutdown_completed']);
    expect(stdoutLogs[1]?.level).toBe('info');
    expect(stderrLogs).toEqual([]);
  });

  it('is strictly idempotent and non-reentrant across repeated signals', async () => {
    const { logger, stdoutLogs } = createTestLogger();
    const onShutdownStart = vi.fn();
    const closeHttpServer = vi.fn().mockResolvedValue(undefined);
    const stopKeepalive = vi.fn();
    const stopCredentialWatcher = vi.fn();
    const clearPendingBatch = vi.fn();
    let releaseMutex!: () => void;
    const waitForInFlightMutex = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseMutex = resolve;
        }),
    );

    const shutdown = createGracefulShutdown({
      logger,
      gracePeriodMs: 1_000,
      onShutdownStart,
      closeHttpServer,
      stopKeepalive,
      stopCredentialWatcher,
      clearPendingBatch,
      waitForInFlightMutex,
    });

    const first = shutdown('SIGTERM');
    const second = shutdown('SIGINT');
    const third = shutdown('SIGTERM');

    releaseMutex();
    const [r1, r2, r3] = await Promise.all([first, second, third]);

    expect(r1).toEqual({ exitCode: 0, timedOut: false, signal: 'SIGTERM' });
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(onShutdownStart).toHaveBeenCalledTimes(1);
    expect(closeHttpServer).toHaveBeenCalledTimes(1);
    expect(stopKeepalive).toHaveBeenCalledTimes(1);
    expect(stopCredentialWatcher).toHaveBeenCalledTimes(1);
    expect(clearPendingBatch).toHaveBeenCalledTimes(1);
    expect(waitForInFlightMutex).toHaveBeenCalledTimes(1);
    expect(stdoutLogs.map((l) => l.event)).toEqual(['shutdown_started', 'shutdown_completed']);
  });

  it('logs WARN shutdown_timeout_forced and returns exit code 1 when grace period expires', async () => {
    const { logger, stdoutLogs, stderrLogs } = createTestLogger();
    const onForceTimeout = vi.fn();

    const shutdown = createGracefulShutdown({
      logger,
      gracePeriodMs: 60,
      onShutdownStart: vi.fn(),
      closeHttpServer: () => new Promise<void>(() => {}),
      stopKeepalive: vi.fn(),
      stopCredentialWatcher: vi.fn(),
      clearPendingBatch: vi.fn(),
      waitForInFlightMutex: () => new Promise<void>(() => {}),
      onForceTimeout,
    });

    const result = await shutdown('SIGTERM');

    expect(result).toEqual({
      exitCode: 1,
      timedOut: true,
      signal: 'SIGTERM',
    });
    expect(onForceTimeout).toHaveBeenCalledTimes(1);
    expect(stdoutLogs.map((l) => l.event)).toEqual(['shutdown_started']);
    expect(stderrLogs.map((l) => l.event)).toEqual(['shutdown_timeout_forced']);
    expect(stderrLogs[0]?.level).toBe('warn');
  });
});

describe('registerShutdownSignals', () => {
  it('registers SIGTERM and SIGINT handlers, prevents re-entry, and exits with shutdown code', async () => {
    const emitter = new EventEmitter() as unknown as SignalTarget;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onShutdown = vi.fn(async (signal: string) => {
      await gate;
      return { exitCode: 0 as const, timedOut: false, signal };
    });
    const exit = vi.fn();

    const unregister = registerShutdownSignals({
      target: emitter,
      onShutdown,
      exit,
    });

    emitter.emit('SIGTERM');
    emitter.emit('SIGINT');
    emitter.emit('SIGTERM');

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(onShutdown).toHaveBeenCalledWith('SIGTERM');
    expect(exit).not.toHaveBeenCalled();

    release();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);

    unregister();
    expect(emitter.listenerCount('SIGTERM')).toBe(0);
    expect(emitter.listenerCount('SIGINT')).toBe(0);
  });

  it('forwards exit code 1 when shutdown times out on SIGINT', async () => {
    const emitter = new EventEmitter() as unknown as SignalTarget;
    const onShutdown = vi.fn(async (signal: string) => ({
      exitCode: 1 as const,
      timedOut: true,
      signal,
    }));
    const exit = vi.fn();

    const unregister = registerShutdownSignals({
      target: emitter,
      onShutdown,
      exit,
    });

    emitter.emit('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(onShutdown).toHaveBeenCalledWith('SIGINT');
    expect(exit).toHaveBeenCalledWith(1);

    unregister();
  });
});

describe('deploy/qishui-migu-sync.service systemd unit template', () => {
  it('aligns with spec section 7.2 directives and TimeoutStopSec > 15s grace period', async () => {
    const unitPath = path.resolve(process.cwd(), 'deploy/qishui-migu-sync.service');
    const content = await fs.readFile(unitPath, 'utf8');

    expect(content).toContain('[Unit]');
    expect(content).toContain('After=network-online.target');
    expect(content).toContain('Wants=network-online.target');

    expect(content).toContain('[Service]');
    expect(content).toContain('Type=simple');
    expect(content).toContain('EnvironmentFile=');
    expect(content).toContain('ExecStartPre=');
    expect(content).toContain('scripts/check-deps.mjs');
    expect(content).toContain('ExecStart=');
    expect(content).toContain('dist/index.js');
    expect(content).toContain('Restart=on-failure');
    expect(content).toContain('RestartSec=5');
    expect(content).toContain('TimeoutStopSec=20');
    expect(content).toContain('KillSignal=SIGTERM');
    expect(content).toContain('StandardOutput=journal');
    expect(content).toContain('StandardError=journal');

    expect(content).toContain('[Install]');
    expect(content).toContain('WantedBy=multi-user.target');

    const timeoutMatch = content.match(/^TimeoutStopSec=(\d+)$/m);
    expect(timeoutMatch).not.toBeNull();
    const timeoutStopSec = Number(timeoutMatch?.[1]);
    expect(timeoutStopSec * 1000).toBeGreaterThan(DEFAULT_SHUTDOWN_GRACE_MS);
  });
});
