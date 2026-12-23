'use strict';

const DEFAULT_BASE_URL = 'https://api.web9.oasisomniverse.one';

/** Sessions are issued and renewed by WEB4, whichever API this client calls. */
const DEFAULT_AUTH_BASE_URL = 'https://api.web4.oasisomniverse.one';
const DEFAULT_TIMEOUT_MS = 100000;
/** Routes that sign in or renew: a 401 from them is an answer, not an expired session. */
const SIGN_IN_ROUTES = /^\/?api\/avatar\/(authenticate|refresh-token|revoke-token|register)/i;

/**
 * One renewal per refresh token, shared by every client. The server accepts a refresh token once, so a second
 * renewal with the same one would fail and sign the user out.
 */
const renewals = new Map();

const newOperationId = () => globalThis.crypto?.randomUUID
  ? globalThis.crypto.randomUUID()
  : `sdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

function buildQueryString(query) {
  const entries = Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null);
  if (!entries.length) return '';
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    params.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  return `?${params.toString()}`;
}

/**
 * Thin isomorphic HTTP client around the global fetch API (Node 18+, all modern browsers).
 * Every WEB9 Singularity API call ultimately goes through `request()` below - there are no mocked
 * or stubbed responses anywhere in this SDK.
 */
class HttpClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, tokenStore, fetchImpl = globalThis.fetch,
    authBaseUrl = DEFAULT_AUTH_BASE_URL, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!fetchImpl) {
      throw new Error(
        'No global fetch implementation found. Use Node 18+, a modern browser, or pass { fetchImpl } explicitly.'
      );
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.tokenStore = tokenStore;
    this.authBaseUrl = authBaseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this._customFetch = fetchImpl !== globalThis.fetch ? fetchImpl : null;
  }

  setBaseUrl(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /**
   * @param {string} verb GET | POST | PUT | DELETE
   * @param {string} path e.g. "v1/complete"
   * @param {object} [options]
   * @param {object} [options.query] query string params (GET/DELETE)
   * @param {object} [options.body] JSON body (POST/PUT/DELETE)
   * @param {boolean} [options.auth] attach Authorization: Bearer <token> (default true)
   * @param {string} [options.token] override token for this single request
   */
  async request(verb, path, options = {}) {
    const { auth = true, token } = options;
    const operationId = options.idempotencyKey ?? newOperationId();
    const used = token || (auth ? this.tokenStore?.getToken() : null);
    const first = await this._send(this.baseUrl, verb, path, options, used, operationId);
    if (first.statusCode !== 401 || token || !used || SIGN_IN_ROUTES.test(path)) return first;
    if (!(await this._renew(used))) return first;
    // The same operation id: a write the server did apply is not applied again.
    return this._send(this.baseUrl, verb, path, options, this.tokenStore.getToken(), operationId);
  }

  /** True when a newer sign-in than `expired` is now stored. */
  async _renew(expired) {
    const session = this.tokenStore?.getSession?.();
    if (!session) return false;
    if (this.tokenStore.getToken() !== expired) return true; // another call or client already renewed it
    const refreshToken = session.refreshToken;
    if (!refreshToken) return false;

    let renewal = renewals.get(refreshToken);
    if (!renewal) {
      renewal = (async () => {
        const res = await this._send(this.authBaseUrl, 'POST', 'api/avatar/refresh-token', { body: { refreshToken } }, null, newOperationId());
        const jwtToken = res.result?.jwtToken || res.result?.JwtToken;
        if (res.isError || !jwtToken) return false;
        const next = res.result.refreshToken || res.result.RefreshToken || refreshToken;
        this.tokenStore.setSession({ ...session, jwtToken, refreshToken: next });
        return true;
      })().finally(() => renewals.delete(refreshToken));
      renewals.set(refreshToken, renewal);
    }
    return renewal;
  }

  async _send(baseUrl, verb, path, { query, body, timeoutMs = this.timeoutMs, signal }, bearer, operationId) {
    const url = `${baseUrl}/${path.replace(/^\/+/, '')}${buildQueryString(query)}`;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      // A caller can retain this non-secret operation identifier for a retry.
      'Idempotency-Key': operationId
    };

    if (bearer) headers.Authorization = `Bearer ${bearer}`;

    const init = { method: verb, headers };
    if (body !== undefined && verb !== 'GET') init.body = JSON.stringify(body);

    const abort = new AbortController();
    const cancel = () => abort.abort(signal.reason);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    const timer = timeoutMs > 0
      ? setTimeout(() => abort.abort(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs)
      : null;
    init.signal = abort.signal;
    const reason = (err) => abort.signal.aborted ? abort.signal.reason?.message || 'Cancelled' : err.message;

    let res;
    let text;
    try {
      try {
        res = await (this._customFetch ? this._customFetch(url, init) : globalThis.fetch(url, init));
      } catch (err) {
        return { isError: true, message: `Network error calling ${url}: ${reason(err)}`, exception: err, idempotencyKey: headers['Idempotency-Key'] };
      }

      try {
        text = await res.text();
      } catch (err) {
        // Headers may arrive after the server has executed the operation even
        // when its response body is lost. Preserve the operation identity.
        return { isError: true, message: `Response body error calling ${url}: ${reason(err)}`,
          exception: err, statusCode: res.status, idempotencyKey: headers['Idempotency-Key'] };
      }
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    let json;
    let unreadable = false;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
      unreadable = true;
    }

    if (!res.ok) {
      const message =
        json?.result?.message || json?.message || json?.title || `Request failed with status ${res.status}`;
      return { isError: true, message, statusCode: res.status, raw: json, idempotencyKey: headers['Idempotency-Key'] };
    }

    if (unreadable) {
      const type = res.headers?.get?.('content-type') || 'no content type';
      return { isError: true, message: `${url} returned a reply that is not JSON (${type}).`, statusCode: res.status,
        idempotencyKey: headers['Idempotency-Key'] };
    }

    // OASIS responses are typically { isError, message, result: { isError, message, result: <payload> } }.
    // We surface the innermost payload as `.result` while keeping the full envelope available as `.raw`.
    const inner = json?.result !== undefined ? json.result : json;
    const payload = inner?.result !== undefined ? inner.result : inner;

    return {
      isError: Boolean(inner?.isError || json?.isError),
      message: inner?.message || json?.message || null,
      result: payload,
      raw: json,
      statusCode: res.status,
      idempotencyKey: headers['Idempotency-Key']
    };
  }

  get(path, options) {
    return this.request('GET', path, options);
  }

  post(path, options) {
    return this.request('POST', path, options);
  }

  put(path, options) {
    return this.request('PUT', path, options);
  }

  delete(path, options) {
    return this.request('DELETE', path, options);
  }
}

module.exports = { HttpClient, DEFAULT_BASE_URL };
