// App shell: auth, realtime sync, notifications, forms and event wiring.

import { COLLECTIONS } from './entities.js';
import { S, applyState, emptyDb } from './state.js';
import * as api from './api.js';
import * as views from './views.js';
import * as shell from './shell.js';
import * as dashboard from './dashboard.js';
import { createBackupFile, readBackupFile, restorePayload } from './backup.js';
import { lockFailureMessage } from './lockmode.js';
import {
  alertDigestText,
  buildICS,
  calendarFileName,
  csvAll,
  csvOf,
  csvTemplate,
  docsFromRows,
  download,
  notificationMessage,
  recordMessage,
} from './exporters.js';
import { detectContactFormat, docsFromGoogleRows } from './contactMap.js';
import { esc } from './format.js';
import { deadlineItems, dueDraft } from './deadlines.js';

/*
 * The Android shell cannot expose env(safe-area-inset-*) to a WebView, and Google's
 * WebView leaves the page under the status bar. The shell publishes the real bar
 * heights as --inset-top/--inset-bottom; style.css adds them to the top bar, the
 * drawer and the tab bar. In a browser the bridge is absent and the env() fallback
 * applies instead.
 */
function syncNativeInsets() {
  const bridge = window.AndroidBridge;
  if (!bridge || typeof bridge.insets !== 'function') return;
  try {
    const [top, bottom] = String(bridge.insets() || '0,0').split(',');
    document.documentElement.style.setProperty('--inset-top', `${Number(top) || 0}px`);
    document.documentElement.style.setProperty('--inset-bottom', `${Number(bottom) || 0}px`);
  } catch {
    /* the bridge is a convenience; the CSS fallback still works */
  }
}

syncNativeInsets();
window.addEventListener('resize', syncNativeInsets);

S.view = 'loading';
S.activity = [];
S.sessions = [];
S.currentSession = '';
S.files = [];
S.filesTotal = 0;
S.calendarFeed = '';
S.storage = true;
S.aiConnections = [];
S.account = {};
S.members = [];
S.invite = null;
S.authView = 'login';
S.authMethod = 'email';
S.authEmailSent = false;
S.authEmail = '';
S.authProviders = [];
let events = null;
let pollTimer = null;
// Set when a redirect brings the user back to a particular screen (drive connect).
let bootTab = '';
let deferredPrompt = null;
let lastActive = Date.now();

const THEME_KEY = 'ffp_theme';
const LOCK_KEY = 'ffp_lock_minutes';
const SPACE_KEY = 'ffp_space';
const PROFILE_KEY = 'ffp_profile';

/** Theme is a per-device preference; the attribute drives every CSS token. */
function applyTheme(theme, persist = true) {
  S.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', S.theme);
  // The Android shell paints the status and navigation bars, and it starts from the
  // phone's night mode. Telling it the app's own choice is what stops Dark in
  // Settings from leaving a light status bar (and the reverse). A browser, or an
  // older shell, has no bridge method and is simply skipped.
  try {
    const bridge = typeof window !== 'undefined' ? window.AndroidBridge : null;
    if (bridge && typeof bridge.setTheme === 'function') bridge.setTheme(S.theme);
  } catch {
    /* not the app */
  }
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, S.theme);
    } catch {
      /* private mode */
    }
  }
}

function initPreferences() {
  let stored = null;
  let storedLock = null;
  let storedSpace = null;
  try {
    stored = localStorage.getItem(THEME_KEY);
    storedLock = localStorage.getItem(LOCK_KEY);
    storedSpace = localStorage.getItem(SPACE_KEY);
  } catch {
    /* storage blocked */
  }
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(stored || (prefersDark ? 'dark' : 'light'), false);
  S.lockMinutes = storedLock === null ? 5 : Number(storedLock) || 0;
  S.space = storedSpace === 'personal' ? 'personal' : 'family';
  api.setSpace(S.space);
  let storedProfile = '';
  try {
    storedProfile = localStorage.getItem(PROFILE_KEY) || '';
  } catch {
    storedProfile = '';
  }
  if (storedProfile) api.setProfile(storedProfile);
}

initPreferences();

/* --------------------------------------------------------------- helpers */

function toast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2800);
}

function app() {
  return document.getElementById('app');
}

/** One-time recovery code, shown in a modal the user must copy before closing. */
function showRecoveryCode(code, note) {
  if (!code) return;
  const modal = document.getElementById('modal');
  if (!modal) return;
  modal.innerHTML = `<div class="modal" data-stop="1"><div class="card" style="max-width:420px;margin:12vh auto" data-stop="1">
    <h2>Recovery code</h2>
    <p class="mut" style="margin-top:0">${esc(note || 'Keep this offline. It is shown only once.')}</p>
    <div style="font:600 18px/1.6 ui-monospace,monospace;letter-spacing:1px;padding:12px;border-radius:10px;background:rgba(52,211,153,.12);text-align:center" data-code="${esc(code)}">${esc(code)}</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">
      <button class="btn g" data-act="copy-recovery" data-code="${esc(code)}">Copy</button>
      <button class="btn" data-act="close">Done</button>
    </div></div></div>`;
}

function setView(view, message = '') {
  S.view = view;
  S.error = message;
  render();
}

/* ---------------------------------------------------------------- render */

let renderFrame = 0;

/**
 * Paint once per frame.
 *
 * Every action rebuilt the whole shell synchronously, and a burst (a live event,
 * a notification, a toast) rebuilt it several times for one visible change. On a
 * phone that is what made taps feel like they were lagging behind the finger.
 * Coalescing keeps the last state — the only one anybody sees — and paints once.
 */
function render() {
  // A hidden document fires no frames, so paint through directly: renderNow()
  // records the dirty flag and returns without touching the DOM.
  if (typeof document !== 'undefined' && document.hidden) {
    renderNow();
    return;
  }
  if (renderFrame) return;
  const run = () => {
    renderFrame = 0;
    renderNow();
  };
  if (typeof requestAnimationFrame === 'function') renderFrame = requestAnimationFrame(run);
  else run();
}

function renderNow() {
  // Nothing paints behind a backgrounded app; remembering that it is out of date
  // avoids a burst of layout work on every wake-up while it is invisible.
  if (document.hidden && S.view === 'app' && !S.locked) {
    dirtyWhileHidden = true;
    return;
  }
  closeBellOnOutside();
  // Drop the static boot splash the first time we paint a real screen.
  const boot = document.getElementById('boot');
  if (boot) boot.remove();
  if (S.locked) {
    app().innerHTML = views.lockHtml(S.lockError || '');
    autoPromptBiometric();
    const input = document.getElementById('lockpin');
    if (input) {
      input.addEventListener('input', () => updateLockDots(input.value.length));
      // On the phone the keypad is the input method; focusing the text box would
      // pop the OS keyboard over it. A browser still needs the caret to type.
      const bridge = typeof window !== 'undefined' ? window.AndroidBridge : null;
      if (!bridge) input.focus();
    }
    return;
  }
  biometricPrompted = false;
  if (S.view === 'setup') {
    app().innerHTML = views.authShell(views.setupFormHtml(S.error));
    const input = document.getElementById('household');
    if (input) input.focus();
    return;
  }
  if (S.view === 'login' || S.view === 'loading') {
    if (S.view === 'loading') {
      app().innerHTML = '<div class="auth"><div class="authcard"><div class="brand"><span class="logo">₹</span><div><h1>Family Finance Planner</h1><div class="mut">Connecting…</div></div></div></div></div>';
      return;
    }
    let formHtml;
    if (S.authView === '2fa') formHtml = views.twoFactorFormHtml(S.error);
    else if (S.authView === 'forgot') formHtml = views.forgotFormHtml(S.error);
    else if (S.authView === 'signup') formHtml = views.signupFormHtml(S.error);
    else formHtml = views.loginFormHtml(S.error);
    app().innerHTML = views.authShell(formHtml);
    const first =
      document.getElementById(
        S.authView === 'signup'
          ? 'su_name'
          : S.authView === 'forgot'
            ? 'fp_code'
            : S.authView === '2fa'
              ? 'login_code'
              : 'email',
      ) || document.getElementById('pin');
    if (first) first.focus();
    return;
  }

  let content;
  if (S.tab === 'dashboard') content = dashboard.dashboardHtml();
  else if (S.tab === 'reports') content = dashboard.reportsHtml();
  else if (S.tab === 'notifications') content = views.inboxView();
  else if (S.tab === 'family') content = views.familyView();
  else if (S.tab === 'subscriptions') content = views.subscriptionsView();
  else if (S.tab === 'budget') content = views.budgetView();
  else if (S.tab === 'settings') content = views.settingsView();
  else if (COLLECTIONS[S.tab]) content = views.tableView(S.tab);
  else content = views.tableView('expenses');

  // Deadlines sit above whatever screen is open: overdue first, then the next
  // 24 hours, then later today. The strip renders itself away when nothing is due.
  content = views.deadlineBannerHtml(deadlineItems(S.db && S.db.diary, Date.now())) + content;

  const active = document.activeElement;
  const focusKey = active && active.getAttribute ? active.getAttribute('data-q') || active.id : '';
  const caret = active && active.selectionStart ? active.selectionStart : 0;

  app().innerHTML = `<div class="shell" data-kind="${shell.currentKind()}">
      ${shell.sidebarHtml()}
      <div class="workarea">
        ${shell.topbarHtml(shell.titleFor(S.tab), views.headerSub())}
        <main id="main" class="content">${content}</main>
      </div>
    </div>
    ${shell.tabbarHtml()}
    ${S.bellOpen ? views.notificationsPanelHtml() : ''}
    ${S.update ? views.updateBannerHtml() : ''}`;

  if (focusKey) {
    const el = document.querySelector(`[data-q="${focusKey}"]`) || document.getElementById(focusKey);
    if (el && el.focus) {
      el.focus();
      try {
        el.setSelectionRange(caret, caret);
      } catch {
        /* not a text field */
      }
    }
  }
}

function closeBellOnOutside() {
  /* panel is re-rendered from state; nothing to clean up here */
}

