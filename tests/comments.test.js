import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { GET, POST } from '../api/comments.js';

const configNames = [
  'VISITOR_IP_REDIS_REST_URL', 'VISITOR_IP_REDIS_REST_TOKEN',
  'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
  'KV_REST_API_URL', 'KV_REST_API_TOKEN',
  'UPSTASH_REDIS_REST_KV_REST_API_URL', 'UPSTASH_REDIS_REST_KV_REST_API_TOKEN',
];
const ORIGIN = 'https://www.dczhang.me';
const IP = '203.0.113.10';

let previousEnv;
let calls;
let comments;
let counter;
let pushResult;

beforeEach((context) => {
  previousEnv = Object.fromEntries(configNames.map((name) => [name, process.env[name]]));
  for (const name of configNames) delete process.env[name];
  process.env.UPSTASH_REDIS_REST_URL = 'https://visitor-ips.example.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-only-token';
  calls = [];
  comments = [];
  counter = 0;
  pushResult = 1;
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const command = JSON.parse(options.body);
    calls.push(command);
    switch (command[0]) {
      case 'LRANGE': return Response.json({ result: comments.slice(command[2], command[3] + 1) });
      case 'LLEN': return Response.json({ result: comments.length });
      case 'LPUSH':
        if (pushResult === 'error') return Response.json({ error: 'test-only-token' }, { status: 429 });
        comments.unshift(command[2]);
        return Response.json({ result: pushResult === 0 ? 0 : comments.length });
      case 'INCR': counter += 1; return Response.json({ result: counter });
      case 'EXPIRE': return Response.json({ result: 1 });
      default: throw new Error(`unexpected command: ${command[0]}`);
    }
  });
});

afterEach(() => {
  for (const name of configNames) {
    if (previousEnv[name] === undefined) delete process.env[name];
    else process.env[name] = previousEnv[name];
  }
});

function getRequest({ slug = '知与行之间', rawQuery } = {}) {
  const url = rawQuery !== undefined
    ? `${ORIGIN}/api/comments?${rawQuery}`
    : `${ORIGIN}/api/comments?slug=${encodeURIComponent(slug)}`;
  return new Request(url);
}

