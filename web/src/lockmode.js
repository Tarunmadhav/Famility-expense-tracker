/**
 * The lock screen's decision, kept separate from the HTML so it can be tested
 * without a browser.
 *
 * `bio` is what the Android shell says about this phone:
 *   'ready'     a fingerprint, face, or the phone's own PIN/pattern/password can be asked for
 *   'none'      the shell is here but nothing is enrolled
 *   'no-bridge' a browser, or a build with no bridge
 *
 * `pinMode` is true once the person has asked for the planner PIN keypad.
 */

export const LOCK_LEAD = {
  ready: 'Unlock with your fingerprint, face or phone PIN.',
  none: 'No fingerprint or face is set up on this phone, so use your planner PIN.',
  pin: 'Enter your planner PIN.',
};

/**
 * What the lock screen shows: the one Unlock button, or the planner PIN keypad.
 *
 * The keypad is never the default on a phone that can ask the system, and the
 * Unlock button is never shown on a phone that cannot answer it — a button that
 * cannot succeed would be the only way off the screen.
 */
export function lockMode(bio, pinMode) {
  const kind = bio === 'ready' || bio === 'none' ? bio : 'no-bridge';
  const showPin = Boolean(pinMode) || kind !== 'ready';
  const lead = showPin
    ? kind === 'none'
      ? LOCK_LEAD.none
      : LOCK_LEAD.pin
    : LOCK_LEAD.ready;
  return { showPin, lead, bio: kind };
}

/**
 * The line shown after a failed unlock.
 *
 * `reason` is one of the answers the shell and the server can give; anything
 * unrecognised still has to leave a readable message behind.
 */
export function lockFailureMessage(reason) {
  switch (reason) {
    // The prompt came back false: cancelled, a finger the sensor did not know,
    // too many attempts at the phone's own lock, or a timeout.
    case 'cancelled':
    case 'failed':
      return 'Not recognised. Use your planner PIN.';
    case 'timeout':
      return 'The fingerprint prompt did not answer. Use your planner PIN.';
    case 'no-credential':
      return 'No fingerprint or face is set up on this phone. Use your planner PIN.';
    case 'offline':
      return 'Could not reach the server. Use your planner PIN.';
    // The planner PIN itself was refused.
    case 'lockout':
      return 'Too many attempts. Wait 15 minutes.';
    case 'no-pin':
      return 'This account has no PIN. Use the email and password option.';
    default:
      return 'That PIN or password is incorrect';
  }
}
