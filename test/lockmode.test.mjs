import { test } from 'node:test';
import assert from 'node:assert/strict';

import { lockMode, lockFailureMessage, LOCK_LEAD } from '../web/src/lockmode.js';

/*
 * The lock screen has exactly two states and the wrong one is a dead end: either
 * one Unlock button that asks the phone, or the planner PIN. These cover every
 * answer the shell and the server can give.
 */

test('available: a phone that can authenticate shows one Unlock button', () => {
  const mode = lockMode('ready', false);
  assert.equal(mode.showPin, false);
  assert.equal(mode.lead, LOCK_LEAD.ready);
});

test('not enrolled: straight to the PIN, and says why', () => {
  const mode = lockMode('none', false);
  assert.equal(mode.showPin, true);
  assert.equal(mode.lead, LOCK_LEAD.none);
});

test('no credential: a browser or a build with no bridge lands on the PIN', () => {
  for (const bio of ['no-bridge', '', undefined, 'something-else']) {
    const mode = lockMode(bio, false);
    assert.equal(mode.showPin, true, `showPin for ${String(bio)}`);
    assert.equal(mode.lead, LOCK_LEAD.pin);
  }
});

test('the planner PIN is shown once it is asked for, even on a phone that can authenticate', () => {
  const mode = lockMode('ready', true);
  assert.equal(mode.showPin, true);
  assert.equal(mode.lead, LOCK_LEAD.pin);
});

test('no answer ever leaves the screen with neither a button nor a keypad', () => {
  for (const bio of ['ready', 'none', 'no-bridge', undefined]) {
    for (const pinMode of [true, false]) {
      const mode = lockMode(bio, pinMode);
      // showPin false means the Unlock button is rendered instead, so the screen
      // is always actionable.
      assert.equal(typeof mode.showPin, 'boolean');
      assert.ok(mode.lead && mode.lead.length > 0);
    }
  }
});

test('a cancelled or failed prompt falls back to the planner PIN', () => {
  assert.match(lockFailureMessage('cancelled'), /planner PIN/);
  assert.match(lockFailureMessage('failed'), /planner PIN/);
  assert.equal(lockFailureMessage('cancelled'), lockFailureMessage('failed'));
});

test('a prompt that never answers is explained, not left spinning', () => {
  assert.match(lockFailureMessage('timeout'), /did not answer/);
});

test('a phone with nothing enrolled is told so', () => {
  assert.match(lockFailureMessage('no-credential'), /No fingerprint or face/);
});

test('an unreachable server keeps the lock and offers the PIN', () => {
  assert.match(lockFailureMessage('offline'), /Could not reach the server/);
});

test('lockout is reported as a wait, not a wrong PIN', () => {
  assert.match(lockFailureMessage('lockout'), /Too many attempts/);
});

test('an account with no PIN is pointed at email and password', () => {
  assert.match(lockFailureMessage('no-pin'), /email and password/);
});

test('an unrecognised answer still says something readable', () => {
  for (const reason of ['bad-secret', 'nonsense', '', undefined]) {
    const message = lockFailureMessage(reason);
    assert.ok(message && message.length > 8, `message for ${String(reason)}`);
  }
});
