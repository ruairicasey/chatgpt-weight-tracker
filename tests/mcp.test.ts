import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport, PROTOCOL_VERSION_META_KEY, CLIENT_INFO_META_KEY, CLIENT_CAPABILITIES_META_KEY } from '@modelcontextprotocol/client';
import { createMcpExperiment, createMcpGateway } from '@weight-tracker/mcp/server';
import { loadMcpExperimentConfig, OAuthConfigurationError } from '@weight-tracker/config/server';
import { fixture, rpc, toolCall } from './helpers/mcp.js';

test('production MCP requires the explicit enable flag and complete owner config', () => {
  const h = fixture();
  for (const override of [
    { MCP_PRODUCTION_ENABLED: undefined },
    { MCP_PRODUCTION_ENABLED: 'TRUE' },
    { MCP_PRODUCTION_ENABLED: 'false' },
    { MCP_OWNER_USER_ID: undefined },
    { NEXT_PUBLIC_MCP_PRODUCTION_ENABLED: 'true' },
  ]) assert.throws(() => loadMcpExperimentConfig({ ...h.env, ...override }), OAuthConfigurationError);
  assert.equal(loadMcpExperimentConfig(h.env).expiresAt, Number.MAX_SAFE_INTEGER);
  assert.equal(loadMcpExperimentConfig({ ...h.env, MCP_EXPERIMENT_ENABLED: 'true', MCP_EXPERIMENT_EXPIRES_AT: 'bad' }).expiresAt, Number.MAX_SAFE_INTEGER);
});

test('protected resource metadata is canonical, minimal and disabled by configuration', async () => {
  const h = fixture();
  const response = h.app.metadata();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { resource: h.env.MCP_OAUTH_AUDIENCE, authorization_servers: [h.env.MCP_OAUTH_ISSUER],
    scopes_supported: ['openid'], bearer_methods_supported: ['header'], resource_name: 'Synthetic MCP connectivity experiment' });
  assert.equal(h.fetches(), 0);
  const disabled = createMcpGateway(() => ({ ...h.env, MCP_PRODUCTION_ENABLED: 'false' }), h.fetcher);
  assert.equal(disabled.metadata().status, 503);
  assert.equal((await disabled.fetch(h.request({}))).status, 503);
});

test('gateway checks every request configuration and discards state after disablement or owner changes', async () => {
  const h = fixture();
  let env: Record<string, string | undefined> = { ...h.env, MCP_PRODUCTION_ENABLED: undefined };
  const gateway = createMcpGateway(() => env, h.fetcher);
  assert.equal(gateway.metadata().status, 503);
  assert.equal((await gateway.fetch(h.request({}))).status, 503);
  assert.equal(h.fetches(), 0);
  env = { ...h.env };
  assert.equal(gateway.metadata().status, 200);
  const bearer = await h.token();
  await gateway.fetch(h.request(toolCall('write_probe', { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID() }), bearer));
  env.MCP_OWNER_USER_ID = undefined;
  assert.equal((await gateway.fetch(h.request(toolCall('read_probe', { slot: 'synthetic-1' }), bearer))).status, 503);
  env = { ...h.env };
  const read = await rpc(await gateway.fetch(h.request(toolCall('read_probe', { slot: 'synthetic-1' }), bearer)));
  assert.equal((read.result as { structuredContent: { found: boolean } }).structuredContent.found, false);
  env.MCP_OWNER_USER_ID = '00000000-0000-4000-8000-000000000003';
  assert.equal((await gateway.fetch(h.request(toolCall('read_probe', { slot: 'synthetic-1' }), bearer))).status, 403);
});

