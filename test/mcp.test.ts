import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import { InsightSocialClient } from '../src/api.js';
import { createServer } from '../src/mcp.js';
import { CATALOGUE, conventionsEnvelope, fakeFetch, postsEnvelope } from './fixtures.js';

async function connect(apiKey: string | undefined, routes: Parameters<typeof fakeFetch>[0]) {
  const fetch = fakeFetch({ '/v1/endpoints': () => ({ body: { success: true, ...CATALOGUE } }), ...routes });
  const client = new InsightSocialClient({ baseUrl: 'https://api.test', apiKey, surface: 'mcp', fetchImpl: fetch.impl });
  const server = createServer({ client, resultsDir: await mkdtemp(join(tmpdir(), 'is-mcp-')) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const mcp = new Client({ name: 'test', version: '0' });
  await mcp.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await mcp.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { body: JSON.parse(result.content[0]!.text), isError: Boolean(result.isError) };
  };
  return { mcp, call, calls: fetch.calls };
}

describe('MCP server', () => {
  it('lists five tools and sends instructions', async () => {
    const { mcp } = await connect(undefined, {});
    expect((await mcp.listTools()).tools.map((t) => t.name)).toEqual([
      'search_endpoints',
      'describe_endpoint',
      'call_endpoint',
      'read_result',
      'get_credits',
    ]);
    const instructions = mcp.getInstructions() ?? '';
    expect(instructions).toContain('read_result');
    expect(instructions).toContain('every call that returns data is charged');
    expect(instructions).toContain('10 free calls');
    expect(instructions).toContain('dry_run=1 quotes');
  });

  it('describes every tool and every parameter, which is all the model sees', async () => {
    const { mcp } = await connect(undefined, {});
    for (const t of (await mcp.listTools()).tools) {
      expect(t.description?.trim(), t.name).toBeTruthy();
      const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [param, schema] of Object.entries(props)) {
        expect(schema.description?.trim(), `${t.name}.${param}`).toBeTruthy();
      }
    }
  });

  it('shows a free call as such', async () => {
    const { call } = await connect('isk_live_test', {
      '/v1/tiktok/profile/videos': () => ({ body: postsEnvelope({ credits_used: 0, charge_reason: 'miss', free_call: true }) }),
    });
    const res = await call('call_endpoint', { path: '/v1/tiktok/profile/videos', params: { handle: 'natgeo' } });
    expect(res.body).toMatchObject({ credits_used: 0, charge_reason: 'miss', free_call: true });
  });

  it('searches and describes without a key', async () => {
    const { call } = await connect(undefined, {});
    const search = await call('search_endpoints', { query: 'tiktok followers', limit: 2 });
    expect(search.body.endpoints[0]).toMatchObject({ path: '/v1/tiktok/user/followers', required: ['handle|user_id'] });
    const describe = await call('describe_endpoint', { path: 'yt/channel' });
    expect(describe.body.params.map((p: { name: string }) => p.name)).toEqual(['handle', 'contact_email']);
  });

  it('filters search by a platform beyond social', async () => {
    const { call } = await connect(undefined, {});
    const search = await call('search_endpoints', { platform: 'hackernews' });
    expect(search.isError).toBe(false);
    expect(search.body.endpoints.map((e: { path: string }) => e.path)).toEqual(['/v1/hackernews/search']);
  });

  it('trims and pages a beta response, whose rows are not under items', async () => {
    const { call } = await connect('isk_live_test', { '/v1/hackernews/search': () => ({ body: conventionsEnvelope() }) });
    const res = await call('call_endpoint', { path: '/v1/hackernews/search', params: { query: 'rust' }, max_items: 2 });
    expect(res.isError).toBe(false);
    expect(res.body.items).toBe(12);
    expect(res.body.data.hits).toHaveLength(3);
    expect(res.body.pagination.next_call).toEqual({ path: '/v1/hackernews/search', params: { query: 'rust', cursor: 'sf1.Mg' } });
  });

  it('refuses to call without a key, and catches bad inputs before any request', async () => {
    expect((await connect(undefined, {}).then((c) => c.call('call_endpoint', { path: '/v1/youtube/channel', params: { handle: 'x' } }))).isError).toBe(true);
    const { call, calls } = await connect('isk_live_test', {});
    const bad = await call('call_endpoint', { path: '/v1/youtube/channel', params: { handel: 'x' } });
    expect(bad.isError).toBe(true);
    expect(bad.body.next_step).toContain('Nothing was charged');
    expect(calls.filter((c) => c.url.pathname !== '/v1/endpoints')).toHaveLength(0);
  });

  it('calls, saves, trims, and hands back the next page as cursor', async () => {
    const { call, calls } = await connect('isk_live_test', {
      '/v1/tiktok/profile/videos': () => ({ body: postsEnvelope({ charge_reason: 'miss', free_call: false }) }),
    });
    const res = await call('call_endpoint', { path: '/v1/tiktok/profile/videos', params: { handle: 'natgeo' }, fields: ['post.id'], max_items: 2 });
    expect(res.isError).toBe(false);
    expect(res.body).toMatchObject({
      items: 12,
      credits_used: 20,
      credits_remaining: 980,
      schema_version: '2',
      unavailable: ['items[].post.engagement.views'],
      charge_reason: 'miss',
      free_call: false,
    });
    expect(res.body.data.items).toEqual([{ post: { id: 'p0' } }, { post: { id: 'p1' } }, { _truncated: '10 more item(s) not shown' }]);
    expect(res.body.pagination.next_call).toEqual({ path: '/v1/tiktok/profile/videos', params: { handle: 'natgeo', cursor: 'v2c.abc' } });

    const sent = calls.find((c) => c.url.pathname === '/v1/tiktok/profile/videos')!;
    expect(sent.headers['x-api-key']).toBe('isk_live_test');
    expect(sent.headers['x-insightsocial-client']).toMatch(/^mcp\//);
    expect(sent.headers['InsightSocial-Version']).toBeUndefined();

    const reread = await call('read_result', { result_id: res.body.result_id, jq: '[.data.items[].post.engagement.likes] | add' });
    expect(reread.body.result).toBe(660);
    expect(calls.filter((c) => c.url.pathname === '/v1/tiktok/profile/videos')).toHaveLength(1);
  });

  it('passes API errors through with a next step', async () => {
    const { call } = await connect('isk_live_test', {
      '/v1/youtube/channel': () => ({
        status: 402,
        body: { success: false, error: { type: 'INSUFFICIENT_CREDITS', message: 'Not enough credits.' }, request_id: 'req_1' },
      }),
    });
    const res = await call('call_endpoint', { path: '/v1/youtube/channel', params: { handle: 'x' } });
    expect(res.isError).toBe(true);
    expect(res.body).toMatchObject({ status: 402, type: 'INSUFFICIENT_CREDITS', request_id: 'req_1' });
    expect(res.body.next_step).toContain('billing');
  });

  it('names the refused parameter and how to recover', async () => {
    const { call } = await connect('isk_live_test', {
      '/v1/tiktok/profile/videos': () => ({
        status: 400,
        body: {
          success: false,
          error: { type: 'UNSUPPORTED_PARAMETER', message: '`label` is not supported.', param: 'label' },
          request_id: 'req_2',
          credits_used: 0,
          credits_remaining: null,
        },
      }),
    });
    const res = await call('call_endpoint', { path: '/v1/tiktok/profile/videos', params: { handle: 'x' } });
    expect(res.isError).toBe(true);
    expect(res.body).toMatchObject({ status: 400, type: 'UNSUPPORTED_PARAMETER', param: 'label', request_id: 'req_2' });
    expect(res.body.next_step).toContain('Remove "label"');
  });

  it('prices a call with dry_run and says so', async () => {
    const { call, calls } = await connect('isk_live_test', {
      '/v1/youtube/channel': () => ({
        body: {
          success: true,
          platform: 'youtube',
          endpoint: '/v1/youtube/channel',
          schema_version: '2',
          data: { dry_run: { credits_min: 20, credits_max: 20 } },
          unavailable: [],
          credits_used: 0,
          credits_remaining: 980,
          request_id: 'req_3',
          charge_reason: 'dry_run',
          free_call: false,
        },
      }),
    });
    const res = await call('call_endpoint', { path: '/v1/youtube/channel', params: { handle: 'x', dry_run: true } });
    expect(res.isError).toBe(false);
    expect(res.body).toMatchObject({ charge_reason: 'dry_run', free_call: false, credits_used: 0, data: { dry_run: { credits_min: 20 } } });
    expect(res.body.unavailable).toBeUndefined();
    expect(calls.find((c) => c.url.pathname === '/v1/youtube/channel')!.url.searchParams.get('dry_run')).toBe('1');
  });

  it('replaces an oversized view with an outline', async () => {
    const big = postsEnvelope({ data: { items: Array.from({ length: 50 }, (_, i) => ({ post: { id: i, text: 'x'.repeat(2000) } })) } });
    const { call } = await connect('isk_live_test', { '/v1/tiktok/profile/videos': () => ({ body: big }) });
    const res = await call('call_endpoint', { path: '/v1/tiktok/profile/videos', params: { handle: 'x' }, max_items: 50 });
    expect(res.body.note).toContain('outline');
    expect(res.body.data.items._type).toBe('array[50]');
  });
});
