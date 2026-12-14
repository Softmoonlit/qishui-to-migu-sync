import type fsSync from 'node:fs';
import type http from 'node:http';
import { AsyncMutex } from './auth/async-mutex.js';
import { CredentialStore } from './auth/credential-store.js';
import { CredentialFileWatcher, KeepaliveManager } from './auth/keepalive.js';
import type { AppConfig } from './config.js';
import type { HealthSnapshot, MiguAuthStatus, SleepFn } from './domain/types.js';
import {
  createAdminMiguTokenRoute,
  createHttpServer,
  createIngestTracksRoute,
  type UpdateMiguTokenOutcome,
} from './http/server.js';
import type { Logger } from './logger.js';
import { CatalogMatcher } from './matching/matcher.js';
import {
  MiguAuthExpiredError,
  MiguClient,
  MiguUpstreamTransientError,
  type MiguSdkAdapter,
} from './migu/client.js';
import { SyncQueue } from './sync/queue.js';
import { SyncWorker } from './sync/worker.js';
import { createGracefulShutdown, type ShutdownFn } from './shutdown.js';

export interface StartServiceOptions {
  config: AppConfig;
  logger: Logger;
  sdk?: Partial<MiguSdkAdapter>;
  sleep?: SleepFn;
  random?: () => number;
  keepaliveRetryDelaysMs?: readonly number[];
  keepaliveSleep?: SleepFn;
  onPauseKeepalive?: () => void;
  credentialPollIntervalMs?: number;
  watchCredentialDir?: typeof fsSync.watch;
  shutdownGracePeriodMs?: number;
}

export interface RunningService {
  server: http.Server;
  baseUrl: string;
  getHealth: () => HealthSnapshot;
  waitForIdle: () => Promise<void>;
  shutdown: ShutdownFn;
  stop: () => Promise<void>;
}

