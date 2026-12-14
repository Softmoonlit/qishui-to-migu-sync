import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { LogFormat, LogLevel } from './domain/types.js';

export interface AppConfig {
  ingestToken: string;
  miguTargetPlaylistId: string;
  host: string;
  port: number;
  credentialsPath: string;
  miguKeepaliveIntervalMs: number;
  upstreamTimeoutMs: number;
  logLevel: LogLevel;
  logFormat: LogFormat;
}

const DEFAULT_CREDENTIALS_PATH = path.join(
  os.homedir(),
  '.config',
  'qishui-migu-sync',
  'credentials.json',
);

const MAX_KEEPALIVE_INTERVAL_MS = 7_200_000;

function expandHomeDir(inputPath: string): string {
  if (inputPath === '~') {
    return os.homedir();
  }
  if (inputPath.startsWith('~/')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

const envSchema = z.object({
  INGEST_TOKEN: z.string({ required_error: 'INGEST_TOKEN is required' }).trim().min(1, 'INGEST_TOKEN must not be empty'),
  MIGU_TARGET_PLAYLIST_ID: z
    .string({ required_error: 'MIGU_TARGET_PLAYLIST_ID is required' })
    .trim()
    .regex(/^\d+$/, 'MIGU_TARGET_PLAYLIST_ID must be a numeric playlist ID'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3456),
  CREDENTIALS_PATH: z.string().trim().min(1).default(DEFAULT_CREDENTIALS_PATH),
  MIGU_KEEPALIVE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .lt(MAX_KEEPALIVE_INTERVAL_MS, `MIGU_KEEPALIVE_INTERVAL_MS must be < ${MAX_KEEPALIVE_INTERVAL_MS}`)
    .default(1_800_000),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  LOG_FORMAT: z.enum(['json', 'pretty']).default('json'),
});

export interface CliConfig {
  credentialsPath: string;
  upstreamTimeoutMs: number;
}

const cliEnvSchema = z.object({
  CREDENTIALS_PATH: z.string().trim().min(1).default(DEFAULT_CREDENTIALS_PATH),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
});

export function loadCliConfig(env: NodeJS.ProcessEnv = process.env): CliConfig {
  const result = cliEnvSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid CLI configuration: ${details}`);
  }
  return {
    credentialsPath: path.resolve(expandHomeDir(result.data.CREDENTIALS_PATH)),
    upstreamTimeoutMs: result.data.UPSTREAM_TIMEOUT_MS,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }

  const parsed = result.data;
  return {
    ingestToken: parsed.INGEST_TOKEN,
    miguTargetPlaylistId: parsed.MIGU_TARGET_PLAYLIST_ID,
    host: parsed.HOST,
    port: parsed.PORT,
    credentialsPath: path.resolve(expandHomeDir(parsed.CREDENTIALS_PATH)),
    miguKeepaliveIntervalMs: parsed.MIGU_KEEPALIVE_INTERVAL_MS,
    upstreamTimeoutMs: parsed.UPSTREAM_TIMEOUT_MS,
    logLevel: parsed.LOG_LEVEL,
    logFormat: parsed.LOG_FORMAT,
  };
}
