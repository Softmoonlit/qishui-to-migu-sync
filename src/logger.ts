import type { LogFormat, LogLevel } from './domain/types.js';

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  level: LogLevel;
  format: LogFormat;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_SUBSTRINGS = [
  'token',
  'pacmtoken',
  'authorization',
  'cookie',
  'password',
  'secret',
] as const;

const REDACTED = '[REDACTED]';

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_SUBSTRINGS.some((needle) => lower.includes(needle));
}

export function sanitizeValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
    };
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    sanitized[key] = isSensitiveKey(key) ? REDACTED : sanitizeValue(entryValue, seen);
  }
  return sanitized;
}

function formatPretty(ts: string, level: LogLevel, event: string, fields: LogFields): string {
  const pairs = Object.entries(fields).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  const suffix = pairs.length > 0 ? ` ${pairs.join(' ')}` : '';
  return `${ts} ${level.toUpperCase()} ${event}${suffix}\n`;
}

export function createLogger(options: LoggerOptions): Logger {
  const minWeight = LEVEL_WEIGHT[options.level];
  const writeStdout = options.stdout ?? ((line: string) => process.stdout.write(line));
  const writeStderr = options.stderr ?? ((line: string) => process.stderr.write(line));

  function log(level: LogLevel, event: string, fields?: LogFields): void {
    if (LEVEL_WEIGHT[level] < minWeight) {
      return;
    }

    const ts = new Date().toISOString();
    const sanitizedFields = (fields ? sanitizeValue(fields) : {}) as LogFields;
    const { ts: _ts, level: _level, event: _event, ...restFields } = sanitizedFields;

    const line =
      options.format === 'pretty'
        ? formatPretty(ts, level, event, restFields)
        : `${JSON.stringify({ ts, level, event, ...restFields })}\n`;

    if (level === 'warn' || level === 'error') {
      writeStderr(line);
    } else {
      writeStdout(line);
    }
  }

  return {
    debug: (event, fields) => log('debug', event, fields),
    info: (event, fields) => log('info', event, fields),
    warn: (event, fields) => log('warn', event, fields),
    error: (event, fields) => log('error', event, fields),
  };
}
