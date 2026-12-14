import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logger.js';

function createMemoryWriter(): { lines: string[]; write: (chunk: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    write(chunk: string) {
      lines.push(chunk);
    },
  };
}

describe('createLogger', () => {
  it('writes debug and info to stdout, and warn and error to stderr in JSON format', () => {
    const stdout = createMemoryWriter();
    const stderr = createMemoryWriter();
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: stdout.write,
      stderr: stderr.write,
    });

    logger.debug('debug_event', { step: 1 });
    logger.info('info_event', { statusCode: 200 });
    logger.warn('warn_event', { reason: 'fallback' });
    logger.error('error_event', { code: 'E_FAIL' });

    expect(stdout.lines).toHaveLength(2);
    expect(stderr.lines).toHaveLength(2);

    const debugEntry = JSON.parse(stdout.lines[0]!);
    expect(debugEntry).toMatchObject({
      level: 'debug',
      event: 'debug_event',
      step: 1,
    });
    expect(typeof debugEntry.ts).toBe('string');

    const infoEntry = JSON.parse(stdout.lines[1]!);
    expect(infoEntry).toMatchObject({
      level: 'info',
      event: 'info_event',
      statusCode: 200,
    });

    const warnEntry = JSON.parse(stderr.lines[0]!);
    expect(warnEntry).toMatchObject({
      level: 'warn',
      event: 'warn_event',
      reason: 'fallback',
    });

    const errorEntry = JSON.parse(stderr.lines[1]!);
    expect(errorEntry).toMatchObject({
      level: 'error',
      event: 'error_event',
      code: 'E_FAIL',
    });
  });

  it('filters log entries below configured level', () => {
    const stdout = createMemoryWriter();
    const stderr = createMemoryWriter();
    const logger = createLogger({
      level: 'warn',
      format: 'json',
      stdout: stdout.write,
      stderr: stderr.write,
    });

    logger.debug('skip_debug');
    logger.info('skip_info');
    logger.warn('keep_warn');
    logger.error('keep_error');

    expect(stdout.lines).toHaveLength(0);
    expect(stderr.lines).toHaveLength(2);
  });

  it('redacts sensitive keys case-insensitively across nested objects and arrays', () => {
    const stdout = createMemoryWriter();
    const stderr = createMemoryWriter();
    const logger = createLogger({
      level: 'debug',
      format: 'json',
      stdout: stdout.write,
      stderr: stderr.write,
    });

    logger.info('auth_check', {
      token: 'ingest-secret-val',
      pacmtoken: 'migu-pacm-secret-115-chars',
      Authorization: 'Bearer ingest-secret-val',
      nested: {
        cookie: 'sid=abc',
        userPassword: 'pw',
        clientSecret: 'sec',
        newPacmToken: 'rotated-secret',
        safeField: 'ok',
      },
      items: [{ accessToken: 'inner-secret', label: 'visible' }],
    });

    const raw = stdout.lines[0]!;
    expect(raw).not.toContain('ingest-secret-val');
    expect(raw).not.toContain('migu-pacm-secret-115-chars');
    expect(raw).not.toContain('sid=abc');
    expect(raw).not.toContain('rotated-secret');
    expect(raw).not.toContain('inner-secret');

    const parsed = JSON.parse(raw);
    expect(parsed.token).toBe('[REDACTED]');
    expect(parsed.pacmtoken).toBe('[REDACTED]');
    expect(parsed.Authorization).toBe('[REDACTED]');
    expect(parsed.nested).toEqual({
      cookie: '[REDACTED]',
      userPassword: '[REDACTED]',
      clientSecret: '[REDACTED]',
      newPacmToken: '[REDACTED]',
      safeField: 'ok',
    });
    expect(parsed.items).toEqual([{ accessToken: '[REDACTED]', label: 'visible' }]);
  });

  it('supports pretty format while keeping redaction intact', () => {
    const stdout = createMemoryWriter();
    const stderr = createMemoryWriter();
    const logger = createLogger({
      level: 'info',
      format: 'pretty',
      stdout: stdout.write,
      stderr: stderr.write,
    });

    logger.info('server_started', { host: '127.0.0.1', port: 3456, ingestToken: 'never-leak' });

    expect(stdout.lines).toHaveLength(1);
    const line = stdout.lines[0]!;
    expect(line).toContain('INFO');
    expect(line).toContain('server_started');
    expect(line).toContain('host="127.0.0.1"');
    expect(line).toContain('ingestToken="[REDACTED]"');
    expect(line).not.toContain('never-leak');
  });
});
