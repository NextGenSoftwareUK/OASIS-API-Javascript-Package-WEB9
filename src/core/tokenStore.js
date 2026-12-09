'use strict';

const STORAGE_KEY = 'oasis_session';

/** The stored copy of a session never carries the refresh token. */
function withoutRefreshToken(session) {
  const { refreshToken, ...rest } = session; // eslint-disable-line no-unused-vars
  return rest;
}

/**
 * Holds the current JWT/avatar session for the SDK.
 *
 * By default the session lives in memory only, for the lifetime of the client
 * instance, in every environment (browser or Node). Pass `persist: true` (the
 * client's `persistSession: true`) to keep it in localStorage across page loads;
 * the refresh token is never written there, only the JWT and avatar details.
 */
class TokenStore {
  constructor({ persist = false } = {}) {
    this.persist = persist;
    this._session = null;

    if (this.persist) {
      try {
        const raw = globalThis.localStorage.getItem(STORAGE_KEY);
        if (raw) this._session = JSON.parse(raw);
      } catch {
        this._session = null;
      }
      // Older versions stored the refresh token: keep it for this instance only
      // (so it can still be revoked) and scrub it from storage straight away.
      if (this._session && this._session.refreshToken !== undefined) this._write(this._session);
    }
  }

  getSession() {
    return this._session;
  }

  getToken() {
    return this._session?.jwtToken || this._session?.token || null;
  }

  setSession(session) {
    this._session = session || null;
    if (this.persist) this._write(this._session);
  }

  clear() {
    this.setSession(null);
  }

  _write(session) {
    try {
      if (session) globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(withoutRefreshToken(session)));
      else globalThis.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Storage unavailable (e.g. private browsing) - in-memory session still works.
    }
  }
}

module.exports = { TokenStore };
