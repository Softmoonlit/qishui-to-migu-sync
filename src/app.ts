import type http from 'node:http';
import { AsyncMutex } from './auth/async-mutex.js';
import { CredentialStore } from './auth/credential-store.js';
import type { AppConfig } from './config.js';
import type { HealthSnapshot, MiguAuthStatus } from './domain/types.js';
import { createHttpServer, type HttpRoute } from './http/server.js';
import type { Logger } from './logger.js';
import {
  MiguAuthExpiredError,
  MiguClient,
  type MiguSdkAdapter,
} from './migu/client.js';

export interface StartServiceOptions {
  config: AppConfig;
  logger: Logger;
  sdk?: MiguSdkAdapter;
  routes?: HttpRoute[];
}

export interface RunningService {
  server: http.Server;
  baseUrl: string;
  getHealth: () => HealthSnapshot;
  stop: () => Promise<void>;
}

export async function startService(options: StartServiceOptions): Promise<RunningService> {
  const { config, logger } = options;

  let miguAuth: MiguAuthStatus = 'expired';
  let tokenUpdatedAt: string | null = null;
  const lastSyncAt: string | null = null;

  const credentialStore = new CredentialStore(config.credentialsPath, logger);
  const mutex = new AsyncMutex();
  const miguClient = new MiguClient({
    credentialStore,
    mutex,
    timeoutMs: config.upstreamTimeoutMs,
    sdk: options.sdk,
    onTokenRotated: (updatedAt) => {
      tokenUpdatedAt = updatedAt;
    },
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
    tokenUpdatedAt = stored.migu.updatedAt;
    try {
      const result = await miguClient.queryUserInfo(stored.migu.pacmtoken);
      miguAuth = 'ok';
      if (result.savedUpdatedAt) {
        tokenUpdatedAt = result.savedUpdatedAt;
      }
      logger.info('startup_auth_verified', {
        miguAuth,
        tokenUpdatedAt,
        rotated: result.newPacmToken !== null,
      });
    } catch (error) {
      miguAuth = 'expired';
      if (error instanceof MiguAuthExpiredError) {
        logger.error('startup_auth_expired', {
          miguAuth,
          code: error.code,
          statusCode: error.statusCode,
          reason: error.message,
        });
      } else {
        logger.warn('startup_auth_check_transient_failed', {
          miguAuth,
          error,
        });
      }
    }
  }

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
    routes: options.routes,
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
    stop: () =>
      new Promise<void>((resolve, reject) => {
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