function renderSyncBadge() {
  const el = document.getElementById('sync');
  if (!el) return;
  el.className = `sync ${S.sync}`;
  el.innerHTML = `<i></i>${S.sync === 'live' ? 'Live' : 'Sync'}`;
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  registerServiceWorker();
  if (!(await ensureShellStyles())) return;
  // The OAuth callbacks land on / with a short status flag instead of a message.
  try {
    const params = new URLSearchParams(window.location.search);
    const signin = params.get('signin');
    if (signin === 'failed') toast('That sign-in did not complete. Try again or use a password.');
    if (signin === 'expired') toast('That sign-in link expired. Start again.');
    if (signin === 'unverified') {
      toast('That account has no confirmed email address, so it cannot be linked to a planner. Confirm the address and try again.');
    }
    if (signin === 'denied') toast('Sign-in was cancelled in the browser.');
    // The drive connect flow comes back from the provider with a short status flag.
    const cloud = params.get('cloud');
    const why = params.get('why');
    const tag = why ? ` (${why})` : '';
    if (cloud === 'connected') toast('Drive connected — back up or restore from Settings');
    if (cloud === 'denied') toast(`The drive connection was cancelled${tag}`);
    if (cloud === 'failed') toast(`That drive could not be connected${tag}. Try again from Settings.`);
    // Calendar sync comes back with its own short status flag.
    const cal = params.get('calendar');
    if (cal === 'connected') toast('Calendar connected — tasks with a due time now appear in Google Calendar');
    if (cal === 'denied') toast(`The calendar connection was cancelled${tag}`);
    if (cal === 'failed') toast(`That calendar could not be connected${tag}. Try again from Settings.`);
    bootTab = params.get('tab') === 'settings' ? 'settings' : '';
    if (signin || cloud || cal || params.get('tab')) window.history.replaceState({}, '', window.location.pathname);
  } catch {
    /* no history support */
  }
  try {
    const status = await api.authStatus();
    // A brand-new deployment no longer forces the PIN setup screen: signing up
    // with an email is a normal first step, and the setup card is offered as a
    // link from the same page.
    S.configured = Boolean(status.configured);
    // Providers and the email sender are read by the sign-in screen itself, so they
    // have to be stored before the signed-out early return. They used to be assigned
    // only for a signed-in account, which meant "Continue with Google" could never
    // appear on the one screen that needs it.
    S.authProviders = status.providers || [];
    S.emailEnabled = Boolean(status.email);
    if (!status.user) return setView('login');
    S.me = status.user;
    S.pushPublicKey = status.push ? S.pushPublicKey : null;
    // The update check is a second round-trip that nothing on screen waits for, so
    // it runs after the planner is painted instead of in front of it.
    loadApp().then(async () => {
      await applyDeepLinkProfile();
      applyDeepLinkHash();
    });
    checkForUpdate().catch(() => {});
  } catch (err) {
    setView('login', `Cannot reach the planner API: ${err.message}`);
  }
}

async function loadApp() {
  const payload = await api.getState(0);
  S.locked = false;
  S.lockError = '';
  S.db = emptyDb();
  S.rev = 0;
  applyState(payload);
  S.settings = payload.settings || S.settings;
  // The server decides which profiles exist and what role this account holds in
  // each; the client only remembers the id it last viewed.
  S.profiles = payload.profiles || S.profiles || [];
  S.profile = payload.profile || null;
  if (S.profile) {
    S.profileId = S.profile.id;
    S.role = S.profile.role;
    S.space = S.profile.kind;
    api.setProfile(S.profile.id);
  }
  S.version = payload.version || S.version;
  S.knownNotifications = new Set((payload.notifications || []).map((n) => n.id));
  S.bootedAt = Date.now();
  S.view = 'app';
  S.sync = 'connecting';
  render();
  startRealtime();
  startPolling();
  // Paint first, then the work that only adds chrome: push registration touches
  // the service worker, the inbox is another request, and the announcement is a
  // text update. None of it may hold up the first frame.
  const after = (fn) => (window.requestIdleCallback ? window.requestIdleCallback(fn) : setTimeout(fn, 200));
  after(async () => {
    detectPush().catch(() => {});
    checkPendingNotifications(true).catch(() => {});
    announceProfile();
    ctxSafeLoadInbox();
    // A redirect (drive connect) asks for a screen; do it after the first frame.
    const wanted = bootTab;
    bootTab = '';
    if (wanted) {
      S.tab = wanted;
      if (wanted === 'settings') await loadSettingsData().catch(() => {});
      render();
    }
  });
}

/** Tell the service worker which profile is open, for discreet push text. */
function announceProfile() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((reg) => {
      const target = reg.active || navigator.serviceWorker.controller;
      if (target) target.postMessage({ type: 'profile', id: S.profileId });
    })
    .catch(() => {});
}

/** `/?profile=<id>` opens a notification in its own profile, after the server
 *  confirms this account is a member of it. */
async function applyDeepLinkProfile() {
  let wanted = '';
  try {
    wanted = new URLSearchParams(window.location.search).get('profile') || '';
  } catch {
    wanted = '';
  }
  if (!wanted || wanted === S.profileId) return;
  if (!(S.profiles || []).some((p) => p.id === wanted)) return;
  await switchProfile(wanted);
  try {
    window.history.replaceState({}, '', window.location.pathname);
  } catch {
    /* history is decorative here */
  }
}

/** `/#data` and `/#contacts` are the pages the Telegram bot links to. */
function applyDeepLinkHash() {
  const wanted = String(window.location.hash || '').replace(/^#/, '').toLowerCase();
  if (!wanted) return;
  const tab = wanted === 'data' || wanted === 'settings' ? 'settings' : wanted === 'contacts' ? 'contacts' : '';
  if (!tab) return;
  S.tab = tab;
  const ready = tab === 'settings' ? loadSettingsData().catch(() => {}) : Promise.resolve();
  ready.then(() => render());
  try {
    window.history.replaceState({}, '', window.location.pathname);
  } catch {
    /* history is decorative here */
  }
}

function ctxSafeLoadInbox() {
  loadInbox().catch(() => {});
}

/** Cross-profile inbox: every profile this account can read, grouped by profile. */
async function loadInbox() {
  const out = await api.inbox();
  S.inbox = out.notifications || [];
  if (out.profiles) {
    S.profiles = (S.profiles || []).map((p) => {
      const fresh = out.profiles.find((f) => f.id === p.id);
      return fresh ? { ...p, unread: fresh.unread } : p;
    });
  }
  return out;
}

function startRealtime() {
  if (events) events.close();
  events = api.connectEvents({
    since: S.rev,
    onRev: async () => {
      events = null;
      try {
        await refresh();
      } finally {
        startRealtime();
      }
    },
    onStatus: (status) => {
      S.sync = status === 'live' ? 'live' : 'connecting';
      renderSyncBadge();
    },
  });
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      await refresh();
    } catch (err) {
      // A locked/revoked session from another tab shows the lock screen here too.
      if (err && err.status === 401 && S.view === 'app' && !S.locked) lockNow();
    }
  }, 30000);
}

async function refresh() {
  const payload = await api.getState(S.rev);
  const before = S.rev;
  applyState(payload);
  const changed = S.rev !== before;
  // Settings pulls twelve endpoints of its own. Refetching them on every 30s
  // poll burned a dozen requests a tick for data that had not moved; the panel
  // is re-read when it is opened and whenever a change actually lands.
  if (S.tab === 'settings' && changed) await loadSettingsData();
  // A wake-up with no new revision used to tear down and rebuild the whole DOM,
  // which is what made long sessions feel like the app was freezing. Only repaint
  // when something actually changed.
  if (changed) render();
  if (changed) await checkPendingNotifications(false);
}

async function checkPendingNotifications(initial) {
  const fresh = (S.notifications || []).filter((n) => !S.knownNotifications.has(n.id));
  fresh.forEach((n) => S.knownNotifications.add(n.id));
  if (initial || !fresh.length) return;
  fresh.slice(0, 3).forEach((n) => showSystemNotification(n));
  render();
}

/* -------------------------------------------------------- system alerts */

async function showSystemNotification(note) {
  toast(`${note.title}`);
  if (window.AndroidBridge && typeof window.AndroidBridge.notify === 'function') {
    try {
      if (note.type === 'task_due' && typeof window.AndroidBridge.notifyReminder === 'function') {
        // Reminders belong on the heads-up channel, and the shell keeps the id so
        // the same deadline is never announced twice.
        window.AndroidBridge.notifyReminder(
          String(note.id || note.title),
          String(note.title),
          String(note.body || ''),
        );
      } else {
        window.AndroidBridge.notify(String(note.title), String(note.body || ''));
      }
      return;
    } catch {
      /* fall through to web notification */
    }
  }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(note.title, {
      body: note.body || '',
      tag: note.type || 'planner',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: '/' },
    });
  } catch {
    try {
      new Notification(note.title, { body: note.body || '', icon: '/icon-192.png' });
    } catch {
      /* notifications unavailable */
    }
  }
}

async function detectPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    S.pushEnabled = Boolean(sub);
  } catch {
    S.pushEnabled = false;
  }
}

async function enableNotifications() {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    toast('This browser cannot show notifications');
    return;
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    toast('Notification permission was not granted');
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const key = await api.pushKey();
    if (!key.publicKey) {
      toast('Push is not configured on the server');
      return;
    }
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: api.urlBase64ToUint8Array(key.publicKey),
      });
    }
    await api.subscribePush(sub.toJSON ? sub.toJSON() : sub);
    S.pushEnabled = true;
    toast('Mobile notifications enabled');
  } catch (err) {
    toast(`Could not enable notifications: ${err.message}`);
  }
  render();
}

async function disableNotifications() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await api.unsubscribePush(sub.endpoint);
      await sub.unsubscribe();
    }
    S.pushEnabled = false;
    toast('Notifications turned off on this device');
  } catch (err) {
    toast(`Could not turn notifications off: ${err.message}`);
  }
  render();
}

/**
 * A shell cached across a deploy names CSS and JS hashes that no longer exist, and
 * the result is an unstyled page (a wall of plain text and a giant pill where the
 * add button should be). Wait for the app stylesheet to load before probing, so a
 * slow WebView/CSS load does not trigger a false self-heal loop.
 */
