import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { HealthSnapshot } from '../../src/domain/types.js';
import {
  createHttpServer,
  parseJsonWithSchema,
  sendJson,
  verifyBearerToken,
} from '../../src/http/server.js';
import { createLogger } from '../../src/logger.js';

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

async function startServer(
  healthProvider: () => HealthSnapshot,
  extraRoutes?: Parameters<typeof createHttpServer>[0]['routes'],
) {
  const logger = createLogger({
    level: 'debug',
    format: 'json',
    stdout: () => {},
    stderr: () => {},
  });

  const server = createHttpServer({
    ingestToken: 'secret-ingest-token-123456',
    getHealth: healthProvider,
    logger,
    routes: extraRoutes,
  });
  servers.push(server);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  return `http://127.0.0.1:${address.port}`;
}

describe('HTTP guardrails and /healthz', () => {
  it('verifyBearerToken validates exact Bearer token safely', () => {
    expect(verifyBearerToken('Bearer my-secret', 'my-secret')).toBe(true);
    expect(verifyBearerToken('Bearer wrong', 'my-secret')).toBe(false);
    expect(verifyBearerToken('Bearer my-secret-extra', 'my-secret')).toBe(false);
    expect(verifyBearerToken('Basic my-secret', 'my-secret')).toBe(false);
    expect(verifyBearerToken(undefined, 'my-secret')).toBe(false);
  });

  it('serves GET /healthz without auth for both ok and degraded states', async () => {
    let current: HealthSnapshot = {
      status: 'degraded',
      miguAuth: 'expired',
      tokenUpdatedAt: null,
      lastSyncAt: null,
    };

    const baseUrl = await startServer(() => current);

    const res1 = await fetch(`${baseUrl}/healthz`);
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      status: 'degraded',
      miguAuth: 'expired',
      tokenUpdatedAt: null,
      lastSyncAt: null,
    });

    current = {
      status: 'ok',
      miguAuth: 'ok',
      tokenUpdatedAt: '2026-12-14T13:00:00.000Z',
      lastSyncAt: '2026-12-14T13:05:00.000Z',
    };

    const res2 = await fetch(`${baseUrl}/healthz`);
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual(current);
  });

  it('returns JSON 404 for unknown routes and 405 for unsupported methods', async () => {
    const baseUrl = await startServer(() => ({
      status: 'ok',
      miguAuth: 'ok',
      tokenUpdatedAt: null,
      lastSyncAt: null,
    }));

    const notFound = await fetch(`${baseUrl}/api/v1/does-not-exist`);
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({ error: 'not_found' });

    const doubleSlash = await fetch(`${baseUrl}//healthz`);
    expect(doubleSlash.status).toBe(404);
    expect(await doubleSlash.json()).toEqual({ error: 'not_found' });

    const methodNotAllowed = await fetch(`${baseUrl}/healthz`, { method: 'POST' });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get('allow')).toContain('GET');
    expect(await methodNotAllowed.json()).toEqual({ error: 'method_not_allowed' });
  });

  it('enforces 401 auth, 400 invalid JSON/schema, and 413 >1MB payload limit on protected routes', async () => {
    const bodySchema = z.object({ name: z.string().min(1) });
    const baseUrl = await startServer(
      () => ({
        status: 'ok',
        miguAuth: 'ok',
        tokenUpdatedAt: null,
        lastSyncAt: null,
      }),
      [
        {
          method: 'POST',
          path: '/api/v1/test-protected',
          requireAuth: true,
          handler: async (req, res) => {
            const body = await parseJsonWithSchema(req, bodySchema);
            sendJson(res, 200, { ok: true, name: body.name });
          },
        },
      ],
    );

    // 401 missing/invalid token
    const unauth1 = await fetch(`${baseUrl}/api/v1/test-protected`, {
      method: 'POST',
      body: JSON.stringify({ name: 'a' }),
    });
    expect(unauth1.status).toBe(401);
    expect(await unauth1.json()).toEqual({ error: 'unauthorized' });

    const unauth2 = await fetch(`${baseUrl}/api/v1/test-protected`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ name: 'a' }),
    });
    expect(unauth2.status).toBe(401);
    expect(await unauth2.json()).toEqual({ error: 'unauthorized' });

    // 400 malformed JSON
    const badJson = await fetch(`${baseUrl}/api/v1/test-protected`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-ingest-token-123456',
        'Content-Type': 'application/json',
      },
      body: '{bad json',
    });
    expect(badJson.status).toBe(400);
    const badJsonBody = (await badJson.json()) as { error: string; message: string };
    expect(badJsonBody.error).toBe('invalid_request');
    expect(typeof badJsonBody.message).toBe('string');

    // 400 schema validation failure
    const badSchema = await fetch(`${baseUrl}/api/v1/test-protected`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-ingest-token-123456',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: '' }),
    });
    expect(badSchema.status).toBe(400);
    const badSchemaBody = (await badSchema.json()) as { error: string; message: string };
    expect(badSchemaBody.error).toBe('invalid_request');
    expect(typeof badSchemaBody.message).toBe('string');

    // 413 > 1 MB payload
    const oversized = JSON.stringify({ name: 'x'.repeat(1_048_576 + 100) });
    const tooLarge = await fetch(`${baseUrl}/api/v1/test-protected`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-ingest-token-123456',
        'Content-Type': 'application/json',
      },
      body: oversized,
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: 'payload_too_large' });

    // 200 valid
    const okRes = await fetch(`${baseUrl}/api/v1/test-protected`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-ingest-token-123456',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'alice' }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, name: 'alice' });
  });
});
