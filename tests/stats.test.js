import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GET } from '../api/stats.js';

const TOKEN = 'test-only-stats-token-0123456789';
const configNames = [
  'STATS_TOKEN', 'VISITOR_IP_REDIS_REST_URL', 'VISITOR_IP_REDIS_REST_TOKEN',
  'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
  'KV_REST_API_URL', 'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_KV_REST_API_URL', 'UPSTASH_REDIS_REST_KV_REST_API_TOKEN',
];
let previousEnv;
let reads;

function record(overrides = {}) {
  return {
    event: 'visitor-pageview', at: new Date().toISOString(), ip: '203.0.113.10',
    visitId: 'a3669714-221b-453c-9688-4ab17d2233c7', path: '/posts/article/',
    referrer: null, browser: 'Safari', os: 'iOS', device: 'mobile',
    language: 'zh-CN', durationSeconds: 0, scrollPercent: 10,
    ...overrides,
  };
}

function batch(records) {
  return records.map((item) => JSON.stringify(item));
}

beforeEach((context) => {
  previousEnv = Object.fromEntries(configNames.map((name) => [name, process.env[name]]));
  for (const name of configNames) delete process.env[name];
  process.env.STATS_TOKEN = TOKEN;
  process.env.UPSTASH_REDIS_REST_URL = 'https://visitor-ips.example.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-only-redis-token';
  reads = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    reads.push({ url: String(url), command: JSON.parse(options.body), options });
    return Response.json({ result: batch([record()]) });
  });
});

afterEach(() => {
  for (const name of configNames) {
    if (previousEnv[name] === undefined) delete process.env[name];
    else process.env[name] = previousEnv[name];
  }
});

function request({ token = TOKEN, query = '', headers = {} } = {}) {
  return new Request(`https://www.dczhang.me/api/stats${query}`, {
    headers: { authorization: `Bearer ${token}`, ...headers },
  });
}

test('rejects non-GET methods', async () => {
  const response = await GET(new Request('https://www.dczhang.me/api/stats', { method: 'POST' }));
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET');
  assert.equal(reads.length, 0);
});

test('requires a configured STATS_TOKEN before touching storage', async () => {
  delete process.env.STATS_TOKEN;
  const response = await GET(request());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'stats-not-configured');
  assert.equal(reads.length, 0);
});

test('rejects missing, malformed, or wrong tokens without leaking data', async () => {
  for (const headers of [
    {},
    { authorization: 'Basic dXNlcjpwYXNz' },
    { authorization: 'Bearer' },
    { authorization: `Bearer ${TOKEN}x` },
    { authorization: 'Bearer wrong-token' },
    { authorization: `bearer ${TOKEN} extra` },
  ]) {
    const response = await GET(new Request('https://www.dczhang.me/api/stats', { headers }));
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'unauthorized');
  }
  assert.equal(reads.length, 0);
});

test('returns aggregated statistics without raw IPs or visit IDs', async () => {
  const response = await GET(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.totals.pageviews, 1);
  assert.equal(body.totals.visitors, 1);
  assert.equal(body.days, 30);
  assert.equal(body.scanned, 1);
  assert.equal(body.truncated, false);
  assert.equal(body.topPages[0].path, '/posts/article/');
  const serialized = JSON.stringify(body);
  assert.ok(!serialized.includes('203.0.113.10'));
  assert.ok(!serialized.includes('a3669714'));
  assert.deepEqual(reads[0].command.slice(0, 2), ['LRANGE', 'visitor:ips:v1']);
  assert.equal(reads[0].options.headers.authorization, 'Bearer test-only-redis-token');
});

test('clamps the requested window to 1–90 days and defaults on garbage', async () => {
  for (const [query, expected] of [['?days=7', 7], ['?days=0', 1], ['?days=500', 90], ['?days=abc', 30]]) {
    assert.equal((await (await GET(request({ query }))).json()).days, expected);
  }
});

test('pages through the newest records and stops at the window edge', async (context) => {
  const fresh = Array.from({ length: 1000 }, (_, index) => record({
    visitId: `a3669714-221b-453c-9688-${String(index).padStart(12, '0')}`,
  }));
  const old = record({ at: '2020-01-01T00:00:00.000Z' });
  const pages = [batch(fresh), batch([old])];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    reads.push({ command: JSON.parse(options.body) });
    return Response.json({ result: pages.shift() ?? [] });
  });
  const body = await (await GET(request())).json();
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[1].command, ['LRANGE', 'visitor:ips:v1', 1000, 1999]);
  assert.equal(body.totals.pageviews, 1000);
  assert.equal(body.scanned, 1001);
  assert.equal(body.truncated, false);
});

test('flags truncation after the scan cap instead of reading unbounded data', async (context) => {
  const fullPage = batch(Array.from({ length: 1000 }, (_, index) => record({
    visitId: `a3669714-221b-453c-9688-${String(index).padStart(12, '0')}`,
  })));
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    reads.push({ command: JSON.parse(options.body) });
    return Response.json({ result: fullPage });
  });
  const body = await (await GET(request())).json();
  assert.equal(reads.length, 20);
  assert.equal(body.scanned, 20000);
  assert.equal(body.truncated, true);
});

test('skips malformed entries without failing the whole report', async (context) => {
  context.mock.method(globalThis, 'fetch', async () => Response.json({
    result: ['{broken', JSON.stringify({ at: 'not-a-date' }), JSON.stringify(record())],
  }));
  const body = await (await GET(request())).json();
  assert.equal(body.totals.pageviews, 1);
  assert.equal(body.scanned, 3);
});

test('reports storage problems without exposing provider errors or secrets', async (context) => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  assert.equal((await (await GET(request())).json()).error, 'storage-not-configured');

  process.env.UPSTASH_REDIS_REST_URL = 'https://visitor-ips.example.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-only-redis-token';
  for (const fail of [
    async () => Response.json({ error: 'test-only-redis-token' }, { status: 429 }),
    async () => Response.json({ result: 'not-a-list' }),
    async () => { throw new Error('test-only-redis-token'); },
  ]) {
    context.mock.method(globalThis, 'fetch', fail);
    const response = await GET(request());
    assert.equal(response.status, 503);
    const text = await response.text();
    assert.equal(JSON.parse(text).error, 'storage-unavailable');
    assert.ok(!text.includes('test-only-redis-token'));
  }
});
