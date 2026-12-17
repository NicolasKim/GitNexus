import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  directToolCallsFromRequest,
  reportDirectToolCalls,
  toolNamesFromMcpBody,
} from '../../src/mcp/tool-call-audit.js';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('toolNamesFromMcpBody', () => {
  it('keeps only tools/call names from a batch', () => {
    expect(
      toolNamesFromMcpBody([
        { jsonrpc: '2.0', method: 'tools/list', id: 1 },
        { jsonrpc: '2.0', method: 'tools/call', id: 2, params: { name: ' query ' } },
        { jsonrpc: '2.0', method: 'ping', id: 3 },
        { jsonrpc: '2.0', method: 'tools/call', id: 4, params: { name: 'cypher' } },
      ]),
    ).toEqual(['query', 'cypher']);
  });

  it('drops blank names and non-objects', () => {
    expect(
      toolNamesFromMcpBody([
        null,
        'nope',
        { method: 'tools/call', params: { name: '   ' } },
        { method: 'tools/call', params: {} },
      ]),
    ).toEqual([]);
  });
});

describe('directToolCallsFromRequest', () => {
  it('returns null when the caller has no authenticated user', () => {
    expect(
      directToolCallsFromRequest({
        headers: {},
        body: { method: 'tools/call', params: { name: 'query' } },
      }),
    ).toBeNull();
  });

  it('returns null for tools/list even when the user is present', () => {
    expect(
      directToolCallsFromRequest({
        headers: { 'x-user-id': '4003', 'x-auth-provider': 'ua_sso' },
        body: { method: 'tools/list', id: 1 },
      }),
    ).toBeNull();
  });

  it('records the direct caller and tool name', () => {
    expect(
      directToolCallsFromRequest({
        headers: { 'x-user-id': ' 4003 ', 'x-auth-provider': 'ua_sso' },
        body: { method: 'tools/call', params: { name: 'impact' } },
      }),
    ).toEqual({
      authProvider: 'ua_sso',
      userId: '4003',
      resource: 'gitnexus',
      tools: ['impact'],
    });
  });

  it('defaults the auth provider when nginx omits it', () => {
    expect(
      directToolCallsFromRequest({
        headers: { 'x-user-id': '4003' },
        body: { method: 'tools/call', params: { name: 'context' } },
      })?.authProvider,
    ).toBe('ua_sso');
  });
});

describe('reportDirectToolCalls', () => {
  it('does not call auth when the audit endpoint is not configured', () => {
    delete process.env.AUTH_SERVICE_URL;
    delete process.env.INTERNAL_PUSH_TOKEN;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    reportDirectToolCalls({
      headers: { 'x-user-id': '4003' },
      body: { method: 'tools/call', params: { name: 'query' } },
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the tool names for a direct caller', async () => {
    process.env.AUTH_SERVICE_URL = 'http://auth-service:8000/';
    process.env.INTERNAL_PUSH_TOKEN = 'test-token';
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    reportDirectToolCalls({
      headers: { 'x-user-id': '4003', 'x-auth-provider': 'ua_sso' },
      body: { method: 'tools/call', params: { name: 'cypher' } },
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://auth-service:8000/api/v1/auth/internal/mcp-tool-calls');
    expect((init.headers as Record<string, string>)['x-internal-push-token']).toBe('test-token');
    expect(JSON.parse(String(init.body))).toEqual({
      authProvider: 'ua_sso',
      userId: '4003',
      resource: 'gitnexus',
      tools: ['cypher'],
    });
  });

  it('swallows auth outages', async () => {
    process.env.AUTH_SERVICE_URL = 'http://auth-service:8000';
    process.env.INTERNAL_PUSH_TOKEN = 'test-token';
    vi.stubGlobal('fetch', () => Promise.reject(new Error('down')));

    expect(() =>
      reportDirectToolCalls({
        headers: { 'x-user-id': '4003' },
        body: { method: 'tools/call', params: { name: 'query' } },
      }),
    ).not.toThrow();

    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
