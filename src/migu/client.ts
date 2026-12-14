import {
  addSongToMyList as sdkAddSongToMyList,
  checkCanListen as sdkCheckCanListen,
  getPacmToken as sdkGetPacmToken,
  queryUserInfo as sdkQueryUserInfo,
  searchSong as sdkSearchSong,
} from 'migu-api-enhanced';
import { loginPhone as sdkLoginPhone } from 'migu-api-enhanced/login';
import type { AsyncMutex } from '../auth/async-mutex.js';
import type { CredentialStore } from '../auth/credential-store.js';
import type {
  CanListenItem,
  MiguSearchSinger,
  MiguSearchSong,
  SavedCredentialResult,
} from '../domain/types.js';

export type PacmTokenSource = string | (() => string | null);

export interface RawUserScopedResponse {
  data?: {
    code?: string | number;
    info?: string;
    userInfoItem?: unknown;
    data?: unknown;
  };
  newPacmToken?: string;
}

export type RawQueryUserInfoResponse = RawUserScopedResponse;

export interface MiguSdkAdapter {
  queryUserInfo(pacmtoken: string): Promise<RawQueryUserInfoResponse>;
  addSongToMyList(
    pacmtoken: string,
    playlistId: string,
    contentIds: string,
  ): Promise<RawUserScopedResponse>;
  searchSong(text: string, page?: number): Promise<unknown>;
  checkCanListen(contentIds: string): Promise<unknown>;
  getPacmToken(stToken: string): Promise<unknown>;
  loginPhoneGetMsgCode(phone: string): Promise<unknown>;
  loginPhoneAuthn(phone: string, msgCode: string): Promise<unknown>;
}

export interface GetPacmTokenResult {
  pacmToken: string;
  body: unknown;
}

export interface LoginPhoneMsgCodeResult {
  status: number | undefined;
  message: string | undefined;
  raw: unknown;
}

export interface LoginPhoneAuthnResult {
  token: string;
  status: number | undefined;
  message: string | undefined;
  raw: unknown;
}

export interface QueryUserInfoResult {
  code: string;
  info: string | undefined;
  userInfoItem: unknown;
  newPacmToken: string | null;
  savedUpdatedAt: string | null;
}

export interface VerifyAndPersistTokenResult extends QueryUserInfoResult {
  effectivePacmToken: string;
  savedUpdatedAt: string;
}

export interface AddSongToMyListResult {
  code: string;
  info: string | undefined;
  musicListId: string;
  successNum: number;
  fail2LocalCheckContentIdList: string[];
  fail2RepeatContentIdList: string[];
  newPacmToken: string | null;
  savedUpdatedAt: string | null;
}

export interface MiguClientOptions {
  credentialStore: CredentialStore;
  mutex: AsyncMutex;
  timeoutMs: number;
  sdk?: Partial<MiguSdkAdapter>;
  onTokenRotated?: (updatedAt: string) => void;
  onTokenPersisted?: (saved: SavedCredentialResult) => void;
}

interface MiguErrorOptions {
  code?: string;
  statusCode?: number;
  cause?: unknown;
}

abstract class MiguClientError extends Error {
  readonly code?: string;
  readonly statusCode?: number;

  constructor(message: string, options?: MiguErrorOptions) {
    super(message, { cause: options?.cause });
    this.code = options?.code;
    this.statusCode = options?.statusCode;
  }
}

export class MiguUpstreamError extends MiguClientError {
  constructor(message: string, options?: MiguErrorOptions) {
    super(message, options);
    this.name = 'MiguUpstreamError';
  }
}

