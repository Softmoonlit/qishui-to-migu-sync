import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AsyncMutex } from './auth/async-mutex.js';
import { CredentialStore } from './auth/credential-store.js';
import { loadCliConfig } from './config.js';
import { createLogger } from './logger.js';
import { MiguClient, type MiguSdkAdapter } from './migu/client.js';

export interface RunCliOptions {
  env?: NodeJS.ProcessEnv;
  sdk?: Partial<MiguSdkAdapter>;
  stdin?: NodeJS.ReadableStream;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

const USAGE = [
  '用法:',
  '  pnpm run cli -- auth set-token [--token <value>]',
  '  pnpm run cli -- auth login-sms',
  '',
  '说明:',
  '  auth set-token   验证并原子写入咪咕 pacmtoken（未传 --token 时从终端隐藏输入或 stdin 读取）',
  '  auth login-sms   通过手机号与短信验证码登录咪咕，换取并验活 pacmtoken 后原子写入凭据文件',
].join('\n');

interface TtyReadableStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length > 0) {
      result = result.split(trimmed).join('[REDACTED]');
    }
  }
  return result;
}

function createLineReader(
  input: NodeJS.ReadableStream,
  writeOut: (chunk: string) => void,
): { readLine: (prompt: string) => Promise<string>; close: () => void } {
  const rl = readline.createInterface({ input, terminal: false });
  const lines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let closed = false;

  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter(line);
    } else {
      lines.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      waiter?.('');
    }
  });

  const readLine = (prompt: string): Promise<string> => {
    if ((input as TtyReadableStream).isTTY) {
      writeOut(prompt);
    }
    if (lines.length > 0) {
      return Promise.resolve(lines.shift() ?? '');
    }
    if (closed) {
      return Promise.resolve('');
    }
    return new Promise((resolve) => {
      waiters.push(resolve);
    });
  };

  return {
    readLine,
    close: () => rl.close(),
  };
}

async function readHiddenSecret(
  input: NodeJS.ReadableStream,
  writeOut: (chunk: string) => void,
  prompt: string,
): Promise<string> {
  const ttyInput = input as TtyReadableStream;
  if (ttyInput.isTTY && typeof ttyInput.setRawMode === 'function') {
    writeOut(prompt);
    ttyInput.setRawMode(true);
    ttyInput.resume();

    return new Promise<string>((resolve, reject) => {
      let buffer = '';

      const cleanup = () => {
        ttyInput.off('data', onData);
        ttyInput.off('end', onEnd);
        ttyInput.off('error', onError);
        ttyInput.setRawMode?.(false);
        ttyInput.pause();
      };

      const onEnd = () => {
        cleanup();
        writeOut('\n');
        resolve(buffer.trim());
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      const onData = (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const ch of text) {
          if (ch === '\u0003') {
            cleanup();
            writeOut('\n');
            reject(new Error('操作已取消'));
            return;
          }
          if (ch === '\r' || ch === '\n') {
            cleanup();
            writeOut('\n');
            resolve(buffer.trim());
            return;
          }
          if (ch === '\u007f' || ch === '\b') {
            buffer = buffer.slice(0, -1);
            continue;
          }
          buffer += ch;
        }
      };

      ttyInput.on('data', onData);
      ttyInput.on('end', onEnd);
      ttyInput.on('error', onError);
    });
  }

  const reader = createLineReader(input, writeOut);
  try {
    return (await reader.readLine(prompt)).trim();
  } finally {
    reader.close();
  }
}

function parseSetTokenArg(args: readonly string[]): { token: string | null; error?: string } {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--token') {
      const value = args[i + 1];
      if (value === undefined) {
        return { token: null, error: '参数 --token 缺少值' };
      }
      return { token: value.trim() };
    }
    if (arg?.startsWith('--token=')) {
      return { token: arg.slice('--token='.length).trim() };
    }
    return { token: null, error: `未知参数: ${arg}` };
  }
  return { token: null };
}

