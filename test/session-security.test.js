'use strict';

// Session persistence (opt-in, never the refresh token) and base URL checks.
const test = require('node:test');
const assert = require('node:assert/strict');

const KEY = 'oasis_session';

// A browser-like localStorage that records every call. It is installed before the SDK
// modules load, as it would be in a browser page.
let data = new Map();
let calls = [];
globalThis.localStorage = {
  getItem(k) { calls.push(['getItem', k]); return data.has(k) ? data.get(k) : null; },
  setItem(k, v) { calls.push(['setItem', k, v]); data.set(k, String(v)); },
  removeItem(k) { calls.push(['removeItem', k]); data.delete(k); }
};

/** Starts a test with the given stored items and an empty call log. */
function resetLocalStorage(initial = {}) {
  data = new Map(Object.entries(initial));
  calls = [];
  return { data, calls };
}

const { TokenStore } = require('../src/core/tokenStore');
const { HttpClient } = require('../src/core/httpClient');
const { Web9Client } = require('../index.js');

const session = { avatarId: 'a1', username: 'me', jwtToken: 'jwt-1', refreshToken: 'refresh-1' };

test('the default TokenStore keeps the session in memory and never touches localStorage', () => {
  const { calls, data } = resetLocalStorage({ [KEY]: JSON.stringify({ jwtToken: 'stale-jwt' }) });
  try {
    const store = new TokenStore();
    assert.equal(store.getToken(), null, 'a stale stored session must not be loaded by default');
    store.setSession(session);
    assert.equal(store.getToken(), 'jwt-1');
    store.clear();
    assert.deepEqual(calls, []);
    assert.equal(data.get(KEY), JSON.stringify({ jwtToken: 'stale-jwt' }));
  } finally {
    resetLocalStorage();
  }
});

test('the default client does not persist the session to localStorage', () => {
  const { calls } = resetLocalStorage();
  try {
    const client = new Web9Client({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) });
    client.setToken('jwt-2', { avatarId: 'a1' });
    assert.equal(client.tokenStore.getToken(), 'jwt-2');
    assert.deepEqual(calls, []);
  } finally {
    resetLocalStorage();
  }
});

test('opted-in persistence never writes the refresh token', () => {
  const { data } = resetLocalStorage();
  try {
    const store = new TokenStore({ persist: true });
    store.setSession(session);
    assert.equal(store.getSession().refreshToken, 'refresh-1', 'the refresh token stays in memory');
    const stored = JSON.parse(data.get(KEY));
    assert.equal(stored.jwtToken, 'jwt-1');
    assert.equal('refreshToken' in stored, false);

    const reloaded = new TokenStore({ persist: true });
    assert.equal(reloaded.getToken(), 'jwt-1');
    assert.equal(reloaded.getSession().refreshToken, undefined);

    store.clear();
    assert.equal(data.has(KEY), false);
  } finally {
    resetLocalStorage();
  }
});

test('opted-in persistence scrubs a refresh token stored by an older version', () => {
  const { data } = resetLocalStorage({ [KEY]: JSON.stringify(session) });
  try {
    const store = new TokenStore({ persist: true });
    assert.equal(store.getToken(), 'jwt-1');
    assert.equal(store.getSession().refreshToken, 'refresh-1', 'kept for this instance so it can still be revoked');
    const stored = JSON.parse(data.get(KEY));
    assert.equal(stored.jwtToken, 'jwt-1');
    assert.equal('refreshToken' in stored, false);
  } finally {
    resetLocalStorage();
  }
});

const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '{}' });

test('insecure base URLs are refused in the constructor and in setBaseUrl', () => {
  for (const baseUrl of ['http://example.com', 'http://192.168.1.10:5000', 'http://localhost.example.com', 'ftp://example.com', 'not a url']) {
    assert.throws(() => new HttpClient({ baseUrl, fetchImpl }), /Refusing insecure base URL/, baseUrl);
    assert.throws(() => new Web9Client({ baseUrl, fetchImpl }), /Refusing insecure base URL/, baseUrl);
    const http = new HttpClient({ fetchImpl });
    assert.throws(() => http.setBaseUrl(baseUrl), /Refusing insecure base URL/, baseUrl);
    const client = new Web9Client({ fetchImpl });
    assert.throws(() => client.setBaseUrl(baseUrl), /Refusing insecure base URL/, baseUrl);
  }
});

test('https and plain http to loopback hosts are accepted', () => {
  for (const baseUrl of ['https://api.example.com/', 'http://localhost:5000', 'http://127.0.0.1', 'http://[::1]:8080', 'http://app.localhost']) {
    const http = new HttpClient({ baseUrl, fetchImpl });
    assert.equal(http.baseUrl, baseUrl.replace(/\/+$/, ''));
    http.setBaseUrl(baseUrl);
    assert.equal(http.baseUrl, baseUrl.replace(/\/+$/, ''));
  }
});

test('a refused setBaseUrl keeps the previous base URL, so no token goes to the insecure host', async () => {
  const calls = [];
  const client = new Web9Client({
    baseUrl: 'https://api.example.com',
    fetchImpl: async (url) => { calls.push(url); return { ok: true, status: 200, text: async () => '{}' }; }
  });
  client.setToken('jwt-3');
  assert.throws(() => client.setBaseUrl('http://attacker.example'), /Refusing insecure base URL/);
  await client.http.get('ping');
  assert.deepEqual(calls, ['https://api.example.com/ping']);
});
