import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeVisits } from '../src/utils/visit-stats.js';

const NOW = Date.parse('2026-12-29T08:00:00.000Z'); // 16:00 in Asia/Shanghai

function record(overrides = {}) {
  return {
    event: 'visitor-pageview', at: '2026-12-29T06:00:00.000Z', ip: '203.0.113.10',
    visitId: 'a3669714-221b-453c-9688-4ab17d2233c7', path: '/posts/article/',
    referrer: null, browser: 'Safari', os: 'iOS', device: 'mobile',
    language: 'zh-CN', durationSeconds: 0, scrollPercent: 10,
    ...overrides,
  };
}

test('groups updates by visitId and keeps the maximum cumulative measurements', () => {
  const summary = summarizeVisits([
    record({ event: 'visitor-engagement', at: '2026-12-29T06:02:00.000Z', durationSeconds: 120, scrollPercent: 95 }),
    record({ event: 'visitor-engagement', at: '2026-12-29T06:00:30.000Z', durationSeconds: 30, scrollPercent: 45 }),
    record(),
  ], { now: NOW });
  assert.equal(summary.totals.pageviews, 1);
  assert.equal(summary.totals.visitors, 1);
  assert.equal(summary.totals.avgDurationSeconds, 120);
  assert.equal(summary.totals.readCompletionRate, 1);
  assert.equal(summary.topPages[0].avgScrollPercent, 95);
});

test('counts unique visitors by IP without ever returning IPs or visit IDs', () => {
  const summary = summarizeVisits([
    record({ visitId: 'a3669714-221b-453c-9688-4ab17d2233c7' }),
    record({ visitId: 'b3669714-221b-453c-9688-4ab17d2233c7', path: '/about/' }),
    record({ visitId: 'c3669714-221b-453c-9688-4ab17d2233c7', ip: '2001:db8::42' }),
  ], { now: NOW });
  assert.equal(summary.totals.pageviews, 3);
  assert.equal(summary.totals.visitors, 2);
  const serialized = JSON.stringify(summary);
  assert.ok(!serialized.includes('203.0.113.10'));
  assert.ok(!serialized.includes('2001:db8::42'));
  assert.ok(!serialized.includes('3669714'));
});

test('counts legacy visitor-ip records as separate visits with unknown pages', () => {
  const summary = summarizeVisits([
    { event: 'visitor-ip', at: '2026-12-29T06:00:00.000Z', ip: '203.0.113.10' },
    { event: 'visitor-ip', at: '2026-12-29T05:00:00.000Z', ip: '203.0.113.10' },
    record(),
  ], { now: NOW });
  assert.equal(summary.totals.pageviews, 3);
  assert.equal(summary.totals.visitors, 1);
  assert.equal(summary.topPages.find((page) => page.path === '(unknown)').pageviews, 2);
});

test('buckets days in Asia/Shanghai and fills quiet days with zero', () => {
  const summary = summarizeVisits([
    // 2026-12-28T16:30Z is already 2026-12-29 in Shanghai.
    record({ at: '2026-12-28T16:30:00.000Z' }),
    record({ at: '2026-12-27T10:00:00.000Z', visitId: 'b3669714-221b-453c-9688-4ab17d2233c7' }),
  ], { now: NOW, days: 7 });
  const byDate = Object.fromEntries(summary.daily.map((day) => [day.date, day]));
  assert.equal(summary.daily.length, 8); // window spans 8 calendar dates
  assert.equal(byDate['2026-12-29'].pageviews, 1);
  assert.equal(byDate['2026-12-27'].pageviews, 1);
  assert.equal(byDate['2026-12-28'].pageviews, 0);
  assert.ok(summary.daily.every((day, index) => index === 0 || summary.daily[index - 1].date < day.date));
});

test('excludes records outside the window and invalid entries', () => {
  const summary = summarizeVisits([
    record(),
    record({ at: '2026-11-01T00:00:00.000Z', visitId: 'b3669714-221b-453c-9688-4ab17d2233c7' }),
    { at: 'not-a-date' }, null, 'broken',
  ], { now: NOW, days: 30 });
  assert.equal(summary.totals.pageviews, 1);
});

test('ranks pages, referrers, and client families; direct visits are labeled', () => {
  const summary = summarizeVisits([
    record(),
    record({ visitId: 'b3669714-221b-453c-9688-4ab17d2233c7', path: '/posts/article/', referrer: 'google.com', device: 'desktop', browser: 'Chrome', os: 'macOS' }),
    record({ visitId: 'c3669714-221b-453c-9688-4ab17d2233c7', path: '/about/', scrollPercent: null, durationSeconds: 10 }),
  ], { now: NOW });
  assert.equal(summary.topPages[0].path, '/posts/article/');
  assert.equal(summary.topPages[0].pageviews, 2);
  assert.deepEqual(summary.referrers, [
    { name: '(direct)', count: 2 },
    { name: 'google.com', count: 1 },
  ]);
  assert.deepEqual(summary.devices[0], { name: 'mobile', count: 2 });
  assert.deepEqual(summary.browsers[0], { name: 'Safari', count: 2 });
  assert.deepEqual(summary.systems[0], { name: 'iOS', count: 2 });
  // Completion rate covers article visits only: 10% and 10% scrolled, none finished.
  assert.equal(summary.totals.readCompletionRate, 0);
});

test('aggregates IP-derived locations and ISPs with readable place names', () => {
  const summary = summarizeVisits([
    record({ visitId: 'a3669714-221b-453c-9688-4ab17d2233c1', geo: { country: '中国', province: '广东省', city: '深圳市', isp: '阿里' } }),
    record({ visitId: 'a3669714-221b-453c-9688-4ab17d2233c2', geo: { country: '中国', province: '北京市', city: '北京市', isp: '腾讯' } }),
    record({ visitId: 'a3669714-221b-453c-9688-4ab17d2233c3', geo: { country: 'United States', province: 'California', city: 'Miami', isp: 'Google LLC' } }),
    record({ visitId: 'a3669714-221b-453c-9688-4ab17d2233c4', geo: { country: '中国', province: '广东省', city: '深圳市', isp: '电信' } }),
    record({ visitId: 'a3669714-221b-453c-9688-4ab17d2233c5' }),
    record({ visitId: 'a3669714-221b-453c-9688-4ab17d2233c6', geo: 'not-an-object' }),
  ], { now: NOW });
  assert.deepEqual(Object.fromEntries(summary.locations.map(({ name, count }) => [name, count])), {
    '广东省 深圳市': 2,
    '(unknown)': 2,
    '北京市': 1,
    'United States California Miami': 1,
  });
  assert.deepEqual(Object.fromEntries(summary.isps.map(({ name, count }) => [name, count])), {
    '(unknown)': 2,
    '阿里': 1,
    '腾讯': 1,
    'Google LLC': 1,
    '电信': 1,
  });
});

test('reports null averages and completion rate when there are no visits', () => {
  const summary = summarizeVisits([], { now: NOW });
  assert.equal(summary.totals.pageviews, 0);
  assert.equal(summary.totals.visitors, 0);
  assert.equal(summary.totals.avgDurationSeconds, null);
  assert.equal(summary.totals.readCompletionRate, null);
  assert.deepEqual(summary.topPages, []);
});
