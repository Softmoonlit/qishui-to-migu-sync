import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startService, type RunningService } from '../../src/app.js';
import type { AppConfig } from '../../src/config.js';
import type { SourceTrack } from '../../src/domain/types.js';
import { createLogger } from '../../src/logger.js';
import type { MiguSdkAdapter } from '../../src/migu/client.js';
import { registerShutdownSignals } from '../../src/shutdown.js';

interface ParsedLog {
  level: string;
  event: string;
  signal?: string;
  port?: number;
  [key: string]: unknown;
}

const TEST_INGEST_TOKEN = 'secret-ingest-token-never-log';
const tempDirs: string[] = [];
const runningServices: RunningService[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'graceful-shutdown-test-'));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function writeCredentialsFile(
  credPath: string,
  pacmtoken: string,
  updatedAt = '2026-12-14T10:00:00.000Z',
): Promise<void> {
  await fs.writeFile(
    credPath,
    JSON.stringify({
      migu: { pacmtoken, updatedAt },
    }),
    { mode: 0o600 },
  );
}

function postIngestTracks(baseUrl: string, tracks: readonly SourceTrack[]): Promise<Response> {
  return fetch(`${baseUrl}/api/v1/ingest/tracks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TEST_INGEST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ tracks }),
  });
}

function createConfig(credentialsPath: string): AppConfig {
  return {
    ingestToken: TEST_INGEST_TOKEN,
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

function createJsonLogCollector() {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    format: 'json',
    stdout: (line) => stdoutLines.push(line),
    stderr: (line) => stderrLines.push(line),
  });
  return {
    logger,
    stdoutLines,
    stderrLines,
    parseStdout: () => stdoutLines.map((line) => JSON.parse(line) as ParsedLog),
    parseStderr: () => stderrLines.map((line) => JSON.parse(line) as ParsedLog),
    allRaw: () => [...stdoutLines, ...stderrLines].join('\n'),
  };
}

afterEach(async () => {
  await Promise.all(runningServices.splice(0).map((svc) => svc.stop()));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Graceful shutdown integration', () => {
  it('waits for ~1s in-flight ckfetch and atomic credential persistence before exiting with code 0', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const initialToken = 'initial-pacmtoken-secret-0001';
    const rotatedToken = 'rotated-during-shutdown-secret-0002';
    await writeCredentialsFile(credPath, initialToken);

    const logs = createJsonLogCollector();
    const ckfetchEntered = createDeferred();

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'ok' },
        newPacmToken: '',
      }),
      searchSong: vi.fn().mockResolvedValue({
        code: '000000',
        data: {
          items: [
            {
              song: {
                contentId: '600547019230000001',
                songName: '稻香',
                singerList: [{ name: '周杰伦' }],
                playNumDesc: '5.0亿',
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
        ckfetchEntered.resolve();
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return {
          data: {
            code: '000000',
            info: 'ok',
            data: {
              musicListId: '237996173',
              successNum: '1',
              fail2RepeatContentIdList: [],
            },
          },
          newPacmToken: rotatedToken,
        };
      }),
    };

    const service = await startService({
      config: createConfig(credPath),
      logger: logs.logger,
      sdk,
      sleep: async () => {},
    });
    runningServices.push(service);

    const emitter = new EventEmitter();
    const exited = createDeferred<number>();
    const exitSpy = vi.fn((code: number) => {
      exited.resolve(code);
    });

    const unregister = registerShutdownSignals({
      target: emitter,
      onShutdown: (signal) => service.shutdown(signal),
      exit: exitSpy,
    });

    try {
      const ingestRes = await postIngestTracks(service.baseUrl, [
        { title: '稻香', artists: ['周杰伦'] },
      ]);
      expect(ingestRes.status).toBe(202);

      // Wait until the worker holds the AsyncMutex inside ckfetch (addSongToMyList)
      await ckfetchEntered.promise;

      const shutdownTriggeredAt = performance.now();
      emitter.emit('SIGTERM');
      // Repeated signal must be ignored (idempotent / non-reentrant)
      emitter.emit('SIGINT');

      // New HTTP requests must be rejected immediately once shutdown starts
      await expect(fetch(`${service.baseUrl}/healthz`)).rejects.toThrow();

      const exitCode = await exited.promise;
      const elapsedMs = performance.now() - shutdownTriggeredAt;

      expect(exitCode).toBe(0);
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(elapsedMs).toBeGreaterThanOrEqual(900);

      // Verify rotated token was atomically persisted to disk before exit
      const persisted = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
        migu: { pacmtoken: string; updatedAt: string };
      };
      expect(persisted.migu.pacmtoken).toBe(rotatedToken);

      const stdoutEvents = logs.parseStdout().map((entry) => entry.event);
      expect(stdoutEvents.filter((e) => e === 'shutdown_started')).toHaveLength(1);
      expect(stdoutEvents.filter((e) => e === 'shutdown_completed')).toHaveLength(1);
      expect(stdoutEvents.indexOf('shutdown_started')).toBeLessThan(
        stdoutEvents.indexOf('shutdown_completed'),
      );
      expect(logs.parseStderr().map((e) => e.event)).not.toContain('shutdown_timeout_forced');

      const rawLogs = logs.allRaw();
      expect(rawLogs).not.toContain(initialToken);
      expect(rawLogs).not.toContain(rotatedToken);
      expect(rawLogs).not.toContain(TEST_INGEST_TOKEN);
    } finally {
      unregister();
    }
  });

  it('clears pendingBatch and stops the active worker at the current track boundary', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await writeCredentialsFile(credPath, 'boundary-pacmtoken-secret');

    const logs = createJsonLogCollector();
    const firstSearchEntered = createDeferred();
    const firstSearchGate = createDeferred();

    const searchedTitles: string[] = [];
    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'ok' },
        newPacmToken: '',
      }),
      searchSong: vi.fn().mockImplementation(async (title: string) => {
        searchedTitles.push(title);
        if (searchedTitles.length === 1) {
          firstSearchEntered.resolve();
          await firstSearchGate.promise;
        }
        return {
          code: '000000',
          data: { items: [] },
        };
      }),
      addSongToMyList: vi.fn(),
    };

    const service = await startService({
      config: createConfig(credPath),
      logger: logs.logger,
      sdk,
      sleep: async () => {},
    });
    runningServices.push(service);

    const res1 = await postIngestTracks(service.baseUrl, [
      { title: '第一首', artists: ['歌手A'] },
      { title: '第二首', artists: ['歌手B'] },
      { title: '第三首', artists: ['歌手C'] },
    ]);
    expect(res1.status).toBe(202);

    await firstSearchEntered.promise;

    // Enqueue a second batch into pendingBatch while batch 1 is in-flight
    const res2 = await postIngestTracks(service.baseUrl, [
      { title: '待跑批次曲目', artists: ['歌手D'] },
    ]);
    expect(res2.status).toBe(202);

    const shutdownPromise = service.shutdown('SIGTERM');
    firstSearchGate.resolve();

    const result = await shutdownPromise;
    await service.waitForIdle();

    expect(result).toEqual({
      exitCode: 0,
      timedOut: false,
      signal: 'SIGTERM',
    });
    expect(searchedTitles).toEqual(['第一首']);
    expect(sdk.addSongToMyList).not.toHaveBeenCalled();
  });

  it('stops the active worker at the current chunk boundary after waiting for the in-flight chunk ckfetch', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    const rotatedToken = 'chunk-rotated-token-secret';
    await writeCredentialsFile(credPath, 'chunk-initial-token-secret');

    const logs = createJsonLogCollector();
    const firstChunkEntered = createDeferred();
    const firstChunkGate = createDeferred();

    const addedChunks: string[] = [];
    const tracks: SourceTrack[] = Array.from({ length: 25 }, (_, i) => ({
      title: `曲目${i + 1}`,
      artists: [`歌手${i + 1}`],
    }));

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'ok' },
        newPacmToken: '',
      }),
      searchSong: vi.fn().mockImplementation(async (title: string) => {
        const index = Number(title.replace('曲目', ''));
        const contentId = `60054701923000${String(index).padStart(4, '0')}`;
        return {
          code: '000000',
          data: {
            items: [
              {
                song: {
                  contentId,
                  songName: title,
                  singerList: [{ name: `歌手${index}` }],
                  playNumDesc: '1.0万',
                },
              },
            ],
          },
        };
      }),
      checkCanListen: vi.fn().mockImplementation(async (contentIds: string) => ({
        code: '000000',
        data: {
          canListenRespItemList: contentIds.split(',').map((contentId) => ({
            contentId,
            canListen: true,
            limitLength: false,
          })),
        },
      })),
      addSongToMyList: vi
        .fn()
        .mockImplementation(async (_token: string, _playlistId: string, contentIds: string) => {
          addedChunks.push(contentIds);
          if (addedChunks.length === 1) {
            firstChunkEntered.resolve();
            await firstChunkGate.promise;
          }
          return {
            data: {
              code: '000000',
              info: 'ok',
              data: {
                musicListId: '237996173',
                successNum: String(contentIds.split(',').length),
                fail2RepeatContentIdList: [],
              },
            },
            newPacmToken: rotatedToken,
          };
        }),
    };

    const service = await startService({
      config: createConfig(credPath),
      logger: logs.logger,
      sdk,
      sleep: async () => {},
    });
    runningServices.push(service);

    const res = await postIngestTracks(service.baseUrl, tracks);
    expect(res.status).toBe(202);

    await firstChunkEntered.promise;
    const shutdownPromise = service.shutdown('SIGINT');
    firstChunkGate.resolve();

    const result = await shutdownPromise;
    await service.waitForIdle();

    expect(result).toEqual({
      exitCode: 0,
      timedOut: false,
      signal: 'SIGINT',
    });
    expect(addedChunks).toHaveLength(1);
    expect(addedChunks[0]?.split(',')).toHaveLength(20);

    const persisted = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string };
    };
    expect(persisted.migu.pacmtoken).toBe(rotatedToken);
  });

  it('logs WARN shutdown_timeout_forced and returns exit code 1 when in-flight ckfetch exceeds grace period', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.json');
    await writeCredentialsFile(credPath, 'timeout-pacmtoken-secret');

    const logs = createJsonLogCollector();
    const ckfetchEntered = createDeferred();
    const hungCkfetchGate = createDeferred();

    const sdk: Partial<MiguSdkAdapter> = {
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'ok' },
        newPacmToken: '',
      }),
      searchSong: vi.fn().mockResolvedValue({
        code: '000000',
        data: {
          items: [
            {
              song: {
                contentId: '600547019230000002',
                songName: '晴天',
                singerList: [{ name: '周杰伦' }],
                playNumDesc: '3.0亿',
              },
            },
          ],
        },
      }),
      checkCanListen: vi.fn().mockResolvedValue({
        code: '000000',
        data: {
          canListenRespItemList: [
            { contentId: '600547019230000002', canListen: true, limitLength: false },
          ],
        },
      }),
      addSongToMyList: vi.fn().mockImplementation(async () => {
        ckfetchEntered.resolve();
        await hungCkfetchGate.promise;
        return {
          data: {
            code: '000000',
            info: 'ok',
            data: { musicListId: '237996173', successNum: '1', fail2RepeatContentIdList: [] },
          },
          newPacmToken: '',
        };
      }),
    };

    const service = await startService({
      config: createConfig(credPath),
      logger: logs.logger,
      sdk,
      sleep: async () => {},
      shutdownGracePeriodMs: 120,
    });
    runningServices.push(service);

    try {
      const ingestRes = await postIngestTracks(service.baseUrl, [
        { title: '晴天', artists: ['周杰伦'] },
      ]);
      expect(ingestRes.status).toBe(202);

      await ckfetchEntered.promise;

      const result = await service.shutdown('SIGTERM');
      expect(result).toEqual({
        exitCode: 1,
        timedOut: true,
        signal: 'SIGTERM',
      });

      const stderrEvents = logs.parseStderr();
      expect(
        stderrEvents.some((e) => e.level === 'warn' && e.event === 'shutdown_timeout_forced'),
      ).toBe(true);
      expect(logs.parseStdout().map((e) => e.event)).toContain('shutdown_started');
      expect(logs.parseStdout().map((e) => e.event)).not.toContain('shutdown_completed');
    } finally {
      hungCkfetchGate.resolve();
    }
  });

  it('exits with code 0 and emits shutdown logs when real child process receives OS SIGTERM', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'missing-credentials.json');
    const entryPath = path.resolve(process.cwd(), 'src/index.ts');

    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        const port = addr && typeof addr !== 'string' ? addr.port : 0;
        probe.close((err) => (err ? reject(err) : resolve(port)));
      });
    });

    const child = spawn(process.execPath, ['--import', 'tsx', entryPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        INGEST_TOKEN: TEST_INGEST_TOKEN,
        MIGU_TARGET_PLAYLIST_ID: '237996173',
        HOST: '127.0.0.1',
        PORT: String(freePort),
        CREDENTIALS_PATH: credPath,
        LOG_LEVEL: 'info',
        LOG_FORMAT: 'json',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutLines: string[] = [];
    const stderrChunks: string[] = [];
    const listeningPort = createDeferred<number>();

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrChunks.push(chunk);
    });

    let stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }
        stdoutLines.push(line);
        try {
          const parsed = JSON.parse(line) as ParsedLog;
          if (parsed.event === 'http_server_listening' && typeof parsed.port === 'number') {
            listeningPort.resolve(parsed.port);
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    const exitResult = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );

    try {
      const port = await Promise.race([
        listeningPort.promise,
        exitResult.then(({ code, signal }) => {
          throw new Error(
            `Child exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderrChunks.join('')}`,
          );
        }),
      ]);
      const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(healthRes.status).toBe(200);

      child.kill('SIGTERM');
      const { code, signal } = await exitResult;

      expect(signal).toBeNull();
      expect(code).toBe(0);

      const events = stdoutLines
        .map((line) => {
          try {
            return (JSON.parse(line) as ParsedLog).event;
          } catch {
            return null;
          }
        })
        .filter((e): e is string => e !== null);
      expect(events).toContain('shutdown_started');
      expect(events).toContain('shutdown_completed');
      expect(stdoutLines.join('\n')).not.toContain(TEST_INGEST_TOKEN);
    } finally {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    }
  });
});
