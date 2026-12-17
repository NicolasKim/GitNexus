/**
 * Record direct GitNexus MCP `tools/call`s.
 *
 * Nginx stamps `X-User-Id` only on the public GitNexus MCP route, after API-key
 * auth. The Loom proxy dials gitnexus in-cluster and does not send that header,
 * so those calls are left out. `initialize`, `tools/list`, and session
 * heartbeats are not tool calls and are left out too.
 */

import type { IncomingHttpHeaders } from 'http';

import { logger } from '../core/logger.js';

const RESOURCE = 'gitnexus';
const MAX_TOOLS = 32;
const MAX_TOOL_NAME_LENGTH = 128;
const DEFAULT_AUTH_PROVIDER = 'ua_sso';

type HeaderValue = string | string[] | undefined;

export interface DirectToolCallAudit {
  authProvider: string;
  userId: string;
  resource: typeof RESOURCE;
  tools: string[];
}

export function headerText(value: HeaderValue): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function toolNamesFromMcpBody(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  const names: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const record = message as { method?: unknown; params?: { name?: unknown } };
    if (record.method !== 'tools/call') continue;
    const name = record.params?.name;
    if (typeof name !== 'string') continue;
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > MAX_TOOL_NAME_LENGTH) continue;
    names.push(trimmed);
    if (names.length >= MAX_TOOLS) break;
  }
  return names;
}

export function directToolCallsFromRequest(req: {
  headers: IncomingHttpHeaders;
  body: unknown;
}): DirectToolCallAudit | null {
  const userId = headerText(req.headers['x-user-id']);
  if (!userId || userId.length > 64) return null;
  const tools = toolNamesFromMcpBody(req.body);
  if (tools.length === 0) return null;
  const provided = headerText(req.headers['x-auth-provider']);
  const authProvider = provided || DEFAULT_AUTH_PROVIDER;
  if (authProvider.length > 32) return null;
  return { authProvider, userId, resource: RESOURCE, tools };
}

export function reportDirectToolCalls(req: { headers: IncomingHttpHeaders; body: unknown }): void {
  let audit: DirectToolCallAudit | null;
  try {
    audit = directToolCallsFromRequest(req);
  } catch (err) {
    logger.warn({ err }, 'failed to read gitnexus tool call');
    return;
  }
  if (!audit) return;

  const base = process.env.AUTH_SERVICE_URL?.trim().replace(/\/$/, '');
  const token = process.env.INTERNAL_PUSH_TOKEN?.trim();
  if (!base || !token) return;

  const url = `${base}/api/v1/auth/internal/mcp-tool-calls`;
  try {
    void fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-push-token': token,
      },
      body: JSON.stringify(audit),
      signal: AbortSignal.timeout(2000),
    }).catch((err: unknown) => {
      logger.warn({ err }, 'failed to record gitnexus tool call');
    });
  } catch (err) {
    logger.warn({ err }, 'failed to record gitnexus tool call');
  }
}
