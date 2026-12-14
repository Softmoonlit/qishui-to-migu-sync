import type { Logger } from './logger.js';

export const DEFAULT_SHUTDOWN_GRACE_MS = 15_000;

export type ShutdownSignal = 'SIGTERM' | 'SIGINT' | (string & {});

export interface ShutdownResult {
  exitCode: 0 | 1;
  timedOut: boolean;
  signal: ShutdownSignal;
}

export interface GracefulShutdownOptions {
  logger: Logger;
  gracePeriodMs?: number;
  onShutdownStart: () => void;
  closeHttpServer: () => Promise<void>;
  stopKeepalive: () => void;
  stopCredentialWatcher: () => void;
  clearPendingBatch: () => void;
  waitForInFlightMutex: () => Promise<void>;
  onForceTimeout?: () => void;
}

export type ShutdownFn = (signal?: ShutdownSignal) => Promise<ShutdownResult>;

export function createGracefulShutdown(options: GracefulShutdownOptions): ShutdownFn {
  const gracePeriodMs = options.gracePeriodMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  let inFlightShutdown: Promise<ShutdownResult> | null = null;

  return (signal: ShutdownSignal = 'SIGTERM'): Promise<ShutdownResult> => {
    if (inFlightShutdown !== null) {
      return inFlightShutdown;
    }

    inFlightShutdown = runShutdown(signal);
    return inFlightShutdown;
  };

  async function runShutdown(signal: ShutdownSignal): Promise<ShutdownResult> {
    const startedAt = Date.now();

    // 1. Mark shuttingDown = true and log INFO shutdown_started
    options.onShutdownStart();
    options.logger.info('shutdown_started', { signal });

    // 2. Stop accepting new HTTP connections immediately
    const serverClosedPromise = options.closeHttpServer();

    // 3. Stop 30-min keepalive timer and credentials file watcher (including 10s poll timer)
    options.stopKeepalive();
    options.stopCredentialWatcher();

    // 4. Clear pendingBatch = null (worker stops at current track/chunk boundary via shuttingDown)
    options.clearPendingBatch();

    // 5. Wait for in-flight AsyncMutex tasks (ckfetch + atomic credential persistence) and HTTP close
    const drainPromise = Promise.all([
      serverClosedPromise,
      options.waitForInFlightMutex(),
    ]).then(() => 'completed' as const);

    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      graceTimer = setTimeout(() => {
        resolve('timeout');
      }, gracePeriodMs);
      graceTimer.unref?.();
    });

    let outcome: 'completed' | 'timeout';
    try {
      outcome = await Promise.race([drainPromise, timeoutPromise]);
    } finally {
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    }

    const durationMs = Date.now() - startedAt;

    if (outcome === 'timeout') {
      options.onForceTimeout?.();
      options.logger.warn('shutdown_timeout_forced', {
        signal,
        gracePeriodMs,
        durationMs,
      });
      return {
        exitCode: 1,
        timedOut: true,
        signal,
      };
    }

    options.logger.info('shutdown_completed', {
      signal,
      durationMs,
    });
    return {
      exitCode: 0,
      timedOut: false,
      signal,
    };
  }
}

export interface SignalTarget {
  on(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
  off(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
  emit(event: 'SIGTERM' | 'SIGINT'): boolean;
  listenerCount(event: 'SIGTERM' | 'SIGINT'): number;
}

export interface RegisterShutdownSignalsOptions {
  target?: SignalTarget;
  onShutdown: (signal: 'SIGTERM' | 'SIGINT') => Promise<ShutdownResult>;
  exit?: (code: number) => void;
}

export function registerShutdownSignals(options: RegisterShutdownSignalsOptions): () => void {
  const target = options.target ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let triggered = false;

  const handleSignal = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (triggered) {
      return;
    }
    triggered = true;

    void options
      .onShutdown(signal)
      .then((result) => {
        exit(result.exitCode);
      })
      .catch(() => {
        exit(1);
      });
  };

  const onSigTerm = () => handleSignal('SIGTERM');
  const onSigInt = () => handleSignal('SIGINT');

  target.on('SIGTERM', onSigTerm);
  target.on('SIGINT', onSigInt);

  return () => {
    target.off('SIGTERM', onSigTerm);
    target.off('SIGINT', onSigInt);
  };
}
