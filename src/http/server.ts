import crypto from 'node:crypto';
import http from 'node:http';
import { z, type ZodType } from 'zod';
import type { HealthSnapshot, MiguAuthStatus, SourceTrack } from '../domain/types.js';
import type { Logger } from '../logger.js';
import { MiguAuthExpiredError, MiguUpstreamTransientError } from '../migu/client.js';
import type { EnqueueResult } from '../sync/queue.js';

export const MAX_BODY_BYTES = 1_048_576; // 1 MB

export class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds 1 MB limit');
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRequestError';
  }
}

export interface HttpRoute {
  method: string;
  path: string;
  requireAuth: boolean;
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void;
}

export interface CreateHttpServerOptions {
  ingestToken: string;
  getHealth: () => HealthSnapshot;
  logger: Logger;
  routes?: HttpRoute[];
}

export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string,
): boolean {
  if (typeof authHeader !== 'string') {
    return false;
  }
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) {
    return false;
  }
  const actualToken = authHeader.slice(prefix.length);
  const actualBuf = Buffer.from(actualToken, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');

  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
  onFinish?: () => void,
): void {
  if (res.writableEnded) {
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    ...extraHeaders,
  });
  res.end(payload, onFinish);
}

export function readBodyWithLimit(
  req: http.IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export async function parseJsonWithSchema<T>(
  req: http.IncomingMessage,
  schema: ZodType<T>,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<T> {
  const rawBuffer = await readBodyWithLimit(req, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBuffer.toString('utf8'));
  } catch {
    throw new InvalidRequestError('Malformed JSON body');
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('; ');
    throw new InvalidRequestError(message);
  }

  return result.data;
}

function extractPathname(rawUrl: string | undefined): string | null {
  const input = rawUrl ?? '/';
  const queryIndex = input.indexOf('?');
  const pathPart = queryIndex >= 0 ? input.slice(0, queryIndex) : input;
  if (!pathPart.startsWith('/')) {
    return null;
  }
  return pathPart;
}

export const TrackSchema = z.object({
  title: z.string().trim().min(1),
  artists: z.array(z.string().trim()),
});

export const IngestRequestSchema = z.object({
  tracks: z.array(TrackSchema),
});

export interface IngestTracksRouteOptions {
  getMiguAuth: () => MiguAuthStatus;
  enqueueTracks: (tracks: SourceTrack[]) => EnqueueResult;
  logger: Logger;
}

export function createIngestTracksRoute(options: IngestTracksRouteOptions): HttpRoute {
  return {
    method: 'POST',
    path: '/api/v1/ingest/tracks',
    requireAuth: true,
    handler: async (req, res) => {
      const body = await parseJsonWithSchema(req, IngestRequestSchema);

      if (options.getMiguAuth() === 'expired') {
        options.logger.error('ingest_rejected_migu_auth_expired', {
          receivedCount: body.tracks.length,
        });
        sendJson(res, 503, { error: 'migu_auth_expired' });
        return;
      }

      if (body.tracks.length === 0) {
        sendJson(res, 202, {
          accepted: true,
          receivedCount: 0,
          skippedDuplicateBatch: false,
        });
        return;
      }

      const result = options.enqueueTracks(body.tracks);
      sendJson(res, 202, {
        accepted: true,
        ...(result.batchId !== undefined ? { batchId: result.batchId } : {}),
        receivedCount: result.receivedCount,
        skippedDuplicateBatch: result.skippedDuplicateBatch,
      });
    },
  };
}

export const UpdateMiguTokenSchema = z.object({
  pacmtoken: z.string().trim().min(1),
});

export interface UpdateMiguTokenOutcome {
  updated: true;
  miguAuth: 'ok';
  tokenUpdatedAt: string;
}

export interface AdminMiguTokenRouteOptions {
  updateMiguToken: (pacmtoken: string) => Promise<UpdateMiguTokenOutcome>;
  logger: Logger;
}

export function createAdminMiguTokenRoute(options: AdminMiguTokenRouteOptions): HttpRoute {
  return {
    method: 'POST',
    path: '/api/v1/admin/migu-token',
    requireAuth: true,
    handler: async (req, res) => {
      const body = await parseJsonWithSchema(req, UpdateMiguTokenSchema);
      try {
        const outcome = await options.updateMiguToken(body.pacmtoken);
        sendJson(res, 200, {
          updated: outcome.updated,
          miguAuth: outcome.miguAuth,
          tokenUpdatedAt: outcome.tokenUpdatedAt,
        });
      } catch (error) {
        if (error instanceof MiguAuthExpiredError) {
          options.logger.warn('admin_migu_token_rejected', {
            code: error.code,
            statusCode: error.statusCode,
            reason: error.message,
          });
          sendJson(res, 400, {
            error: 'invalid_migu_token',
            message: error.message,
          });
          return;
        }
        if (error instanceof MiguUpstreamTransientError) {
          options.logger.warn('admin_migu_token_upstream_unavailable', {
            code: error.code,
            statusCode: error.statusCode,
            error,
          });
          sendJson(res, 502, {
            error: 'upstream_unavailable',
          });
          return;
        }
        throw error;
      }
    },
  };
}

export function createHttpServer(options: CreateHttpServerOptions): http.Server {
  const routes: HttpRoute[] = [
    {
      method: 'GET',
      path: '/healthz',
      requireAuth: false,
      handler: (_req, res) => {
        sendJson(res, 200, options.getHealth());
      },
    },
    ...(options.routes ?? []),
  ];

  const routesByPath = new Map<string, HttpRoute[]>();
  for (const route of routes) {
    const existing = routesByPath.get(route.path) ?? [];
    existing.push(route);
    routesByPath.set(route.path, existing);
  }

  return http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const urlPath = extractPathname(req.url);
    if (urlPath === null) {
      sendJson(res, 400, { error: 'invalid_request', message: 'Invalid request URL' });
      return;
    }

    const candidates = routesByPath.get(urlPath);
    if (!candidates) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    const matched = candidates.find((route) => route.method.toUpperCase() === method);
    if (!matched) {
      const allow = candidates.map((route) => route.method.toUpperCase()).join(', ');
      sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: allow });
      return;
    }

    if (matched.requireAuth && !verifyBearerToken(req.headers.authorization, options.ingestToken)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    try {
      await matched.handler(req, res);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(
          res,
          413,
          { error: 'payload_too_large' },
          { Connection: 'close' },
          () => {
            req.destroy();
          },
        );
        return;
      }

      if (error instanceof InvalidRequestError) {
        sendJson(res, 400, { error: 'invalid_request', message: error.message });
        return;
      }

      options.logger.error('http_unhandled_error', {
        method,
        path: urlPath,
        error,
      });
      sendJson(res, 500, { error: 'internal_server_error' });
    }
  }
}
