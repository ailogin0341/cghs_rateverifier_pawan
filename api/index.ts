import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../server.ts';

const app = createApp();

function normalizeVercelApiUrl(req: IncomingMessage) {
  const rawUrl = req.url || '/api';
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const allApiPaths = parsed.searchParams.getAll('__apiPath');

    if (allApiPaths.length > 0) {
      parsed.searchParams.delete('__apiPath');
      const cleanSubpath = allApiPaths
        .map((seg) => String(seg || '').replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
        .join('/');
      const query = parsed.searchParams.toString();
      req.url = cleanSubpath
        ? `/api/${cleanSubpath}${query ? `?${query}` : ''}`
        : `/api${query ? `?${query}` : ''}`;
      return;
    }

    if (
      parsed.pathname === '/api' ||
      parsed.pathname === '/api/' ||
      parsed.pathname === '/api/index' ||
      parsed.pathname === '/api/index.ts'
    ) {
      const candidateHeader =
        req.headers['x-vercel-original-url'] ||
        req.headers['x-rewrite-url'] ||
        req.headers['x-invoke-path'] ||
        req.headers['x-forwarded-uri'] ||
        req.headers['x-matched-path'];
      const headerVal = Array.isArray(candidateHeader) ? candidateHeader[0] : candidateHeader;
      if (typeof headerVal === 'string' && headerVal.startsWith('/api/')) {
        const origParsed = new URL(headerVal, 'http://localhost');
        if (
          origParsed.pathname.length > '/api/'.length &&
          origParsed.pathname !== '/api/index' &&
          origParsed.pathname !== '/api/index.ts'
        ) {
          const mergedQuery = origParsed.search || parsed.search || '';
          req.url = `${origParsed.pathname}${mergedQuery}`;
        }
      }
    }
  } catch {
    // Keep original req.url if URL parsing fails
  }
}

function preserveVercelParsedBody(req: IncomingMessage) {
  const reqAny = req as IncomingMessage & { body?: unknown; _body?: boolean };
  if (reqAny.body === undefined || reqAny._body === true) return;

  if (typeof reqAny.body === 'string') {
    const trimmed = reqAny.body.trim();
    if (!trimmed) {
      reqAny.body = {};
      reqAny._body = true;
      return;
    }
    try {
      reqAny.body = JSON.parse(trimmed);
      reqAny._body = true;
    } catch {
      // Leave invalid string body untouched so JSON middleware returns 400 JSON
    }
    return;
  }

  if (typeof reqAny.body === 'object' && reqAny.body !== null && !Buffer.isBuffer(reqAny.body)) {
    reqAny._body = true;
  }
}

export default function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    normalizeVercelApiUrl(req);
    preserveVercelParsedBody(req);
    if (!res.headersSent) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
  } catch (err) {
    console.error('Vercel API handler error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.end(JSON.stringify({ error: 'Internal API server error.' }));
    }
  }
}