async function ensureShellStyles() {
  const waitForStyles = () =>
    new Promise((resolve) => {
      const hasCss = () => {
        // In dev (Vite) styles may be injected; in prod we have a /assets/*.css link.
        const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
        if (!links.length) return true;
        return links.some((l) => {
          try {
            return l.sheet && l.sheet.cssRules && l.sheet.cssRules.length > 0;
          } catch {
            return false;
          }
        });
      };
      if (hasCss()) return resolve(true);
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 4000);
      const check = () => {
        if (hasCss()) {
          clearTimeout(timer);
          finish(true);
        }
      };
      document.querySelectorAll('link[rel="stylesheet"]').forEach((l) => {
        l.addEventListener('load', check, { once: true });
        l.addEventListener('error', () => {}, { once: true });
      });
      const poll = setInterval(() => {
        if (done) return clearInterval(poll);
        check();
      }, 150);
      if (document.readyState === 'complete') check();
      else window.addEventListener('load', check, { once: true });
    });

  const stylesReady = await waitForStyles();
  const probe = document.createElement('div');
  probe.className = 'btn';
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:absolute;left:-9999px;top:0';
  document.body.appendChild(probe);
  const radius = getComputedStyle(probe).borderRadius || '';
  probe.remove();

  if (radius && radius !== '0px' && radius !== '0') {
    sessionStorage.removeItem('ffp-style-reload');
    return true;
  }
  if (!stylesReady && sessionStorage.getItem('ffp-style-reload') !== '1') {
    sessionStorage.setItem('ffp-style-reload', '1');
    location.replace(`${location.pathname}?reload=${Date.now()}`);
    return false;
  }
  if (sessionStorage.getItem('ffp-style-reload') === '1') return true;
  sessionStorage.setItem('ffp-style-reload', '1');
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((reg) => reg.unregister()));
  } catch {
    /* registrations are best effort */
  }
  try {
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    /* cache storage is best effort */
  }
  location.replace(`${location.pathname}?reload=${Date.now()}`);
  return false;
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* offline support is optional */
    });
  });
}

/* ---------------------------------------------------------------- events */

let hiddenAt = 0;
let dirtyWhileHidden = false;

/**
 * Leaving the app locks the planner. Backgrounding, switching apps or swiping it
 * away all end here, so whoever picks the phone up next gets the lock screen and
 * no loaded data — closing the app alone used to leave it unlocked until the
 * inactivity timer happened to expire.
 */
function onAppHidden() {
  hiddenAt = Date.now();
  if (S.view !== 'app' || S.locked) return;
  if (!S.lockMinutes) {
    // Auto-lock explicitly switched off: keep the data, but still drop what is on
    // screen so the app-switcher thumbnail is not a copy of the finances.
    S.bellOpen = false;
    return;
  }
  lockNow();
}

// Called by the Android shell from onPause, which is reliable where a WebView does
// not always deliver visibilitychange.
window.__plannerHide = onAppHidden;
window.addEventListener('pagehide', onAppHidden);

function onAppVisible() {
  if (S.view !== 'app') return;
  if (S.locked) {
    // Going Home locks the planner, and the lock screen is painted while the app
    // is still in the background. A prompt opened then is torn down by the system
    // on the way back, so it is asked for here, on the screen actually being
    // looked at. autoPromptBiometric() only fires once per lock.
    autoPromptBiometric();
    return;
  }
  if (S.lockMinutes && Date.now() - lastActive > S.lockMinutes * 60000) return lockNow();
  if (dirtyWhileHidden) {
    dirtyWhileHidden = false;
    render();
  }
  hiddenAt = 0;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) onAppHidden();
  else onAppVisible();
});

document.addEventListener('DOMContentLoaded', () => {
  armAutoLock();
  boot();
  const banner = document.getElementById('installhint');
  if (banner) banner.addEventListener('click', () => installApp());
});

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredPrompt = event;
});

async function installApp() {
  if (window.AndroidBridge) {
    toast('You are already using the Android app');
    return;
  }
  if (deferredPrompt) {
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    return;
  }
  toast('Use your browser menu → "Install app" / "Add to Home screen"');
}

/**
 * The clock dial gets its own layer, not the shared modal slot: the form is itself
 * in that slot, so clearing it would close the form the time is being set for.
 */
function clockSlot() {
  let slot = document.getElementById('clocksheet');
  if (!slot) {
    slot = document.createElement('div');
    slot.id = 'clocksheet';
    document.body.appendChild(slot);
  }
  return slot;
}

/**
 * Moves only what a new minute changes: the lit mark, the lit label, the hand and
 * the minute in the header. Rebuilding the sixty marks on every tap made the dial
 * stutter in the phone's WebView, so the marks are built once and then repainted.
 */
function paintMinute(value) {
  const slot = document.getElementById('clocksheet');
  if (!slot) return;
  const marks = slot.querySelectorAll('.tick');
  if (marks[value]) {
    const old = slot.querySelector('.tick.on');
    if (old) old.classList.remove('on');
    marks[value].classList.add('on');
  }
  slot.querySelectorAll('.lbl').forEach((label, index) => {
    label.classList.toggle('on', index * 5 === value);
  });
  const hand = slot.querySelector('.hand');
  if (hand) hand.style.transform = `rotate(${value * 6}deg)`;
  const part = slot.querySelector('.clockpart[data-mode="minute"]');
  if (part) part.textContent = String(value).padStart(2, '0');
}

/** Paints the clock dial over the form and wires the minute ring. */
function renderClock() {
  if (!S.clock) return;
  const slot = clockSlot();
  slot.innerHTML = views.clockHtml(S.clock.hour, S.clock.minute, S.clock.mode);
  const face = slot.querySelector('.face');
  if (!face || face.getAttribute('data-mode') !== 'minute') return;
  // The ring reads the angle of the finger, so every minute is reachable: a tap
  // picks one, and a drag slides the hand round without lifting.
  let dragging = false;
  const pick = (event) => {
    if (!S.clock) return;
    const box = face.getBoundingClientRect();
    const dx = event.clientX - (box.left + box.width / 2);
    const dy = event.clientY - (box.top + box.height / 2);
    if (Math.hypot(dx, dy) < box.width * 0.1) return;
    let angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    if (angle < 0) angle += 360;
    const minute = Math.round(angle / 6) % 60;
    if (minute === S.clock.minute) return;
    S.clock.minute = minute;
    paintMinute(minute);
  };
  face.addEventListener('pointerdown', (event) => {
    if (event.target.closest('[data-act]')) return;
    dragging = true;
    face.classList.add('drag');
    try {
      face.setPointerCapture(event.pointerId);
    } catch (error) {
      // No pointer capture: the drag still works while the finger stays on the face.
    }
    pick(event);
  });
  face.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    event.preventDefault();
    pick(event);
  });
  const stopDrag = () => {
    dragging = false;
    face.classList.remove('drag');
  };
  face.addEventListener('pointerup', stopDrag);
  face.addEventListener('pointercancel', stopDrag);
}

/** Closes only the dial; the form underneath stays exactly as it was. */
function closeClock() {
  S.clock = null;
  const slot = document.getElementById('clocksheet');
  if (slot) slot.innerHTML = '';
}