test('anonymous, invalid, expired, wrong audience/client/owner and malformed claims never reach tools', async () => {
  const h = fixture();
  const operation = toolCall('write_probe', { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID() });
  for (const [bearer, status, error] of [
    [undefined, 401, 'missing_token'], ['synthetic-invalid', 401, 'invalid_token'],
    [await h.token({ exp: Math.floor(Date.now() / 1000) - 1 }), 401, 'invalid_token'],
    [await h.token({ aud: 'https://other.vercel.app/mcp' }), 401, 'invalid_token'],
    [await h.token({ client_id: 'unapproved' }), 403, 'access_denied'],
    [await h.token({ sub: '00000000-0000-4000-8000-000000000003' }), 403, 'access_denied'],
    [await h.token({ scope: ['openid'] }), 401, 'invalid_token'],
  ] as const) {
    const response = await h.app.fetch(h.request(operation, bearer));
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (status === 401) assert.match(response.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/synthetic-probe.vercel.app\/\.well-known\/oauth-protected-resource\/mcp"/);
  }
  const read = await rpc(await h.app.fetch(h.request(toolCall('read_probe', { slot: 'synthetic-1' }), await h.token())));
  assert.equal((read.result as { structuredContent: { found: boolean } }).structuredContent.found, false);
});

for (const protocolVersion of ['2025-03-26', '2025-06-18', '2025-11-25']) test(`stateless initialize, discovery, execution and finite SSE work for ${protocolVersion}`, { timeout: 10_000 }, async () => {
  const h = fixture();
  const bearer = await h.token();
  const init = await h.app.fetch(h.request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'synthetic-test', version: '1' } } }, bearer));
  assert.equal(init.status, 200);
  assert.equal(init.headers.get('mcp-session-id'), null);
  assert.equal(((await rpc(init)).result as { protocolVersion: string }).protocolVersion, protocolVersion);
  const headers = { 'MCP-Protocol-Version': protocolVersion };
  const list = await rpc(await h.app.fetch(h.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, bearer, headers)));
  const tools = (list.result as { tools: Array<{ name: string; annotations: { readOnlyHint: boolean }; _meta: unknown }> }).tools;
  assert.deepEqual(tools.map(tool => tool.name), ['read_probe', 'write_probe', 'log_weight', 'log_waist', 'log_food', 'log_exercise', 'view_day', 'view_targets', 'set_targets', 'correct_entry', 'delete_entry']);
  assert.equal(tools[0]?.annotations.readOnlyHint, true);
  assert.equal(tools[1]?.annotations.readOnlyHint, false);
  assert.deepEqual(tools[1]?._meta, { securitySchemes: [{ type: 'oauth2', scopes: ['openid'] }] });
  const write = await rpc(await h.app.fetch(h.request(toolCall('write_probe', { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID() }), bearer, headers)));
  assert.equal((write.result as { structuredContent: { outcome: string } }).structuredContent.outcome, 'created');
});

for (const mode of ['legacy', 'auto'] as const) test(`official v2 client ${mode} connects and calls tools using the Fetch handler`, { timeout: 10_000 }, async t => {
  const h = fixture();
  const bearer = await h.token();
  const client = new Client({ name: 'synthetic-sdk-client', version: '1' }, { versionNegotiation: { mode } });
  const transport = new StreamableHTTPClientTransport(new URL(h.env.MCP_OAUTH_AUDIENCE), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    fetch: async (input, init) => h.app.fetch(new Request(input, init)),
  });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getProtocolEra(), mode === 'auto' ? 'modern' : 'legacy');
  assert.equal((await client.listTools()).tools.length, 11);
  const result = await client.callTool({ name: 'read_probe', arguments: { slot: 'synthetic-1' } });
  assert.equal((result.structuredContent as { found: boolean }).found, false);
  const write = await client.callTool({ name: 'write_probe', arguments: { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID() } });
  assert.equal((write.structuredContent as { outcome: string }).outcome, 'created');
});

test('modern discovery and protocol envelopes are verified by the SDK; unsupported/mismatched versions fail', async () => {
  const h = fixture();
  const bearer = await h.token();
  const modern = { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: {
    [PROTOCOL_VERSION_META_KEY]: '2026-07-28', [CLIENT_INFO_META_KEY]: { name: 'synthetic-modern-client', version: '1' }, [CLIENT_CAPABILITIES_META_KEY]: {},
  } } };
  const headers = { 'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': 'server/discover' };
  const discovery = await h.app.fetch(h.request(modern, bearer, headers));
  assert.equal(discovery.status, 200);
  const body = await rpc(discovery);
  assert(body.result);
  assert.equal(discovery.headers.get('content-type')?.split(';')[0], 'application/json');
  assert.equal((await h.app.fetch(h.request(modern, bearer, { ...headers, 'MCP-Protocol-Version': '2025-11-25' }))).status, 400);
  assert.equal((await h.app.fetch(h.request(modern, bearer, { ...headers, 'MCP-Protocol-Version': '2099-01-01' }))).status, 400);
  assert.equal((await h.app.fetch(h.request({ jsonrpc: '2.0', id: 1, method: 'ping' }, bearer, { 'MCP-Protocol-Version': '2026-07-28', 'MCP-Method': 'ping' }))).status, 400);
});

test('all ten fixed slots are bounded and occupied slots cannot silently replace records or receipts', async () => {
  const h = fixture();
  const bearer = await h.token();
  for (let i = 1; i <= 10; i++) {
    const response = await rpc(await h.app.fetch(h.request(toolCall('write_probe', { slot: `synthetic-${i}`, value: 'alpha', operationKey: randomUUID() }), bearer)));
    assert.equal((response.result as { structuredContent: { outcome: string } }).structuredContent.outcome, 'created');
  }
  const occupied = await rpc(await h.app.fetch(h.request(toolCall('write_probe', { slot: 'synthetic-1', value: 'beta', operationKey: randomUUID() }), bearer)));
  assert.equal((occupied.result as { structuredContent: { error: string } }).structuredContent.error, 'SLOT_OCCUPIED');
});

