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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'startup-healthz-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(runningServices.splice(0).map((svc) => svc.stop()));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function createConfig(credentialsPath: string): AppConfig {
  return {
    ingestToken: 'secret-ingest-token-never-log',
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

describe('Service bootstrap and /healthz fault tolerance', () => {
  it('starts in expired/degraded mode without crashing when credentials are missing', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const logs: string[] = [];
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: (line) => logs.push(line),
      stderr: (line) => logs.push(line),
    });

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn(),
    };

    const service = await startService({
      config: createConfig(credPath),
      logger,
      sdk,
    });
    runningServices.push(service);

    expect(sdk.queryUserInfo).not.toHaveBeenCalled();

    const res = await fetch(`${service.baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'degraded',
      miguAuth: 'expired',
      tokenUpdatedAt: null,
      lastSyncAt: null,
    });

    expect(logs.join('\n')).not.toContain('secret-ingest-token-never-log');
  });

  it('falls back to .bak on corrupted primary file, verifies via queryUserInfo, and reports ok', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await fs.writeFile(credPath, 'corrupted-primary-content', { mode: 0o600 });
    await fs.writeFile(
      `${credPath}.bak`,
      JSON.stringify({
        migu: {
          pacmtoken: 'backup-pacmtoken-secret',
          updatedAt: '2026-12-14T10:00:00.000Z',
        },
      }),
      { mode: 0o600 },
    );

    const logs: string[] = [];
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: (line) => logs.push(line),
      stderr: (line) => logs.push(line),
    });

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'ok' },
        newPacmToken: 'fresh-rotated-pacmtoken-secret',
      }),
    };

    const service = await startService({
      config: createConfig(credPath),
      logger,
      sdk,
    });
    runningServices.push(service);

    expect(sdk.queryUserInfo).toHaveBeenCalledWith('backup-pacmtoken-secret');

    const res = await fetch(`${service.baseUrl}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      miguAuth: string;
      tokenUpdatedAt: string | null;
      lastSyncAt: string | null;
    };
    expect(body.status).toBe('ok');
    expect(body.miguAuth).toBe('ok');
    expect(body.tokenUpdatedAt).not.toBeNull();
    expect(body.tokenUpdatedAt).not.toBe('2026-12-14T10:00:00.000Z');
    expect(body.lastSyncAt).toBeNull();

    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain('backup-pacmtoken-secret');
    expect(joinedLogs).not.toContain('fresh-rotated-pacmtoken-secret');
    expect(joinedLogs).not.toContain('secret-ingest-token-never-log');
  });

  it('starts in expired/degraded mode without crashing when queryUserInfo reports auth expired', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await fs.writeFile(
      credPath,
      JSON.stringify({
        migu: {
          pacmtoken: 'expired-pacmtoken-secret',
          updatedAt: '2026-12-14T08:00:00.000Z',
        },
      }),
      { mode: 0o600 },
    );

    const logs: string[] = [];
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: (line) => logs.push(line),
      stderr: (line) => logs.push(line),
    });

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '850001', info: '登录超时' },
        newPacmToken: '',
      }),
    };

    const service = await startService({
      config: createConfig(credPath),
      logger,
      sdk,
    });
    runningServices.push(service);

    const res = await fetch(`${service.baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'degraded',
      miguAuth: 'expired',
      tokenUpdatedAt: '2026-12-14T08:00:00.000Z',
      lastSyncAt: null,
    });

    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain('expired-pacmtoken-secret');
    expect(joinedLogs).not.toContain('secret-ingest-token-never-log');
  });
});