export class MiguUpstreamTransientError extends MiguClientError {
  constructor(message: string, options?: MiguErrorOptions) {
    super(message, options);
    this.name = 'MiguUpstreamTransientError';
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

export class MiguAuthExpiredError extends MiguClientError {
  constructor(message: string, options?: MiguErrorOptions) {
    super(message, options);
    this.name = 'MiguAuthExpiredError';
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
  addSongToMyList: (pacmtoken: string, playlistId: string, contentIds: string) =>
    sdkAddSongToMyList(pacmtoken, playlistId, contentIds),
  searchSong: (text: string, page = 1) => sdkSearchSong(text, page),
  checkCanListen: (contentIds: string) => sdkCheckCanListen(contentIds),
  getPacmToken: (stToken: string) => sdkGetPacmToken(stToken),
  loginPhoneGetMsgCode: (phone: string) => sdkLoginPhone.getMsgCode(phone),
  loginPhoneAuthn: (phone: string, msgCode: string) => sdkLoginPhone.authn(phone, msgCode),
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

function tryClassifyTransientThrow(operation: string, error: unknown): Error | null {
  if (error instanceof MiguUpstreamTransientError) {
    return error;
  }

  const statusCode = extractHttpStatus(error);
  const errorCode = extractErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);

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

  return null;
}

function classifyUserScopedThrow(operation: string, error: unknown): Error {
  if (error instanceof MiguAuthExpiredError) {
    return error;
  }

  const transient = tryClassifyTransientThrow(operation, error);
  if (transient !== null) {
    return transient;
  }

  const statusCode = extractHttpStatus(error);
  const errorCode = extractErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);

  if (statusCode === 401 || statusCode === 403) {
    return new MiguAuthExpiredError(`Migu auth rejected during ${operation} (HTTP ${statusCode})`, {
      statusCode,
      cause: error,
    });
  }

  return new MiguUpstreamTransientError(`Migu upstream error during ${operation}: ${message}`, {
    code: errorCode,
    statusCode,
    cause: error,
  });
}

function classifyPublicReadThrow(operation: string, error: unknown): Error {
  if (error instanceof MiguUpstreamError) {
    return error;
  }

  const transient = tryClassifyTransientThrow(operation, error);
  if (transient !== null) {
    return transient;
  }

  const statusCode = extractHttpStatus(error);
  const errorCode = extractErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);

  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return new MiguUpstreamError(`Migu upstream HTTP ${statusCode} during ${operation}: ${message}`, {
      statusCode,
      cause: error,
    });
  }

  return new MiguUpstreamTransientError(`Migu upstream error during ${operation}: ${message}`, {
    code: errorCode,
    statusCode,
    cause: error,
  });
}

function assertPublicSuccessEnvelope(
  operation: string,
  raw: unknown,
): { code: string; info?: string; data: unknown } {
  if (!raw || typeof raw !== 'object') {
    throw new MiguUpstreamTransientError(
      `Migu upstream returned malformed payload during ${operation}`,
    );
  }

  const record = raw as { code?: unknown; info?: unknown; data?: unknown };
  if (record.code === undefined || record.code === null) {
    throw new MiguUpstreamTransientError(
      `Migu upstream returned malformed payload without business code during ${operation}`,
    );
  }

  const code = String(record.code).trim();
  const info = typeof record.info === 'string' ? record.info : undefined;

  if (code.length === 0) {
    throw new MiguUpstreamTransientError(
      `Migu upstream returned empty business code during ${operation}`,
    );
  }

  if (code !== '000000') {
    if (TRANSIENT_BUSINESS_CODES.has(code)) {
      throw new MiguUpstreamTransientError(
        `Migu upstream busy during ${operation} (code=${code}, info=${info ?? ''})`,
        { code },
      );
    }
    throw new MiguUpstreamError(
      `Migu upstream non-success code during ${operation} (code=${code}, info=${info ?? ''})`,
      { code },
    );
  }

  return { code, info, data: record.data };
}

function narrowSearchSong(rawSong: unknown): MiguSearchSong | null {
  if (!rawSong || typeof rawSong !== 'object') {
    return null;
  }

  const song = rawSong as {
    contentId?: unknown;
    songName?: unknown;
    singerList?: unknown;
    playNumDesc?: unknown;
    showTags?: unknown;
  };

  const contentId = typeof song.contentId === 'string' ? song.contentId.trim() : '';
  const songName = typeof song.songName === 'string' ? song.songName : '';

  const singerList: MiguSearchSinger[] = [];
  if (Array.isArray(song.singerList)) {
    for (const entry of song.singerList) {
      if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
        singerList.push({ name: (entry as { name: string }).name });
      }
    }
  }

  const playNumDesc = typeof song.playNumDesc === 'string' ? song.playNumDesc : undefined;

  let showTags: string[] | undefined;
  if (Array.isArray(song.showTags)) {
    showTags = song.showTags.filter((tag): tag is string => typeof tag === 'string');
  }

  return {
    contentId,
    songName,
    singerList,
    playNumDesc,
    showTags,
  };
}