test('temporary writes replay within one instance, conflict safely and disappear on restart/TTL', async t => {
  const h = fixture();
  const bearer = await h.token();
  const args = { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID() };
  async function call(app: typeof h.app, name: string, args: Record<string, unknown>) {
    const body = await rpc(await app.fetch(h.request(toolCall(name, args), bearer)));
    return (body.result as { structuredContent: Record<string, unknown>; isError?: boolean });
  }
  const created = (await call(h.app, 'write_probe', args)).structuredContent;
  const replay = (await call(h.app, 'write_probe', args)).structuredContent;
  assert.equal(created.outcome, 'created');
  assert.equal(created.durable, false);
  assert.equal(replay.outcome, 'replayed');
  assert.deepEqual(created.record, replay.record);
  assert.equal(created.instanceId, replay.instanceId);
  const read = (await call(h.app, 'read_probe', { slot: args.slot })).structuredContent;
  assert.deepEqual(read.record, created.record);
  const conflict = await call(h.app, 'write_probe', { ...args, value: 'beta' });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.error, 'IDEMPOTENCY_CONFLICT');
  const restarted = (await call(createMcpExperiment(h.env, h.fetcher), 'read_probe', { slot: args.slot })).structuredContent;
  assert.equal(restarted.found, false);
  assert.notEqual(restarted.instanceId, created.instanceId);
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: now + 601_000 });
  // Fresh synthetic access token after TTL; storage expiry is independent of OAuth expiry.
  const fresh = await h.token();
  const afterTtl = await rpc(await h.app.fetch(h.request(toolCall('read_probe', { slot: args.slot }), fresh)));
  assert.equal((afterTtl.result as { structuredContent: { found: boolean } }).structuredContent.found, false);
});

test('concurrent calls keep owner, unknown client and anonymous identities isolated', async () => {
  const h = fixture();
  const args = { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID() };
  const tokens = [await h.token(), await h.token({ client_id: 'unknown' }), undefined, await h.token({ sub: '00000000-0000-4000-8000-000000000003' })];
  const responses = await Promise.all(tokens.map(bearer => h.app.fetch(h.request(toolCall('write_probe', args), bearer))));
  assert.deepEqual(responses.map(response => response.status), [200, 403, 401, 403]);
  const body = await rpc(responses[0]!);
  assert.equal((body.result as { structuredContent: { outcome: string } }).structuredContent.outcome, 'created');
});

test('strict synthetic schemas reject forged ownership, arbitrary data and receipt fields', async () => {
  const h = fixture();
  const bearer = await h.token();
  for (const extra of [ { userId: h.env.MCP_OWNER_USER_ID }, { receipt: 'forged' }, { value: 'private-arbitrary-payload' }, { slot: 'custom-slot' } ]) {
    const response = await rpc(await h.app.fetch(h.request(toolCall('write_probe', { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID(), ...extra }), bearer)));
    assert(response.error || (response.result as { isError?: boolean } | undefined)?.isError);
    assert(!JSON.stringify(response).includes('private-arbitrary-payload'));
    assert(!JSON.stringify(response).includes(h.env.MCP_OWNER_USER_ID));
  }
});

test('method, host/origin, media type, body size, batches and request-rate limits are enforced', async () => {
  const h = fixture();
  const bearer = await h.token();
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  for (const headers of [{ Origin: 'https://evil.example' }, { Origin: 'null' }, { Host: 'evil.example' }]) {
    assert.equal((await h.app.fetch(h.request(ping, bearer, headers))).status, 403);
  }
  assert.equal((await h.app.fetch(new Request('https://evil.example/mcp', { headers: { Authorization: `Bearer ${bearer}` } }))).status, 403);
  for (const method of ['GET', 'DELETE']) assert.equal((await h.app.fetch(new Request(h.env.MCP_OAUTH_AUDIENCE, { method, headers: { Authorization: `Bearer ${bearer}` } }))).status, 405);
  assert.equal((await h.app.fetch(h.request(ping, bearer, { 'content-type': 'text/plain' }))).status, 415);
  assert.equal((await h.app.fetch(h.request({ ...ping, padding: 'x'.repeat(17_000) }, bearer))).status, 413);
  assert.equal((await h.app.fetch(h.request([ping], bearer))).status, 400);
  assert.equal((await h.app.fetch(h.request({ ...ping, method: 'subscriptions/listen' }, bearer))).status, 400);
  const limited = fixture();
  for (let i = 0; i < 120; i++) assert.equal((await limited.app.fetch(limited.request(ping))).status, 401);
  const response = await limited.app.fetch(limited.request(ping));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
});


test('owner probes work without an OAuth scope claim; discovery still requests standard openid', async () => {
  const h = fixture();
  const bearer = await h.token({ scope: undefined });
  const args = { slot: 'synthetic-1', value: 'alpha', operationKey: randomUUID() };
  const write = await rpc(await h.app.fetch(h.request(toolCall('write_probe', args), bearer)));
  assert.equal((write.result as { structuredContent: { outcome: string } }).structuredContent.outcome, 'created');
  const read = await rpc(await h.app.fetch(h.request(toolCall('read_probe', { slot: args.slot }), bearer)));
  assert.equal((read.result as { structuredContent: { found: boolean } }).structuredContent.found, true);
  assert.deepEqual((await h.app.metadata().json()).scopes_supported, ['openid']);
});
