// The migration snapshot route is gone.
//
// `GET /api/admin/snapshot` existed only to carry one household to a new Cloudflare
// account, and it could return password hashes and stored API keys. It answered 404
// unless MIGRATION_MODE=1, and migration/CUTOVER_PLAN.md step 7 requires it to be
// removed outright once the move is done. This test pins that removal: the flag
// that used to switch it on must not bring it back, and no response may contain
// another household's rows or anything credential-shaped.
//
// Note on the anonymous case: authentication runs before routing in this Worker, so
// an anonymous request to any /api path is refused with 401 before a route could be
// looked up. A 404 for anonymous callers would mean moving the auth check after
// routing, which is a worse trade than the status code. The assertion here is that
// the anonymous answer carries no data, and that both signed-in accounts get 404.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyMigrations } from '../src/migrations/runner.js';
import worker from '../src/worker.js';
import { makeDatabase } from './helpers/d1.mjs';

const ORIGIN = 'http://localhost:8787';
const OWNER_MARK = 'OWNERPRIVATEMARK';
const OTHER_MARK = 'OTHERHOUSEHOLDMARK';
const CREDENTIAL_SHAPED = ['password_hash', 'pin_hash', 'api_key', 'refresh_token', 'vapid', 'tables'];

function ctx() {
  return { waitUntil() {}, passThroughOnException() {} };
}

async function call(env, path, { method = 'GET', cookie, profile, body } = {}) {
  const headers = { Origin: ORIGIN };
  if (body) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (profile) headers['X-Profile'] = profile;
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
  return { status: res.status, data, text };
}

async function signUp(env, email) {
  const res = await call(env, '/api/auth/signup', {
    method: 'POST',
    body: { email, password: 'Password123', name: email.split('@')[0] },
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return cookieFrom(env, email);
}

async function cookieFrom(env, email) {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Password123' }),
    }),
    env,
    ctx(),
  );
  const raw = String(res.headers.get('set-cookie') || '');
  const match = raw.match(/ffp_session=[^;]+/);
  assert.ok(match, `sign-in did not set a session cookie (${res.status})`);
  return match[0];
}

async function firstBook(env, cookie) {
  const res = await call(env, '/api/profiles', { cookie });
  const list = (res.data && res.data.profiles) || [];
  assert.ok(list.length > 0, 'an account should own at least one book');
  return list[0].id;
}

test('the removed snapshot route answers 404 for an owner, for any account, and leaks nothing', async () => {
  const { env } = makeDatabase();
  env.APP_VERSION = 'test';
  // This is the flag that used to turn the route on for an owner. It must not.
  env.MIGRATION_MODE = '1';
  await applyMigrations(env);

  const ownerCookie = await signUp(env, 'owner@example.com');
  const ownerBook = await firstBook(env, ownerCookie);
  const ownerRow = await call(env, '/api/records', {
    method: 'POST',
    cookie: ownerCookie,
    profile: ownerBook,
    body: { collection: 'diary', doc: { title: OWNER_MARK, due: '2026-12-20' } },
  });
  assert.equal(ownerRow.status, 200, JSON.stringify(ownerRow.data));

  // A second account: it is the owner of its own household, which is exactly the
  // shape that used to pass the route's role check.
  const otherCookie = await signUp(env, 'other@example.com');
  const otherBook = await firstBook(env, otherCookie);
  const otherRow = await call(env, '/api/records', {
    method: 'POST',
    cookie: otherCookie,
    profile: otherBook,
    body: { collection: 'diary', doc: { title: OTHER_MARK, due: '2026-12-20' } },
  });
  assert.equal(otherRow.status, 200, JSON.stringify(otherRow.data));

  const anon = await call(env, '/api/admin/snapshot');
  const asOwner = await call(env, '/api/admin/snapshot', { cookie: ownerCookie, profile: ownerBook });
  const asOther = await call(env, '/api/admin/snapshot', { cookie: otherCookie, profile: otherBook });

  // Authentication precedes routing, so an anonymous call is refused as signed out.
  assert.equal(anon.status, 401, `anonymous snapshot returned ${anon.status}`);
  // Every signed-in caller, whatever household they own, finds no such route.
  assert.equal(asOwner.status, 404, `owner snapshot returned ${asOwner.status}: ${asOwner.text}`);
  assert.equal(asOther.status, 404, `other-account snapshot returned ${asOther.status}: ${asOther.text}`);

  for (const [label, res] of [['anonymous', anon], ['owner', asOwner], ['other account', asOther]]) {
    assert.ok(!res.text.includes(OWNER_MARK), `${label} response leaked the owner's row`);
    assert.ok(!res.text.includes(OTHER_MARK), `${label} response leaked another household's row`);
    for (const needle of CREDENTIAL_SHAPED) {
      assert.ok(!res.text.includes(needle), `${label} response contained ${needle}`);
    }
  }
});

test('the route is absent from the router, not merely flag-gated', async () => {
  const { env } = makeDatabase();
  env.APP_VERSION = 'test';
  env.MIGRATION_MODE = '1';
  await applyMigrations(env);
  const cookie = await signUp(env, 'only@example.com');

  const res = await call(env, '/api/admin/snapshot', { cookie });
  assert.equal(res.status, 404);
  assert.equal(res.data && res.data.error, 'Not found');
});
