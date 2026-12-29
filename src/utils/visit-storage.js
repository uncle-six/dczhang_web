// Shared Upstash REST access for visit recording (api/visit.js) and the
// private stats endpoint (api/stats.js). Credentials stay server-side.

// Keep complete URL/token pairs together when reusing existing integrations.
const credentialPairs = [
  ['VISITOR_IP_REDIS_REST_URL', 'VISITOR_IP_REDIS_REST_TOKEN'],
  ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
  ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
  ['UPSTASH_REDIS_REST_KV_REST_API_URL', 'UPSTASH_REDIS_REST_KV_REST_API_TOKEN'],
];

export function redisConfig() {
  const pair = credentialPairs.find(([url, token]) => process.env[url]?.trim() && process.env[token]?.trim());
  if (!pair) return { reason: 'missing-config' };

  const url = process.env[pair[0]].trim();
  const token = process.env[pair[1]].trim();
  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    return { reason: 'invalid-config' };
  }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) return { reason: 'invalid-config' };
  return { endpoint, token };
}

export async function redisCommand(endpoint, token, command) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(4000),
    redirect: 'error',
    cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok || result.error) throw new Error('redis-command-failed');
  return result.result;
}
