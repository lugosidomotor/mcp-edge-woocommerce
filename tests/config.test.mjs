import assert from 'node:assert/strict';
import { test } from 'node:test';
import exampleConfig from '../store.config.example.mjs';
import { ConfigError, normalizeConfig } from '../src/config.mjs';
import { validateArgs } from '../src/validate.mjs';

test('the example config is valid and gets sensible defaults', () => {
  const cfg = normalizeConfig(exampleConfig);
  assert.equal(cfg.siteUrl, 'https://shop.example.com');
  assert.deepEqual([...cfg.allowedOrigins], ['https://shop.example.com', 'https://www.shop.example.com']);
  assert.equal(cfg.catalog.hideUnpurchasable, true);
  assert.equal(cfg.catalog.source, 'feed', 'the D1 copy of the product feed is the default');
  assert.deepEqual(cfg.catalog.orderby, ['date', 'price', 'title']);
  const minimal = normalizeConfig({ siteUrl: 'https://www.bolt.hu/', brand: 'Bútor Bolt', currency: { code: 'HUF', minorUnit: 0 }, catalog: { source: 'live' } });
  assert.equal(minimal.siteUrl, 'https://www.bolt.hu', 'trailing slash removed');
  assert.deepEqual([...minimal.allowedOrigins], ['https://www.bolt.hu', 'https://bolt.hu']);
  assert.equal(minimal.server.name, 'butor-bolt-catalog-mcp', 'accents removed from the generated name');
  assert.match(minimal.server.userAgent, /^mcp-edge-woocommerce\/\d+\.\d+\.\d+$/);
});

test('config errors are collected and reported together', () => {
  assert.throws(
    () => normalizeConfig({ siteUrl: 'http://shop.example.com/path', currency: { code: 'eur', minorUnit: 7 }, securityTxt: { contact: 'me', expires: 'soon' }, ucp: { manifest: {} } }),
    (error) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.errors.length, 8);
      assert.match(error.message, /catalog\.feed\.url is required for catalog\.source 'feed'/);
      assert.match(error.message, /siteUrl must be an https origin/);
      assert.match(error.message, /brand is required/);
      assert.match(error.message, /currency\.minorUnit/);
      assert.match(error.message, /securityTxt\.contact/);
      assert.match(error.message, /ucp: the 3\.0 manifest options are gone/);
      return true;
    },
  );
  assert.throws(() => normalizeConfig(null), ConfigError);
  assert.throws(() => normalizeConfig({ ...exampleConfig, storeInfo: {} }), /storeInfo must be a non-empty object/);
  assert.throws(() => normalizeConfig({ ...exampleConfig, documents: { llmsTxt: 42 } }), /documents\.llmsTxt/);
});

test('validateArgs: types, ranges, enums, unknown keys', () => {
  const schema = {
    type: 'object',
    properties: {
      n: { type: 'integer', minimum: 1, maximum: 5 },
      x: { type: 'number', minimum: 0 },
      s: { type: 'string', enum: ['a', 'b'] },
      b: { type: 'boolean' },
    },
    additionalProperties: false,
  };
  assert.deepEqual(validateArgs(schema, { n: '3', x: '2.5', s: ' a ', b: 'false' }), { ok: true, value: { n: 3, x: 2.5, s: 'a', b: false } });
  assert.deepEqual(validateArgs(schema, undefined), { ok: true, value: {} });
  assert.deepEqual(validateArgs(schema, { n: 1.5 }).errors, ['n must be an integer (got 1.5)']);
  assert.deepEqual(validateArgs(schema, { n: 9 }).errors, ['n must be between 1 and 5 (got 9)']);
  assert.deepEqual(validateArgs(schema, { x: 'cheap' }).errors, ['x must be a number (got "cheap")']);
  assert.deepEqual(validateArgs(schema, { s: 'c' }).errors, ['s must be one of: a, b (got "c")']);
  assert.deepEqual(validateArgs(schema, { b: 1 }).errors, ['b must be true or false (got 1)']);
  assert.deepEqual(validateArgs(schema, { z: 1 }).errors, ['unknown argument "z" (allowed: n, x, s, b)']);
  assert.deepEqual(validateArgs(schema, [1]).errors, ['arguments must be a JSON object']);
  assert.deepEqual(validateArgs(schema, { n: null }), { ok: true, value: {} }, 'null means not given');
});
