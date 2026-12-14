import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AsyncMutex } from '../../src/auth/async-mutex.js';
import { CredentialStore } from '../../src/auth/credential-store.js';
import { createLogger } from '../../src/logger.js';
import {
  MiguAuthExpiredError,
  MiguClient,
  MiguUpstreamError,
  MiguUpstreamTransientError,
  UpstreamTimeoutError,
  type MiguSdkAdapter,
} from '../../src/migu/client.js';

const tempDirs: string[] = [];

async function makeStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'migu-client-test-'));
  tempDirs.push(dir);
  const logger = createLogger({
    level: 'debug',
    format: 'json',
    stdout: () => {},
    stderr: () => {},
  });
  return new CredentialStore(path.join(dir, 'credentials.json'), logger);
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('MiguClient', () => {
  it('persists non-empty newPacmToken inside the mutex and notifies onTokenRotated', async () => {
    const store = await makeStore();
    await store.saveAtomically('old-token');
    const onTokenRotated = vi.fn();

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'success', userInfoItem: { nickname: 'test' } },
        newPacmToken: 'rotated-token-v2',
      }),
    };

    const client = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk,
      onTokenRotated,
    });

    const result = await client.queryUserInfo('old-token');

    expect(result.code).toBe('000000');
    expect(result.newPacmToken).toBe('rotated-token-v2');
    expect(result.savedUpdatedAt).toBeTruthy();
    expect(onTokenRotated).toHaveBeenCalledWith(result.savedUpdatedAt);

    const loaded = await store.load();
    expect(loaded?.migu.pacmtoken).toBe('rotated-token-v2');
  });

  it('does not overwrite existing credentials when newPacmToken is empty or missing', async () => {
    const store = await makeStore();
    await store.saveAtomically('existing-valid-token');
    const onTokenRotated = vi.fn();

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'success' },
        newPacmToken: '   ',
      }),
    };

    const client = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk,
      onTokenRotated,
    });

    const result = await client.queryUserInfo('existing-valid-token');
    expect(result.newPacmToken).toBeNull();
    expect(result.savedUpdatedAt).toBeNull();
    expect(onTokenRotated).not.toHaveBeenCalled();

    const loaded = await store.load();
    expect(loaded?.migu.pacmtoken).toBe('existing-valid-token');
  });

  it('serializes concurrent ckfetch calls via AsyncMutex so older responses cannot overwrite newer tokens', async () => {
    const store = await makeStore();
    await store.saveAtomically('token-v0');
    const mutex = new AsyncMutex();

    let callCount = 0;
    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockImplementation(async () => {
        callCount += 1;
        const current = callCount;
        await new Promise((resolve) => setTimeout(resolve, current === 1 ? 40 : 5));
        return {
          data: { code: '000000', info: 'ok' },
          newPacmToken: `token-v${current}`,
        };
      }),
    };

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk,
    });

    await Promise.all([client.queryUserInfo('token-v0'), client.queryUserInfo('token-v0')]);

    const loaded = await store.load();
    expect(loaded?.migu.pacmtoken).toBe('token-v2');
  });

  it('enforces upstream timeout and throws UpstreamTimeoutError (transient)', async () => {
    const store = await makeStore();
    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: () => new Promise(() => {}),
    };

    const client = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 40,
      sdk,
    });

    await expect(client.queryUserInfo('any-token')).rejects.toThrow(UpstreamTimeoutError);
    await expect(client.queryUserInfo('any-token')).rejects.toThrow(MiguUpstreamTransientError);
  });

  it('classifies network errors, HTTP 429/5xx, and code 199999 as transient errors', async () => {
    const store = await makeStore();
    const cases: Array<() => Promise<unknown>> = [
      () => Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
      () => Promise.reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
      () => Promise.reject(Object.assign(new Error('dns'), { code: 'ENOTFOUND' })),
      () => Promise.reject(Object.assign(new Error('rate limited'), { response: { status: 429 } })),
      () => Promise.reject(Object.assign(new Error('bad gateway'), { response: { status: 502 } })),
      () => Promise.resolve({ data: { code: '199999', info: '系统繁忙' }, newPacmToken: '' }),
      () => Promise.resolve({ data: '<html>502 gateway</html>', newPacmToken: '' }),
      () => Promise.resolve({ data: {}, newPacmToken: '' }),
    ];

    for (const impl of cases) {
      const client = new MiguClient({
        credentialStore: store,
        mutex: new AsyncMutex(),
        timeoutMs: 1000,
        sdk: { queryUserInfo: impl as MiguSdkAdapter['queryUserInfo'] },
      });

      await expect(client.queryUserInfo('token')).rejects.toThrow(MiguUpstreamTransientError);
    }
  });

  it('classifies HTTP 401/403 and non-000000 non-transient business codes as MiguAuthExpiredError', async () => {
    const store = await makeStore();
    const cases: Array<() => Promise<unknown>> = [
      () => Promise.reject(Object.assign(new Error('unauth'), { response: { status: 401 } })),
      () => Promise.reject(Object.assign(new Error('forbidden'), { response: { status: 403 } })),
      () => Promise.resolve({ data: { code: '290001', info: '未登录' }, newPacmToken: '' }),
      () => Promise.resolve({ data: { code: '850001', info: '登录超时' }, newPacmToken: '' }),
      () => Promise.resolve({ data: { code: '850003', info: 'token失效' }, newPacmToken: '' }),
    ];

    for (const impl of cases) {
      const client = new MiguClient({
        credentialStore: store,
        mutex: new AsyncMutex(),
        timeoutMs: 1000,
        sdk: { queryUserInfo: impl as MiguSdkAdapter['queryUserInfo'] },
      });

      await expect(client.queryUserInfo('token')).rejects.toThrow(MiguAuthExpiredError);
    }
  });

  it('searchSong passes raw text without encodeURIComponent, narrows items[i].song, and bypasses AsyncMutex', async () => {
    const store = await makeStore();
    const mutex = new AsyncMutex();
    const searchSongMock = vi.fn().mockResolvedValue({
      code: '000000',
      data: {
        items: [
          {
            song: {
              contentId: '600547019230000001',
              songName: '春庭雪',
              singerList: [{ name: '等什么君' }, { name: 123 }, null],
              playNumDesc: '5.0亿',
              showTags: ['HQ', 42],
            },
          },
          { song: null },
          {},
          {
            song: {
              contentId: ' 600547019230000002 ',
              songName: '春庭雪（DJ版）',
              singerList: 'invalid',
            },
          },
        ],
      },
    });

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk: {
        queryUserInfo: vi.fn(),
        searchSong: searchSongMock,
        checkCanListen: vi.fn(),
      },
    });

    // Hold the mutex indefinitely while calling public read-only searchSong
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockTask = mutex.runExclusive(async () => {
      await lockHeld;
    });

    const queryText = '春庭雪 / A&B?';
    const songs = await client.searchSong(queryText, 1);

    releaseLock();
    await lockTask;

    expect(searchSongMock).toHaveBeenCalledWith(queryText, 1);
    expect(songs).toEqual([
      {
        contentId: '600547019230000001',
        songName: '春庭雪',
        singerList: [{ name: '等什么君' }],
        playNumDesc: '5.0亿',
        showTags: ['HQ'],
      },
      {
        contentId: '600547019230000002',
        songName: '春庭雪（DJ版）',
        singerList: [],
        playNumDesc: undefined,
        showTags: undefined,
      },
    ]);
  });

  it('searchSong enforces timeout and classifies upstream errors as transient', async () => {
    const store = await makeStore();
    const timeoutClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 40,
      sdk: {
        queryUserInfo: vi.fn(),
        searchSong: () => new Promise(() => {}),
        checkCanListen: vi.fn(),
      },
    });

    await expect(timeoutClient.searchSong('稻香', 1)).rejects.toThrow(UpstreamTimeoutError);

    const transientCases: Array<() => Promise<unknown>> = [
      () => Promise.reject(Object.assign(new Error('reset'), { code: 'ECONNRESET' })),
      () => Promise.reject(Object.assign(new Error('rate limited'), { response: { status: 429 } })),
      () => Promise.reject(Object.assign(new Error('server error'), { response: { status: 503 } })),
      () => Promise.resolve({ code: '199999', info: '系统繁忙' }),
      () => Promise.resolve('<html>502</html>'),
      () => Promise.resolve({}),
    ];

    for (const impl of transientCases) {
      const client = new MiguClient({
        credentialStore: store,
        mutex: new AsyncMutex(),
        timeoutMs: 1000,
        sdk: {
          queryUserInfo: vi.fn(),
          searchSong: impl,
          checkCanListen: vi.fn(),
        },
      });
      await expect(client.searchSong('稻香', 1)).rejects.toThrow(MiguUpstreamTransientError);
    }

    const nonTransientCases: Array<() => Promise<unknown>> = [
      () => Promise.reject(Object.assign(new Error('bad request'), { response: { status: 400 } })),
      () => Promise.resolve({ code: '500001', info: 'invalid params' }),
    ];

    for (const impl of nonTransientCases) {
      const client = new MiguClient({
        credentialStore: store,
        mutex: new AsyncMutex(),
        timeoutMs: 1000,
        sdk: {
          queryUserInfo: vi.fn(),
          searchSong: impl,
          checkCanListen: vi.fn(),
        },
      });
      const rejection = client.searchSong('稻香', 1);
      await expect(rejection).rejects.toThrow(MiguUpstreamError);
      await expect(rejection).rejects.not.toThrow(MiguUpstreamTransientError);
    }
  });

  it('checkCanListen narrows canListenRespItemList, skips empty input, and bypasses AsyncMutex', async () => {
    const store = await makeStore();
    const mutex = new AsyncMutex();
    const checkCanListenMock = vi.fn().mockResolvedValue({
      code: '000000',
      info: 'ok',
      data: {
        canListenRespItemList: [
          { contentId: '600547019230000001', canListen: true, limitLength: false },
          { contentId: ' 600547019230000002 ', canListen: false, limitLength: true },
          { contentId: '600547019230000003', canListen: false, limitLength: false },
          { contentId: '', canListen: true, limitLength: false },
          { contentId: '600547019230000004', canListen: 'yes', limitLength: false },
          null,
        ],
      },
    });

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk: {
        queryUserInfo: vi.fn(),
        searchSong: vi.fn(),
        checkCanListen: checkCanListenMock,
      },
    });

    expect(await client.checkCanListen('   ')).toEqual([]);
    expect(checkCanListenMock).not.toHaveBeenCalled();

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockTask = mutex.runExclusive(async () => {
      await lockHeld;
    });

    const items = await client.checkCanListen('600547019230000001,600547019230000002');

    releaseLock();
    await lockTask;

    expect(checkCanListenMock).toHaveBeenCalledWith('600547019230000001,600547019230000002');
    expect(items).toEqual([
      { contentId: '600547019230000001', canListen: true, limitLength: false },
      { contentId: '600547019230000002', canListen: false, limitLength: true },
      { contentId: '600547019230000003', canListen: false, limitLength: false },
    ]);
  });

  it('checkCanListen enforces timeout and classifies upstream errors as transient', async () => {
    const store = await makeStore();
    const timeoutClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 40,
      sdk: {
        queryUserInfo: vi.fn(),
        searchSong: vi.fn(),
        checkCanListen: () => new Promise(() => {}),
      },
    });

    await expect(timeoutClient.checkCanListen('600547019230000001')).rejects.toThrow(
      UpstreamTimeoutError,
    );

    const errorClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        queryUserInfo: vi.fn(),
        searchSong: vi.fn(),
        checkCanListen: vi.fn().mockResolvedValue({ code: '199999', info: '系统繁忙' }),
      },
    });

    await expect(errorClient.checkCanListen('600547019230000001')).rejects.toThrow(
      MiguUpstreamTransientError,
    );
  });

  it('addSongToMyList filters blanks, converts string successNum, returns repeats, and persists rotated token inside mutex', async () => {
    const store = await makeStore();
    await store.saveAtomically('token-v1');
    const onTokenRotated = vi.fn();
    const mutex = new AsyncMutex();

    const addSongMock = vi.fn().mockResolvedValue({
      data: {
        code: '000000',
        info: 'success',
        data: {
          musicListId: '237996173',
          successNum: '2',
          fail2LocalCheckContentIdList: ['600547019230000099'],
          fail2RepeatContentIdList: ['600547019230000003'],
        },
      },
      newPacmToken: 'token-v2-rotated',
    });

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk: {
        addSongToMyList: addSongMock,
      },
      onTokenRotated,
    });

    const result = await client.addSongToMyList('token-v1', '237996173', [
      ' 600547019230000001 ',
      '',
      '   ',
      '600547019230000002',
      '600547019230000003',
      '',
    ]);

    expect(addSongMock).toHaveBeenCalledWith(
      'token-v1',
      '237996173',
      '600547019230000001,600547019230000002,600547019230000003',
    );
    expect(result).toMatchObject({
      code: '000000',
      info: 'success',
      musicListId: '237996173',
      successNum: 2,
      fail2LocalCheckContentIdList: ['600547019230000099'],
      fail2RepeatContentIdList: ['600547019230000003'],
      newPacmToken: 'token-v2-rotated',
    });
    expect(typeof result.successNum).toBe('number');
    expect(result.savedUpdatedAt).toBeTruthy();
    expect(onTokenRotated).toHaveBeenCalledWith(result.savedUpdatedAt);

    const loaded = await store.load();
    expect(loaded?.migu.pacmtoken).toBe('token-v2-rotated');
  });

  it('addSongToMyList skips SDK call when all contentIds are empty/whitespace', async () => {
    const store = await makeStore();
    const addSongMock = vi.fn();

    const client = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        addSongToMyList: addSongMock,
      },
    });

    const result = await client.addSongToMyList('token-v1', '237996173', ['', '   ']);
    expect(addSongMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      code: '000000',
      info: undefined,
      musicListId: '237996173',
      successNum: 0,
      fail2LocalCheckContentIdList: [],
      fail2RepeatContentIdList: [],
      newPacmToken: null,
      savedUpdatedAt: null,
    });
  });

  it('addSongToMyList serializes with queryUserInfo via AsyncMutex and classifies transient/auth errors', async () => {
    const store = await makeStore();
    const mutex = new AsyncMutex();
    const order: string[] = [];

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk: {
        queryUserInfo: vi.fn().mockImplementation(async () => {
          order.push('query:start');
          await new Promise((resolve) => setTimeout(resolve, 35));
          order.push('query:end');
          return { data: { code: '000000', info: 'ok' }, newPacmToken: '' };
        }),
        addSongToMyList: vi.fn().mockImplementation(async () => {
          order.push('add:start');
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push('add:end');
          return {
            data: { code: '000000', data: { musicListId: '237996173', successNum: '1' } },
            newPacmToken: '',
          };
        }),
      },
    });

    await Promise.all([
      client.queryUserInfo('token-v1'),
      client.addSongToMyList('token-v1', '237996173', ['600547019230000001']),
    ]);
    expect(order).toEqual(['query:start', 'query:end', 'add:start', 'add:end']);

    const authExpiredClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        addSongToMyList: vi.fn().mockResolvedValue({
          data: { code: '850001', info: '登录超时' },
          newPacmToken: '',
        }),
      },
    });
    await expect(
      authExpiredClient.addSongToMyList('token-v1', '237996173', ['600547019230000001']),
    ).rejects.toThrow(MiguAuthExpiredError);

    const transientClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 40,
      sdk: {
        addSongToMyList: () => new Promise(() => {}),
      },
    });
    await expect(
      transientClient.addSongToMyList('token-v1', '237996173', ['600547019230000001']),
    ).rejects.toThrow(UpstreamTimeoutError);
  });

  it('verifyAndPersistToken persists newPacmToken or input token once inside mutex and leaves credentials untouched on failure', async () => {
    const store = await makeStore();
    await store.saveAtomically('initial-old-token');
    const onTokenRotated = vi.fn();

    const saveSpy = vi.spyOn(store, 'saveAtomically');

    // Case 1: upstream returns newPacmToken -> persists newPacmToken once
    const clientWithRotated = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        queryUserInfo: vi.fn().mockResolvedValue({
          data: { code: '000000', info: 'ok' },
          newPacmToken: 'upstream-rotated-token',
        }),
      },
      onTokenRotated,
    });

    const rotatedRes = await clientWithRotated.verifyAndPersistToken('submitted-token-1');
    expect(rotatedRes.effectivePacmToken).toBe('upstream-rotated-token');
    expect(rotatedRes.savedUpdatedAt).toBeTruthy();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(onTokenRotated).toHaveBeenCalledTimes(1);
    expect(onTokenRotated).toHaveBeenCalledWith(rotatedRes.savedUpdatedAt);
    expect((await store.load())?.migu.pacmtoken).toBe('upstream-rotated-token');

    // Case 2: upstream returns empty newPacmToken -> persists submitted token once
    saveSpy.mockClear();
    onTokenRotated.mockClear();
    const clientWithoutRotated = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        queryUserInfo: vi.fn().mockResolvedValue({
          data: { code: '000000', info: 'ok' },
          newPacmToken: '',
        }),
      },
      onTokenRotated,
    });

    const fallbackRes = await clientWithoutRotated.verifyAndPersistToken('submitted-token-2');
    expect(fallbackRes.effectivePacmToken).toBe('submitted-token-2');
    expect(fallbackRes.savedUpdatedAt).toBeTruthy();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(onTokenRotated).toHaveBeenCalledTimes(1);
    expect(onTokenRotated).toHaveBeenCalledWith(fallbackRes.savedUpdatedAt);
    expect((await store.load())?.migu.pacmtoken).toBe('submitted-token-2');

    // Case 3: auth expired or transient failure -> throws and does not overwrite credentials
    saveSpy.mockClear();
    onTokenRotated.mockClear();
    const invalidClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        queryUserInfo: vi.fn().mockResolvedValue({
          data: { code: '850001', info: '未登录' },
          newPacmToken: '',
        }),
      },
      onTokenRotated,
    });
    await expect(invalidClient.verifyAndPersistToken('bad-token')).rejects.toThrow(
      MiguAuthExpiredError,
    );
    expect(saveSpy).not.toHaveBeenCalled();
    expect(onTokenRotated).not.toHaveBeenCalled();
    expect((await store.load())?.migu.pacmtoken).toBe('submitted-token-2');
  });

  it('resolves token provider lazily inside AsyncMutex so queued calls see the latest rotated token', async () => {
    const store = await makeStore();
    await store.saveAtomically('token-T1');
    let currentToken: string | null = 'token-T1';
    const seenTokens: string[] = [];

    const client = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      onTokenPersisted: (saved) => {
        currentToken = saved.pacmtoken;
      },
      sdk: {
        addSongToMyList: vi.fn().mockImplementation(async (token: string) => {
          seenTokens.push(`add:${token}`);
          await new Promise((resolve) => setTimeout(resolve, 30));
          return {
            data: { code: '000000', data: { musicListId: '237996173', successNum: '1' } },
            newPacmToken: 'token-T2',
          };
        }),
        queryUserInfo: vi.fn().mockImplementation(async (token: string) => {
          seenTokens.push(`query:${token}`);
          if (token === 'token-T1') {
            return { data: { code: '850001', info: 'stale token' }, newPacmToken: '' };
          }
          return { data: { code: '000000', info: 'ok' }, newPacmToken: '' };
        }),
      },
    });

    await Promise.all([
      client.addSongToMyList(() => currentToken, '237996173', ['600547019230000001']),
      client.queryUserInfo(() => currentToken),
    ]);

    expect(seenTokens).toEqual(['add:token-T1', 'query:token-T2']);
    expect(currentToken).toBe('token-T2');
  });

  it('getPacmToken extracts pacmToken, bypasses AsyncMutex, validates payload, and enforces timeout', async () => {
    const store = await makeStore();
    const mutex = new AsyncMutex();
    const getPacmTokenMock = vi.fn().mockResolvedValue({
      pacmToken: '  exchanged-pacmtoken-value  ',
      body: { resultCode: '000000' },
    });

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk: { getPacmToken: getPacmTokenMock },
    });

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockTask = mutex.runExclusive(async () => {
      await lockHeld;
    });

    const result = await client.getPacmToken('  st-token-123  ');

    releaseLock();
    await lockTask;

    expect(getPacmTokenMock).toHaveBeenCalledWith('st-token-123');
    expect(result).toEqual({
      pacmToken: 'exchanged-pacmtoken-value',
      body: { resultCode: '000000' },
    });

    const emptyTokenClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        getPacmToken: vi.fn().mockResolvedValue({ pacmToken: '   ', body: { code: '999999' } }),
      },
    });
    await expect(emptyTokenClient.getPacmToken('st-token-123')).rejects.toThrow(MiguUpstreamError);

    const timeoutClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 40,
      sdk: {
        getPacmToken: () => new Promise(() => {}),
      },
    });
    await expect(timeoutClient.getPacmToken('st-token-123')).rejects.toThrow(UpstreamTimeoutError);
  });

  it('loginPhone.getMsgCode sends SMS code, bypasses AsyncMutex, rejects error responses, and enforces timeout', async () => {
    const store = await makeStore();
    const mutex = new AsyncMutex();
    const getMsgCodeMock = vi.fn().mockResolvedValue({
      status: 2000,
      message: '发送成功',
    });

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk: { loginPhoneGetMsgCode: getMsgCodeMock },
    });

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockTask = mutex.runExclusive(async () => {
      await lockHeld;
    });

    const res = await client.loginPhone.getMsgCode(' 13800138000 ');

    releaseLock();
    await lockTask;

    expect(getMsgCodeMock).toHaveBeenCalledWith('13800138000');
    expect(res.status).toBe(2000);

    const encryptErrClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: { loginPhoneGetMsgCode: vi.fn().mockResolvedValue({ error: 'encrypt error' }) },
    });
    await expect(encryptErrClient.loginPhone.getMsgCode('13800138000')).rejects.toThrow(
      MiguUpstreamError,
    );

    const badStatusClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        loginPhoneGetMsgCode: vi.fn().mockResolvedValue({ status: 4001, message: '请求过于频繁' }),
      },
    });
    await expect(badStatusClient.loginPhone.getMsgCode('13800138000')).rejects.toThrow(
      MiguUpstreamError,
    );

    const missingStatusClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: { loginPhoneGetMsgCode: vi.fn().mockResolvedValue({}) },
    });
    await expect(missingStatusClient.loginPhone.getMsgCode('13800138000')).rejects.toThrow(
      MiguUpstreamTransientError,
    );

    const timeoutClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 40,
      sdk: { loginPhoneGetMsgCode: () => new Promise(() => {}) },
    });
    await expect(timeoutClient.loginPhone.getMsgCode('13800138000')).rejects.toThrow(
      UpstreamTimeoutError,
    );
  });

  it('loginPhone.authn extracts ST token, bypasses AsyncMutex, rejects invalid responses, and enforces timeout', async () => {
    const store = await makeStore();
    const mutex = new AsyncMutex();
    const authnMock = vi.fn().mockResolvedValue({
      status: 2000,
      result: { token: '  st-token-from-result  ' },
    });

    const client = new MiguClient({
      credentialStore: store,
      mutex,
      timeoutMs: 1000,
      sdk: { loginPhoneAuthn: authnMock },
    });

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lockTask = mutex.runExclusive(async () => {
      await lockHeld;
    });

    const res = await client.loginPhone.authn(' 13800138000 ', ' 123456 ');

    releaseLock();
    await lockTask;

    expect(authnMock).toHaveBeenCalledWith('13800138000', '123456');
    expect(res.token).toBe('st-token-from-result');

    const topLevelTokenClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: { loginPhoneAuthn: vi.fn().mockResolvedValue({ status: 2000, token: 'st-top-level' }) },
    });
    expect((await topLevelTokenClient.loginPhone.authn('13800138000', '123456')).token).toBe(
      'st-top-level',
    );

    const failedAuthClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: {
        loginPhoneAuthn: vi.fn().mockResolvedValue({ status: 4002, message: '验证码错误' }),
      },
    });
    await expect(failedAuthClient.loginPhone.authn('13800138000', '000000')).rejects.toThrow(
      MiguUpstreamError,
    );

    const missingTokenClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 1000,
      sdk: { loginPhoneAuthn: vi.fn().mockResolvedValue({ status: 2000, result: {} }) },
    });
    await expect(missingTokenClient.loginPhone.authn('13800138000', '123456')).rejects.toThrow(
      MiguUpstreamError,
    );

    const timeoutClient = new MiguClient({
      credentialStore: store,
      mutex: new AsyncMutex(),
      timeoutMs: 40,
      sdk: { loginPhoneAuthn: () => new Promise(() => {}) },
    });
    await expect(timeoutClient.loginPhone.authn('13800138000', '123456')).rejects.toThrow(
      UpstreamTimeoutError,
    );
  });
});