document.addEventListener('click', async (event) => {
  if (event.target.classList && event.target.classList.contains('modal') && !event.target.closest('[data-stop]')) {
    // A tap on the dial's backdrop closes the dial only, never the form under it.
    if (event.target.closest('#clocksheet')) {
      closeClock();
      return undefined;
    }
    document.getElementById('modal').innerHTML = '';
    return;
  }
  if (S.bellOpen && !event.target.closest('.bellpanel') && !event.target.closest('[data-act="bell"]')) {
    S.bellOpen = false;
    render();
  }

  const target = event.target.closest('[data-act],[data-tab],[data-sort]');
  if (!target) return;

  if (target.hasAttribute('data-tab')) {
    S.tab = target.getAttribute('data-tab');
    S.bellOpen = false;
    S.drawer = false;
    if (S.tab === 'settings') await loadSettingsData();
    if (S.tab === 'notifications') loadInbox().catch(() => {});
    window.scrollTo(0, 0);
    render();
    return;
  }

  if (target.hasAttribute('data-sort')) {
    const collection = target.getAttribute('data-ek');
    const key = target.getAttribute('data-sort');
    const current = S.sort[collection];
    S.sort[collection] = { k: key, dir: current && current.k === key ? -current.dir : 1 };
    render();
    return;
  }

  const act = target.getAttribute('data-act');
  const collection = target.getAttribute('data-ek');
  const id = target.getAttribute('data-id');

  if (act === 'copy-recovery') {
    const code = target.getAttribute('data-code') || '';
    if (navigator.clipboard) navigator.clipboard.writeText(code).then(() => toast('Copied'), () => toast('Copy failed'));
    else toast('Copy failed');
    return;
  }

  if (act === 'close') {
    if (target.classList.contains('modal') && event.target !== target) return;
    document.getElementById('modal').innerHTML = '';
    return;
  }
  event.preventDefault();

  switch (act) {
    case 'alerts':
      S.alertsOpen = !S.alertsOpen;
      return render();
    case 'theme':
      applyTheme(target.getAttribute('data-theme') || (S.theme === 'dark' ? 'light' : 'dark'));
      return render();
    case 'space': {
      const want = target.getAttribute('data-space') || 'family';
      const found = (S.profiles || []).find((p) => p.kind === want);
      return switchProfile(found ? found.id : S.profileId);
    }
    case 'space-cycle':
      return cycleProfile();
    case 'profile':
      return switchProfile(target.getAttribute('data-profile'));
    case 'drawer':
      S.drawer = !S.drawer;
      return render();
    case 'backup':
      return encryptedBackup();
    case 'backup-plain': {
      const payload = { exportedAt: new Date().toISOString(), profile: S.profile, settings: S.settings, data: S.db };
      download(
        `Family_Finance_Planner_${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(payload, null, 2),
        'application/json',
      );
      return undefined;
    }
    case 'download-csv': {
      download(`Family_Finance_Planner_${new Date().toISOString().slice(0, 10)}.csv`, csvAll(), 'text/csv;charset=utf-8');
      toast('CSV downloaded');
      return undefined;
    }
    case 'help': {
      const el = document.getElementById('modal');
      if (el) {
        el.innerHTML = `<div class="modal" data-stop="1"><div class="card" style="max-width:520px;margin:12vh auto" data-stop="1">
          <h2>Help</h2>
          <p class="mut">Every book has the same controls: <b>+ Add</b> opens a form, the search box filters the table, and the arrows on a column header sort it.</p>
          <ul class="hint mut" style="padding-left:18px">
            <li><b>Family / Mine</b> at the top switches books. Family is shared, Mine is private to you.</li>
            <li><b>Bell</b> shows alerts; the server raises them for bills, renewals, tasks and birthdays.</li>
            <li><b>Export</b> in a module downloads that table as CSV; Settings → Data downloads everything.</li>
            <li><b>Telegram</b> alerts are optional and only go to a chat you link in Settings.</li>
            <li><b>Lock</b> in the drawer clears the screen until your PIN or password is entered again.</li>
          </ul>
          <div class="tools"><button class="btn g" data-act="close-modal">Close</button></div></div></div>`;
      }
      return undefined;
    }
    case 'close-modal': {
      const el = document.getElementById('modal');
      if (el) el.innerHTML = '';
      return undefined;
    }
    case 'restore-backup':
      return restoreFromFile();
    case 'inbox-filter':
      S.inboxFilter = target.getAttribute('data-profile') || '';
      return render();
    case 'goto-profile': {
      const profileId = target.getAttribute('data-profile');
      const tab = target.getAttribute('data-tab') || 'dashboard';
      if (profileId && profileId !== S.profileId) {
        S.tab = tab;
        return switchProfile(profileId);
      }
      S.tab = tab;
      return render();
    }
    case 'dismiss-update':
      S.update = null;
      return render();
    case 'role-set':
      return changeRole(target.getAttribute('data-id'), target.value);
    case 'bell-page':
      S.tab = 'notifications';
      S.bellOpen = false;
      loadInbox().catch(() => {});
      return render();
    case 'top':
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return undefined;
    case 'lock':
    case 'locknow':
      return lockNow();
    case 'save-lock': {
      const seconds = Number(document.getElementById('s_lock_custom').value);
      if (!Number.isFinite(seconds) || seconds < 15 || seconds > 86400) return toast('Use 15 to 86400 seconds');
      S.lockMinutes = Math.round((seconds / 60) * 100) / 100;
      lastActive = Date.now();
      try {
        localStorage.setItem(LOCK_KEY, String(S.lockMinutes));
      } catch {
        /* storage blocked */
      }
      toast(`Auto-lock after ${Math.round(seconds)}s`);
      return render();
    }
    case 'invite':
      await guard(async () => {
        const out = await api.createInvite();
        S.invite = out;
        render();
        toast('Invite code created');
      });
      return undefined;
    case 'member-del': {
      if (!confirm('Remove this member? Their personal and office books are deleted and they are signed out everywhere.')) return undefined;
      await guard(async () => {
        await api.removeMember(id);
        await loadSettingsData();
        render();
        toast('Member removed');
      });
      return undefined;
    }
    case 'lock-key': {
      const field = document.getElementById('lockpin');
      if (!field) return undefined;
      const key = String(el.dataset.key || '');
      if (key === 'back') field.value = field.value.slice(0, -1);
      else if (key === 'clear') field.value = '';
      else field.value = (field.value + key).slice(0, 12);
      updateLockDots(field.value.length);
      return undefined;
    }
    case 'lock-forgot':
      if (!confirm('Sign out and reset your PIN? You can sign in again with your email and password.')) return undefined;
      await guard(async () => {
        await api.logout().catch(() => {});
        S.locked = false;
        S.view = 'login';
        S.authView = 'forgot';
        S.authEmailSent = false;
        S.error = '';
        render();
      });
      return undefined;
    case 'time-clear': {
      const box = target.closest('.timepick');
      if (box) {
        const hidden = box.querySelector('input[type="hidden"]');
        if (hidden) hidden.value = '';
        const shown = box.querySelector('.timeval');
        if (shown) shown.textContent = 'Set time';
      }
      return undefined;
    }
    case 'time-open': {
      const id = target.getAttribute('data-for');
      const box = target.closest('.timepick');
      const hidden = box && box.querySelector('input[type="hidden"]');
      const cur = hidden && /^([01]\d|2[0-3]):[0-5]\d$/.test(hidden.value) ? hidden.value : '';
      // Open on the hour when no time is set yet, so the first tap is the hour.
      S.clock = {
        id,
        hour: cur ? Number(cur.slice(0, 2)) : 12,
        minute: cur ? Number(cur.slice(3)) : 0,
        mode: cur ? 'minute' : 'hour',
      };
      renderClock();
      return undefined;
    }
    case 'clock-part': {
      if (S.clock) {
        S.clock.mode = target.getAttribute('data-mode') === 'hour' ? 'hour' : 'minute';
        renderClock();
      }
      return undefined;
    }
    case 'clock-pick': {
      if (S.clock) {
        const v = Number(target.getAttribute('data-v')) || 0;
        if (S.clock.mode === 'hour') {
          S.clock.hour = v;
          S.clock.mode = 'minute';
        } else {
          S.clock.minute = v;
        }
        renderClock();
      }
      return undefined;
    }
    case 'clock-ok': {
      if (S.clock) {
        const { id, hour, minute } = S.clock;
        const text = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
        const hidden = document.getElementById(id);
        if (hidden) hidden.value = text;
        const shown = document.querySelector(`[data-act="time-open"][data-for="${id}"] .timeval`);
        if (shown) shown.textContent = text;
        closeClock();
      }
      return undefined;
    }
    case 'clock-cancel':
      closeClock();
      return undefined;
    case 'lock-pin-mode':
      // The keypad is the fallback, so it is asked for rather than shown. The
      // automatic prompt has already had its one attempt by the time this link
      // is visible.
      S.lockPinMode = true;
      return render();
    case 'lock-password': {
      const form = document.getElementById('lockpwfrm');
      if (form) form.style.display = 'block';
      const email = document.getElementById('lockemail');
      if (email) email.focus();
      return undefined;
    }
    case 'clear-data':
      if (!confirm('Delete every contact, bill, expense, policy, task and document in all books? Accounts and settings stay.')) return undefined;
      await guard(async () => {
        await api.clearData();
        S.rev = 0;
        await refresh();
        toast('All data cleared');
      });
      return undefined;
    case 'sample-data':
      if (!confirm('Replace everything with the starter sample data?')) return undefined;
      await guard(async () => {
        await api.sampleData();
        S.rev = 0;
        await refresh();
        toast('Sample data loaded');
      });
      return undefined;
    case 'bell':
      S.bellOpen = !S.bellOpen;
      return render();
    case 'note-read':
      await api.markRead(null);
      S.unread = 0;
      S.notifications = S.notifications.map((n) => ({ ...n, read_at: n.read_at || Date.now() }));
      S.profiles = (S.profiles || []).map((p) =>
        p.id === S.profileId ? { ...p, unread: 0 } : p,
      );
      loadInbox().catch(() => {});
      return render();
    case 'push-settings':
      S.bellOpen = false;
      S.tab = 'settings';
      await loadSettingsData();
      return render();
    case 'goto':
      S.tab = target.getAttribute('data-tab') || 'dashboard';
      S.bellOpen = false;
      if (S.tab === 'settings') await loadSettingsData();
      window.scrollTo(0, 0);
      return render();
    case 'template':
      download(
        `${COLLECTIONS[collection].label.replace(/\W+/g, '_')}_Template.csv`,
        csvTemplate(collection),
        'text/csv;charset=utf-8',
      );
      toast('Template downloaded - fill it in and import it back');
      return undefined;
    case 'signup':
      S.authView = 'signup';
      S.error = '';
      return render();
    case 'tosignup':
      S.authView = 'signup';
      S.error = '';
      return render();
    case 'forgot':
      S.authView = 'forgot';
      S.authEmailSent = false;
      S.error = '';
      return render();
    case 'auth-method':
      S.authMethod = id === 'pin' ? 'pin' : 'email';
      S.error = '';
      return render();
    case 'oauth':
      await guard(async () => {
        const out = await api.oauthStart(id);
        if (!out || !out.url) throw new Error('The sign-in page could not be opened');
        // The provider page must not run inside the WebView: the session cookie it
        // would set belongs to the browser that opened it, not to the app, and
        // Google blocks its sign-in page in an embedded WebView outright. Open the
        // system browser and come back through the app link on
        // /api/auth/oauth/finish.
        const bridge = window.AndroidBridge;
        if (bridge && typeof bridge.openExternal === 'function' && bridge.openExternal(out.url)) {
          toast('Finish signing in in your browser, then come back to the app.');
          return;
        }
        window.location.href = out.url;
      });
      return undefined;
    case 'setup':
      return setView('setup');
    case 'tosignin':
    case 'back-to-login':
      S.authView = 'login';
      S.error = '';
      return render();
    case 'save-password':
      return savePassword();
    case 'save-name':
      await guard(async () => {
        const name = document.getElementById('ac_name').value.trim();
        if (!name) return toast('Enter a name');
        const out = await api.renameAccount(name);
        S.me.name = out.name;
        // The member table and the "named" rows elsewhere read from the loaded
        // profile, so refresh it instead of leaving the old name on screen.
        await loadSettingsData();
        S.me.name = out.name;
        render();
        toast('Name updated');
      });
      return undefined;
    case '2fa-start':
      await guard(async () => {
        const out = await api.startTwoFactor();
        S.security = { ...(S.security || {}), twoFactor: false, setup: { secret: out.secret, uri: out.uri } };
        render();
      });
      return undefined;
    case '2fa-enable':
      await guard(async () => {
        const code = document.getElementById('ac_totp').value.trim();
        const out = await api.enableTwoFactor(code);
        // Merge, then reload: assigning a fresh object dropped email/role/encryption
        // until the next visit to Settings.
        S.security = { ...(S.security || {}), twoFactor: true, hasRecovery: true, setup: null };
        await loadSettingsData();
        render();
        showRecoveryCode(out && out.recoveryCode, 'Two-factor is on. Save this recovery code.');
      });
      return undefined;
    case '2fa-off':
      await guard(async () => {
        const code = document.getElementById('ac_totp').value.trim();
        if (!confirm('Turn off two-factor for this account?')) return;
        await api.disableTwoFactor(code);
        S.security = { ...(S.security || {}), twoFactor: false, setup: null };
        render();
        toast('Two-factor turned off');
      });
      return undefined;
    case 'tg-link':
      await guard(async () => {
        const out = await api.telegramLinkCode();
        S.telegramCode = out.code;
        render();
      });
      return undefined;
    case 'tg-unlink':
      await guard(async () => {
        await api.telegramUnlink();
        S.telegramCode = '';
        S.telegram = await api.telegramState(true).catch(() => ({ configured: false }));
        render();
        toast('This chat will not receive planner alerts any more');
      });
      return undefined;
    case 'tg-preview':
      await guard(async () => {
        const choice = document.getElementById('tg_preview').value;
        await api.telegramPrefs(choice);
        // Keep the webhook line visible: dropping it here used to make the
        // "bot is not connected" warning disappear until Settings was reopened.
        S.telegram = await api.telegramState(true).catch(() => S.telegram);
        render();
        toast(choice === 'detailed' ? 'Alerts will include amounts' : 'Alerts will show a generic preview');
      });
      return undefined;
    case 'tg-webhook':
      await guard(async () => {
        await api.telegramRegisterWebhook();
        S.telegram = await api.telegramState(true).catch(() => S.telegram);
        render();
        toast('The bot is now connected to this website');
      }, 'Telegram refused the webhook');
      return undefined;
    case 'bio-unlock': {
      // The Android shell asks the system for a fingerprint/face check and calls
      // back into the page. Three things keep this from becoming a bypass:
      //   1. only one prompt can be outstanding at a time (settled/timer);
      //   2. a pass still has to be confirmed against the live server session, so
      //      a revoked session cannot be unlocked with a finger;
      //   3. nothing is painted until that check succeeds, and any answer other
      //      than "ok" leaves the lock screen exactly as it was.
      const bridge = window.AndroidBridge;
      if (!bridge || typeof bridge.promptBiometric !== 'function') {
        return toast('Biometric unlock is not available on this device');
      }
      if (window.__plannerBiometric) {
        return toast('Waiting for the fingerprint prompt');
      }
      let settled = false;
      let timer = 0;
      const finish = async (ok) => {
        if (settled) return;
        settled = true;
        window.__plannerBiometric = null;
        if (timer) clearTimeout(timer);
        if (!ok) {
          S.lockError = lockFailureMessage('cancelled');
          render();
          return;
        }
        let status = null;
        try {
          status = await api.authStatus();
        } catch {
          // Offline or the server is unreachable: fail closed, keep the lock, and
          // offer the PIN. Sending somebody to the sign-in screen on a dropped
          // signal would lose the session for no reason.
          S.lockError = lockFailureMessage('offline');
          render();
          return;
        }
        if (!status || !status.user) {
          // The session really ended (signed out elsewhere, expired, revoked). Do
          // not repaint the planner from a stale in-memory state.
          S.locked = false;
          S.lockError = '';
          S.db = emptyDb();
          setView('login', 'Your session ended. Sign in again.');
          return;
        }
        S.lockError = '';
        S.locked = false;
        lastActive = Date.now();
        await loadApp();
      };
      window.__plannerBiometric = finish;
      // A prompt that never answers (destroyed activity, sensor wedged) must fall
      // back to the PIN instead of leaving a dead lock screen.
      timer = setTimeout(() => {
        finish(false);
        S.lockError = lockFailureMessage('timeout');
        render();
      }, 90_000);
      try {
        if (bridge.promptBiometric() === false) {
          settled = true;
          clearTimeout(timer);
          window.__plannerBiometric = null;
          S.lockError = lockFailureMessage('no-credential');
          render();
        }
      } catch {
        settled = true;
        clearTimeout(timer);
        window.__plannerBiometric = null;
        toast('Biometric unlock is not available');
      }
      return undefined;
    }
    case 'cloud-link':
      await guard(async () => {
        const out = await api.cloudLinkStart(id);
        if (out && out.url) window.location.href = out.url;
      });
      return undefined;
    case 'calendar-link':
      await guard(async () => {
        const out = await api.calendarSyncLink();
        if (out && out.url) window.location.href = out.url;
      });
      return undefined;
    case 'calendar-unlink':
      if (!confirm('Disconnect Google Calendar? Sync stops and the stored token is revoked. Events already in the calendar are left alone.')) return undefined;
      await guard(async () => {
        await api.calendarSyncUnlink();
        await loadSettingsData();
        render();
        toast('Calendar disconnected — existing events were left in place');
      });
      return undefined;
    case 'calendar-detail':
      await guard(async () => {
        await api.calendarSyncDetail(el.checked === true || el.dataset.on === '1');
        await loadSettingsData();
        render();
      });
      return undefined;
    case 'cloud-unlink':
      await guard(async () => {
        await api.cloudUnlink(id);
        await loadSettingsData();
        render();
        toast('Drive unlinked');
      });
      return undefined;
    case 'cloud-upload':
      await guard(async () => {
        const out = await api.cloudBackupNow(id);
        await loadSettingsData();
        render();
        toast(`Backed up ${out.records} records (${out.filename})`);
      }, 'The backup did not complete');
      return undefined;
    case 'backup-save':
      await guard(async () => {
        const provider = document.getElementById('backup_provider').value || null;
        const enabled = Boolean(document.getElementById('backup_on').checked);
        const frequency = document.getElementById('backup_freq').value;
        const keep = Number(document.getElementById('backup_keep').value) || 7;
        await api.cloudSaveSettings({ provider, enabled, frequency, keep });
        await loadSettingsData();
        render();
        toast(enabled ? `Automatic backup on (${frequency}, keeping ${keep})` : 'Automatic backup off');
      }, 'Could not save the schedule');
      return undefined;
    case 'cloud-list':
      await guard(async () => {
        const out = await api.cloudBackups(id);
        S.backupFiles = { ...(S.backupFiles || {}), [id]: out.files || [] };
        S.backupFilesFor = id;
        render();
      }, 'Could not read the drive');
      return undefined;
    case 'cloud-restore': {
      const provider = String(target.dataset.provider || S.backupFilesFor || '');
      const fileId = String(target.dataset.file || '');
      const name = String(target.dataset.name || 'this backup');
      if (!fileId) return undefined;
      if (
        !confirm(
          `Restore ${name}?\n\nRecords in the backup are merged by id: matching rows are replaced, everything else is left alone. This cannot be undone, so take a backup first if you are unsure.`,
        )
      ) {
        return undefined;
      }
      await guard(async () => {
        const out = await api.cloudRestore(provider, fileId);
        await loadSettingsData();
        // A restore writes rows the client has never seen, so take a full copy
        // instead of merging deltas from the old revision.
        const payload = await api.getState(0);
        S.db = emptyDb();
        S.rev = 0;
        applyState(payload);
        render();
        toast(`Restored ${out.records} records`);
      }, 'The restore did not complete');
      return undefined;
    }
    case 'recovery-new':
      await guard(async () => {
        const out = await api.newRecoveryCode();
        S.security = { ...(S.security || {}), hasRecovery: true };
        render();
        showRecoveryCode(out && out.recoveryCode, 'Your previous recovery code no longer works.');
      });
      return undefined;
    case 'ai-add':
      return addAi();
    case 'ai-test':
      await guard(async () => {
        const out = await api.testAiConnection(id);
        toast(`AI replied: ${out.reply}`);
      });
      return undefined;
    case 'ai-del':
      if (!confirm('Remove this AI connection?')) return undefined;
      await guard(async () => {
        await api.deleteAiConnection(id);
        await loadSettingsData();
        render();
        toast('Connection removed');
      });
      return undefined;
    case 'drive-del':
      if (!confirm('Delete this file permanently?')) return undefined;
      await guard(async () => {
        await api.deleteFile(id);
        await loadSettingsData();
        render();
        toast('File deleted');
      });
      return undefined;
    case 'scan':
      return scanCurrentForm();
    case 'add':
      return openForm(collection, {}, true);
    case 'addsheet':
      document.getElementById('modal').innerHTML = views.addSheetHtml();
      return undefined;
    case 'addone': {
      document.getElementById('modal').innerHTML = views.quickEntryHtml();
      const amount = document.getElementById('q_amount');
      if (amount) amount.focus();
      return undefined;
    }
    case 'addimport':
      document.getElementById('modal').innerHTML = '';
      return importFile('expenses');
    case 'edit': {
      const row = (S.db[collection] || []).find((r) => r.id === id);
      if (row) openForm(collection, row, false);
      return undefined;
    }
    case 'del': {
      if (!confirm('Delete this row?')) return undefined;
      await guard(async () => {
        await api.deleteRecord(collection, id);
        await refresh();
        toast('Deleted');
      });
      return undefined;
    }
    case 'done': {
      const status = collection === 'diary' ? 'Completed' : 'Paid';
      await guard(async () => {
        await api.updateRecord(collection, id, { status });
        await refresh();
        toast(`Marked ${status}`);
      });
      return undefined;
    }
    case 'pg':
      S.page[collection] = (S.page[collection] || 0) + Number(target.getAttribute('data-d'));
      return render();
    case 'csv':
      download(`${COLLECTIONS[collection].label.replace(/\W+/g, '_')}.csv`, csvOf(collection), 'text/csv;charset=utf-8');
      return undefined;
    case 'impcsv':
      return importFile(collection);
    case 'saveset':
      return saveSettings();
    case 'ics': {
      const out = buildICS();
      download(calendarFileName(), out.text, 'text/calendar;charset=utf-8');
      toast(`${out.count} events prepared`);
      return undefined;
    }
    case 'ics-copy': {
      if (!S.calendarFeed) return undefined;
      try {
        await navigator.clipboard.writeText(S.calendarFeed);
        toast('Calendar URL copied');
      } catch {
        // Clipboard access can be refused outside a secure context; showing the
        // URL is still enough for the user to copy it by hand.
        window.prompt('Copy this calendar URL', S.calendarFeed);
      }
      return undefined;
    }
    case 'ics-rotate':
      if (!confirm('Create a new calendar URL? Calendars still using the old address stop updating until you add the new one.')) {
        return undefined;
      }
      await guard(async () => {
        const out = await api.rotateCalendarFeed(S.profileId);
        S.calendarFeed = out.url || '';
        render();
        toast('New calendar URL created');
      });
      return undefined;
    case 'backup': {
      const payload = { exportedAt: new Date().toISOString(), settings: S.settings, data: S.db };
      download(`Family_Finance_Planner_Backup_${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 2), 'application/json');
      return undefined;
    }
    case 'reset':
      if (!confirm('Replace everything with the original starter data? Your changes will be lost.')) return undefined;
      await guard(async () => {
        await api.resetData();
        await refresh();
        toast('Data reset');
      });
      return undefined;
    case 'change-pin':
      return changePin();
    case 'revoke-sessions':
      if (!confirm('Sign out every device, including this one?')) return undefined;
      await guard(async () => {
        await api.revokeAllSessions();
        setView('login', 'All devices were signed out.');
      });
      return undefined;
    case 'logout':
      await api.logout().catch(() => {});
      // A signed-out phone has no session to ask with, so the shell's 15-minute
      // check is switched off here rather than left ticking.
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.stopAlerts === 'function') {
          window.AndroidBridge.stopAlerts();
        }
      } catch {
        /* browser, or no shell */
      }
      alertsArmed = false;
      if (events) events.close();
      if (pollTimer) clearInterval(pollTimer);
      setView('login');
      return undefined;
    case 'push-on':
      // The Android app asks for the notification permission itself and uses its own
      // bridge, so the web-push subscription would fail there for no benefit.
      if (window.AndroidBridge && typeof window.AndroidBridge.notify === 'function') {
        toast('This phone shows planner alerts through the app — nothing to enable here');
        return undefined;
      }
      return enableNotifications();
    case 'push-off':
      if (window.AndroidBridge) {
        toast('Turn alerts off in Android settings → Apps → Family Planner → Notifications');
        return undefined;
      }
      return disableNotifications();
    case 'push-test':
      if (window.AndroidBridge && typeof window.AndroidBridge.notify === 'function') {
        try {
          window.AndroidBridge.notify('Family Planner test alert', 'This is how a bill or renewal reminder arrives on this phone.');
          toast('Test notification sent to the tray');
        } catch {
          toast('The app could not post a notification on this phone');
        }
        return undefined;
      }
      await guard(async () => {
        const res = await api.testPush();
        toast(res.sent ? `Test sent to ${res.sent} device(s)` : 'No device is subscribed yet');
      });
      return undefined;
    case 'install':
      return installApp();
    default:
      return undefined;
  }
});

