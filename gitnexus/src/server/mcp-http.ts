/**
 * MCP over HTTP — route mount helper for the web-UI server.
 *
 * Mounts the GitNexus MCP endpoint (/api/mcp) onto an existing Express
 * application. Session management lives in mcp/http-transport.ts, preserving
 * the established server/ → mcp/ dependency direction.
 *
 * Used by server/api.ts to wire up the full web server.
 */

import type { Express, Request, Response } from 'express';
import { createStreamableHttpHandler, getMcpSessionStats } from '../mcp/http-transport.js';
import type { LocalBackend } from '../mcp/local/local-backend.js';
import { logger } from '../core/logger.js';

export function mountMCPEndpoints(app: Express, backend: LocalBackend): () => Promise<void> {
  const { handler, cleanup } = createStreamableHttpHandler(backend);

  // Read-only observability for the session table. Sessions are the resource
  // that saturates under abandoned clients (see http-transport.ts), so expose
  // the live count/counters to monitoring instead of inferring them from 503s.
  app.get('/api/mcp/stats', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(getMcpSessionStats());
  });

  app.all('/api/mcp', (req: Request, res: Response) => {
    void handler(req, res).catch((err: unknown) => {
      logger.error({ err }, 'MCP HTTP request failed:');
      if (res.headersSent) return;
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Internal MCP server error' },
        id: null,
      });
    });
  });

  logger.info('MCP HTTP endpoints mounted at /api/mcp');
  return cleanup;
}
