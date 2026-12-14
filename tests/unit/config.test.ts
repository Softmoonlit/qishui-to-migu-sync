import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('parses required env vars and applies documented defaults', () => {
    const config = loadConfig({
      INGEST_TOKEN: 'super-secret-ingest-token-1234',
      MIGU_TARGET_PLAYLIST_ID: '237996173',
    });

    expect(config).toEqual({
      ingestToken: 'super-secret-ingest-token-1234',
      miguTargetPlaylistId: '237996173',
      host: '127.0.0.1',
      port: 3456,
      credentialsPath: path.join(os.homedir(), '.config', 'qishui-migu-sync', 'credentials.json'),
      miguKeepaliveIntervalMs: 1_800_000,
      upstreamTimeoutMs: 15_000,
      logLevel: 'info',
      logFormat: 'json',
    });
  });

  it('expands leading tilde in CREDENTIALS_PATH and accepts custom optional values', () => {
    const config = loadConfig({
      INGEST_TOKEN: 'custom-token',
      MIGU_TARGET_PLAYLIST_ID: '10001',
      HOST: '0.0.0.0',
      PORT: '8080',
      CREDENTIALS_PATH: '~/custom/creds.json',
      MIGU_KEEPALIVE_INTERVAL_MS: '600000',
      UPSTREAM_TIMEOUT_MS: '10000',
      LOG_LEVEL: 'debug',
      LOG_FORMAT: 'pretty',
    });

    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(8080);
    expect(config.credentialsPath).toBe(path.join(os.homedir(), 'custom', 'creds.json'));
    expect(config.miguKeepaliveIntervalMs).toBe(600_000);
    expect(config.upstreamTimeoutMs).toBe(10_000);
    expect(config.logLevel).toBe('debug');
    expect(config.logFormat).toBe('pretty');
  });

  it('throws clear error when required INGEST_TOKEN or MIGU_TARGET_PLAYLIST_ID is missing', () => {
    expect(() => loadConfig({})).toThrow(/INGEST_TOKEN/);
    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
      }),
    ).toThrow(/MIGU_TARGET_PLAYLIST_ID/);
  });

  it('rejects non-numeric MIGU_TARGET_PLAYLIST_ID', () => {
    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
        MIGU_TARGET_PLAYLIST_ID: 'abc-123',
      }),
    ).toThrow(/MIGU_TARGET_PLAYLIST_ID/);
  });

  it('rejects MIGU_KEEPALIVE_INTERVAL_MS >= 7200000 or <= 0', () => {
    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
        MIGU_TARGET_PLAYLIST_ID: '237996173',
        MIGU_KEEPALIVE_INTERVAL_MS: '7200000',
      }),
    ).toThrow(/MIGU_KEEPALIVE_INTERVAL_MS/);

    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
        MIGU_TARGET_PLAYLIST_ID: '237996173',
        MIGU_KEEPALIVE_INTERVAL_MS: '0',
      }),
    ).toThrow(/MIGU_KEEPALIVE_INTERVAL_MS/);
  });

  it('rejects invalid LOG_LEVEL, LOG_FORMAT, PORT, and UPSTREAM_TIMEOUT_MS', () => {
    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
        MIGU_TARGET_PLAYLIST_ID: '237996173',
        LOG_LEVEL: 'trace',
      }),
    ).toThrow(/LOG_LEVEL/);

    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
        MIGU_TARGET_PLAYLIST_ID: '237996173',
        LOG_FORMAT: 'yaml',
      }),
    ).toThrow(/LOG_FORMAT/);

    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
        MIGU_TARGET_PLAYLIST_ID: '237996173',
        PORT: '70000',
      }),
    ).toThrow(/PORT/);

    expect(() =>
      loadConfig({
        INGEST_TOKEN: 'valid-token',
        MIGU_TARGET_PLAYLIST_ID: '237996173',
        UPSTREAM_TIMEOUT_MS: '-1',
      }),
    ).toThrow(/UPSTREAM_TIMEOUT_MS/);
  });
});
