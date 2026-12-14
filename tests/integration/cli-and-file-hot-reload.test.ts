import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startService, type RunningService } from '../../src/app.js';
import { runCli } from '../../src/cli.js';
import type { AppConfig } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import type { MiguSdkAdapter } from '../../src/migu/client.js';

const INGEST_TOKEN = 'secret-hot-reload-ingest-token';
const TARGET_PLAYLIST_ID = '237996173';
const tempDirs: string[] = [];
const runningServices: RunningService[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hot-reload-int-test-'));
  tempDirs.push(dir);
  return dir;
}

function createConfig(credentialsPath: string, miguKeepaliveIntervalMs = 120): AppConfig {
  return {
    ingestToken: INGEST_TOKEN,
    miguTargetPlaylistId: TARGET_PLAYLIST_ID,
    host: '127.0.0.1',
    port: 0,
    credentialsPath,
    miguKeepaliveIntervalMs,
    upstreamTimeoutMs: 5_000,
    logLevel: 'debug',
    logFormat: 'json',
  };
}

function createTestLogger(logs: string[]) {
  return createLogger({
    level: 'debug',
    format: 'json',
    stdout: (line) => logs.push(line),
    stderr: (line) => logs.push(line),
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  pollMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(async () => {
  await Promise.all(runningServices.splice(0).map((svc) => svc.stop()));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Local recovery CLI & credential file auto hot-reload integration', () => {
  it('auto-reloads credentials written by local CLI while suspended, recovers /healthz to ok, restarts keepalive, and resumes sync', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const logs: string[] = [];

    const serviceQueryUserInfo = vi.fn().mockImplementation(async (token: string) => {
      if (token === 'cli-recovered-pacmtoken-secret') {
        return { data: { code: '000000', info: 'ok' }, newPacmToken: '' };
      }
      return { data: { code: '850001', info: '未登录' }, newPacmToken: '' };
    });

    const addSongToMyList = vi.fn().mockResolvedValue({
      data: { code: '000000', data: { musicListId: TARGET_PLAYLIST_ID, successNum: '1' } },
      newPacmToken: '',
    });

    const serviceSdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: serviceQueryUserInfo,
      searchSong: vi.fn().mockResolvedValue({
        code: '000000',
        data: {
          items: [
            {
              song: {
                contentId: '600547019230000011',
                songName: '青花瓷',
                singerList: [{ name: '周杰伦' }],
                playNumDesc: '3.1亿',
              },
            },
          ],
        },
      }),
      checkCanListen: vi.fn().mockResolvedValue({
        code: '000000',
        data: {
          canListenRespItemList: [
            { contentId: '600547019230000011', canListen: true, limitLength: false },
          ],
        },
      }),
      addSongToMyList,
    };

    // Start service with missing credentials -> suspended (expired/degraded)
    const service = await startService({
      config: createConfig(credPath, 100),
      logger: createTestLogger(logs),
      sdk: serviceSdk,
      sleep: async () => {},
      credentialPollIntervalMs: 50,
    });
    runningServices.push(service);

    const degradedHealth = (await (await fetch(`${service.baseUrl}/healthz`)).json()) as {
      status: string;
      miguAuth: string;
    };
    expect(degradedHealth.status).toBe('degraded');
    expect(degradedHealth.miguAuth).toBe('expired');

    const blockedIngest = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracks: [{ title: '青花瓷', artists: ['周杰伦'] }] }),
    });
    expect(blockedIngest.status).toBe(503);

    // Run local recovery CLI (auth login-sms) to atomically write new credentials
    const cliOut: string[] = [];
    const cliErr: string[] = [];
    const cliExit = await runCli(['auth', 'login-sms'], {
      env: { CREDENTIALS_PATH: credPath, UPSTREAM_TIMEOUT_MS: '5000' },
      sdk: {
        loginPhoneGetMsgCode: vi.fn().mockResolvedValue({ status: 2000 }),
        loginPhoneAuthn: vi.fn().mockResolvedValue({
          status: 2000,
          result: { token: 'cli-st-token-secret' },
        }),
        getPacmToken: vi.fn().mockResolvedValue({
          pacmToken: 'cli-recovered-pacmtoken-secret',
          body: { code: '000000' },
        }),
        queryUserInfo: vi.fn().mockResolvedValue({
          data: { code: '000000', info: 'ok' },
          newPacmToken: '',
        }),
      },
      stdin: Readable.from(['13800138000\n123456\n']),
      stdout: (s) => cliOut.push(s),
      stderr: (s) => cliErr.push(s),
    });
    expect(cliExit).toBe(0);
    expect(cliErr.join('')).toBe('');

    // Daemon automatically hot-reloads without restart
    await waitForCondition(() => service.getHealth().miguAuth === 'ok', 2_000);

    const recoveredHealth = (await (await fetch(`${service.baseUrl}/healthz`)).json()) as {
      status: string;
      miguAuth: string;
      tokenUpdatedAt: string | null;
    };
    expect(recoveredHealth.status).toBe('ok');
    expect(recoveredHealth.miguAuth).toBe('ok');
    expect(recoveredHealth.tokenUpdatedAt).toBeTruthy();

    // Must log INFO auth_reloaded_from_file
    const reloadLogLine = logs.find((line) => line.includes('"event":"auth_reloaded_from_file"'));
    expect(reloadLogLine).toBeTruthy();
    const reloadLog = JSON.parse(reloadLogLine!) as { level: string; event: string; miguAuth: string };
    expect(reloadLog.level).toBe('info');
    expect(reloadLog.miguAuth).toBe('ok');

    // Keepalive timer restarted after recovery
    const callsAfterReload = serviceQueryUserInfo.mock.calls.length;
    await waitForCondition(() => serviceQueryUserInfo.mock.calls.length > callsAfterReload, 1_000);

    // Ingest now succeeds and syncs using the reloaded token
    const ingestRes = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracks: [{ title: '青花瓷', artists: ['周杰伦'] }] }),
    });
    expect(ingestRes.status).toBe(202);
    await service.waitForIdle();
    expect(addSongToMyList).toHaveBeenCalledWith(
      'cli-recovered-pacmtoken-secret',
      TARGET_PLAYLIST_ID,
      '600547019230000011',
    );

    // No plaintext secret in CLI output or service logs
    const combinedOutput = `${logs.join('\n')}\n${cliOut.join('')}\n${cliErr.join('')}`;
    expect(combinedOutput).not.toContain('cli-st-token-secret');
    expect(combinedOutput).not.toContain('cli-recovered-pacmtoken-secret');
    expect(combinedOutput).not.toContain(INGEST_TOKEN);
  });

  it('keeps service healthy when external file writes corrupted JSON or invalid token, and still recovers via polling fallback', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await fs.writeFile(
      credPath,
      `${JSON.stringify({ migu: { pacmtoken: 'initial-good-token', updatedAt: '2026-12-14T10:00:00.000Z' } }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const logs: string[] = [];
    const queryUserInfo = vi.fn().mockImplementation(async (token: string) => {
      if (token === 'initial-good-token') {
        return { data: { code: '000000', info: 'ok' }, newPacmToken: '' };
      }
      if (token === 'external-bad-token') {
        return { data: { code: '850001', info: '登录失效' }, newPacmToken: '' };
      }
      if (token === 'external-good-token-v2') {
        return {
          data: { code: '000000', info: 'ok' },
          newPacmToken: 'rotated-after-file-reload',
        };
      }
      return { data: { code: '000000', info: 'ok' }, newPacmToken: '' };
    });

    const brokenWatch = (() => {
      throw new Error('fs.watch unavailable');
    }) as unknown as typeof import('node:fs').watch;

    const service = await startService({
      config: createConfig(credPath, 60_000),
      logger: createTestLogger(logs),
      sdk: { queryUserInfo },
      credentialPollIntervalMs: 40,
      watchCredentialDir: brokenWatch,
    });
    runningServices.push(service);

    expect(service.getHealth().miguAuth).toBe('ok');

    // 1. Corrupt file externally -> logs warning, service stays ok
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fs.writeFile(credPath, '{broken json', { mode: 0o600 });
    await waitForCondition(() => logs.some((line) => line.includes('credentials_file_reload_corrupted')));
    expect(service.getHealth().miguAuth).toBe('ok');

    // 2. Write invalid token externally -> logs warning, service stays ok
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fs.writeFile(
      credPath,
      `${JSON.stringify({ migu: { pacmtoken: 'external-bad-token', updatedAt: '2026-12-14T11:00:00.000Z' } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await waitForCondition(() =>
      logs.some((line) => line.includes('credentials_file_reload_invalid_token')),
    );
    expect(service.getHealth().miguAuth).toBe('ok');

    // 3. Write valid token externally -> polling fallback picks it up, rotates and persists without self-trigger loop
    await new Promise((resolve) => setTimeout(resolve, 20));
    const tmpPath = `${credPath}.ext.tmp`;
    await fs.writeFile(
      tmpPath,
      `${JSON.stringify({ migu: { pacmtoken: 'external-good-token-v2', updatedAt: '2026-12-14T12:00:00.000Z' } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await fs.rename(tmpPath, credPath);

    await waitForCondition(() => logs.some((line) => line.includes('"event":"auth_reloaded_from_file"')));
    const persisted = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string };
    };
    expect(persisted.migu.pacmtoken).toBe('rotated-after-file-reload');

    // Confirm self-write from rotation did not trigger an extra reload cycle
    const callsAfterRotation = queryUserInfo.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(queryUserInfo.mock.calls.length).toBe(callsAfterRotation);
  });
});