/*
 * Typing used to repaint the whole shell — sidebar, top bar, tables — on every
 * keystroke. The query is kept immediately (so it survives a tab switch) and the
 * repaint is coalesced to one per frame burst.
 */
let searchPaint = 0;
function paintSearchSoon() {
  if (searchPaint) return;
  searchPaint = requestAnimationFrame(() => {
    searchPaint = 0;
    render();
  });
}

document.addEventListener('input', (event) => {
  const el = event.target;
  if (el.hasAttribute && el.hasAttribute('data-q')) {
    const collection = el.getAttribute('data-q');
    S.q[collection] = el.value;
    S.page[collection] = 0;
    paintSearchSoon();
  } else if (el.id === 'gsearch') {
    S.q[S.tab] = el.value;
    paintSearchSoon();
  }
});

document.addEventListener('change', async (event) => {
  const el = event.target;
  if (el && el.type === 'file' && el.hasAttribute && el.hasAttribute('data-file-field')) {
    if (!el.files || !el.files.length) return;
    await guard(async () => {
      const file = await uploadFromInput(el);
      toast(`${file.name} attached`);
    });
    return;
  }
  if (el && el.id === 's_lock') {
    S.lockMinutes = Number(el.value) || 0;
    lastActive = Date.now();
    try {
      localStorage.setItem(LOCK_KEY, String(S.lockMinutes));
    } catch {
      /* storage blocked */
    }
    toast(S.lockMinutes ? `Auto-lock after ${S.lockMinutes} min` : 'Auto-lock is off');
    return;
  }
  if (!el.hasAttribute || !el.hasAttribute('data-f')) return;
  const key = el.getAttribute('data-f');
  if (key === 'rel') {
    S.filter.rel = el.value;
    S.page.contacts = 0;
  } else {
    S.filter[key] = el.value;
    S.page[key] = 0;
  }
  render();
});  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (form.id === 'loginfrm') {
      event.preventDefault();
      const email = document.getElementById('email').value.trim();
      const password = document.getElementById('password').value;
      if (!email || !password) return toast('Enter your email and password');
      await guard(async () => {
        const out = await api.login({ email, password });
        if (out && out.twoFactor) {
          S.pendingLogin = { email, password };
          S.authView = '2fa';
          S.error = '';
          return render();
        }
        S.error = '';
        await loadApp();
      }, 'Email or password is incorrect');
    } else if (form.id === 'pinfrm') {
      event.preventDefault();
      const pin = document.getElementById('pin').value.trim();
      if (!pin) return toast('Enter the family PIN');
      await guard(async () => {
        const out = await api.login({ pin });
        if (out && out.twoFactor) {
          S.pendingLogin = { pin };
          S.authView = '2fa';
          S.error = '';
          return render();
        }
        S.error = '';
        await loadApp();
      }, 'Incorrect PIN');
    } else if (form.id === 'otpfrm') {
      event.preventDefault();
      const email = document.getElementById('fp_email').value.trim();
      if (!email) return toast('Enter your email');
      await guard(async () => {
        await api.requestOtp(email);
        S.authEmail = email;
        S.authEmailSent = true;
        S.error = '';
        render();
        toast('Check your email for the code');
      });
    } else if (form.id === 'otpresetfrm') {
      event.preventDefault();
      const code = document.getElementById('fp_otp').value.trim();
      const password = document.getElementById('fp_newpass').value;
      if (code.length !== 6) return toast('Enter the six-digit code');
      await guard(async () => {
        await api.resetWithOtp(S.authEmail, code, password);
        S.error = '';
        S.authEmailSent = false;
        S.authView = 'login';
        toast('Password reset. Sign in with the new password.');
        render();
      });
    } else if (form.id === 'recoverfrm') {
      event.preventDefault();
      const code = document.getElementById('fp_code').value.trim();
      const pin = document.getElementById('fp_pin').value.trim();
      if (!code) return toast('Enter your recovery code');
      if (!/^\d{4,12}$/.test(pin)) return toast('The new PIN must be 4-12 digits');
      await guard(async () => {
        const out = await api.recoverPin(code, pin);
        S.error = '';
        S.authView = 'login';
        render();
        showRecoveryCode(out && out.recoveryCode, 'PIN reset. Save your new recovery code.');
      });
    } else if (form.id === 'totploginfrm') {
      event.preventDefault();
      const code = document.getElementById('login_code').value.trim();
      if (!code) return toast('Enter the six-digit code');
      await guard(async () => {
        await api.login({ ...(S.pendingLogin || {}), code });
        S.pendingLogin = null;
        S.error = '';
        await loadApp();
      }, 'That code was not accepted');
    } else if (form.id === 'signupfrm') {
      event.preventDefault();
      const name = document.getElementById('su_name').value.trim();
      const email = document.getElementById('su_email').value.trim();
      const password = document.getElementById('su_password').value;
      const code = (document.getElementById('su_code') || {}).value || '';
      // Same rule as the server (8-72 characters with a letter and a number), so
      // the form never accepts a password the API will reject.
      if (!/^(?=.*[A-Za-z])(?=.*\d).{8,72}$/.test(password)) {
        return toast('Use at least 8 characters with a letter and a number');
      }
      await guard(async () => {
        let out;
        try {
          out = await api.signup(name, email, password, code);
        } catch (err) {
          if (err.status === 409) {
            S.error = 'That email already has an account. Sign in instead.';
            S.authView = 'login';
            S.authEmail = email;
            render();
            return;
          }
          throw err;
        }
        S.error = '';
        await loadApp();
        toast('Account created');
        showRecoveryCode(out && out.recoveryCode, 'Save this recovery code. It is shown only once.');
      });
    } else if (form.id === 'setupfrm') {
    event.preventDefault();
    const household = document.getElementById('household').value.trim() || 'Family Planner';
    const pin = document.getElementById('pin').value.trim();
    const pin2 = document.getElementById('pin2').value.trim();
    if (!/^\d{4,12}$/.test(pin)) return toast('PIN must be 4-12 digits');
    if (pin !== pin2) return toast('The two PINs do not match');
    await guard(async () => {
      const out = await api.setup(household, pin);
      await loadApp();
      toast('Planner created');
      showRecoveryCode(out && out.recoveryCode, 'Save this recovery code. It is the only way to reset a forgotten PIN.');
    });
  } else if (form.id === 'lockfrm') {
    event.preventDefault();
    const pin = document.getElementById('lockpin').value.trim();
    if (!pin) return toast('Enter your PIN');
    await unlock({ pin });
  } else if (form.id === 'lockpwfrm') {
    event.preventDefault();
    await unlock({
      email: document.getElementById('lockemail').value.trim(),
      password: document.getElementById('lockpass').value,
    });
  } else if (form.id === 'frm') {
    event.preventDefault();
    await saveForm();
  } else if (form.id === 'qfrm') {
    event.preventDefault();
    await saveQuickEntry();
  }
});

