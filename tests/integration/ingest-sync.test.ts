import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startService, type RunningService } from '../../src/app.js';
import type { AppConfig } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import type { MiguSdkAdapter } from '../../src/migu/client.js';

const tempDirs: string[] = [];
const runningServices: RunningService[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ingest-sync-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(runningServices.splice(0).map((svc) => svc.stop()));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const INGEST_TOKEN = 'secret-ingest-token-for-integration-test';
const INITIAL_PACM_TOKEN = 'initial-pacmtoken-secret-v1';
const ROTATED_PACM_TOKEN = 'rotated-pacmtoken-secret-v2';

function createConfig(credentialsPath: string): AppConfig {
  return {
    ingestToken: INGEST_TOKEN,
    miguTargetPlaylistId: '237996173',
    host: '127.0.0.1',
    port: 0,
    credentialsPath,
    miguKeepaliveIntervalMs: 1_800_000,
    upstreamTimeoutMs: 5_000,
    logLevel: 'debug',
    logFormat: 'json',
  };
}

async function seedCredentials(credPath: string, token = INITIAL_PACM_TOKEN): Promise<void> {
  await fs.writeFile(
    credPath,
    JSON.stringify({
      migu: {
        pacmtoken: token,
        updatedAt: '2026-12-14T10:00:00.000Z',
      },
    }),
    { mode: 0o600 },
  );
}

describe('POST /api/v1/ingest/tracks end-to-end integration', () => {
  it('enforces Bearer 401, schema/JSON 400, >1MB 413, and 503 with ERROR log when miguAuth is expired', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const stdoutLogs: string[] = [];
    const stderrLogs: string[] = [];
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: (line) => stdoutLogs.push(line),
      stderr: (line) => stderrLogs.push(line),
    });

    const searchSong = vi.fn();
    const addSongToMyList = vi.fn();

    // Missing credentials -> starts in miguAuth: "expired"
    const service = await startService({
      config: createConfig(credPath),
      logger,
      sdk: {
        queryUserInfo: vi.fn(),
        searchSong,
        checkCanListen: vi.fn(),
        addSongToMyList,
      },
    });
    runningServices.push(service);

    // 401 missing auth
    const unauth = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tracks: [] }),
    });
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toEqual({ error: 'unauthorized' });

    // 400 empty title after trim
    const badSchema = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracks: [{ title: '   ', artists: ['周杰伦'] }] }),
    });
    expect(badSchema.status).toBe(400);
    expect((await badSchema.json()) as { error: string }).toMatchObject({
      error: 'invalid_request',
    });

    // 413 > 1 MB payload
    const oversized = JSON.stringify({
      tracks: [{ title: 'x'.repeat(1_048_576 + 100), artists: [] }],
    });
    const tooLarge = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: oversized,
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: 'payload_too_large' });

    // 503 expired state rejects valid request without enqueuing and emits ERROR log
    const expiredRes = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tracks: [{ title: '稻香', artists: ['周杰伦'] }],
      }),
    });
    expect(expiredRes.status).toBe(503);
    expect(await expiredRes.json()).toEqual({ error: 'migu_auth_expired' });

    await service.waitForIdle();
    expect(searchSong).not.toHaveBeenCalled();
    expect(addSongToMyList).not.toHaveBeenCalled();

    const parsedErrors = stderrLogs
      .map((line) => JSON.parse(line) as { level: string; event: string })
      .filter((entry) => entry.level === 'error');
    expect(parsedErrors.some((entry) => entry.event === 'ingest_rejected_migu_auth_expired')).toBe(
      true,
    );
  });

  it('silently returns 202 for empty tracks array without background execution or alerts', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await seedCredentials(credPath);

    const stderrLogs: string[] = [];
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: () => {},
      stderr: (line) => stderrLogs.push(line),
    });

    const searchSong = vi.fn();
    const addSongToMyList = vi.fn();

    const service = await startService({
      config: createConfig(credPath),
      logger,
      sdk: {
        queryUserInfo: vi.fn().mockResolvedValue({
          data: { code: '000000', info: 'ok' },
          newPacmToken: '',
        }),
        searchSong,
        checkCanListen: vi.fn(),
        addSongToMyList,
      },
    });
    runningServices.push(service);

    const res = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracks: [] }),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      accepted: true,
      receivedCount: 0,
      skippedDuplicateBatch: false,
    });

    await service.waitForIdle();
    expect(searchSong).not.toHaveBeenCalled();
    expect(addSongToMyList).not.toHaveBeenCalled();
    expect(stderrLogs).toHaveLength(0);

    const healthRes = await fetch(`${service.baseUrl}/healthz`);
    expect(await healthRes.json()).toMatchObject({
      status: 'ok',
      miguAuth: 'ok',
      lastSyncAt: null,
    });
  });

  it('accepts immediately with 202, deduplicates tracks, syncs 45 matched tracks in 20+20+5 chunks, rotates token, logs batch_completed, and updates /healthz lastSyncAt', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await seedCredentials(credPath);

    const stdoutLogs: string[] = [];
    const stderrLogs: string[] = [];
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: (line) => stdoutLogs.push(line),
      stderr: (line) => stderrLogs.push(line),
    });

    const searchSong: MiguSdkAdapter['searchSong'] = vi.fn(async (text: string) => {
      if (text === 'Unmatched Song') {
        return { code: '000000', data: { items: [] } };
      }
      const match = /^Song (\d+)$/.exec(text);
      if (!match) {
        return { code: '000000', data: { items: [] } };
      }
      const num = Number(match[1]);
      const contentId = `600547019230${String(num).padStart(6, '0')}`;
      return {
        code: '000000',
        data: {
          items: [
            {
              song: {
                contentId,
                songName: text,
                singerList: [{ name: `Singer ${num}` }],
                playNumDesc: '1.2万',
              },
            },
          ],
        },
      };
    });

    const checkCanListen: MiguSdkAdapter['checkCanListen'] = vi.fn(async (ids: string) => ({
      code: '000000',
      data: {
        canListenRespItemList: ids.split(',').map((contentId) => ({
          contentId,
          canListen: true,
          limitLength: false,
        })),
      },
    }));

    const chunkCalls: Array<{ token: string; playlistId: string; ids: string[] }> = [];
    const addSongToMyList: MiguSdkAdapter['addSongToMyList'] = vi.fn(
      async (pacmtoken: string, playlistId: string, contentIds: string) => {
        const ids = contentIds.split(',');
        chunkCalls.push({ token: pacmtoken, playlistId, ids });

        if (chunkCalls.length === 1) {
          return {
            data: {
              code: '000000',
              info: 'success',
              data: {
                musicListId: playlistId,
                successNum: '19',
                fail2RepeatContentIdList: [ids[0]!],
                fail2LocalCheckContentIdList: [],
              },
            },
            newPacmToken: ROTATED_PACM_TOKEN,
          };
        }
        if (chunkCalls.length === 2) {
          return {
            data: {
              code: '000000',
              info: 'success',
              data: {
                musicListId: playlistId,
                successNum: '18',
                fail2RepeatContentIdList: [ids[0]!, ids[1]!],
                fail2LocalCheckContentIdList: [],
              },
            },
            newPacmToken: '',
          };
        }
        return {
          data: {
            code: '000000',
            info: 'success',
            data: {
              musicListId: playlistId,
              successNum: '5',
              fail2RepeatContentIdList: [],
              fail2LocalCheckContentIdList: [],
            },
          },
          newPacmToken: '',
        };
      },
    );

    const service = await startService({
      config: createConfig(credPath),
      logger,
      sdk: {
        queryUserInfo: vi.fn().mockResolvedValue({
          data: { code: '000000', info: 'ok' },
          newPacmToken: '',
        }),
        searchSong,
        checkCanListen,
        addSongToMyList,
      },
    });
    runningServices.push(service);

    // Build 48 raw tracks: 45 unique matched tracks + 2 exact duplicates + 1 unmatched track
    const tracks: Array<{ title: string; artists: string[] }> = [];
    for (let i = 1; i <= 45; i += 1) {
      tracks.push({ title: `Song ${i}`, artists: [`Singer ${i}`] });
    }
    tracks.push({ title: '  song 1 ', artists: ['singer 1'] }); // duplicate of Song 1
    tracks.push({ title: 'Song 2', artists: ['Singer 2'] }); // duplicate of Song 2
    tracks.push({ title: 'Unmatched Song', artists: ['Nobody'] });

    const res = await fetch(`${service.baseUrl}/api/v1/ingest/tracks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${INGEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tracks }),
    });

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      accepted: boolean;
      batchId: string;
      receivedCount: number;
      skippedDuplicateBatch: boolean;
    };
    expect(body.accepted).toBe(true);
    expect(body.batchId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(body.receivedCount).toBe(48);
    expect(body.skippedDuplicateBatch).toBe(false);

    await service.waitForIdle();

    // 46 unique tracks searched (48 - 2 in-batch duplicates)
    expect(searchSong).toHaveBeenCalledTimes(46);

    // 45 unique matched contentIds split into 20 + 20 + 5
    expect(chunkCalls).toHaveLength(3);
    expect(chunkCalls.map((call) => call.ids.length)).toEqual([20, 20, 5]);
    expect(chunkCalls.every((call) => call.playlistId === '237996173')).toBe(true);
    // Token rotation on chunk 1 propagates to chunks 2 and 3
    expect(chunkCalls[0]?.token).toBe(INITIAL_PACM_TOKEN);
    expect(chunkCalls[1]?.token).toBe(ROTATED_PACM_TOKEN);
    expect(chunkCalls[2]?.token).toBe(ROTATED_PACM_TOKEN);

    // Verify batch_completed structured log
    const completedLogs = stdoutLogs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'batch_completed');
    expect(completedLogs).toHaveLength(1);
    expect(completedLogs[0]).toMatchObject({
      level: 'info',
      event: 'batch_completed',
      batchId: body.batchId,
      totalTracks: 46,
      matchedCount: 45,
      unmatchedCount: 1,
      uniqueContentIds: 45,
      addedCount: 42,
      repeatSkippedCount: 3,
    });
    expect(typeof completedLogs[0]?.durationMs).toBe('number');

    // Verify /healthz lastSyncAt and rotated tokenUpdatedAt
    const healthRes = await fetch(`${service.baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      status: string;
      miguAuth: string;
      tokenUpdatedAt: string | null;
      lastSyncAt: string | null;
    };
    expect(health.status).toBe('ok');
    expect(health.miguAuth).toBe('ok');
    expect(health.lastSyncAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(health.tokenUpdatedAt).not.toBe('2026-12-14T10:00:00.000Z');

    // Verify rotated token persisted to credentials.json and no secret leaked in logs
    const savedCreds = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string };
    };
    expect(savedCreds.migu.pacmtoken).toBe(ROTATED_PACM_TOKEN);

    const allLogs = [...stdoutLogs, ...stderrLogs].join('\n');
    expect(allLogs).not.toContain(INGEST_TOKEN);
    expect(allLogs).not.toContain(INITIAL_PACM_TOKEN);
    expect(allLogs).not.toContain(ROTATED_PACM_TOKEN);
  });
});