function narrowCanListenItem(rawItem: unknown): CanListenItem | null {
  if (!rawItem || typeof rawItem !== 'object') {
    return null;
  }

  const item = rawItem as {
    contentId?: unknown;
    canListen?: unknown;
    limitLength?: unknown;
  };

  if (
    typeof item.contentId !== 'string' ||
    item.contentId.trim().length === 0 ||
    typeof item.canListen !== 'boolean' ||
    typeof item.limitLength !== 'boolean'
  ) {
    return null;
  }

  return {
    contentId: item.contentId.trim(),
    canListen: item.canListen,
    limitLength: item.limitLength,
  };
}

function narrowStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseNonNegativeNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return 0;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
  return 0;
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

function assertPassportResponse(
  operation: string,
  raw: unknown,
): { status: number | undefined; message: string | undefined; record: Record<string, unknown> } {
  if (!raw || typeof raw !== 'object') {
    throw new MiguUpstreamTransientError(
      `Migu passport returned malformed payload during ${operation}`,
    );
  }

  const record = raw as Record<string, unknown>;
  if (typeof record.error === 'string' && record.error.trim().length > 0) {
    throw new MiguUpstreamError(
      `Migu passport error during ${operation}: ${record.error.trim()}`,
    );
  }

  const rawStatus = record.status;
  const parsedStatus =
    typeof rawStatus === 'number'
      ? rawStatus
      : typeof rawStatus === 'string' && rawStatus.trim().length > 0 && Number.isFinite(Number(rawStatus))
        ? Number(rawStatus)
        : undefined;

  const message =
    typeof record.message === 'string'
      ? record.message
      : typeof record.desc === 'string'
        ? record.desc
        : typeof record.info === 'string'
          ? record.info
          : undefined;

  if (parsedStatus !== undefined && parsedStatus !== 2000) {
    throw new MiguUpstreamError(
      `Migu passport rejected ${operation} (status=${parsedStatus}, message=${message ?? ''})`,
      { code: String(parsedStatus) },
    );
  }

  return { status: parsedStatus, message, record };
}

export class MiguClient {
  private readonly credentialStore: CredentialStore;
  private readonly mutex: AsyncMutex;
  private readonly timeoutMs: number;
  private readonly sdk: MiguSdkAdapter;
  private readonly onTokenRotated?: (updatedAt: string) => void;
  private readonly onTokenPersisted?: (saved: SavedCredentialResult) => void;

  constructor(options: MiguClientOptions) {
    this.credentialStore = options.credentialStore;
    this.mutex = options.mutex;
    this.timeoutMs = options.timeoutMs;
    this.sdk = {
      ...defaultSdkAdapter,
      ...options.sdk,
    };
    this.onTokenRotated = options.onTokenRotated;
    this.onTokenPersisted = options.onTokenPersisted;
  }

  private async invokeUserScoped(
    operation: string,
    tokenSource: PacmTokenSource,
    fn: (pacmtoken: string) => Promise<RawUserScopedResponse>,
    fallbackPersistToken?: string,
  ): Promise<{
    code: string;
    info: string | undefined;
    data: NonNullable<RawUserScopedResponse['data']>;
    newPacmToken: string | null;
    savedUpdatedAt: string | null;
  }> {
    return this.mutex.runExclusive(async () => {
      const resolvedRaw = typeof tokenSource === 'function' ? tokenSource() : tokenSource;
      const resolvedToken = typeof resolvedRaw === 'string' ? resolvedRaw.trim() : '';
      if (resolvedToken.length === 0) {
        throw new MiguAuthExpiredError(`Migu pacmtoken is unavailable during ${operation}`);
      }

      let raw: RawUserScopedResponse;
      try {
        raw = await withTimeout(operation, this.timeoutMs, () => fn(resolvedToken));
      } catch (error) {
        throw classifyUserScopedThrow(operation, error);
      }

      const data = raw?.data;
      if (!data || typeof data !== 'object' || data.code === undefined || data.code === null) {
        throw new MiguUpstreamTransientError(
          `Migu upstream returned malformed payload without business code during ${operation}`,
        );
      }

      const code = String(data.code).trim();
      const info = typeof data.info === 'string' ? data.info : undefined;

      if (code.length === 0) {
        throw new MiguUpstreamTransientError(
          `Migu upstream returned empty business code during ${operation}`,
        );
      }

      if (code !== '000000') {
        if (TRANSIENT_BUSINESS_CODES.has(code)) {
          throw new MiguUpstreamTransientError(
            `Migu upstream busy during ${operation} (code=${code}, info=${info ?? ''})`,
            { code },
          );
        }
        throw new MiguAuthExpiredError(
          `Migu auth expired during ${operation} (code=${code}, info=${info ?? ''})`,
          { code },
        );
      }

      const rotatedToken =
        typeof raw.newPacmToken === 'string' && raw.newPacmToken.trim().length > 0
          ? raw.newPacmToken.trim()
          : null;

      const tokenToPersist = rotatedToken ?? fallbackPersistToken ?? null;
      let savedUpdatedAt: string | null = null;
      if (tokenToPersist !== null) {
        const saved = await this.credentialStore.saveAtomically(tokenToPersist);
        savedUpdatedAt = saved.updatedAt;
        this.onTokenPersisted?.(saved);
        this.onTokenRotated?.(saved.updatedAt);
      }

      return {
        code,
        info,
        data,
        newPacmToken: rotatedToken,
        savedUpdatedAt,
      };
    });
  }

