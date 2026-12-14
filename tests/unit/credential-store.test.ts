import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore } from '../../src/auth/credential-store.js';
import { createLogger } from '../../src/logger.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cred-store-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function createTestLogger() {
  const warnings: string[] = [];
  const logger = createLogger({
    level: 'debug',
    format: 'json',
    stdout: () => {},
    stderr: (line) => warnings.push(line),
  });
  return { logger, warnings };
}

describe('CredentialStore', () => {
  it('creates 0700 parent directory, writes 0600 credentials atomically, and tracks mtimeMs', async () => {
    const baseDir = await makeTempDir();
    const credDir = path.join(baseDir, 'nested-secret-dir');
    const credPath = path.join(credDir, 'credentials.json');
    const { logger } = createTestLogger();
    const store = new CredentialStore(credPath, logger);

    const saved = await store.saveAtomically('pacm-token-v1');

    const dirStat = await fs.stat(credDir);
    const fileStat = await fs.stat(credPath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(store.getLastWrittenMtimeMs()).toBe(fileStat.mtimeMs);
    expect(saved.mtimeMs).toBe(fileStat.mtimeMs);

    const loaded = await store.load();
    expect(loaded).toEqual({
      migu: {
        pacmtoken: 'pacm-token-v1',
        updatedAt: saved.updatedAt,
      },
    });

    const entries = await fs.readdir(credDir);
    expect(entries).toEqual(['credentials.json']);
  });

  it('backs up valid previous credentials to .bak (0600) before replacing main file', async () => {
    const baseDir = await makeTempDir();
    const credPath = path.join(baseDir, 'credentials.json');
    const bakPath = `${credPath}.bak`;
    const { logger } = createTestLogger();
    const store = new CredentialStore(credPath, logger);

    await store.saveAtomically('pacm-token-v1');
    await store.saveAtomically('pacm-token-v2');

    const bakStat = await fs.stat(bakPath);
    expect(bakStat.mode & 0o777).toBe(0o600);

    const bakJson = JSON.parse(await fs.readFile(bakPath, 'utf8'));
    expect(bakJson.migu.pacmtoken).toBe('pacm-token-v1');

    const loaded = await store.load();
    expect(loaded?.migu.pacmtoken).toBe('pacm-token-v2');
  });

  it('logs WARN and falls back to .bak when main file is corrupted', async () => {
    const baseDir = await makeTempDir();
    const credPath = path.join(baseDir, 'credentials.json');
    const { logger, warnings } = createTestLogger();
    const store = new CredentialStore(credPath, logger);

    await store.saveAtomically('pacm-token-v1');
    await store.saveAtomically('pacm-token-v2');

    // Corrupt main file
    await fs.writeFile(credPath, '{broken json', { mode: 0o600 });

    const loaded = await store.load();
    expect(loaded?.migu.pacmtoken).toBe('pacm-token-v1');
    expect(warnings.some((line) => line.includes('credentials_primary_corrupted'))).toBe(true);
    expect(warnings.join('\n')).not.toContain('pacm-token-v1');
  });

  it('returns null without throwing when both main file and .bak are missing or corrupted', async () => {
    const baseDir = await makeTempDir();
    const credPath = path.join(baseDir, 'credentials.json');
    const { logger } = createTestLogger();
    const store = new CredentialStore(credPath, logger);

    expect(await store.load()).toBeNull();

    await fs.writeFile(credPath, '{"migu":{"pacmtoken":""}}', { mode: 0o600 });
    await fs.writeFile(`${credPath}.bak`, 'not-json', { mode: 0o600 });

    expect(await store.load()).toBeNull();
  });

  it('rejects empty pacmtoken without overwriting existing valid credentials', async () => {
    const baseDir = await makeTempDir();
    const credPath = path.join(baseDir, 'credentials.json');
    const { logger } = createTestLogger();
    const store = new CredentialStore(credPath, logger);

    await store.saveAtomically('pacm-token-v1');
    await expect(store.saveAtomically('   ')).rejects.toThrow(/pacmtoken/i);

    const loaded = await store.load();
    expect(loaded?.migu.pacmtoken).toBe('pacm-token-v1');
  });
});
