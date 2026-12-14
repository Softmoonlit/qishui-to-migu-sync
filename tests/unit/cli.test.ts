import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import type { MiguSdkAdapter } from '../../src/migu/client.js';

const tempDirs: string[] = [];

async function makeTempCredPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'migu-cli-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'nested-config', 'credentials.json');
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Local recovery CLI (src/cli.ts)', () => {
  it('auth set-token --token verifies token, atomically persists newPacmToken || input with 0700/0600 + .bak, and never prints plaintext', async () => {
    const credPath = await makeTempCredPath();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const queryUserInfo = vi
      .fn()
      .mockResolvedValueOnce({
        data: { code: '000000', info: 'ok' },
        newPacmToken: '',
      })
      .mockResolvedValueOnce({
        data: { code: '000000', info: 'ok' },
        newPacmToken: 'cli-rotated-secret-v2',
      });

    // 1st call: --token <value> without rotation
    const exitCode1 = await runCli(['auth', 'set-token', '--token', 'cli-input-secret-v1'], {
      env: { CREDENTIALS_PATH: credPath, UPSTREAM_TIMEOUT_MS: '5000' },
      sdk: { queryUserInfo },
      stdout: (s) => stdoutChunks.push(s),
      stderr: (s) => stderrChunks.push(s),
    });

    expect(exitCode1).toBe(0);
    expect(stderrChunks.join('')).toBe('');
    expect(queryUserInfo).toHaveBeenNthCalledWith(1, 'cli-input-secret-v1');

    const dirStat = await fs.stat(path.dirname(credPath));
    const fileStat = await fs.stat(credPath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const saved1 = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string; updatedAt: string };
    };
    expect(saved1.migu.pacmtoken).toBe('cli-input-secret-v1');

    // 2nd call: --token=<value> with upstream rotation -> backs up old to .bak and writes newPacmToken
    const exitCode2 = await runCli(['auth', 'set-token', '--token=cli-input-secret-v2'], {
      env: { CREDENTIALS_PATH: credPath, UPSTREAM_TIMEOUT_MS: '5000' },
      sdk: { queryUserInfo },
      stdout: (s) => stdoutChunks.push(s),
      stderr: (s) => stderrChunks.push(s),
    });

    expect(exitCode2).toBe(0);
    const saved2 = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string };
    };
    const savedBak = JSON.parse(await fs.readFile(`${credPath}.bak`, 'utf8')) as {
      migu: { pacmtoken: string };
    };
    const bakStat = await fs.stat(`${credPath}.bak`);
    expect(bakStat.mode & 0o777).toBe(0o600);
    expect(saved2.migu.pacmtoken).toBe('cli-rotated-secret-v2');
    expect(savedBak.migu.pacmtoken).toBe('cli-input-secret-v1');

    const allOut = `${stdoutChunks.join('')}\n${stderrChunks.join('')}`;
    expect(allOut).not.toContain('cli-input-secret-v1');
    expect(allOut).not.toContain('cli-input-secret-v2');
    expect(allOut).not.toContain('cli-rotated-secret-v2');
  });

  it('auth set-token reads pacmtoken from piped stdin and hidden TTY input without echoing plaintext', async () => {
    const credPath = await makeTempCredPath();
    const queryUserInfo = vi.fn().mockResolvedValue({
      data: { code: '000000', info: 'ok' },
      newPacmToken: '',
    });

    // Piped stdin
    const pipedOut: string[] = [];
    const pipedExit = await runCli(['auth', 'set-token'], {
      env: { CREDENTIALS_PATH: credPath },
      sdk: { queryUserInfo },
      stdin: Readable.from(['  piped-secret-token  \n']),
      stdout: (s) => pipedOut.push(s),
      stderr: () => {},
    });
    expect(pipedExit).toBe(0);
    expect(queryUserInfo).toHaveBeenLastCalledWith('piped-secret-token');
    expect(pipedOut.join('')).not.toContain('piped-secret-token');

    // Simulated TTY hidden input (supports backspace and does not echo token characters)
    const ttyStream = new PassThrough() as PassThrough & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    ttyStream.isTTY = true;
    const rawModeCalls: boolean[] = [];
    ttyStream.setRawMode = (mode: boolean) => {
      rawModeCalls.push(mode);
    };

    const ttyOut: string[] = [];
    const runPromise = runCli(['auth', 'set-token'], {
      env: { CREDENTIALS_PATH: credPath },
      sdk: { queryUserInfo },
      stdin: ttyStream,
      stdout: (s) => ttyOut.push(s),
      stderr: () => {},
    });

    // Type "tty-secx<BS>ret-token\r"
    ttyStream.write('tty-secx\u007fret-token\r');
    const ttyExit = await runPromise;

    expect(ttyExit).toBe(0);
    expect(rawModeCalls).toEqual([true, false]);
    expect(queryUserInfo).toHaveBeenLastCalledWith('tty-secret-token');
    expect(ttyOut.join('')).not.toContain('tty-secret-token');
  });

  it('auth set-token leaves existing credentials untouched and exits non-zero when verification fails', async () => {
    const credPath = await makeTempCredPath();
    await fs.mkdir(path.dirname(credPath), { recursive: true, mode: 0o700 });
    const original = `${JSON.stringify({ migu: { pacmtoken: 'keep-old-token', updatedAt: '2026-12-14T00:00:00.000Z' } }, null, 2)}\n`;
    await fs.writeFile(credPath, original, { mode: 0o600 });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const exitCode = await runCli(['auth', 'set-token', '--token', 'bad-cli-token-secret'], {
      env: { CREDENTIALS_PATH: credPath },
      sdk: {
        queryUserInfo: vi.fn().mockResolvedValue({
          data: { code: '850001', info: '登录失效' },
          newPacmToken: '',
        }),
      },
      stdout: (s) => stdoutChunks.push(s),
      stderr: (s) => stderrChunks.push(s),
    });

    expect(exitCode).toBe(1);
    expect(await fs.readFile(credPath, 'utf8')).toBe(original);
    expect(stderrChunks.join('')).toContain('850001');
    expect(`${stdoutChunks.join('')}\n${stderrChunks.join('')}`).not.toContain(
      'bad-cli-token-secret',
    );
  });

  it('auth login-sms runs full SMS flow (getMsgCode -> authn -> getPacmToken -> queryUserInfo -> atomic write) without printing plaintext tokens', async () => {
    const credPath = await makeTempCredPath();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const sdk: Partial<MiguSdkAdapter> = {
      loginPhoneGetMsgCode: vi.fn().mockResolvedValue({ status: 2000, message: 'ok' }),
      loginPhoneAuthn: vi.fn().mockResolvedValue({
        status: 2000,
        result: { token: 'sms-st-token-secret' },
      }),
      getPacmToken: vi.fn().mockResolvedValue({
        pacmToken: 'sms-pacmtoken-secret',
        body: { code: '000000' },
      }),
      queryUserInfo: vi.fn().mockResolvedValue({
        data: { code: '000000', info: 'ok' },
        newPacmToken: 'sms-pacmtoken-rotated-secret',
      }),
    };

    const exitCode = await runCli(['auth', 'login-sms'], {
      env: { CREDENTIALS_PATH: credPath, UPSTREAM_TIMEOUT_MS: '5000' },
      sdk,
      stdin: Readable.from(['13800138000\n654321\n']),
      stdout: (s) => stdoutChunks.push(s),
      stderr: (s) => stderrChunks.push(s),
    });

    expect(exitCode).toBe(0);
    expect(stderrChunks.join('')).toBe('');
    expect(sdk.loginPhoneGetMsgCode).toHaveBeenCalledWith('13800138000');
    expect(sdk.loginPhoneAuthn).toHaveBeenCalledWith('13800138000', '654321');
    expect(sdk.getPacmToken).toHaveBeenCalledWith('sms-st-token-secret');
    expect(sdk.queryUserInfo).toHaveBeenCalledWith('sms-pacmtoken-secret');

    const saved = JSON.parse(await fs.readFile(credPath, 'utf8')) as {
      migu: { pacmtoken: string; updatedAt: string };
    };
    expect(saved.migu.pacmtoken).toBe('sms-pacmtoken-rotated-secret');

    const allOut = `${stdoutChunks.join('')}\n${stderrChunks.join('')}`;
    expect(allOut).not.toContain('sms-st-token-secret');
    expect(allOut).not.toContain('sms-pacmtoken-secret');
    expect(allOut).not.toContain('sms-pacmtoken-rotated-secret');
  });

  it('auth login-sms exits non-zero and preserves old credentials when any upstream step fails', async () => {
    const credPath = await makeTempCredPath();
    await fs.mkdir(path.dirname(credPath), { recursive: true, mode: 0o700 });
    const original = `${JSON.stringify({ migu: { pacmtoken: 'preserved-token', updatedAt: '2026-12-14T00:00:00.000Z' } }, null, 2)}\n`;
    await fs.writeFile(credPath, original, { mode: 0o600 });

    const stderrChunks: string[] = [];
    const exitCode = await runCli(['auth', 'login-sms'], {
      env: { CREDENTIALS_PATH: credPath },
      sdk: {
        loginPhoneGetMsgCode: vi.fn().mockResolvedValue({ status: 2000 }),
        loginPhoneAuthn: vi.fn().mockResolvedValue({ status: 4002, message: '验证码错误' }),
      },
      stdin: Readable.from(['13800138000\n000000\n']),
      stdout: () => {},
      stderr: (s) => stderrChunks.push(s),
    });

    expect(exitCode).toBe(1);
    expect(await fs.readFile(credPath, 'utf8')).toBe(original);
    expect(stderrChunks.join('')).toContain('验证码错误');
  });

  it('supports --help (exit 0), strips leading -- forwarded by pnpm, and rejects unknown subcommands (exit 1)', async () => {
    const helpOut: string[] = [];
    expect(await runCli(['--help'], { stdout: (s) => helpOut.push(s), stderr: () => {} })).toBe(0);
    expect(helpOut.join('')).toContain('auth set-token');
    expect(helpOut.join('')).toContain('auth login-sms');

    const credPath = await makeTempCredPath();
    const queryUserInfo = vi.fn().mockResolvedValue({
      data: { code: '000000', info: 'ok' },
      newPacmToken: '',
    });
    expect(
      await runCli(['--', 'auth', 'set-token', '--token', 'pnpm-forwarded-token'], {
        env: { CREDENTIALS_PATH: credPath },
        sdk: { queryUserInfo },
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(0);
    expect(queryUserInfo).toHaveBeenCalledWith('pnpm-forwarded-token');

    const errOut: string[] = [];
    expect(await runCli(['unknown'], { stdout: () => {}, stderr: (s) => errOut.push(s) })).toBe(1);
    expect(errOut.join('')).toContain('auth set-token');
  });
});
