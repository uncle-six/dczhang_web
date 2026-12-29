import { timingSafeEqual } from 'node:crypto';
import { redisCommand, redisConfig } from '../src/utils/visit-storage.js';
import { summarizeVisits } from '../src/utils/visit-stats.js';

// Private, read-only aggregation of visitor:ips:v1. Requires STATS_TOKEN as a
// Bearer token; responses carry summary statistics only, never raw IPs or visit IDs.
const LIST_KEY = 'visitor:ips:v1';
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;

function json(body, status, headers = {}) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

function tokenStatus(request) {
  const expected = process.env.STATS_TOKEN?.trim();
  if (!expected) return 'missing-config';
  const provided = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!provided) return 'unauthorized';
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'unauthorized';
}

export async function GET(request) {
  if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });

  const auth = tokenStatus(request);
  if (auth === 'missing-config') return json({ error: 'stats-not-configured' }, 503);
  if (auth !== 'ok') return json({ error: 'unauthorized' }, 401);

  const requested = Number(new URL(request.url).searchParams.get('days') ?? 30);
  const days = Number.isFinite(requested) ? Math.max(1, Math.min(90, Math.floor(requested))) : 30;

  const config = redisConfig();
  if (config.reason) return json({ error: 'storage-not-configured' }, 503);

  const cutoff = Date.now() - days * 86400000;
  const records = [];
  let scanned = 0;
  let truncated = false;
  try {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const batch = await redisCommand(config.endpoint, config.token, [
        'LRANGE', LIST_KEY, page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1,
      ]);
      if (!Array.isArray(batch)) throw new Error('unexpected-response');
      scanned += batch.length;
      // The list is newest first (LPUSH); stop once records predate the window.
      let reachedOlder = false;
      for (const item of batch) {
        let record;
        try { record = JSON.parse(item); } catch { continue; }
        const at = Date.parse(record?.at);
        if (!Number.isFinite(at)) continue;
        if (at < cutoff) { reachedOlder = true; break; }
        records.push(record);
      }
      if (reachedOlder || batch.length < PAGE_SIZE) break;
      if (page === MAX_PAGES - 1) truncated = true;
    }
  } catch {
    // Provider errors can contain secrets; report a fixed reason only.
    return json({ error: 'storage-unavailable' }, 503);
  }

  return json({ ...summarizeVisits(records, { days }), days, scanned, truncated }, 200);
}
