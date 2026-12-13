'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveRoute, makeOperation } = require('../src/core/routeHelper.js');

test('normal ids and ordinary values are encoded and still work', () => {
  assert.equal(resolveRoute('get-by-id/{id}', { id: 'abc-123' }).path, 'get-by-id/abc-123');
  assert.equal(resolveRoute('get-by-id/{id}', { id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' }).path, 'get-by-id/3f2504e0-4f89-11d3-9a0c-0305e82c3301');
  assert.equal(resolveRoute('x/{name}', { name: 'a b&c' }).path, 'x/a%20b%26c');
  assert.equal(resolveRoute('x/{n}', { n: 42 }).path, 'x/42');
  assert.equal(resolveRoute('x/{n}', { n: 'v1.2' }).path, 'x/v1.2');
  assert.deepEqual(resolveRoute('x/{id}', { id: 'a', other: 1 }).rest, { other: 1 });
});

test('dot segments, empty values, slashes and encoded traversal are refused', () => {
  for (const bad of ['..', '.', '', 'a/b', 'a\\b', '../x', '%2e%2e', '%2E%2E', '%2e', '%2F', '%2f', '%5C', '%252e%252e', '%252F', '..%2Fadmin']) {
    assert.throws(() => resolveRoute('get-by-id/{id}', { id: bad }), /Invalid route parameter "id"/, `value ${JSON.stringify(bad)} must be refused`);
  }
});

test('a refused value never reaches the network, a normal id does', async () => {
  const calls = [];
  const http = {
    get: async (path, opts) => { calls.push({ path, opts }); return {}; },
    request: async (verb, path, opts) => { calls.push({ verb, path, opts }); return {}; }
  };
  const op = makeOperation(http, 'api/things', 'GET', 'get-by-id/{id}');
  await assert.rejects(() => op({ id: '..' }), /Invalid route parameter/);
  await assert.rejects(() => op({ id: 'a/b' }), /Invalid route parameter/);
  assert.equal(calls.length, 0);
  await op({ id: 'abc' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, 'api/things/get-by-id/abc');
});
