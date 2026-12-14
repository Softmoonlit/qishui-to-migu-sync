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

    const sdk: MiguSdkAdapter = {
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

    const sdk: MiguSdkAdapter = {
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
    const sdk: MiguSdkAdapter = {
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
    const sdk: MiguSdkAdapter = {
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
});
