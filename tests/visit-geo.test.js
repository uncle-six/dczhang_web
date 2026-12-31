import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lookupGeo, parseRegion } from '../src/utils/visit-geo.js';

test('parses ip2region region strings and drops unknown placeholders', () => {
  assert.deepEqual(parseRegion('中国|广东省|深圳市|阿里|CN'), {
    country: '中国', province: '广东省', city: '深圳市', isp: '阿里',
  });
  assert.deepEqual(parseRegion('中国|江苏省|南京市|0|CN'), {
    country: '中国', province: '江苏省', city: '南京市',
  });
  assert.equal(parseRegion('Reserved|Reserved|Reserved|0|0'), null);
  assert.equal(parseRegion('0|0|0|0|0'), null);
  assert.equal(parseRegion(''), null);
  assert.equal(parseRegion(null), null);
});

test('looks up IPv4 and IPv6 addresses from the offline databases', async () => {
  assert.deepEqual(await lookupGeo('120.24.78.68'), {
    country: '中国', province: '广东省', city: '深圳市', isp: '阿里',
  });
  assert.deepEqual(await lookupGeo('240e:3b7:3272:d8d0:db09:c067:8d59:539e'), {
    country: '中国', province: '广东省', city: '深圳市', isp: '电信',
  });
});

test('returns null for reserved or malformed addresses instead of guessing', async () => {
  assert.equal(await lookupGeo('203.0.113.10'), null);
  assert.equal(await lookupGeo('2001:db8::42'), null);
  assert.equal(await lookupGeo('not-an-ip'), null);
  assert.equal(await lookupGeo(''), null);
  assert.equal(await lookupGeo(undefined), null);
});