function postRequest(body, headers = {}) {
  return new Request(`${ORIGIN}/api/comments`, {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-vercel-forwarded-for': IP,
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('GET rejects missing or malformed slugs without touching storage', async () => {
  for (const rawQuery of ['', 'slug=', `slug=${'a'.repeat(201)}`, 'slug=a%2Fb', 'slug=a%20b', 'slug=a%5Cb']) {
    const response = await GET(getRequest({ rawQuery }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid-slug');
  }
  assert.equal(calls.length, 0);
});

test('GET returns comments oldest first and hides extra stored fields', async () => {
  comments = [
    JSON.stringify({ id: 'c2', at: '2027-01-02T00:00:00.000Z', name: '乙', content: '后到', ip: IP }),
    '{broken',
    JSON.stringify({ id: 'c1', at: '2027-01-01T00:00:00.000Z', name: '甲', content: '先到' }),
  ];
  const response = await GET(getRequest());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.slug, '知与行之间');
  assert.equal(body.total, 3);
  assert.deepEqual(body.comments, [
    { id: 'c1', at: '2027-01-01T00:00:00.000Z', name: '甲', content: '先到' },
    { id: 'c2', at: '2027-01-02T00:00:00.000Z', name: '乙', content: '后到' },
  ]);
  assert.ok(!JSON.stringify(body).includes(IP));
  assert.deepEqual(calls[0], ['LRANGE', 'comments:v1:知与行之间', 0, 99]);
  assert.deepEqual(calls[1], ['LLEN', 'comments:v1:知与行之间']);
});

test('GET reports unconfigured or unavailable storage without leaking details', async (context) => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  let response = await GET(getRequest());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'comments-not-configured');
  assert.equal(calls.length, 0);

  process.env.UPSTASH_REDIS_REST_URL = 'https://visitor-ips.example.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-only-token';
  context.mock.method(globalThis, 'fetch', async () => { throw new Error('test-only-token'); });
  response = await GET(getRequest());
  assert.equal(response.status, 503);
  const text = await response.text();
  assert.equal(JSON.parse(text).error, 'storage-unavailable');
  assert.ok(!text.includes('test-only-token'));
});

test('POST rejects cross-origin and missing-origin requests', async () => {
  for (const headers of [
    { origin: 'https://example.com' },
    { origin: 'null' },
    { origin: '' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    const response = await POST(postRequest({ slug: 'a', content: 'hi' }, headers));
    assert.equal(response.status, 403);
  }
  const noOrigin = new Request(`${ORIGIN}/api/comments`, {
    method: 'POST',
    headers: { 'x-vercel-forwarded-for': IP },
    body: JSON.stringify({ slug: 'a', content: 'hi' }),
  });
  assert.equal((await POST(noOrigin)).status, 403);
  assert.equal(calls.length, 0);
});

test('POST validates slug and content lengths before writing anything', async () => {
  const cases = [
    { slug: '', content: 'hi' },
    { slug: 'a/b', content: 'hi' },
    { slug: 'a', content: '' },
    { slug: 'a', content: '   \n  ' },
    { slug: 'a', content: 'x'.repeat(2001) },
    { slug: 'a', content: 123 },
    { slug: 'a', content: 'hi', name: 'n'.repeat(41) },
    { slug: 'a', content: 'hi', name: ['array'] },
  ];
  for (const body of cases) {
    const response = await POST(postRequest(body));
    assert.equal(response.status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal(comments.length, 0);
});

test('POST rejects malformed JSON and oversized bodies', async () => {
  assert.equal((await POST(postRequest('{broken'))).status, 400);
  assert.equal((await POST(postRequest('x'.repeat(16385)))).status, 413);
  assert.equal(calls.length, 0);
});

test('POST stores a trimmed comment with a server-generated id and timestamp', async () => {
  const response = await POST(postRequest({
    slug: '知与行之间',
    name: '  小明  ',
    content: '你好\r\n世界\t \r\n',
    website: '',
    ip: '198.51.100.99',
    at: 'yesterday',
  }));
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.match(body.comment.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(Math.abs(Date.now() - Date.parse(body.comment.at)) < 5000);
  assert.equal(body.comment.name, '小明');
  assert.equal(body.comment.content, '你好\n世界');
  assert.deepEqual(Object.keys(body.comment).sort(), ['at', 'content', 'id', 'name']);

  const pushed = JSON.parse(comments[0]);
  assert.deepEqual(pushed, body.comment);
  assert.ok(!JSON.stringify(pushed).includes(IP));
  assert.deepEqual(calls.find((command) => command[0] === 'LPUSH'), ['LPUSH', 'comments:v1:知与行之间', comments[0]]);

  const rateKey = 'comments:rate:v1:' + createHash('sha256').update(IP).digest('hex');
  assert.deepEqual(calls.find((command) => command[0] === 'INCR'), ['INCR', rateKey]);
  assert.deepEqual(calls.find((command) => command[0] === 'EXPIRE'), ['EXPIRE', rateKey, 600]);
});

test('POST defaults a missing name to 匿名 and makes the rate key expire once', async () => {
  const response = await POST(postRequest({ slug: 'post-1', content: '第一条' }));
  assert.equal(response.status, 201);
  assert.equal((await response.json()).comment.name, '匿名');
  assert.equal(calls.filter((command) => command[0] === 'EXPIRE').length, 1);

  const second = await POST(postRequest({ slug: 'post-1', content: '第二条' }));
  assert.equal(second.status, 201);
  assert.equal(calls.filter((command) => command[0] === 'EXPIRE').length, 1);
});

test('POST silently drops honeypot submissions without storing or rate limiting', async () => {
  const response = await POST(postRequest({ slug: 'post-1', content: 'spam', website: 'https://spam.example' }));
  assert.equal(response.status, 202);
  assert.equal(calls.length, 0);
  assert.equal(comments.length, 0);
});

test('POST enforces the per-IP rate limit', async () => {
  counter = 5; // Next INCR returns 6.
  const response = await POST(postRequest({ slug: 'post-1', content: '再发一条' }));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '600');
  assert.equal((await response.json()).error, 'rate-limited');
  assert.equal(calls.some((command) => command[0] === 'LPUSH'), false);
  assert.equal(comments.length, 0);
});

test('POST reports storage failures without exposing provider errors', async () => {
  pushResult = 0;
  let response = await POST(postRequest({ slug: 'post-1', content: '写不进去' }));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, 'storage-unavailable');

  pushResult = 'error';
  response = await POST(postRequest({ slug: 'post-1', content: '写不进去' }));
  assert.equal(response.status, 503);
  const text = await response.text();
  assert.ok(!text.includes('test-only-token'));
});

test('POST accepts a comment when no trusted IP is available, skipping only the rate limit', async () => {
  const request = postRequest({ slug: 'post-1', content: '本地测试' });
  request.headers.delete('x-vercel-forwarded-for');
  const response = await POST(request);
  assert.equal(response.status, 201);
  assert.equal(calls.some((command) => command[0] === 'INCR'), false);
  assert.equal(comments.length, 1);
});
