import type http from 'node:http';
import { AsyncMutex } from './auth/async-mutex.js';
import { CredentialStore } from './auth/credential-store.js';
import { KeepaliveManager } from './auth/keepalive.js';
import type { AppConfig } from './config.js';
import type { HealthSnapshot, MiguAuthStatus } from './domain/types.js';
import {
  createAdminMiguTokenRoute,
  createHttpServer,
  createIngestTracksRoute,
} from './http/server.js';
import type { Logger } from './logger.js';
import { CatalogMatcher } from './matching/matcher.js';
import {
  MiguAuthExpiredError,
  MiguClient,
  type MiguSdkAdapter,
} from './migu/client.js';
import { SyncQueue } from './sync/queue.js';
import { SyncWorker, type SleepFn } from './sync/worker.js';

export interface StartServiceOptions {
  config: AppConfig;
  logger: Logger;
  sdk?: Partial<MiguSdkAdapter>;
  sleep?: SleepFn;
  random?: () => number;
  keepaliveRetryDelaysMs?: readonly number[];
  keepaliveSleep?: SleepFn;
  onPauseKeepalive?: () => void;
}

export interface RunningService {
  server: http.Server;
  baseUrl: string;
  getHealth: () => HealthSnapshot;
  waitForIdle: () => Promise<void>;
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

  const miguClient = new MiguClient({
    credentialStore,
    mutex,
    timeoutMs: config.upstreamTimeoutMs,
    sdk: options.sdk,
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
    queryUserInfo: (token) => miguClient.queryUserInfo(token),
    onVerified: (result, usedToken) => {
      miguAuth = 'ok';
      currentPacmToken = result.newPacmToken ?? usedToken;
      if (result.savedUpdatedAt) {
        tokenUpdatedAt = result.savedUpdatedAt;
      }
    },
    onAuthExpired: () => {
      miguAuth = 'expired';
      currentPacmToken = null;
      options.onPauseKeepalive?.();
    },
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

  const matcher = new CatalogMatcher(miguClient);
  const syncWorker = new SyncWorker({
    matcher,
    targetPlaylistId: config.miguTargetPlaylistId,
    logger,
    addSongToMyList: async (playlistId, contentIds) => {
      if (!currentPacmToken) {
        throw new MiguAuthExpiredError('Migu pacmtoken is unavailable');
      }
      const res = await miguClient.addSongToMyList(currentPacmToken, playlistId, contentIds);
      if (res.newPacmToken) {
        currentPacmToken = res.newPacmToken;
      }
      return res;
    },
    onBatchCompleted: (completedAt) => {
      lastSyncAt = completedAt;
    },
    isAuthExpired: () => miguAuth === 'expired',
    isShuttingDown: () => shuttingDown,
    onAuthExpired: () => {
      miguAuth = 'expired';
      currentPacmToken = null;
      keepalive.pause();
      options.onPauseKeepalive?.();
    },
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
        updateMiguToken: async (pacmtoken) => {
          const result = await miguClient.verifyAndPersistToken(pacmtoken);
          currentPacmToken = result.effectivePacmToken;
          tokenUpdatedAt = result.savedUpdatedAt;
          miguAuth = 'ok';
          keepalive.startOrReset();
          logger.info('admin_migu_token_updated', {
            miguAuth,
            tokenUpdatedAt,
            rotated: result.newPacmToken !== null,
          });
          return {
            updated: true,
            miguAuth: 'ok',
            tokenUpdatedAt,
          };
        },
        logger,
      }),
    ],
  });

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

  const address = server.address();
  const actualPort =
    address && typeof address !== 'string' ? address.port : config.port;
  const baseUrl = `http://${config.host}:${actualPort}`;

  logger.info('http_server_listening', {
    host: config.host,
    port: actualPort,
    miguAuth,
  });

  return {
    server,
    baseUrl,
    getHealth,
    waitForIdle: () => syncQueue.waitForIdle(),
    stop: () =>
      new Promise<void>((resolve, reject) => {
        shuttingDown = true;
        keepalive.stop();
        syncQueue.clearPending();
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      }),
  };
}