/* ---------------------------------------------------------- task reminders */

/*
 * Android notifications for deadlines while the app is open. The Worker sends the
 * same 15-minute reminder to Telegram; this is the in-app half, posted through the
 * existing notify() bridge. Each task is announced once per due moment, so a
 * re-render or a second tick within the same minute cannot repeat it.
 */
const remindedKeys = new Set();

/*
 * The shell's own 15-minute check only needs to be armed once per launch, and only
 * while a session exists: this runs after the planner has painted, so a signed-out
 * phone never asks the server for anything.
 */
let alertsArmed = false;

function armAlerts() {
  const bridge = typeof window !== 'undefined' ? window.AndroidBridge : null;
  if (!bridge || typeof bridge.startAlerts !== 'function' || alertsArmed) return;
  try {
    if (bridge.startAlerts()) alertsArmed = true;
  } catch {
    // A browser, or a shell build without the alarm path: nothing to arm.
  }
}

function checkDueReminders() {
  if (S.view !== 'app' || S.locked || !S.db || !S.db.diary) return;
  armAlerts();
  const now = Date.now();
  const items = deadlineItems(S.db.diary, now);
  // Hand the shell the tasks this page can see. It books an exact alarm for each
  // due moment, so the reminder still lands on time after the app is swiped away;
  // the shell's five-minute poll alone would be late. Old shells ignore this.
  try {
    const bridge = window.AndroidBridge;
    if (bridge && typeof bridge.syncReminders === 'function') {
      const upcoming = items
        .filter((item) => !item.allDay && !item.overdue)
        .slice(0, 30)
        .map((item) => ({ id: `${item.id}:${item.at}`, dueAt: item.at, title: `Task due at ${item.clock}` }));
      bridge.syncReminders(JSON.stringify(upcoming));
    }
  } catch {
    // Browser, or a shell build without the exact-alarm path.
  }
  for (const item of items) {
    // All-day tasks have no clock time to remind at, and overdue ones are already
    // in the strip — nobody needs a notification for a deadline that has passed.
    if (item.allDay || item.overdue) continue;
    // Only announce once the due minute is here: the exact alarm booked above is
    // what makes it arrive on time, not an early banner when the app opens.
    if (item.at - now > 60 * 1000) continue;
    const key = `${item.id}:${item.at}`;
    if (remindedKeys.has(key)) continue;
    remindedKeys.add(key);
    showSystemNotification({ id: key, title: `Task due at ${item.clock}`, body: item.title, type: 'task_due' });
  }
}

