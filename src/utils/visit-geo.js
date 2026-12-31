// Offline IP geolocation with the ip2region xdb files in data/. Databases are
// loaded once per runtime and queried locally, so visitor IPs never leave the
// server and there is no API key or rate limit. ip2region maps an IP to
// country / province / city / ISP only; it has no district or street data.

import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPv4, IPv6, newWithBuffer } from 'ip2region.js';

const DB_FILES = { 4: 'ip2region_v4.xdb', 6: 'ip2region_v6.xdb' };
const searchers = new Map();
const unavailable = new Set();

function databasePath(family) {
  const file = DB_FILES[family];
  const candidates = [
    path.resolve(process.cwd(), 'data', file),
    fileURLToPath(new URL(`../../data/${file}`, import.meta.url)),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function loadSearcher(family) {
  if (unavailable.has(family)) return null;
  const dbPath = databasePath(family);
  if (!dbPath) {
    unavailable.add(family);
    return null;
  }
  try {
    const searcher = newWithBuffer(family === 4 ? IPv4 : IPv6, readFileSync(dbPath));
    searchers.set(family, searcher);
    return searcher;
  } catch {
    unavailable.add(family);
    return null;
  }
}

// ip2region returns "country|region|city|isp|countryCode"; unknown parts are
// "0" and unassigned ranges are "Reserved". Drop both instead of storing them.
function clean(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text !== '0' && text !== 'Reserved' ? text : null;
}

export function parseRegion(region) {
  if (typeof region !== 'string' || !region) return null;
  const [country, province, city, isp] = region.split('|').map(clean);
  const geo = {};
  for (const [field, value] of [['country', country], ['province', province], ['city', city], ['isp', isp]]) {
    if (value) geo[field] = value;
  }
  return Object.keys(geo).length ? geo : null;
}

// Never throws: a missing database or a lookup failure only means the visit is
// recorded with an empty geo object.
export async function lookupGeo(ip) {
  const family = typeof ip === 'string' ? isIP(ip) : 0;
  if (family !== 4 && family !== 6) return null;
  const searcher = searchers.get(family) ?? loadSearcher(family);
  if (!searcher) return null;
  try {
    return parseRegion(await searcher.search(ip));
  } catch {
    return null;
  }
}