export async function startService(options: StartServiceOptions): Promise<RunningService> {
  const { config, logger } = options;

  let miguAuth: MiguAuthStatus = 'expired';
  let currentPacmToken: string | null = null;
  let tokenUpdatedAt: string | null = null;
  let lastSyncAt: string | null = null;
  let shuttingDown = false;

  const credentialStore = new CredentialStore(config.credentialsPath, logger);
  const mutex = new AsyncMutex();
  let keepalive: KeepaliveManager | undefined;

  const markAuthExpired = (): void => {
    miguAuth = 'expired';
    currentPacmToken = null;
    keepalive?.pause();
    options.onPauseKeepalive?.();
  };

  const miguClient = new MiguClient({
    credentialStore,
    mutex,
    timeoutMs: config.upstreamTimeoutMs,
    sdk: options.sdk,
    onTokenPersisted: (saved) => {
      currentPacmToken = saved.pacmtoken;
      tokenUpdatedAt = saved.updatedAt;
    },
    onTokenRotated: (updatedAt) => {
      tokenUpdatedAt = updatedAt;
      keepalive?.resetIfActive();
    },
  });

  keepalive = new KeepaliveManager({
    intervalMs: config.miguKeepaliveIntervalMs,
    retryDelaysMs: options.keepaliveRetryDelaysMs,
    sleep: options.keepaliveSleep,
    getCurrentToken: () => currentPacmToken,
    queryUserInfo: () => miguClient.queryUserInfo(() => currentPacmToken),
    onVerified: (result) => {
      miguAuth = 'ok';
      if (result.savedUpdatedAt) {
        tokenUpdatedAt = result.savedUpdatedAt;
      }
    },
    onAuthExpired: markAuthExpired,
    logger,
  });

  const stored = await credentialStore.load();
  if (!stored) {
    miguAuth = 'expired';
    tokenUpdatedAt = null;
    logger.warn('startup_credentials_missing', {
      credentialsPath: config.credentialsPath,
      miguAuth,
    });
  } else {
    currentPacmToken = stored.migu.pacmtoken;
    tokenUpdatedAt = stored.migu.updatedAt;
    const startupOutcome = await keepalive.verifyStartup(stored.migu.pacmtoken);
    if (startupOutcome === 'ok') {
      logger.info('startup_auth_verified', {
        miguAuth,
        tokenUpdatedAt,
        rotated: currentPacmToken !== stored.migu.pacmtoken,
      });
    } else if (startupOutcome === 'transient_failed') {
      miguAuth = 'expired';
    }
  }

  const credentialWatcher = new CredentialFileWatcher({
    credentialStore,
    getCurrentToken: () => currentPacmToken,
    verifyToken: (fileToken) => miguClient.queryUserInfo(fileToken),
    onReloaded: ({ pacmtoken, updatedAt, rotated }) => {
      const previousMiguAuth = miguAuth;
      currentPacmToken = pacmtoken;
      tokenUpdatedAt = updatedAt;
      miguAuth = 'ok';
      keepalive.startOrReset();
      logger.info('auth_reloaded_from_file', {
        previousMiguAuth,
        miguAuth,
        tokenUpdatedAt,
        rotated,
      });
    },
    logger,
    pollIntervalMs: options.credentialPollIntervalMs,
    watchDir: options.watchCredentialDir,
  });
  await credentialWatcher.start();

  const matcher = new CatalogMatcher(miguClient);
  const syncWorker = new SyncWorker({
    matcher,
    targetPlaylistId: config.miguTargetPlaylistId,
    logger,
    addSongToMyList: (playlistId, contentIds) =>
      miguClient.addSongToMyList(() => currentPacmToken, playlistId, contentIds),
    onBatchCompleted: (completedAt) => {
      lastSyncAt = completedAt;
    },
    isAuthExpired: () => miguAuth === 'expired',
    isShuttingDown: () => shuttingDown,
    onAuthExpired: markAuthExpired,
    sleep: options.sleep,
    random: options.random,
  });
  const syncQueue = new SyncQueue({
    worker: syncWorker,
    logger,
    isShuttingDown: () => shuttingDown,
  });

  const getHealth = (): HealthSnapshot => ({
    status: miguAuth === 'ok' ? 'ok' : 'degraded',
    miguAuth,
    tokenUpdatedAt,
    lastSyncAt,
  });

  const server = createHttpServer({
    ingestToken: config.ingestToken,
    getHealth,
    logger,
    routes: [
      createIngestTracksRoute({
        getMiguAuth: () => miguAuth,
        enqueueTracks: (tracks) => syncQueue.enqueue(tracks),
        logger,
      }),
      createAdminMiguTokenRoute({
        updateMiguToken: async (pacmtoken): Promise<UpdateMiguTokenOutcome> => {
          try {
            const result = await miguClient.verifyAndPersistToken(pacmtoken);
            miguAuth = 'ok';
            keepalive.startOrReset();
            logger.info('admin_migu_token_updated', {
              miguAuth,
              tokenUpdatedAt: result.savedUpdatedAt,
              rotated: result.newPacmToken !== null,
            });
            return {
              status: 'ok',
              miguAuth: 'ok',
              tokenUpdatedAt: result.savedUpdatedAt,
            };
          } catch (error) {
            if (error instanceof MiguAuthExpiredError) {
              logger.warn('admin_migu_token_rejected', {
                code: error.code,
                statusCode: error.statusCode,
                reason: error.message,
              });
              return {
                status: 'invalid_token',
                message: error.message,
              };
            }
            if (error instanceof MiguUpstreamTransientError) {
              logger.warn('admin_migu_token_upstream_unavailable', {
                code: error.code,
                statusCode: error.statusCode,
                error,
              });
              return {
                status: 'upstream_unavailable',
              };
            }
            throw error;
          }
        },
      }),
    ],
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(config.port, config.host);
    });
  } catch (error) {
    credentialWatcher.stop();
    keepalive.stop();
    throw error;
  }

  const address = server.address();
  const actualPort =
    address && typeof address !== 'string' ? address.port : config.port;
  const baseUrl = `http://${config.host}:${actualPort}`;

  logger.info('http_server_listening', {
    host: config.host,
    port: actualPort,
    miguAuth,
  });

  const closeHttpServer = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => {
        if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
          reject(err);
          return;
        }
        resolve();
      });
      server.closeIdleConnections?.();
    });

  const runGracefulShutdown = createGracefulShutdown({
    logger,
    gracePeriodMs: options.shutdownGracePeriodMs,
    onShutdownStart: () => {
      shuttingDown = true;
    },
    closeHttpServer,
    stopKeepalive: () => {
      keepalive.stop();
    },
    stopCredentialWatcher: () => {
      credentialWatcher.stop();
    },
    clearPendingBatch: () => {
      syncQueue.clearPending();
    },
    waitForInFlightMutex: () => mutex.waitForIdle(),
    onForceTimeout: () => {
      server.closeAllConnections?.();
    },
  });

  let shutdownInvoked = false;
  const shutdown: ShutdownFn = (signal) => {
    shutdownInvoked = true;
    return runGracefulShutdown(signal);
  };

  return {
    server,
    baseUrl,
    getHealth,
    waitForIdle: () => syncQueue.waitForIdle(),
    shutdown,
    stop: async () => {
      if (shutdownInvoked) {
        await shutdown();
        return;
      }
      shuttingDown = true;
      const closed = closeHttpServer();
      keepalive.stop();
      credentialWatcher.stop();
      syncQueue.clearPending();
      await closed;
    },
  };
}
