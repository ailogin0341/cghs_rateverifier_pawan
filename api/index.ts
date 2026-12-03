import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../server.ts';

const app = createApp();

function normalizeVercelApiUrl(req: IncomingMessage) {
  const rawUrl = req.url || '/api';
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const apiPathParam = parsed.searchParams.get('__apiPath');

    if (apiPathParam !== null) {
      parsed.searchParams.delete('__apiPath');
      const cleanSubpath = apiPathParam.replace(/^\/+/, '');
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
        req.headers['x-forwarded-uri'];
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

export default function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    normalizeVercelApiUrl(req);
    return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
  } catch (err) {
    console.error('Vercel API handler error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Internal API server error.' }));
    }
  }
}

