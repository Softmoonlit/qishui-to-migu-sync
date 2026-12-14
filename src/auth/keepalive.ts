import type { SleepFn } from '../domain/types.js';
import type { Logger } from '../logger.js';
import { MiguAuthExpiredError, type QueryUserInfoResult } from '../migu/client.js';

export const DEFAULT_KEEPALIVE_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000];

export type VerifyOutcome = 'ok' | 'expired' | 'transient_failed';

type VerifyPhase = 'startup' | 'keepalive';

const PHASE_EVENTS: Record<
  VerifyPhase,
  { authExpired: string; retryScheduled: string; transientFailed: string }
> = {
  startup: {
    authExpired: 'startup_auth_expired',
    retryScheduled: 'startup_auth_retry_scheduled',
    transientFailed: 'startup_auth_check_transient_failed',
  },
  keepalive: {
    authExpired: 'keepalive_auth_expired',
    retryScheduled: 'keepalive_retry_scheduled',
    transientFailed: 'keepalive_transient_failed',
  },
};

export interface KeepaliveManagerOptions {
  intervalMs: number;
  retryDelaysMs?: readonly number[];
  getCurrentToken: () => string | null;
  queryUserInfo: (pacmtoken: string) => Promise<QueryUserInfoResult>;
  onVerified: (result: QueryUserInfoResult, usedToken: string) => void;
  onAuthExpired: (error: MiguAuthExpiredError) => void;
  logger: Logger;
  sleep?: SleepFn;
}

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class KeepaliveManager {
  private readonly intervalMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly getCurrentToken: () => string | null;
  private readonly queryUserInfo: (pacmtoken: string) => Promise<QueryUserInfoResult>;
  private readonly onVerified: (result: QueryUserInfoResult, usedToken: string) => void;
  private readonly onAuthExpired: (error: MiguAuthExpiredError) => void;
  private readonly logger: Logger;
  private readonly sleepFn: SleepFn;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private active = false;
  private stopped = false;
  private generation = 0;
  private inFlight = false;
  private rotatedDuringInFlight = false;

  constructor(options: KeepaliveManagerOptions) {
    this.intervalMs = options.intervalMs;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_KEEPALIVE_RETRY_DELAYS_MS;
    this.getCurrentToken = options.getCurrentToken;
    this.queryUserInfo = options.queryUserInfo;
    this.onVerified = options.onVerified;
    this.onAuthExpired = options.onAuthExpired;
    this.logger = options.logger;
    this.sleepFn = options.sleep ?? defaultSleep;
  }

  isActive(): boolean {
    return this.active && !this.stopped;
  }

  startOrReset(): void {
    if (this.stopped) {
      return;
    }
    this.active = true;
    this.generation += 1;
    this.scheduleTimer(this.generation);
  }

  resetIfActive(): void {
    if (!this.active || this.stopped) {
      return;
    }
    if (this.inFlight) {
      this.rotatedDuringInFlight = true;
      return;
    }
    this.generation += 1;
    this.scheduleTimer(this.generation);
  }

  pause(): void {
    this.active = false;
    this.generation += 1;
    this.clearTimer();
  }

  stop(): void {
    this.stopped = true;
    this.active = false;
    this.generation += 1;
    this.clearTimer();
  }

  async verifyStartup(initialToken: string): Promise<VerifyOutcome> {
    const startGen = this.generation;
    const outcome = await this.verifyWithRetry(
      () => initialToken,
      'startup',
      () => this.stopped || this.generation !== startGen,
    );

    if (this.stopped || this.generation !== startGen) {
      return outcome;
    }

    if (outcome === 'ok' || outcome === 'transient_failed') {
      this.startOrReset();
    } else {
      this.pause();
    }

    return outcome;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleTimer(expectedGen: number): void {
    this.clearTimer();
    if (!this.active || this.stopped || this.generation !== expectedGen) {
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runScheduledCycle(expectedGen);
    }, this.intervalMs);
  }

  private async runScheduledCycle(expectedGen: number): Promise<void> {
    if (!this.active || this.stopped || this.generation !== expectedGen) {
      return;
    }

    const outcome = await this.verifyWithRetry(
      () => this.getCurrentToken(),
      'keepalive',
      () => !this.active || this.stopped || this.generation !== expectedGen,
    );

    if (!this.active || this.stopped || this.generation !== expectedGen) {
      return;
    }

    if (outcome === 'expired') {
      this.pause();
      return;
    }

    this.scheduleTimer(expectedGen);
  }

  private async verifyWithRetry(
    resolveToken: () => string | null,
    phase: VerifyPhase,
    isCancelled: () => boolean,
  ): Promise<VerifyOutcome> {
    const events = PHASE_EVENTS[phase];
    const maxAttempts = this.retryDelaysMs.length + 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (isCancelled()) {
        return 'transient_failed';
      }

      const token = resolveToken();
      if (!token) {
        this.pause();
        return 'expired';
      }

      this.inFlight = true;
      this.rotatedDuringInFlight = false;
      let result: QueryUserInfoResult | undefined;
      let attemptError: unknown;
      let failed = false;
      try {
        result = await this.queryUserInfo(token);
      } catch (error) {
        failed = true;
        attemptError = error;
      } finally {
        this.inFlight = false;
      }

      const rotated = this.rotatedDuringInFlight;
      this.rotatedDuringInFlight = false;

      if (!failed && result !== undefined) {
        if (isCancelled()) {
          return 'ok';
        }
        this.onVerified(result, token);
        if (phase === 'keepalive') {
          this.logger.info('keepalive_succeeded', {
            rotated: result.newPacmToken !== null || rotated,
            attempt,
          });
        }
        return 'ok';
      }

      if (isCancelled()) {
        return 'transient_failed';
      }

      if (attemptError instanceof MiguAuthExpiredError) {
        this.logger.error(events.authExpired, {
          miguAuth: 'expired',
          code: attemptError.code,
          statusCode: attemptError.statusCode,
          reason: attemptError.message,
          attempt,
        });
        this.pause();
        this.onAuthExpired(attemptError);
        return 'expired';
      }

      lastError = attemptError;
      const delayMs = this.retryDelaysMs[attempt - 1];
      if (delayMs === undefined) {
        break;
      }

      this.logger.warn(events.retryScheduled, {
        attempt,
        maxAttempts,
        delayMs,
        error: attemptError,
      });
      await this.sleepFn(delayMs);
    }

    if (!isCancelled()) {
      this.logger.warn(events.transientFailed, {
        attempts: maxAttempts,
        error: lastError,
      });
    }

    return 'transient_failed';
  }
}