  async queryUserInfo(tokenSource: PacmTokenSource): Promise<QueryUserInfoResult> {
    const res = await this.invokeUserScoped('queryUserInfo', tokenSource, (token) =>
      this.sdk.queryUserInfo(token),
    );
    return {
      code: res.code,
      info: res.info,
      userInfoItem: res.data.userInfoItem,
      newPacmToken: res.newPacmToken,
      savedUpdatedAt: res.savedUpdatedAt,
    };
  }

  async verifyAndPersistToken(pacmtoken: string): Promise<VerifyAndPersistTokenResult> {
    const trimmed = pacmtoken.trim();
    const res = await this.invokeUserScoped(
      'queryUserInfo',
      trimmed,
      (token) => this.sdk.queryUserInfo(token),
      trimmed,
    );
    const effectivePacmToken = res.newPacmToken ?? trimmed;
    const savedUpdatedAt = res.savedUpdatedAt ?? new Date().toISOString();
    return {
      code: res.code,
      info: res.info,
      userInfoItem: res.data.userInfoItem,
      newPacmToken: res.newPacmToken,
      effectivePacmToken,
      savedUpdatedAt,
    };
  }

  async addSongToMyList(
    tokenSource: PacmTokenSource,
    playlistId: string,
    contentIds: readonly string[],
  ): Promise<AddSongToMyListResult> {
    const cleanedIds = contentIds.map((id) => id.trim()).filter((id) => id.length > 0);
    if (cleanedIds.length === 0) {
      return {
        code: '000000',
        info: undefined,
        musicListId: playlistId,
        successNum: 0,
        fail2LocalCheckContentIdList: [],
        fail2RepeatContentIdList: [],
        newPacmToken: null,
        savedUpdatedAt: null,
      };
    }

    const joinedIds = cleanedIds.join(',');
    const res = await this.invokeUserScoped('addSongToMyList', tokenSource, (token) =>
      this.sdk.addSongToMyList(token, playlistId, joinedIds),
    );

    const payload =
      res.data.data && typeof res.data.data === 'object'
        ? (res.data.data as {
            musicListId?: unknown;
            successNum?: unknown;
            fail2LocalCheckContentIdList?: unknown;
            fail2RepeatContentIdList?: unknown;
          })
        : {};

    return {
      code: res.code,
      info: res.info,
      musicListId:
        typeof payload.musicListId === 'string' && payload.musicListId.trim().length > 0
          ? payload.musicListId.trim()
          : playlistId,
      successNum: parseNonNegativeNumber(payload.successNum),
      fail2LocalCheckContentIdList: narrowStringArray(payload.fail2LocalCheckContentIdList),
      fail2RepeatContentIdList: narrowStringArray(payload.fail2RepeatContentIdList),
      newPacmToken: res.newPacmToken,
      savedUpdatedAt: res.savedUpdatedAt,
    };
  }

  private async invokePublicRead(operation: string, fn: () => Promise<unknown>): Promise<unknown> {
    let raw: unknown;
    try {
      raw = await withTimeout(operation, this.timeoutMs, fn);
    } catch (error) {
      throw classifyPublicReadThrow(operation, error);
    }
    return assertPublicSuccessEnvelope(operation, raw).data;
  }