if (typeof window !== 'undefined') setInterval(checkDueReminders, 30 * 1000);

/* --------------------------------------------------------------- actions */

/* ------------------------------------------------------- lock and books */

/*
 * One automatic system prompt per lock, and only when the shell says a usable
 * credential is enrolled. It presses the same button rather than calling the
 * bridge directly, so a pass still has to be confirmed against the live session.
 */
/** Redraw the dot row after a keypress on the lock screen. */
function updateLockDots(count) {
  const box = document.getElementById('lockdots');
  if (!box) return;
  box.dataset.count = String(Math.max(4, Number(count) || 0));
  box.innerHTML = views.lockDots(Number(count) || 0);
}

let biometricPrompted = false;

function autoPromptBiometric() {
  // Once the PIN screen has been asked for, a prompt that appeared on top of it
  // would be a second, unasked-for question.
  if (biometricPrompted || S.lockPinMode) return;
  // The system cancels a prompt that opens over a backgrounded app, so wait for
  // the lock screen to be on screen. onAppVisible() asks again when it is.
  if (document.hidden) return;
  const bridge = typeof window !== 'undefined' ? window.AndroidBridge : null;
  if (!bridge || typeof bridge.hasBiometric !== 'function' || typeof bridge.promptBiometric !== 'function') return;
  let ready = false;
  try {
    ready = Boolean(bridge.hasBiometric());
  } catch {
    ready = false;
  }
  if (!ready) return;
  biometricPrompted = true;
  setTimeout(() => {
    if (!S.locked) return;
    const button = document.querySelector('[data-act="bio-unlock"]');
    if (button) button.click();
  }, 350);
}

let lockTimer = null;

function lockNow() {
  if (S.locked) return;
  S.locked = true;
  S.lockError = '';
  S.lockPinMode = false;
  // The lock is enforced on this device: the screen is replaced and the data in
  // memory is dropped. The server session is deliberately kept, because hiding the
  // app happens on every Home press and revoking there signed the user out
  // completely. An account that signs in with email + password has no PIN, so the
  // PIN unlock could never succeed and the next launch landed on the sign-in form.
  // "Sign out" and "Sign out everywhere" still revoke for real.
  if (events) {
    events.close();
    events = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  // Nothing sensitive stays in this tab while it is locked: the rendered DOM is
  // replaced and the in-memory copy is dropped, not just hidden behind a blur.
  S.db = emptyDb();
  S.rev = 0;
  S.notifications = [];
  S.unread = 0;
  S.knownNotifications = new Set();
  S.files = [];
  S.activity = [];
  S.sessions = [];
  S.bellOpen = false;
  render();
}

async function unlock(credentials) {
  try {
    // Check the secret against the signed-in account instead of signing in again:
    // the session is still valid, only this screen is locked.
    await api.verifySecret(credentials);
  } catch (err) {
    S.lockError =
      err.status === 429
        ? lockFailureMessage('lockout')
        : err.status === 403
          ? lockFailureMessage('no-pin')
          : err.message || lockFailureMessage('bad-secret');
    render();
    return;
  }
  S.lockError = '';
  S.locked = false;
  lastActive = Date.now();
  await loadApp();
}

/**
 * Switch profile. The server validates membership and the new role, then the whole
 * dataset is dropped and reloaded so no row from the previous profile can linger
 * on screen or in memory.
 */
async function switchProfile(next) {
  S.drawer = false;
  if (!next || next === S.profileId) return render();
  await guard(
    async () => {
      const out = await api.switchProfile(next);
      api.setProfile(out.profile.id);
      S.profileId = out.profile.id;
      S.profile = out.profile;
      S.role = out.profile.role;
      S.space = out.profile.kind;
      try {
        localStorage.setItem(PROFILE_KEY, out.profile.id);
        localStorage.setItem(SPACE_KEY, out.profile.kind);
      } catch {
        /* storage blocked */
      }
      S.rev = 0;
      S.db = emptyDb();
      S.notifications = [];
      S.unread = 0;
      S.tab = ['dashboard', 'reports', 'notifications', 'settings', 'expenses', 'diary', 'contacts', 'budget', 'payments', 'subscriptions', 'loans', 'insurance', 'family'].includes(S.tab)
        ? S.tab
        : 'dashboard';
      await loadApp();
      announceProfile();
      toast(`Switched to ${out.profile.name}`);
    },
    'Could not switch profile',
  );
}

async function cycleProfile() {
  const list = S.profiles || [];
  if (list.length < 2) return switchProfile(S.profileId);
  const idx = list.findIndex((p) => p.id === S.profileId);
  return switchProfile(list[(idx + 1) % list.length].id);
}

function startAutoLockWatch() {
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = setInterval(() => {
    if (S.locked || S.view !== 'app' || !S.lockMinutes) return;
    if (Date.now() - lastActive > S.lockMinutes * 60000) lockNow();
  }, 4000);
}

function armAutoLock() {
  const bump = () => {
    lastActive = Date.now();
  };
  ['pointerdown', 'keydown', 'touchstart', 'wheel', 'focus'].forEach((name) => {
    document.addEventListener(name, bump, { passive: true });
  });
  startAutoLockWatch();
}

async function guard(fn, fallbackMessage = '') {
  try {
    await fn();
  } catch (err) {
    if (err.status === 401) {
      // A 401 from the sign-in forms means "wrong credentials" and must not be
      // replaced by the generic session message; anywhere else it does.
      if (fallbackMessage) {
        toast(fallbackMessage);
        return;
      }
      setView('login', 'Please sign in again.');
      return;
    }
    // The server's own words are the useful ones (rate limit, missing email
    // provider, already-registered address), so prefer them over a generic line.
    toast(err.message || fallbackMessage || 'Something went wrong');
  }
}

async function loadSettingsData() {
  try {
    const [activity, sessions, account, files, ai, family, members, audit, twofa] = await Promise.all([
      api.activity(),
      api.sessions(),
      api.account(),
      api.files(),
      api.aiConnections(),
      api.familyMembers(),
      api.profileMembers(S.profileId).catch(() => ({ members: [] })),
      api.auditLog(40).catch(() => ({ events: [] })),
      api.twoFactorState().catch(() => ({ enabled: false })),
    ]);
    const cloud = await api.cloudLinks().catch(() => ({}));
    S.cloud = cloud.providers || [];
    S.cloudState = cloud.settings || { enabled: false, frequency: 'daily', keep: 7, provider: null };
    S.backupRuns = cloud.runs || [];
    S.backupKeyConfigured = Boolean(cloud.keyConfigured);
    // This runs when Settings opens, so it is the right place to pay for the
    // webhook probe: one request that tells the card whether Telegram is really
    // posting to this deployment.
    S.telegram = await api.telegramState(true).catch(() => ({ configured: false }));
    S.calendarFeed = (await api.calendarFeedUrl(S.profileId).catch(() => ({}))).url || '';
    S.calendarSync = await api.calendarSyncState().catch(() => null);
    S.security = {
      twoFactor: Boolean(twofa.enabled),
      hasRecovery: Boolean(account && account.hasRecovery),
      // Keep a pending enrolment visible across a re-render.
      setup: (S.security && S.security.setup) || null,
    };
    S.members = family.members || [];
    S.profileMembers = members.members || [];
    S.audit = audit.events || [];
    S.account.id = family.me || '';
    S.account.role = family.role || account.role;
    S.activity = activity.activity || [];
    S.sessions = sessions.sessions || [];
    S.currentSession = sessions.current || '';
    S.account = account || {};
    S.files = files.files || [];
    S.filesTotal = files.totalBytes || 0;
    S.storage = files.storage !== false;
    S.aiConnections = ai.connections || [];
  } catch {
    S.activity = [];
    S.sessions = [];
  }
}

/* --------------------------------------------------------- backup / roles */

async function encryptedBackup() {
  const passphrase = window.prompt(
    'Choose a passphrase for this backup.\n\nIt encrypts the file on this device and is never sent to the server. Without it the backup cannot be restored.',
    '',
  );
  if (!passphrase) return;
  if (passphrase.length < 8) return toast('Use at least 8 characters for the passphrase');
  await guard(async () => {
    const payload = await api.exportProfile(S.profileId);
    payload.profile = S.profile;
    const file = await createBackupFile(payload, passphrase);
    download(file.name, file.text, 'application/json');
    await api.backupEvent('create', 'download', file.bytes).catch(() => {});
    toast('Encrypted backup downloaded — keep the passphrase safe');
  }, 'Could not create the backup');
}

async function restoreFromFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.ffpbak,application/json';
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    const passphrase = window.prompt('Passphrase for this backup file', '');
    if (!passphrase) return;
    await guard(async () => {
      const { payload, envelope } = await readBackupFile(file, passphrase);
      const total = Object.values(envelope.counts || {}).reduce((n, v) => n + Number(v || 0), 0);
      const when = envelope.createdAt ? new Date(envelope.createdAt).toLocaleString() : 'unknown date';
      const ok = window.confirm(
        `Restore ${total} records from the backup made ${when}?\n\nThey are added to “${
          S.profile ? S.profile.name : 'this profile'
        }”. Existing records with the same id are updated; nothing is deleted first.`,
      );
      if (!ok) return;
      await api.backupEvent('restore', 'file', file.size).catch(() => {});
      const stats = await restorePayload(payload);
      S.rev = 0;
      await refresh();
      toast(`Restored ${stats.added} record${stats.added === 1 ? '' : 's'}`);
    }, 'Could not restore that backup');
  };
  input.click();
}

async function changeRole(userId, role) {
  if (!userId || !role) return;
  await guard(async () => {
    await api.setMemberRole(S.profileId, userId, role);
    await loadSettingsData();
    render();
    toast('Role updated');
  }, 'Could not change that role');
}

