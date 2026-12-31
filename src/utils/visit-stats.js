// Aggregate raw visit records (newest first, from the Redis list visitor:ips:v1)
// into summary statistics. Raw IPs and visit IDs are used only for grouping and
// counting unique visitors; they never appear in the returned object.

const DAY_MS = 86400000;
const TOP_LIMIT = 10;
const GEO_FIELDS = ['country', 'province', 'city', 'isp'];

function cleanGeo(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const geo = {};
  for (const field of GEO_FIELDS) {
    if (typeof value[field] === 'string' && value[field]) geo[field] = value[field];
  }
  return Object.keys(geo).length ? geo : null;
}

// Display name for the location list: "广东省 深圳市", "北京市" (province and
// city are often identical for municipalities), or "United States California
// Miami". The country is omitted for domestic visitors to keep labels short.
function placeName(geo) {
  if (!geo) return null;
  const parts = [geo.country === '中国' ? null : geo.country, geo.province, geo.city];
  const unique = [];
  for (const part of parts) {
    if (part && !unique.includes(part)) unique.push(part);
  }
  return unique.length ? unique.join(' ') : null;
}

function average(values) {
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
}

function ranked(counts, limit = TOP_LIMIT) {
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

export function summarizeVisits(records, { days = 30, now = Date.now(), timeZone = 'Asia/Shanghai' } = {}) {
  const cutoff = now - days * DAY_MS;
  const dateFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const dateKey = (at) => dateFormat.format(new Date(at));

  // One entry per page visit: a visitId group, or one legacy visitor-ip record.
  const visits = new Map();
  const daily = new Map();
  const visitors = new Set();
  let legacyIndex = 0;

  const dailyEntry = (at) => {
    const key = dateKey(at);
    let entry = daily.get(key);
    if (!entry) {
      entry = { date: key, pageviews: 0, visitors: new Set() };
      daily.set(key, entry);
    }
    return entry;
  };

  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const at = Date.parse(record.at);
    if (!Number.isFinite(at) || at < cutoff || at > now + DAY_MS) continue;

    const key = typeof record.visitId === 'string' && record.visitId
      ? record.visitId
      : `legacy:${legacyIndex++}`;
    let visit = visits.get(key);
    if (!visit) {
      visit = {
        at, path: null, referrer: null, browser: 'Unknown', os: 'Unknown',
        device: 'unknown', language: null, durationSeconds: 0, scrollPercent: null, ip: null, geo: null,
      };
      visits.set(key, visit);
    }
    // Records arrive newest first; keep the earliest timestamp as the visit time.
    visit.at = Math.min(visit.at, at);
    if (typeof record.path === 'string' && visit.path === null) visit.path = record.path;
    if (typeof record.referrer === 'string') visit.referrer = record.referrer;
    for (const field of ['browser', 'os', 'device']) {
      if (typeof record[field] === 'string' && record[field]) visit[field] = record[field];
    }
    if (typeof record.language === 'string' && record.language) visit.language = record.language;
    if (typeof record.ip === 'string' && record.ip) visit.ip = record.ip;
    if (record.geo) visit.geo = cleanGeo(record.geo) ?? visit.geo;
    if (Number.isFinite(record.durationSeconds)) {
      visit.durationSeconds = Math.max(visit.durationSeconds, record.durationSeconds);
    }
    if (Number.isFinite(record.scrollPercent)) {
      visit.scrollPercent = Math.max(visit.scrollPercent ?? 0, record.scrollPercent);
    }
  }

  const pages = new Map();
  const referrers = new Map();
  const devices = new Map();
  const browsers = new Map();
  const systems = new Map();
  const languages = new Map();
  const locations = new Map();
  const isps = new Map();
  let completed = 0;
  let articleVisits = 0;

  for (const visit of visits.values()) {
    const day = dailyEntry(visit.at);
    day.pageviews += 1;
    if (visit.ip) {
      visitors.add(visit.ip);
      day.visitors.add(visit.ip);
    }

    const path = visit.path ?? '(unknown)';
    let page = pages.get(path);
    if (!page) {
      page = { path, pageviews: 0, visitors: new Set(), durations: [], scrolls: [] };
      pages.set(path, page);
    }
    page.pageviews += 1;
    if (visit.ip) page.visitors.add(visit.ip);
    page.durations.push(visit.durationSeconds);
    if (visit.scrollPercent !== null) {
      page.scrolls.push(visit.scrollPercent);
      articleVisits += 1;
      if (visit.scrollPercent >= 90) completed += 1;
    }

    const source = visit.referrer ?? '(direct)';
    referrers.set(source, (referrers.get(source) ?? 0) + 1);
    devices.set(visit.device, (devices.get(visit.device) ?? 0) + 1);
    browsers.set(visit.browser, (browsers.get(visit.browser) ?? 0) + 1);
    systems.set(visit.os, (systems.get(visit.os) ?? 0) + 1);
    const language = visit.language ?? '(unknown)';
    languages.set(language, (languages.get(language) ?? 0) + 1);
    const location = placeName(visit.geo) ?? '(unknown)';
    locations.set(location, (locations.get(location) ?? 0) + 1);
    const isp = visit.geo?.isp ?? '(unknown)';
    isps.set(isp, (isps.get(isp) ?? 0) + 1);
  }

  // Fill every day in the window so quiet days render as zero instead of vanishing.
  const firstKey = dateKey(cutoff);
  const dailySeries = [];
  const seen = new Set();
  for (let offset = 0; offset <= days; offset += 1) {
    const key = dateKey(now - offset * DAY_MS);
    if (key < firstKey || seen.has(key)) continue;
    seen.add(key);
    const entry = daily.get(key);
    dailySeries.push({ date: key, pageviews: entry?.pageviews ?? 0, visitors: entry?.visitors.size ?? 0 });
  }
  dailySeries.sort((a, b) => a.date.localeCompare(b.date));

  const topPages = [...pages.values()]
    .sort((a, b) => b.pageviews - a.pageviews || a.path.localeCompare(b.path))
    .slice(0, TOP_LIMIT)
    .map((page) => ({
      path: page.path,
      pageviews: page.pageviews,
      visitors: page.visitors.size,
      avgDurationSeconds: average(page.durations),
      avgScrollPercent: average(page.scrolls),
    }));

  const allVisits = [...visits.values()];
  return {
    totals: {
      pageviews: allVisits.length,
      visitors: visitors.size,
      avgDurationSeconds: average(allVisits.map((visit) => visit.durationSeconds)),
      readCompletionRate: articleVisits ? Math.round((completed / articleVisits) * 100) / 100 : null,
    },
    daily: dailySeries,
    topPages,
    referrers: ranked(referrers),
    devices: ranked(devices),
    browsers: ranked(browsers),
    systems: ranked(systems),
    languages: ranked(languages),
    locations: ranked(locations),
    isps: ranked(isps),
  };
}
