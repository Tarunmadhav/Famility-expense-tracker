// POST /api/auth/reset-pin — the guarded way back in when a PIN is forgotten.
//
// The route is callable while signed out, so it has to hold the same line as
// /api/auth/login: same-origin only, a per-IP lockout after repeated failures, and
// every failure counted. These tests drive it against the fixture database: no
// production row is read or written.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyMigrations } from '../src/migrations/runner.js';
import worker from '../src/worker.js';
import { makeDatabase } from './helpers/d1.mjs';

const ORIGIN = 'http://localhost:8787';
const EMAIL = 'reset@example.com';
const PASSWORD = 'Password123';

function ctx() {
  return { waitUntil() {}, passThroughOnException() {} };
}

async function call(env, path, { method = 'GET', cookie, body, origin = ORIGIN } = {}) {
  const headers = { Origin: origin };
  if (body) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
    ctx(),
  );
  const text = await res.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  const raw = String(res.headers.get('set-cookie') || '');
  const match = raw.match(/ffp_session=[^;]+/);
  return { status: res.status, data, cookie: match ? match[0] : '' };
}

async function setup() {
  const { env } = makeDatabase();
  env.APP_VERSION = 'test';
  await applyMigrations(env);
  const signup = await call(env, '/api/auth/signup', {
    method: 'POST',
    body: { email: EMAIL, password: PASSWORD, name: 'Reset' },
  });
  assert.equal(signup.status, 200, JSON.stringify(signup.data));
  const login = await call(env, '/api/auth/login', { method: 'POST', body: { email: EMAIL, password: PASSWORD } });
  assert.equal(login.status, 200);
  assert.ok(login.cookie, 'sign-in should set a session cookie');
  return { env, cookie: login.cookie };
}

const reset = (env, overrides = {}, origin) =>
  call(env, '/api/auth/reset-pin', {
    method: 'POST',
    origin,
    body: { email: EMAIL, password: PASSWORD, newPin: '246813', ...overrides },
  });

test('the right password sets the new PIN and drops the other sessions', async () => {
  const { env, cookie } = await setup();

  assert.equal((await call(env, '/api/state', { cookie })).status, 200);

  const res = await reset(env);
  assert.equal(res.status, 200, JSON.stringify(res.data));

  // A reset is what someone does when the old PIN may be exposed, so the session
  // that asked for it does not survive either.
  assert.equal((await call(env, '/api/state', { cookie })).status, 401);

  const withNewPin = await call(env, '/api/auth/login', { method: 'POST', body: { pin: '246813' } });
  assert.equal(withNewPin.status, 200);
});

test('a wrong password is refused, counted, and changes nothing', async () => {
  const { env } = await setup();
  assert.equal((await reset(env)).status, 200);

  const wrong = await reset(env, { password: 'not-the-password', newPin: '999999' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data && wrong.data.error, 'Email or password is incorrect');

  // The PIN from the successful reset still works; the one the refused call asked
  // for never took effect.
  assert.equal((await call(env, '/api/auth/login', { method: 'POST', body: { pin: '246813' } })).status, 200);
  assert.equal((await call(env, '/api/auth/login', { method: 'POST', body: { pin: '999999' } })).status, 401);
});

test('eight failures lock the route, even for the correct password', async () => {
  const { env } = await setup();

  for (let i = 0; i < 8; i += 1) {
    const attempt = await reset(env, { password: `wrong-${i}` });
    assert.equal(attempt.status, 401, `attempt ${i + 1} returned ${attempt.status}`);
  }

  const locked = await reset(env);
  assert.equal(locked.status, 429);
  assert.match(String(locked.data && locked.data.error), /too many attempts/i);
});

test('a malformed PIN is refused before any password check, and is not counted', async () => {
  const { env } = await setup();

  const badPin = await reset(env, { newPin: 'abc' });
  assert.equal(badPin.status, 400);
  const shortPin = await reset(env, { newPin: '12' });
  assert.equal(shortPin.status, 400);

  // Neither refusal was a credential failure, so the right one still goes through.
  assert.equal((await reset(env)).status, 200);
});

test('a cross-origin reset is refused', async () => {
  const { env } = await setup();
  const res = await reset(env, {}, 'https://evil.example');
  assert.equal(res.status, 403);
});
