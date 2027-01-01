import { lookupGeo } from '../src/utils/visit-geo.js';
import { readVisitPayload, visitMetadata } from '../src/utils/visit-metadata.js';
import { redisCommand, redisConfig } from '../src/utils/visit-storage.js';
import { visitorIp } from '../src/utils/visitor-ip.js';

function emptyResponse(status, headers = {}) {
  return new Response(null, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
}

async function saveVisit(record) {
  const config = redisConfig();
  if (config.reason) return config.reason;
  try {
    // An append-only list: no expiration, truncation, or overwrite of old visits.
    const result = await redisCommand(config.endpoint, config.token, ['LPUSH', 'visitor:ips:v1', JSON.stringify(record)]);
    if (!Number.isSafeInteger(result) || result < 1) return 'write-failed';
    return 'redis';
  } catch {
    // Provider errors can contain secrets or personal data. Log a fixed reason only.
    return 'write-failed';
  }
}

export async function POST(request) {
  if (request.method !== 'POST') return emptyResponse(405, { allow: 'POST' });

  // This endpoint relies on Vercel's sanitized request headers. Do not trust
  // forwarded IP headers when calling the handler on an arbitrary local server.
  if (process.env.VERCEL !== '1') return emptyResponse(503);

  const origin = request.headers.get('origin');
  if (origin !== new URL(request.url).origin
    || request.headers.get('sec-fetch-site') === 'cross-site') {
    return emptyResponse(403);
  }

  const ip = visitorIp(request.headers);
  if (!ip) {
    console.warn('visitor-ip-unavailable');
    return emptyResponse(503);
  }

  let metadata = {};
  try {
    const payload = await readVisitPayload(request);
    if (payload !== null) metadata = visitMetadata(payload, request);
  } catch (error) {
    return emptyResponse(error.status === 413 ? 413 : 400);
  }
  // Locate each visit once, on its page-view record; engagement updates reuse
  // the same visitId and inherit the location when aggregated.
  const geo = metadata.event === 'visitor-engagement' ? null : await lookupGeo(ip);
  const record = {
    event: 'visitor-ip', at: new Date().toISOString(), ip,
    ...(geo ? { geo } : {}),
    ...metadata,
  };
  const storage = await saveVisit(record);
  // Retain a private diagnostic copy, including when the database is unavailable.
  console.info(JSON.stringify(record));
  if (storage !== 'redis') {
    console.warn(JSON.stringify({ event: 'visitor-ip-storage-unavailable', reason: storage }));
    // Do not report successful long-term storage when only a runtime log exists.
    return emptyResponse(503, { 'x-visitor-ip-storage': 'runtime-log' });
  }
  return emptyResponse(204, { 'x-visitor-ip-storage': 'redis' });
}
