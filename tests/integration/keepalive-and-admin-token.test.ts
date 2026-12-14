import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startService, type RunningService } from '../../src/app.js';
import type { AppConfig } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import type { MiguSdkAdapter } from '../../src/migu/client.js';

const INGEST_TOKEN = 'secret-admin-and-ingest-token-never-log';
const TARGET_PLAYLIST_ID = '237996173';
const tempDirs: string[] = [];
const runningServices: RunningService[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'keepalive-admin-test-'));
  tempDirs.push(dir);
  return dir;
}

async function writeCredFile(credPath: string, pacmtoken: string, updatedAt = '2026-12-14T10:00:00.000Z'): Promise<void> {
  await fs.writeFile(
    credPath,
    JSON.stringify({ migu: { pacmtoken, updatedAt } }, null, 2),
    { mode: 0o600 },
  );
}

function createConfig(credentialsPath: string, miguKeepaliveIntervalMs = 1_800_000): AppConfig {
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
  pollMs = 10,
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

describe('Sliding keepalive and POST /api/v1/admin/migu-token integration', () => {
  it('retries startup verification on transient network errors without crashing and recovers to ok', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await writeCredFile(credPath, 'startup-transient-token-secret');

    const logs: string[] = [];
    const retrySleeps: number[] = [];
    const networkErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

    const queryUserInfo = vi
      .fn()
      .mockRejectedValueOnce(networkErr)
      .mockResolvedValueOnce({
        data: { code: '000000', info: 'ok' },
        newPacmToken: 'startup-recovered-token-secret',
      });

    const service = await startService({
      config: createConfig(credPath, 60_000),
      logger: createTestLogger(logs),
      sdk: { queryUserInfo },
      keepaliveRetryDelaysMs: [10, 20],
      keepaliveSleep: async (ms) => {
        retrySleeps.push(ms);
      },
    });
    runningServices.push(service);

    expect(queryUserInfo).toHaveBeenCalledTimes(2);
    expect(retrySleeps).toEqual([10]);

    const healthRes = await fetch(`${service.baseUrl}/healthz`);
    const health = (await healthRes.json()) as { status: string; miguAuth: string };
    expect(health.status).toBe('ok');
    expect(health.miguAuth).toBe('ok');

    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain('startup-transient-token-secret');
    expect(joinedLogs).not.toContain('startup-recovered-token-secret');
  });

  it('slides keepalive timer forward when addSongToMyList persists a newPacmToken', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await writeCredFile(credPath, 'initial-sliding-token-secret');

    const logs: string[] = [];
    const keepaliveTimestamps: number[] = [];
    let addSongTime = 0;

    const queryUserInfo = vi.fn().mockImplementation(async () => {
      keepaliveTimestamps.push(Date.now());
      return {
        data: { code: '000000', info: 'ok' },
        newPacmToken: '',
      };
    });

    const service = await startService({
      config: createConfig(credPath, 300),
      logger: createTestLogger(logs),
      sdk: {
        queryUserInfo,
        searchSong: vi.fn().mockResolvedValue({
          code: '000000',
          data: {
            items: [
              {
                song: {
                  contentId: '600547019230000001',
                  songName: '晴天',
                  singerList: [{ name: '周杰伦' }],
                  playNumDesc: '1.2亿',
                },
              },
            ],
          },
        }),
        checkCanListen: vi.fn().mockResolvedValue({
          code: '000000',
          data: {
            canListenRespItemList: [
              { contentId: '600547019230000001', canListen: true, limitLength: false },
            ],
          },
        }),
        addSongToMyList: vi.fn().mockImplementation(async () => {
          addSongTime = Date.now();
          return {
            data: {
              code: '000000',
              data: { musicListId: TARGET_PLAYLIST_ID, successNum: '1' },
            },
            newPacmToken: 'rotated-via-add-song-secret',
          };
        }),
      },
      sleep: async () => {},
    });
    runningServices.push(service);

    // 1st call is startup verification
    expect(queryUserInfo).toHaveBeenCalledTimes(1);

    // Wait 100ms (1/3 into 300ms interval), then trigger addSongToMyList returning newPacmToken
    await new Promise((resolve) => setTimeout(resolve, 100));
    const ingestRes = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tracks: [{ title: '晴天', artists: ['周杰伦'] }],
      }),
    });
    expect(ingestRes.status).toBe(202);
    await service.waitForIdle();
    expect(addSongTime).toBeGreaterThan(0);
    // Ensure keepalive did NOT fire before addSongToMyList rotated the token
    expect(queryUserInfo).toHaveBeenCalledTimes(1);

    // Wait for the next scheduled keepalive (call #2)
    await waitForCondition(() => queryUserInfo.mock.calls.length >= 2, 1_500);
    const secondKeepaliveTime = keepaliveTimestamps[1]!;

    // Because addSongToMyList rotated the token and reset the 300ms timer,
    // the next keepalive must occur >= ~240ms after addSongTime (not at startup + 300ms)
    expect(secondKeepaliveTime - addSongTime).toBeGreaterThanOrEqual(240);
    // And the next keepalive must use the newly rotated token
    expect(queryUserInfo).toHaveBeenNthCalledWith(2, 'rotated-via-add-song-secret');
  });

  it('tolerates transient keepalive failures with 2 retries, then suspends and pauses keepalive on explicit auth expiry', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await writeCredFile(credPath, 'keepalive-lifecycle-token-secret');

    const logs: string[] = [];
    const retrySleeps: number[] = [];
    const transient503 = Object.assign(new Error('503 Service Unavailable'), {
      response: { status: 503 },
    });

    const queryUserInfo = vi
      .fn()
      // Startup verify succeeds
      .mockResolvedValueOnce({ data: { code: '000000', info: 'ok' }, newPacmToken: '' })
      // Keepalive cycle 1: 3 consecutive transient failures (initial + 2 retries) -> stays ok!
      .mockRejectedValueOnce(transient503)
      .mockRejectedValueOnce(transient503)
      .mockRejectedValueOnce(transient503)
      // Keepalive cycle 2: explicit auth expired -> suspends immediately without retrying!
      .mockResolvedValueOnce({ data: { code: '850001', info: '登录超时' }, newPacmToken: '' });

    const service = await startService({
      config: createConfig(credPath, 60),
      logger: createTestLogger(logs),
      sdk: { queryUserInfo },
      keepaliveRetryDelaysMs: [10, 15],
      keepaliveSleep: async (ms) => {
        retrySleeps.push(ms);
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });
    runningServices.push(service);

    // Wait for cycle 1 (3 transient attempts) to complete: total calls = 4
    await waitForCondition(() => queryUserInfo.mock.calls.length >= 4, 1_000);
    expect(retrySleeps).toEqual([10, 15]);

    // Still ok after transient exhaustion (not marked expired)
    if (queryUserInfo.mock.calls.length === 4) {
      expect(service.getHealth().miguAuth).toBe('ok');
    }

    // Wait for cycle 2 to hit explicit expiry -> total calls = 5, enters suspended state
    await waitForCondition(() => service.getHealth().miguAuth === 'expired', 1_000);
    expect(queryUserInfo).toHaveBeenCalledTimes(5);
    expect(retrySleeps).toEqual([10, 15]); // No retries on explicit expiry

    // Wait > 2 keepalive intervals to confirm keepalive timer is paused
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(queryUserInfo).toHaveBeenCalledTimes(5);

    const healthRes = await fetch(`${service.baseUrl}/healthz`);
    expect(await healthRes.json()).toMatchObject({
      status: 'degraded',
      miguAuth: 'expired',
    });

    // Ingest is blocked with 503 while suspended
    const ingestRes = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracks: [{ title: '稻香', artists: ['周杰伦'] }] }),
    });
    expect(ingestRes.status).toBe(503);
    expect(await ingestRes.json()).toEqual({ error: 'migu_auth_expired' });
  });

  it('handles POST /api/v1/admin/migu-token auth, validation, 400 invalid, 502 transient, and 200 hot recovery without leaking secrets', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await writeCredFile(credPath, 'old-expired-token-secret', '2026-12-14T08:00:00.000Z');
    const originalCredRaw = await fs.readFile(credPath, 'utf8');

    const logs: string[] = [];
    const transientErr = Object.assign(new Error('502 Bad Gateway'), { response: { status: 502 } });

    const queryUserInfo = vi.fn().mockImplementation(async (token: string) => {
      if (token === 'old-expired-token-secret' || token === 'invalid-submitted-token-secret') {
        return { data: { code: '850001', info: '登录已失效' }, newPacmToken: '' };
      }
      if (token === 'transient-check-token-secret') {
        throw transientErr;
      }
      if (token === 'valid-submitted-no-rotation-secret') {
        return { data: { code: '000000', info: 'ok' }, newPacmToken: '' };
      }
      if (token === 'valid-submitted-with-rotation-secret') {
        return {
          data: { code: '000000', info: 'ok' },
          newPacmToken: 'upstream-fresh-rotated-secret',
        };
      }
      return { data: { code: '000000', info: 'ok' }, newPacmToken: '' };
    });

    const addSongToMyList = vi.fn().mockResolvedValue({
      data: { code: '000000', data: { musicListId: TARGET_PLAYLIST_ID, successNum: '1' } },
      newPacmToken: '',
    });

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo,
      searchSong: vi.fn().mockResolvedValue({
        code: '000000',
        data: {
          items: [
            {
              song: {
                contentId: '600547019230000009',
                songName: '稻香',
                singerList: [{ name: '周杰伦' }],
                playNumDesc: '2.5亿',
              },
            },
          ],
        },
      }),
      checkCanListen: vi.fn().mockResolvedValue({
        code: '000000',
        data: {
          canListenRespItemList: [
            { contentId: '600547019230000009', canListen: true, limitLength: false },
          ],
        },
      }),
      addSongToMyList,
    };

    const service = await startService({
      config: createConfig(credPath, 80),
      logger: createTestLogger(logs),
      sdk,
      sleep: async () => {},
    });
    runningServices.push(service);

    // Starts in expired/degraded state
    expect(service.getHealth().miguAuth).toBe('expired');

    // 1. Missing Bearer token -> 401
    const unauthRes = await fetch(`${service.baseUrl}/api/v1/admin/migu-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pacmtoken: 'valid-submitted-no-rotation-secret' }),
    });
    expect(unauthRes.status).toBe(401);
    expect(await unauthRes.json()).toEqual({ error: 'unauthorized' });

    // 2. Empty pacmtoken -> 400 invalid_request
    const badReqRes = await fetch(`${service.baseUrl}/api/v1/admin/migu-token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pacmtoken: '   ' }),
    });
    expect(badReqRes.status).toBe(400);
    expect(await badReqRes.json()).toMatchObject({ error: 'invalid_request' });

    // 3. Invalid migu token -> 400 invalid_migu_token, credentials & state untouched
    const invalidRes = await fetch(`${service.baseUrl}/api/v1/admin/migu-token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pacmtoken: 'invalid-submitted-token-secret' }),
    });
    expect(invalidRes.status).toBe(400);
    const invalidBody = (await invalidRes.json()) as { error: string; message: string };
    expect(invalidBody.error).toBe('invalid_migu_token');
    expect(invalidBody.message).toContain('850001');
    expect(JSON.stringify(invalidBody)).not.toContain('invalid-submitted-token-secret');
    expect(await fs.readFile(credPath, 'utf8')).toBe(originalCredRaw);
    expect(service.getHealth().miguAuth).toBe('expired');

    // 4. Upstream transient error -> 502 upstream_unavailable, credentials & state untouched
    const transientRes = await fetch(`${service.baseUrl}/api/v1/admin/migu-token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pacmtoken: 'transient-check-token-secret' }),
    });
    expect(transientRes.status).toBe(502);
    expect(await transientRes.json()).toEqual({ error: 'upstream_unavailable' });
    expect(await fs.readFile(credPath, 'utf8')).toBe(originalCredRaw);
    expect(service.getHealth().miguAuth).toBe('expired');

    // 5. Valid token (without newPacmToken) -> 200 OK, writes input token, backs up old, recovers /healthz & restarts keepalive
    const okRes1 = await fetch(`${service.baseUrl}/api/v1/admin/migu-token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pacmtoken: '  valid-submitted-no-rotation-secret  ' }),
    });
    expect(okRes1.status).toBe(200);
    const okText1 = await okRes1.text();
    expect(okText1).not.toContain('valid-submitted-no-rotation-secret');
    const okBody1 = JSON.parse(okText1) as {
      updated: boolean;
      miguAuth: string;
      tokenUpdatedAt: string;
    };
    expect(okBody1.updated).toBe(true);
    expect(okBody1.miguAuth).toBe('ok');
    expect(okBody1.tokenUpdatedAt).toBeTruthy();

    const savedMain1 = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string; updatedAt: string };
    };
    const savedBak1 = JSON.parse(await fs.readFile(`${credPath}.bak`, 'utf8')) as {
      migu: { pacmtoken: string };
    };
    expect(savedMain1.migu.pacmtoken).toBe('valid-submitted-no-rotation-secret');
    expect(savedBak1.migu.pacmtoken).toBe('old-expired-token-secret');

    const healthRes = await fetch(`${service.baseUrl}/healthz`);
    expect(await healthRes.json()).toMatchObject({
      status: 'ok',
      miguAuth: 'ok',
      tokenUpdatedAt: okBody1.tokenUpdatedAt,
    });

    // Confirm keepalive timer restarted after recovery
    const callsAfterRecovery = queryUserInfo.mock.calls.length;
    await waitForCondition(() => queryUserInfo.mock.calls.length > callsAfterRecovery, 1_000);

    // Confirm ingest now succeeds and syncs with the recovered token
    const ingestRes = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracks: [{ title: '稻香', artists: ['周杰伦'] }] }),
    });
    expect(ingestRes.status).toBe(202);
    await service.waitForIdle();
    expect(addSongToMyList).toHaveBeenCalledWith(
      'valid-submitted-no-rotation-secret',
      TARGET_PLAYLIST_ID,
      '600547019230000009',
    );

    // 6. Valid token with upstream newPacmToken -> persists newPacmToken, never echoes either token
    const okRes2 = await fetch(`${service.baseUrl}/api/v1/admin/migu-token`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pacmtoken: 'valid-submitted-with-rotation-secret' }),
    });
    expect(okRes2.status).toBe(200);
    const okText2 = await okRes2.text();
    expect(okText2).not.toContain('valid-submitted-with-rotation-secret');
    expect(okText2).not.toContain('upstream-fresh-rotated-secret');

    const savedMain2 = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string };
    };
    expect(savedMain2.migu.pacmtoken).toBe('upstream-fresh-rotated-secret');

    // Verify no plaintext secret ever appeared in logs
    const joinedLogs = logs.join('\n');
    for (const secret of [
      INGEST_TOKEN,
      'old-expired-token-secret',
      'invalid-submitted-token-secret',
      'transient-check-token-secret',
      'valid-submitted-no-rotation-secret',
      'valid-submitted-with-rotation-secret',
      'upstream-fresh-rotated-secret',
    ]) {
      expect(joinedLogs).not.toContain(secret);
    }
  });
});