  async searchSong(text: string, page = 1): Promise<MiguSearchSong[]> {
    const data = await this.invokePublicRead('searchSong', () => this.sdk.searchSong(text, page));
    if (!data || typeof data !== 'object') {
      return [];
    }

    const items = (data as { items?: unknown }).items;
    if (!Array.isArray(items)) {
      return [];
    }

    const songs: MiguSearchSong[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const narrowed = narrowSearchSong((item as { song?: unknown }).song);
      if (narrowed !== null) {
        songs.push(narrowed);
      }
    }
    return songs;
  }

  async checkCanListen(contentIds: string): Promise<CanListenItem[]> {
    const trimmedIds = contentIds.trim();
    if (trimmedIds.length === 0) {
      return [];
    }

    const data = await this.invokePublicRead('checkCanListen', () =>
      this.sdk.checkCanListen(trimmedIds),
    );
    if (!data || typeof data !== 'object') {
      return [];
    }

    const list = (data as { canListenRespItemList?: unknown }).canListenRespItemList;
    if (!Array.isArray(list)) {
      return [];
    }

    const results: CanListenItem[] = [];
    for (const item of list) {
      const narrowed = narrowCanListenItem(item);
      if (narrowed !== null) {
        results.push(narrowed);
      }
    }
    return results;
  }

  async getPacmToken(stToken: string): Promise<GetPacmTokenResult> {
    const trimmed = stToken.trim();
    if (trimmed.length === 0) {
      throw new MiguUpstreamError('ST token must not be empty for getPacmToken');
    }

    let raw: unknown;
    try {
      raw = await withTimeout('getPacmToken', this.timeoutMs, () => this.sdk.getPacmToken(trimmed));
    } catch (error) {
      throw classifyPublicReadThrow('getPacmToken', error);
    }

    if (!raw || typeof raw !== 'object') {
      throw new MiguUpstreamTransientError(
        'Migu upstream returned malformed payload during getPacmToken',
      );
    }

    const record = raw as { pacmToken?: unknown; body?: unknown };
    const pacmToken = typeof record.pacmToken === 'string' ? record.pacmToken.trim() : '';
    if (pacmToken.length === 0) {
      throw new MiguUpstreamError('Migu upstream did not return a valid pacmToken');
    }

    return {
      pacmToken,
      body: record.body,
    };
  }

  readonly loginPhone = {
    getMsgCode: async (phone: string): Promise<LoginPhoneMsgCodeResult> => {
      const trimmedPhone = phone.trim();
      if (trimmedPhone.length === 0) {
        throw new MiguUpstreamError('Phone number must not be empty for loginPhone.getMsgCode');
      }

      let raw: unknown;
      try {
        raw = await withTimeout('loginPhone.getMsgCode', this.timeoutMs, () =>
          this.sdk.loginPhoneGetMsgCode(trimmedPhone),
        );
      } catch (error) {
        throw classifyPublicReadThrow('loginPhone.getMsgCode', error);
      }

      const { status, message } = assertPassportResponse('loginPhone.getMsgCode', raw);
      return { status, message, raw };
    },

    authn: async (phone: string, msgCode: string): Promise<LoginPhoneAuthnResult> => {
      const trimmedPhone = phone.trim();
      const trimmedCode = msgCode.trim();
      if (trimmedPhone.length === 0 || trimmedCode.length === 0) {
        throw new MiguUpstreamError('Phone number and SMS code must not be empty for loginPhone.authn');
      }

      let raw: unknown;
      try {
        raw = await withTimeout('loginPhone.authn', this.timeoutMs, () =>
          this.sdk.loginPhoneAuthn(trimmedPhone, trimmedCode),
        );
      } catch (error) {
        throw classifyPublicReadThrow('loginPhone.authn', error);
      }

      const { status, message, record } = assertPassportResponse('loginPhone.authn', raw);
      const resultObj =
        record.result && typeof record.result === 'object'
          ? (record.result as Record<string, unknown>)
          : undefined;

      const rawToken =
        typeof resultObj?.token === 'string'
          ? resultObj.token
          : typeof record.token === 'string'
            ? record.token
            : '';
      const token = rawToken.trim();
      if (token.length === 0) {
        throw new MiguUpstreamError('Migu passport loginPhone.authn did not return an ST token');
      }

      return { token, status, message, raw };
    },
  };
}
