import { queryUserInfo as sdkQueryUserInfo } from 'migu-api-enhanced';
import type { AsyncMutex } from '../auth/async-mutex.js';
import type { CredentialStore } from '../auth/credential-store.js';

export interface RawQueryUserInfoResponse {
  data?: {
    code?: string | number;
    info?: string;
    userInfoItem?: unknown;
  };
  newPacmToken?: string;
}

export interface MiguSdkAdapter {
  queryUserInfo(pacmtoken: string): Promise<RawQueryUserInfoResponse>;
}

export interface QueryUserInfoResult {
  code: string;
  info: string | undefined;
  userInfoItem: unknown;
  newPacmToken: string | null;
  savedUpdatedAt: string | null;
}

export interface MiguClientOptions {
  credentialStore: CredentialStore;
  mutex: AsyncMutex;
  timeoutMs: number;
  sdk?: MiguSdkAdapter;
  onTokenRotated?: (updatedAt: string) => void;
}

export class MiguUpstreamTransientError extends Error {
  readonly code?: string;
  readonly statusCode?: number;

  constructor(message: string, options?: { code?: string; statusCode?: number; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = 'MiguUpstreamTransientError';
    this.code = options?.code;
    this.statusCode = options?.statusCode;
  }
}

export class UpstreamTimeoutError extends MiguUpstreamTransientError {
  constructor(operation: string, timeoutMs: number) {
    super(`Migu upstream operation "${operation}" timed out after ${timeoutMs}ms`, {
      code: 'ETIMEDOUT',
    });
    this.name = 'UpstreamTimeoutError';
  }
}

export class MiguAuthExpiredError extends Error {
  readonly code?: string;
  readonly statusCode?: number;

  constructor(message: string, options?: { code?: string; statusCode?: number; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = 'MiguAuthExpiredError';
    this.code = options?.code;
    this.statusCode = options?.statusCode;
  }
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_BUSINESS_CODES = new Set(['199999']);

const defaultSdkAdapter: MiguSdkAdapter = {
  queryUserInfo: (pacmtoken: string) => sdkQueryUserInfo(pacmtoken),
};

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const errObj = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof errObj.response?.status === 'number') {
    return errObj.response.status;
  }
  if (typeof errObj.status === 'number') {
    return errObj.status;
  }
  return undefined;
}

function extractErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function classifyUpstreamThrow(operation: string, error: unknown, isUserScoped: boolean): Error {
  if (error instanceof MiguUpstreamTransientError || error instanceof MiguAuthExpiredError) {
    return error;
  }

  const statusCode = extractHttpStatus(error);
  const errorCode = extractErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);

  if (isUserScoped && (statusCode === 401 || statusCode === 403)) {
    return new MiguAuthExpiredError(`Migu auth rejected during ${operation} (HTTP ${statusCode})`, {
      statusCode,
      cause: error,
    });
  }

  if (statusCode === 429 || (statusCode !== undefined && statusCode >= 500 && statusCode < 600)) {
    return new MiguUpstreamTransientError(
      `Migu upstream HTTP ${statusCode} during ${operation}: ${message}`,
      { statusCode, cause: error },
    );
  }

  if (errorCode && TRANSIENT_NETWORK_CODES.has(errorCode)) {
    return new MiguUpstreamTransientError(
      `Migu upstream network error (${errorCode}) during ${operation}: ${message}`,
      { code: errorCode, cause: error },
    );
  }

  return new MiguUpstreamTransientError(`Migu upstream error during ${operation}: ${message}`, {
    code: errorCode,
    statusCode,
    cause: error,
  });
}

async function withTimeout<T>(operation: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new UpstreamTimeoutError(operation, timeoutMs));
      }, timeoutMs);
    });
    return await Promise.race([fn(), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class MiguClient {
  private readonly credentialStore: CredentialStore;
  private readonly mutex: AsyncMutex;
  private readonly timeoutMs: number;
  private readonly sdk: MiguSdkAdapter;
  private readonly onTokenRotated?: (updatedAt: string) => void;

  constructor(options: MiguClientOptions) {
    this.credentialStore = options.credentialStore;
    this.mutex = options.mutex;
    this.timeoutMs = options.timeoutMs;
    this.sdk = options.sdk ?? defaultSdkAdapter;
    this.onTokenRotated = options.onTokenRotated;
  }

  async queryUserInfo(pacmtoken: string): Promise<QueryUserInfoResult> {
    return this.mutex.runExclusive(async () => {
      let raw: RawQueryUserInfoResponse;
      try {
        raw = await withTimeout('queryUserInfo', this.timeoutMs, () =>
          this.sdk.queryUserInfo(pacmtoken),
        );
      } catch (error) {
        throw classifyUpstreamThrow('queryUserInfo', error, true);
      }

      const code = raw?.data?.code !== undefined ? String(raw.data.code) : '';
      const info = typeof raw?.data?.info === 'string' ? raw.data.info : undefined;

      if (code !== '000000') {
        if (TRANSIENT_BUSINESS_CODES.has(code)) {
          throw new MiguUpstreamTransientError(
            `Migu upstream busy during queryUserInfo (code=${code}, info=${info ?? ''})`,
            { code },
          );
        }
        throw new MiguAuthExpiredError(
          `Migu auth expired during queryUserInfo (code=${code || 'unknown'}, info=${info ?? ''})`,
          { code: code || undefined },
        );
      }

      const rotatedToken =
        typeof raw.newPacmToken === 'string' && raw.newPacmToken.trim().length > 0
          ? raw.newPacmToken.trim()
          : null;

      let savedUpdatedAt: string | null = null;
      if (rotatedToken !== null) {
        const saved = await this.credentialStore.saveAtomically(rotatedToken);
        savedUpdatedAt = saved.updatedAt;
        this.onTokenRotated?.(saved.updatedAt);
      }

      return {
        code,
        info,
        userInfoItem: raw.data?.userInfoItem,
        newPacmToken: rotatedToken,
        savedUpdatedAt,
      };
    });
  }
}
