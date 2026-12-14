import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore } from '../../src/auth/credential-store.js';
import { CredentialFileWatcher } from '../../src/auth/keepalive.js';
import { createLogger } from '../../src/logger.js';
import { MiguAuthExpiredError, type QueryUserInfoResult } from '../../src/migu/client.js';

const tempDirs: string[] = [];
const watchers: CredentialFileWatcher[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cred-watcher-test-'));
  tempDirs.push(dir);
  return dir;
}

async function atomicWriteExternal(
  credPath: string,
  pacmtoken: string,
  updatedAt = '2026-12-14T14:00:00.000Z',
): Promise<void> {
  const tmpPath = `${credPath}.ext.${process.pid}.${Math.random().toString(16).slice(2)}`;
  const content = `${JSON.stringify({ migu: { pacmtoken, updatedAt } }, null, 2)}\n`;
  await fs.writeFile(tmpPath, content, { mode: 0o600 });
  await fs.rename(tmpPath, credPath);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function createCapturingLogger(logs: string[]) {
  return createLogger({
    level: 'debug',
    format: 'json',
    stdout: (line) => logs.push(line),
    stderr: (line) => logs.push(line),
  });
}

afterEach(async () => {
  for (const watcher of watchers.splice(0)) {
    watcher.stop();
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('CredentialFileWatcher', () => {
  it('reloads externally atomic-written credentials via fs.watch, verifies token, and notifies onReloaded', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const logs: string[] = [];
    const logger = createCapturingLogger(logs);
    const store = new CredentialStore(credPath, logger);

    let currentToken: string | null = null;
    const onReloaded = vi.fn((info: { pacmtoken: string }) => {
      currentToken = info.pacmtoken;
    });
    const verifyToken = vi.fn().mockResolvedValue({
      code: '000000',
      info: 'ok',
      userInfoItem: undefined,
      newPacmToken: null,
      savedUpdatedAt: null,
    } satisfies QueryUserInfoResult);

    const watcher = new CredentialFileWatcher({
      credentialStore: store,
      getCurrentToken: () => currentToken,
      verifyToken,
      onReloaded,
      logger,
      pollIntervalMs: 60_000,
    });
    watchers.push(watcher);
    await watcher.start();

    await atomicWriteExternal(credPath, 'external-fresh-secret-token', '2026-12-14T14:10:00.000Z');

    await waitForCondition(() => onReloaded.mock.calls.length === 1);
    expect(verifyToken).toHaveBeenCalledTimes(1);
    expect(verifyToken).toHaveBeenCalledWith('external-fresh-secret-token');
    expect(onReloaded).toHaveBeenCalledWith({
      pacmtoken: 'external-fresh-secret-token',
      updatedAt: '2026-12-14T14:10:00.000Z',
      rotated: false,
    });
    expect(logs.join('\n')).not.toContain('external-fresh-secret-token');
  });

  it('falls back to stat.mtimeMs polling when fs.watch misses events or fails to attach', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const logs: string[] = [];
    const logger = createCapturingLogger(logs);
    const store = new CredentialStore(credPath, logger);

    let currentToken: string | null = 'old-token';
    const onReloaded = vi.fn((info: { pacmtoken: string }) => {
      currentToken = info.pacmtoken;
    });
    const verifyToken = vi.fn().mockResolvedValue({
      code: '000000',
      info: 'ok',
      userInfoItem: undefined,
      newPacmToken: 'rotated-after-reload-secret',
      savedUpdatedAt: '2026-12-14T14:20:00.000Z',
    } satisfies QueryUserInfoResult);

    const brokenWatch = (() => {
      throw new Error('ENOSPC: inotify limit reached');
    }) as unknown as typeof import('node:fs').watch;

    const watcher = new CredentialFileWatcher({
      credentialStore: store,
      getCurrentToken: () => currentToken,
      verifyToken,
      onReloaded,
      logger,
      pollIntervalMs: 40,
      watchDir: brokenWatch,
    });
    watchers.push(watcher);
    await watcher.start();

    await atomicWriteExternal(credPath, 'polled-new-secret-token', '2026-12-14T14:15:00.000Z');

    await waitForCondition(() => onReloaded.mock.calls.length === 1);
    expect(verifyToken).toHaveBeenCalledWith('polled-new-secret-token');
    expect(onReloaded).toHaveBeenCalledWith({
      pacmtoken: 'rotated-after-reload-secret',
      updatedAt: '2026-12-14T14:20:00.000Z',
      rotated: true,
    });
    expect(logs.join('\n')).not.toContain('polled-new-secret-token');
    expect(logs.join('\n')).not.toContain('rotated-after-reload-secret');
  });

  it('precisely ignores self-writes via CredentialStore.saveAtomically and unchanged token values', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const logs: string[] = [];
    const logger = createCapturingLogger(logs);
    const store = new CredentialStore(credPath, logger);

    await store.saveAtomically('self-token-v1');
    let currentToken: string | null = 'self-token-v1';
    const onReloaded = vi.fn();
    const verifyToken = vi.fn();

    const watcher = new CredentialFileWatcher({
      credentialStore: store,
      getCurrentToken: () => currentToken,
      verifyToken,
      onReloaded,
      logger,
      pollIntervalMs: 30,
    });
    watchers.push(watcher);
    await watcher.start();

    // 1. Self-write via store.saveAtomically -> must be ignored even though token changed
    const saved = await store.saveAtomically('self-token-v2');
    currentToken = saved.pacmtoken;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(verifyToken).not.toHaveBeenCalled();
    expect(onReloaded).not.toHaveBeenCalled();

    // 2. External write with identical pacmtoken -> must be ignored
    await new Promise((resolve) => setTimeout(resolve, 20));
    await atomicWriteExternal(credPath, 'self-token-v2', '2026-12-14T14:30:00.000Z');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(verifyToken).not.toHaveBeenCalled();
    expect(onReloaded).not.toHaveBeenCalled();
  });

  it('logs warnings without crashing on corrupted files or invalid tokens, and recovers on subsequent valid write', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const logs: string[] = [];
    const logger = createCapturingLogger(logs);
    const store = new CredentialStore(credPath, logger);

    let currentToken: string | null = null;
    const onReloaded = vi.fn((info: { pacmtoken: string }) => {
      currentToken = info.pacmtoken;
    });
    const verifyToken = vi.fn().mockImplementation(async (token: string) => {
      if (token === 'bad-external-token') {
        throw new MiguAuthExpiredError('invalid token', { code: '850001' });
      }
      return {
        code: '000000',
        info: 'ok',
        userInfoItem: undefined,
        newPacmToken: null,
        savedUpdatedAt: null,
      } satisfies QueryUserInfoResult;
    });

    const watcher = new CredentialFileWatcher({
      credentialStore: store,
      getCurrentToken: () => currentToken,
      verifyToken,
      onReloaded,
      logger,
      pollIntervalMs: 30,
    });
    watchers.push(watcher);
    await watcher.start();

    // 1. Write corrupted JSON
    await fs.writeFile(credPath, '{not-valid-json', { mode: 0o600 });
    await waitForCondition(() => logs.some((line) => line.includes('credentials_file_reload_corrupted')));
    expect(onReloaded).not.toHaveBeenCalled();

    // 2. Write valid JSON with invalid token
    await new Promise((resolve) => setTimeout(resolve, 20));
    await atomicWriteExternal(credPath, 'bad-external-token');
    await waitForCondition(() => logs.some((line) => line.includes('credentials_file_reload_invalid_token')));
    expect(onReloaded).not.toHaveBeenCalled();

    // 3. Write valid token -> still recovers cleanly
    await new Promise((resolve) => setTimeout(resolve, 20));
    await atomicWriteExternal(credPath, 'good-external-token');
    await waitForCondition(() => onReloaded.mock.calls.length === 1);
    expect(currentToken).toBe('good-external-token');
  });

  it('retries hot reload on next poll after a transient verification failure instead of getting stuck', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const logs: string[] = [];
    const logger = createCapturingLogger(logs);
    const store = new CredentialStore(credPath, logger);

    let currentToken: string | null = null;
    const onReloaded = vi.fn((info: { pacmtoken: string }) => {
      currentToken = info.pacmtoken;
    });
    const verifyToken = vi
      .fn()
      .mockRejectedValueOnce(new Error('ETIMEDOUT transient'))
      .mockResolvedValueOnce({
        code: '000000',
        info: 'ok',
        userInfoItem: undefined,
        newPacmToken: null,
        savedUpdatedAt: null,
      } satisfies QueryUserInfoResult);

    const watcher = new CredentialFileWatcher({
      credentialStore: store,
      getCurrentToken: () => currentToken,
      verifyToken,
      onReloaded,
      logger,
      pollIntervalMs: 40,
    });
    watchers.push(watcher);
    await watcher.start();

    await atomicWriteExternal(credPath, 'transient-then-ok-token', '2026-12-14T15:00:00.000Z');

    await waitForCondition(() => onReloaded.mock.calls.length === 1, 2_000);
    expect(verifyToken).toHaveBeenCalledTimes(2);
    expect(currentToken).toBe('transient-then-ok-token');
  });
});
