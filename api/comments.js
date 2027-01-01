import { createHash, randomUUID } from 'node:crypto';
import { redisCommand, redisConfig } from '../src/utils/visit-storage.js';
import { visitorIp } from '../src/utils/visitor-ip.js';

// Public comment API backed by the same Upstash Redis as visitor stats.
// GET  /api/comments?slug=<post-slug>  -> { slug, total, comments } oldest first
// POST /api/comments { slug, name?, content, website } -> { comment }
//
// Comments are plain text. No IP address is stored with a comment; the visitor
// IP is only hashed into a short-lived rate-limit counter.

const KEY_PREFIX = 'comments:v1:';
const RATE_PREFIX = 'comments:rate:v1:';
const MAX_BODY_BYTES = 16384;
const MAX_SLUG_LENGTH = 200;
const MAX_NAME_LENGTH = 40;
const MAX_CONTENT_LENGTH = 2000;
const LIST_LIMIT = 100;
const RATE_LIMIT = 5;
const RATE_WINDOW_SECONDS = 600;
const ANONYMOUS_NAME = '匿名';

function json(body, status, headers = {}) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

function validSlug(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SLUG_LENGTH
    && !/[\s\x00-\x1f\x7f\\/]/.test(value);
}

async function readJson(request) {
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    throw Object.assign(new Error('body-too-large'), { status: 413 });
  }
  if (!request.body) throw Object.assign(new Error('invalid-json'), { status: 400 });
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw Object.assign(new Error('body-too-large'), { status: 413 });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw Object.assign(new Error('invalid-json'), { status: 400 });
  }
}

// Control characters other than tab / newline would corrupt stored text.
function hasControlChars(text) {
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text);
}

function cleanName(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').trim();
  if (name.length > MAX_NAME_LENGTH || hasControlChars(name)) return null;
  return name;
}

function cleanContent(value) {
  if (typeof value !== 'string') return null;
  const content = value.replace(/\r\n?/g, '\n').replace(/[\t ]+$/gm, '').trim();
  if (!content || content.length > MAX_CONTENT_LENGTH || hasControlChars(content)) return null;
  return content;
}

// Only expose the fields a comment is made of; anything else stored in the
// list (now or later) stays private.
function storedComment(record) {
  if (!record || typeof record !== 'object') return null;
  if (typeof record.id !== 'string' || !record.id) return null;
  if (typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) return null;
  if (typeof record.name !== 'string' || typeof record.content !== 'string') return null;
  return {
    id: record.id,
    at: record.at,
    name: record.name.slice(0, MAX_NAME_LENGTH),
    content: record.content.slice(0, MAX_CONTENT_LENGTH),
  };
}

function rateLimitKey(ip) {
  // Only a short-lived, hashed counter is kept; the raw IP is never stored.
  return RATE_PREFIX + createHash('sha256').update(ip).digest('hex');
}

export async function GET(request) {
  if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });

  const slug = new URL(request.url).searchParams.get('slug');
  if (!validSlug(slug)) return json({ error: 'invalid-slug' }, 400);

  const config = redisConfig();
  if (config.reason) return json({ error: 'comments-not-configured' }, 503);

  const key = KEY_PREFIX + slug;
  let items;
  let total;
  try {
    items = await redisCommand(config.endpoint, config.token, ['LRANGE', key, 0, LIST_LIMIT - 1]);
    if (!Array.isArray(items)) return json({ error: 'storage-unavailable' }, 503);
    const count = await redisCommand(config.endpoint, config.token, ['LLEN', key]);
    total = Number.isSafeInteger(count) ? count : items.length;
  } catch {
    return json({ error: 'storage-unavailable' }, 503);
  }

  const comments = [];
  for (const item of items) {
    let record;
    try { record = JSON.parse(item); } catch { continue; }
    const comment = storedComment(record);
    if (comment) comments.push(comment);
  }
  comments.reverse(); // Stored newest first (LPUSH); show oldest first.

  return json({ slug, total, comments }, 200);
}

export async function POST(request) {
  if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST' });

  const origin = request.headers.get('origin');
  if (origin !== new URL(request.url).origin
    || request.headers.get('sec-fetch-site') === 'cross-site') {
    return json({ error: 'forbidden' }, 403);
  }

  let payload;
  try {
    payload = await readJson(request);
  } catch (error) {
    return json({ error: error.status === 413 ? 'too-large' : 'invalid-json' }, error.status ?? 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return json({ error: 'invalid-json' }, 400);
  }

  const slug = payload.slug;
  if (!validSlug(slug)) return json({ error: 'invalid-slug' }, 400);

  // Honeypot field hidden from people; bots that fill it get a success-looking
  // response without anything being stored.
  if (typeof payload.website === 'string' && payload.website.trim() !== '') {
    return json({ accepted: true }, 202);
  }

  const name = cleanName(payload.name);
  const content = cleanContent(payload.content);
  if (name === null || content === null) return json({ error: 'invalid-content' }, 400);

  const config = redisConfig();
  if (config.reason) return json({ error: 'comments-not-configured' }, 503);

  const ip = visitorIp(request.headers);
  if (ip) {
    try {
      const counter = await redisCommand(config.endpoint, config.token, ['INCR', rateLimitKey(ip)]);
      if (counter === 1) {
        await redisCommand(config.endpoint, config.token, ['EXPIRE', rateLimitKey(ip), RATE_WINDOW_SECONDS]);
      }
      if (!Number.isSafeInteger(counter) || counter > RATE_LIMIT) {
        return json({ error: 'rate-limited' }, 429, { 'retry-after': String(RATE_WINDOW_SECONDS) });
      }
    } catch {
      return json({ error: 'storage-unavailable' }, 503);
    }
  }

  const record = {
    id: randomUUID(),
    at: new Date().toISOString(),
    name: name || ANONYMOUS_NAME,
    content,
  };
  try {
    const result = await redisCommand(config.endpoint, config.token, ['LPUSH', KEY_PREFIX + slug, JSON.stringify(record)]);
    if (!Number.isSafeInteger(result) || result < 1) return json({ error: 'storage-unavailable' }, 503);
  } catch {
    // Provider errors may contain secrets or visitor data; log nothing sensitive.
    return json({ error: 'storage-unavailable' }, 503);
  }

  return json({ comment: record }, 201);
}