export async function runCli(argv: readonly string[], options: RunCliOptions = {}): Promise<number> {
  const writeOut = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const stdin = options.stdin ?? process.stdin;
  const normalizedArgv = argv[0] === '--' ? argv.slice(1) : argv;

  if (
    normalizedArgv.length === 0 ||
    normalizedArgv.includes('--help') ||
    normalizedArgv.includes('-h') ||
    normalizedArgv[0] === 'help'
  ) {
    writeOut(`${USAGE}\n`);
    return 0;
  }

  const [group, command, ...rest] = normalizedArgv;
  if (group !== 'auth' || (command !== 'set-token' && command !== 'login-sms')) {
    writeErr(`未知命令: ${normalizedArgv.join(' ')}\n\n${USAGE}\n`);
    return 1;
  }

  let cliConfig;
  try {
    cliConfig = loadCliConfig(options.env ?? process.env);
  } catch (error) {
    writeErr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const logger = createLogger({
    level: 'warn',
    format: 'pretty',
    stdout: writeOut,
    stderr: writeErr,
  });
  const credentialStore = new CredentialStore(cliConfig.credentialsPath, logger);
  const miguClient = new MiguClient({
    credentialStore,
    mutex: new AsyncMutex(),
    timeoutMs: cliConfig.upstreamTimeoutMs,
    sdk: options.sdk,
  });

  const knownSecrets: string[] = [];

  try {
    if (command === 'set-token') {
      const parsed = parseSetTokenArg(rest);
      if (parsed.error) {
        writeErr(`${parsed.error}\n\n${USAGE}\n`);
        return 1;
      }

      const inputToken =
        parsed.token !== null
          ? parsed.token
          : await readHiddenSecret(stdin, writeOut, '请输入咪咕 pacmtoken（输入已隐藏）: ');

      if (inputToken.length === 0) {
        writeErr('pacmtoken 不能为空\n');
        return 1;
      }
      knownSecrets.push(inputToken);

      const verified = await miguClient.verifyAndPersistToken(inputToken);
      knownSecrets.push(verified.effectivePacmToken);

      writeOut(
        `咪咕凭据验活成功（pacmtoken: [REDACTED]），已原子写入 ${cliConfig.credentialsPath}（updatedAt=${verified.savedUpdatedAt}${verified.newPacmToken ? ', rotated=true' : ''}）。\n`,
      );
      return 0;
    }

    if (rest.length > 0) {
      writeErr(`未知参数: ${rest.join(' ')}\n\n${USAGE}\n`);
      return 1;
    }

    const reader = createLineReader(stdin, writeOut);
    try {
      const phone = (await reader.readLine('请输入手机号: ')).trim();
      if (phone.length === 0) {
        writeErr('手机号不能为空\n');
        return 1;
      }

      await miguClient.loginPhone.getMsgCode(phone);
      writeOut('短信验证码已发送，请注意查收。\n');

      const msgCode = (await reader.readLine('请输入短信验证码: ')).trim();
      if (msgCode.length === 0) {
        writeErr('短信验证码不能为空\n');
        return 1;
      }

      const authnResult = await miguClient.loginPhone.authn(phone, msgCode);
      knownSecrets.push(authnResult.token);

      const pacmResult = await miguClient.getPacmToken(authnResult.token);
      knownSecrets.push(pacmResult.pacmToken);

      const verified = await miguClient.verifyAndPersistToken(pacmResult.pacmToken);
      knownSecrets.push(verified.effectivePacmToken);

      writeOut(
        `短信登录并验活成功（pacmtoken: [REDACTED]），已原子写入 ${cliConfig.credentialsPath}（updatedAt=${verified.savedUpdatedAt}${verified.newPacmToken ? ', rotated=true' : ''}）。\n`,
      );
      return 0;
    } finally {
      reader.close();
    }
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    writeErr(`执行失败: ${redactSecrets(rawMessage, knownSecrets)}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  if (fs.existsSync('.env') && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile('.env');
  }
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