/** Only a release the server marks as required can raise the update banner. */
async function checkForUpdate() {
  try {
    const out = await api.version();
    if (!out) return;
    // Kept regardless of `minimum` so Settings can offer the Android build the
    // server actually publishes instead of a hard-coded path.
    if (out.apkUrl) S.release = out;
    if (!out.minimum) return;
    if (compareVersions(out.minimum, S.version) > 0) {
      S.update = { minimum: out.minimum, apkUrl: out.apkUrl || null, notes: out.notes || '' };
    }
  } catch {
    /* version checks are advisory */
  }
}

function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((n) => Number(n) || 0);
  const pb = String(b || '0').split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

let formCollection = null;
let formRecordId = null;

function openForm(collection, record, isNew) {
  formCollection = collection;
  formRecordId = isNew ? null : record.id || null;
  document.getElementById('modal').innerHTML = views.formHtml(collection, record, isNew);
  const first = document.querySelector('#modal input, #modal select');
  if (first) first.focus();
}

async function saveForm() {
  if (!formCollection) return;
  const def = COLLECTIONS[formCollection];
  const doc = {};
  for (const f of def.fields) {
    const el = document.getElementById(`f_${f.k}`);
    if (!el) continue;
    if (f.t === 'file') {
      if (el.files && el.files.length && !el.dataset.fileId) {
        const uploaded = await uploadFromInput(el);
        doc[f.k] = uploaded.id;
      } else {
        doc[f.k] = el.dataset.fileId || '';
      }
      continue;
    }
    let value = el.value;
    if (f.t === 'money' || f.t === 'pct') value = value === '' ? 0 : Number(value);
    doc[f.k] = value;
  }
  if (formCollection === 'diary') {
    // Only this device knows what 18:00 means to this person, so the UTC instant
    // is derived here; the server stores and compares it. No time means all-day,
    // which stores no instant at all. A time that cannot be read is refused here,
    // with the form still open, instead of being saved as a task that never alerts.
    const draft = dueDraft(doc.due, doc.dueTime);
    if (!draft.ok) {
      toast(draft.error);
      const field = document.getElementById('f_dueTime');
      if (field) field.focus();
      return;
    }
    doc.dueTime = draft.dueTime;
    doc.dueAt = draft.dueAt;
  }
  await guard(async () => {
    if (formRecordId) await api.updateRecord(formCollection, formRecordId, doc);
    else await api.createRecord(formCollection, doc);
    document.getElementById('modal').innerHTML = '';
    formCollection = null;
    formRecordId = null;
    await refresh();
    toast('Saved');
  });
}

/** Save the + sheet's short form. The book is a profile switch, not a field. */
async function saveQuickEntry() {
  const amount = Number((document.getElementById('q_amount') || {}).value);
  const date = (document.getElementById('q_date') || {}).value || '';
  const cat = ((document.getElementById('q_cat') || {}).value || '').trim();
  const note = ((document.getElementById('q_note') || {}).value || '').trim();
  const book = (document.getElementById('q_book') || {}).value || '';
  if (!Number.isFinite(amount) || amount <= 0) return toast('Enter an amount above zero');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return toast('Pick a date');
  // The ledger table shows the item first, so an entry with only a note still reads well.
  const doc = { date, cat, amount, item: note || cat || 'Expense', remarks: note, status: 'Paid' };
  await guard(async () => {
    if (book && book !== S.profileId) await api.switchProfile(book);
    await api.createRecord('expenses', doc);
    document.getElementById('modal').innerHTML = '';
    await refresh();
    toast('Entry added');
  });
}

async function changePin() {
  const current = document.getElementById('p_cur').value.trim();
  const next = document.getElementById('p_new').value.trim();
  const again = ((document.getElementById('p_new2') || {}).value || '').trim();
  if (!/^\d{4,12}$/.test(next)) return toast('New PIN must be 4-12 digits');
  // Typing it twice is the only guard against locking yourself out with a typo.
  if (next !== again) return toast('The two new PINs do not match');
  await guard(async () => {
    await api.changePin(current, next);
    toast('PIN changed. Other devices were signed out.');
    await loadSettingsData();
    render();
  });
}

async function saveSettings() {
  const value = (id) => {
    const el = document.getElementById(id);
    return el ? el.value.trim() : '';
  };
  const settings = {
    household: value('s_household'),
    alertTime: document.getElementById('s_time').value || '06:00',
    channel: (document.getElementById('s_channel') || {}).value || '',
  };
  await guard(async () => {
    const out = await api.saveSettings(settings);
    S.settings = out.settings;
    toast('Settings saved');
    render();
  });
}

async function uploadFromInput(input) {
  const form = new FormData();
  form.append('file', input.files[0]);
  if (formCollection) form.append('collection', formCollection);
  if (formRecordId) form.append('recordId', formRecordId);
  const out = await api.uploadFile(form);
  input.dataset.fileId = out.file.id;
  const label = document.getElementById('filelabel');
  if (label) label.textContent = `${out.file.name} · ${Math.round(out.file.size / 1024)} KB attached`;
  return out.file;
}

async function scanCurrentForm() {
  const input = document.querySelector('#modal input[type="file"]');
  if (!input || !input.files || !input.files.length) return toast('Choose a photo of the bill first');
  await guard(async () => {
    const file = await uploadFromInput(input);
    toast('Reading the bill…');
    const result = await api.scanFile(file.id);
    const doc = result.doc || {};
    Object.keys(doc).forEach((key) => {
      const field = document.getElementById(`f_${key}`);
      if (field && field.type !== 'file') field.value = doc[key];
    });
    toast('Bill details filled in — check them and save');
  });
}

async function savePassword() {
  const email = document.getElementById('ac_email').value.trim();
  const current = document.getElementById('ac_current').value;
  const next = document.getElementById('ac_next').value;
  if (!email) return toast('Enter the email to sign in with');
  if (next.length < 8) return toast('Password needs at least 8 characters');
  await guard(async () => {
    const out = await api.setPassword(current, next, email);
    S.account.email = out.email;
    toast('Password saved. Other devices were signed out.');
    await loadSettingsData();
    render();
  });
}

async function addAi() {
  const provider = document.getElementById('ai_provider').value.trim();
  const baseUrl = document.getElementById('ai_url').value.trim();
  const model = document.getElementById('ai_model').value.trim();
  const apiKey = document.getElementById('ai_key').value.trim();
  if (!baseUrl || !model || !apiKey) return toast('Fill in the base URL, model and API key');
  await guard(async () => {
    await api.addAiConnection({ provider: provider || 'Custom', baseUrl, model, apiKey });
    await loadSettingsData();
    render();
    toast('AI tool connected');
  });
}

function messageFor(target) {
  if (!target || target === 'digest') return alertDigestText();
  if (target.startsWith('note:')) {
    const note = (S.notifications || []).find((n) => n.id === target.slice(5));
    return note ? notificationMessage(note) : alertDigestText();
  }
  const [collection, id] = target.split(':');
  const row = (S.db[collection] || []).find((r) => r.id === id);
  return row ? recordMessage(collection, row) : alertDigestText();
}

/**
 * Import a CSV or Excel file: the module template format, or a Google Contacts
 * export. The reader is loaded on demand so it stays out of the first paint.
 */
function importFile(collection) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.csv,.txt,.xlsx,.xlsm,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  input.onchange = () => {
    const file = input.files && input.files[0];
    if (file) runImport(collection, file);
  };
  input.click();
}

async function runImport(collection, file) {
  let sheets;
  try {
    sheets = await import('./sheets.js');
  } catch {
    return toast('Could not load the file reader. Reload the app and try again.');
  }
  let rows;
  try {
    ({ rows } = await sheets.readImportFile(file));
  } catch (err) {
    return showImportFailures(collection, file.name, [{ row: 0, message: err.message }], [], 0);
  }
  // Which layout this file is, decided from its header row and not from the
  // extension: a Google export arrives as .csv or .xlsx just as often.
  const detected = detectContactFormat((rows && rows[0]) || []);
  let parsed;
  if (collection === 'contacts' && detected.format === 'google') {
    parsed = docsFromGoogleRows(rows);
  } else {
    parsed = docsFromRows(collection, rows);
  }
  const format = detected.format === 'unknown' ? '' : detected.reason;
  if (parsed.errors.length) {
    return showImportFailures(collection, file.name, parsed.errors, parsed.warnings || [], parsed.rows || 0, format);
  }
  await guard(async () => {
    const stats = await api.bulkImport(collection, parsed.docs);
    await refresh();
    const added = Number(stats.added || 0);
    const skipped = Number(stats.skipped || 0);
    const notImported = parsed.report && parsed.report.unmapped ? parsed.report.unmapped.length : 0;
    toast(
      `${added} row${added === 1 ? '' : 's'} imported from ${format || 'the file'}${skipped ? `, ${skipped} already there` : ''}` +
        (parsed.warnings && parsed.warnings.length ? ` · ${parsed.warnings.length} shortened` : '') +
        (notImported ? ` · ${notImported} columns not imported` : ''),
    );
  });
}

/** Row-level failures in a dialog: the line number, the column and the reason. */
function showImportFailures(collection, fileName, errors, warnings, rowCount, format = '') {
  const def = COLLECTIONS[collection];
  const listed = errors.slice(0, 40);
  const more = errors.length - listed.length;
  document.getElementById('modal').innerHTML = `<div class="modal" data-act="close"><div class="box" data-stop="1" style="max-width:520px">
    <h2 style="margin:0 0 6px">Nothing imported</h2>
    <p class="mut" style="margin:0 0 10px">${esc(fileName)} · ${esc(def.label)}${format ? ` · ${esc(format)}` : ''}${rowCount ? ` · ${rowCount} data row${rowCount === 1 ? '' : 's'} read` : ''}</p>
    <ul class="importlist">${listed
      .map((e) => `<li>${e.row ? `<b>Line ${e.row}</b> ` : ''}${e.field ? `${esc(e.field)}: ` : ''}${esc(e.message)}</li>`)
      .join('')}</ul>
    ${more > 0 ? `<p class="mut">and ${more} more.</p>` : ''}
    ${warnings && warnings.length ? `<p class="mut">${warnings.length} cell${warnings.length === 1 ? '' : 's'} would be shortened.</p>` : ''}
    <p class="mut">Nothing was saved. Fix the rows in the file, or download the template, and try again.</p>
    <div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn g" data-act="close">Close</button><button class="btn" data-act="impcsv" data-ek="${esc(collection)}">Choose another file</button></div>
  </div></div>`;
}

/* --------------------------------------------------------------- startup */
