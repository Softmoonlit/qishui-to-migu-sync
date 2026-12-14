import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SleepFn } from '../domain/types.js';
import type { Logger } from '../logger.js';
import { MiguAuthExpiredError, type QueryUserInfoResult } from '../migu/client.js';
import type { CredentialStore } from './credential-store.js';

export const DEFAULT_KEEPALIVE_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000];
export const DEFAULT_CREDENTIAL_POLL_INTERVAL_MS = 10_000;
const DEFAULT_WATCH_DEBOUNCE_MS = 25;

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

export interface CredentialReloadEvent {
  pacmtoken: string;
  updatedAt: string;
  rotated: boolean;
}

export interface CredentialFileWatcherOptions {
  credentialStore: CredentialStore;
  getCurrentToken: () => string | null;
  verifyToken: (pacmtoken: string) => Promise<QueryUserInfoResult>;
  onReloaded: (event: CredentialReloadEvent) => void;
  logger: Logger;
  pollIntervalMs?: number;
  debounceMs?: number;
  watchDir?: typeof fsSync.watch;
}

export class CredentialFileWatcher {
  private readonly credentialStore: CredentialStore;
  private readonly filePath: string;
  private readonly parentDir: string;
  private readonly targetBasename: string;
  private readonly getCurrentToken: () => string | null;
  private readonly verifyToken: (pacmtoken: string) => Promise<QueryUserInfoResult>;
  private readonly onReloaded: (event: CredentialReloadEvent) => void;
  private readonly logger: Logger;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly watchDir: typeof fsSync.watch;

  private fsWatcher: fsSync.FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastObservedMtimeMs: number | null = null;
  private checking = false;
  private recheckRequested = false;
  private stopped = false;
  private watchAttachWarned = false;

  constructor(options: CredentialFileWatcherOptions) {
    this.credentialStore = options.credentialStore;
    this.filePath = options.credentialStore.getFilePath();
    this.parentDir = path.dirname(this.filePath);
    this.targetBasename = path.basename(this.filePath);
    this.getCurrentToken = options.getCurrentToken;
    this.verifyToken = options.verifyToken;
    this.onReloaded = options.onReloaded;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CREDENTIAL_POLL_INTERVAL_MS;
    this.debounceMs = options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
    this.watchDir = options.watchDir ?? fsSync.watch;
  }

  async start(): Promise<void> {
    if (this.stopped) {
      return;
    }

    this.lastObservedMtimeMs = await this.tryReadMtimeMs();
    this.tryAttachFsWatch();

    this.pollTimer = setInterval(() => {
      if (this.fsWatcher === null) {
        this.tryAttachFsWatch();
      }
      void this.checkForExternalChange();
    }, this.pollIntervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher !== null) {
      this.fsWatcher.close();
      this.fsWatcher = null;
    }
  }

  private tryAttachFsWatch(): void {
    if (this.stopped || this.fsWatcher !== null) {
      return;
    }

    try {
      const watcher = this.watchDir(this.parentDir, (_eventType, filename) => {
        if (this.stopped) {
          return;
        }
        if (filename !== null && String(filename) !== this.targetBasename) {
          return;
        }
        this.scheduleDebouncedCheck();
      });

      watcher.on('error', (error) => {
        this.logger.warn('credentials_watch_error', {
          dir: this.parentDir,
          error,
        });
        watcher.close();
        if (this.fsWatcher === watcher) {
          this.fsWatcher = null;
        }
      });

      this.fsWatcher = watcher;
      this.watchAttachWarned = false;
    } catch (error) {
      if (!this.watchAttachWarned) {
        this.watchAttachWarned = true;
        this.logger.warn('credentials_watch_fallback_to_poll', {
          dir: this.parentDir,
          pollIntervalMs: this.pollIntervalMs,
          error,
        });
      }
    }
  }

  private scheduleDebouncedCheck(): void {
    if (this.stopped) {
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.checkForExternalChange();
    }, this.debounceMs);
  }

  private async tryReadMtimeMs(): Promise<number | null> {
    try {
      const stat = await fs.stat(this.filePath);
      return stat.mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      this.logger.warn('credentials_stat_failed', {
        path: this.filePath,
        error,
      });
      return null;
    }
  }

  private async checkForExternalChange(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.checking) {
      this.recheckRequested = true;
      return;
    }

    this.checking = true;
    try {
      if (this.credentialStore.isWriting()) {
        this.scheduleDebouncedCheck();
        return;
      }

      const mtimeMs = await this.tryReadMtimeMs();
      if (mtimeMs === null || this.stopped) {
        return;
      }

      const selfMtimeMs = this.credentialStore.getLastWrittenMtimeMs();
      if (selfMtimeMs !== null && mtimeMs === selfMtimeMs) {
        this.lastObservedMtimeMs = mtimeMs;
        return;
      }

      if (this.lastObservedMtimeMs !== null && mtimeMs === this.lastObservedMtimeMs) {
        return;
      }

      this.lastObservedMtimeMs = mtimeMs;

      const primary = await this.credentialStore.readPrimary();
      if (this.stopped || primary.status === 'missing') {
        return;
      }

      if (primary.status === 'corrupted') {
        this.logger.warn('credentials_file_reload_corrupted', {
          path: this.filePath,
          reason: primary.reason,
        });
        return;
      }

      const fileToken = primary.data.migu.pacmtoken;
      const fileUpdatedAt = primary.data.migu.updatedAt;
      if (fileToken === this.getCurrentToken()) {
        return;
      }

      try {
        const result = await this.verifyToken(fileToken);
        if (this.stopped) {
          return;
        }
        const postVerifySelfMtime = this.credentialStore.getLastWrittenMtimeMs();
        if (postVerifySelfMtime !== null) {
          this.lastObservedMtimeMs = postVerifySelfMtime;
        }
        const effectiveToken = result.newPacmToken ?? fileToken;
        const effectiveUpdatedAt = result.savedUpdatedAt ?? fileUpdatedAt;
        this.onReloaded({
          pacmtoken: effectiveToken,
          updatedAt: effectiveUpdatedAt,
          rotated: result.newPacmToken !== null,
        });
      } catch (error) {
        if (error instanceof MiguAuthExpiredError) {
          this.logger.warn('credentials_file_reload_invalid_token', {
            path: this.filePath,
            code: error.code,
            statusCode: error.statusCode,
            reason: error.message,
          });
          return;
        }
        this.logger.warn('credentials_file_reload_failed', {
          path: this.filePath,
          error,
        });
      }
    } finally {
      this.checking = false;
      if (this.recheckRequested && !this.stopped) {
        this.recheckRequested = false;
        void this.checkForExternalChange();
      }
    }
  }
}
