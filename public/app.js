// Brethren FC player app.
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const TOKEN_KEY = 'bfc_token';
const REFRESH_MS = 20000;

const ua = navigator.userAgent;
const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(ua);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

let state = null;
let token = localStorage.getItem(TOKEN_KEY);
let joinRequestId = null;
let installPrompt = null;
let lastView = 'home';

// ---------- api ----------
async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Something went wrong. Please try again.');
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- helpers ----------
function show(view) {
  for (const v of ['join', 'home', 'guide']) $(`#view-${v}`).classList.toggle('hidden', v !== view);
  $('#loading').classList.add('hidden');
  if (view !== 'guide') lastView = view;
  window.scrollTo(0, 0);
}

function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3200);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function prettyDate(iso) {
  const d = new Date(iso + 'T12:00:00Z');
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h}h ago`;
  return new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

// ---------- render ----------
function render() {
  const s = state;
  if (!s.me) { show('join'); return; }
  show('home');
  const g = s.game;
  $('#hello').textContent = `Hi ${s.me.name.split(' ')[0]} 👋 Next game`;
  $('#game-date').textContent = prettyDate(g.date);
  $('#game-meta').textContent = [g.kickoffLabel, g.venue].filter(Boolean).join(' · ');
  const pill = $('#game-status');
  pill.className = `status-pill status-${g.status}`;
  pill.textContent = { open: 'Voting open', confirmed: 'Game on ✅', cancelled: 'Cancelled ❌' }[g.status];
  $('#game-note').textContent = g.note || '';
  $('#map-link').classList.toggle('hidden', !g.mapLink);
  if (g.mapLink) $('#map-link').href = g.mapLink;
  const pay = s.payment;
  const payBox = $('#pay-box');
  payBox.classList.toggle('hidden', !pay || s.me.vote === 'out');
  if (pay) {
    payBox.classList.toggle('good', pay.paid);
    payBox.innerHTML = pay.paid
      ? '<b>✓ Your payment is recorded.</b> Thank you!'
      : `<b>Match fee${pay.fee ? ': ₦' + pay.fee.toLocaleString('en-NG') : ''}</b><div>Please pay into <b>${esc(pay.details)}</b></div><button class="link" id="copy-acct">Copy account number</button>`;
  }
  $('#n-in').textContent = s.counts.in;
  $('#n-maybe').textContent = s.counts.maybe;
  $('#n-out').textContent = s.counts.out;
  $('#vote-area').classList.toggle('hidden', g.status === 'cancelled');
  $('#vote-prompt').textContent = s.me.vote ? 'Your answer (tap to change):' : 'Are you playing?';
  for (const b of $$('.vote-btns button')) b.classList.toggle('active', b.dataset.choice === s.me.vote);
  $('#guests-row').classList.toggle('hidden', !['in', 'maybe'].includes(s.me.vote));
  $('#guests-n').textContent = s.me.guests || 0;
  $('#guests-minus').disabled = !s.me.guests;
  $('#guests-plus').disabled = (s.me.guests || 0) >= 5;
  $('#n-in-guests').textContent = s.counts.guestsIn ? `incl. ${s.counts.guestsIn} guest${s.counts.guestsIn > 1 ? 's' : ''}` : '';

  const list = (arr) => arr.map((p) => esc(p.name) + (p.guest ? '<span class="tag">guest</span>' : '') + (p.plus ? ` <b>+${p.plus}</b>` : '')).join(', ');
  const parts = [];
  if (s.names?.in.length) parts.push(`<b>In:</b> ${list(s.names.in)}`);
  if (s.names?.maybe.length) parts.push(`<b>Maybe:</b> ${list(s.names.maybe)}`);
  $('#names').innerHTML = parts.join('<br>');

  $('#announcements').innerHTML = s.announcements.length
    ? s.announcements.map((a) => `<div class="announce"><b>${esc(a.title)}</b>${esc(a.body)}<br><time>${ago(a.created_at)}</time></div>`).join('')
    : 'Nothing yet.';

  renderPush();
}

async function currentSubscription() {
  if (!pushSupported) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function renderPush() {
  const banner = $('#push-banner');
  const status = $('#push-status');
  const testBtn = $('#test-push');
  banner.classList.remove('good');

  if (isIOS && !isStandalone) {
    banner.innerHTML = '<b>Add Brethren FC to your Home Screen to get notifications.</b><div class="muted">On iPhone, notifications only work from the Home Screen app.</div><button class="link" data-open-guide>Show me how</button>';
    banner.classList.remove('hidden');
    status.textContent = 'Not set up yet: add the app to your Home Screen first.';
    testBtn.disabled = true;
    return;
  }
  if (!pushSupported) {
    banner.classList.add('hidden');
    status.textContent = "This browser can't receive notifications. Try Chrome on Android, or the Home Screen app on iPhone.";
    testBtn.disabled = true;
    return;
  }
  const perm = Notification.permission;
  const sub = await currentSubscription().catch(() => null);
  if (perm === 'granted' && sub) {
    banner.classList.add('hidden');
    status.innerHTML = '<span class="ok">✓ Notifications are on for this device.</span>';
    testBtn.disabled = false;
    return;
  }
  testBtn.disabled = true;
  if (perm === 'denied') {
    banner.innerHTML = '<b>Notifications are blocked.</b><div class="muted">Turn them on in your phone settings for this app/site, then come back.</div>';
    status.textContent = 'Blocked in phone settings.';
  } else {
    banner.innerHTML = '<b>Get game updates on your phone</b><div class="muted">Confirmations, cancellations and vote reminders.</div><button class="gold" id="enable-push" style="margin-top:10px">Turn on notifications</button>';
    status.textContent = 'Off on this device.';
  }
  banner.classList.remove('hidden');
}

// ---------- actions ----------
async function load() {
  try {
    state = await api('/api/state');
    if (token && !state.me) { localStorage.removeItem(TOKEN_KEY); token = null; }
    $('#sms-note').classList.toggle('hidden', !state.smsVerification);
    $('#sms-note').textContent = state.smsVerification ? "We'll text you a code to confirm your number." : '';
    if (!$('#view-guide').classList.contains('hidden')) return;
    render();
  } catch (err) {
    $('#loading').textContent = `Couldn't load: ${err.message}`;
  }
}

async function vote(choice, guests) {
  for (const b of $$('.vote-btns button')) b.disabled = true;
  try {
    state = await api('/api/vote', { choice, guests });
    render();
    if (guests === undefined) toast({ in: "You're in! 💪", maybe: 'Marked as maybe', out: 'Marked as out. Next time!' }[choice]);
    else toast(state.me.guests ? `Bringing ${state.me.guests} guest${state.me.guests > 1 ? 's' : ''}` : 'No guests');
  } catch (err) {
    toast(err.message);
  } finally {
    for (const b of $$('.vote-btns button')) b.disabled = false;
  }
}

async function enablePush() {
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications not allowed.'); renderPush(); return; }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(state.vapidPublicKey) });
    }
    await api('/api/subscribe', { subscription: sub.toJSON() });
    toast('Notifications on ✓');
  } catch (err) {
    console.error(err);
    toast(`Couldn't turn on notifications: ${err.message}`);
  }
  renderPush();
}

// Keeps the server's copy of this device's subscription fresh (they can rotate).
async function syncSubscription() {
  if (!token || !pushSupported || Notification.permission !== 'granted') return;
  const sub = await currentSubscription().catch(() => null);
  if (sub) api('/api/subscribe', { subscription: sub.toJSON() }).catch(() => {});
}

function openGuide() {
  show('guide');
  selectTab(isAndroid ? 'android' : 'ios');
}

function selectTab(tab) {
  for (const b of $$('.tabs button')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const p of $$('[data-pane]')) p.classList.toggle('hidden', p.dataset.pane !== tab);
}

// ---------- events ----------
document.addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.matches('[data-open-guide]')) openGuide();
  else if (t.id === 'enable-push') enablePush();
  else if (t.id === 'copy-acct') {
    const num = (state.payment?.details.match(/\d{10}/) || [state.payment?.details])[0];
    navigator.clipboard?.writeText(num).then(() => toast('Copied ' + num), () => toast(num));
  }
  else if (t.matches('.vote-btns button')) vote(t.dataset.choice);
  else if (t.id === 'guests-plus' || t.id === 'guests-minus') {
    vote(state.me.vote, (state.me.guests || 0) + (t.id === 'guests-plus' ? 1 : -1));
  }
  else if (t.matches('[data-tab]')) selectTab(t.dataset.tab);
  else if (t.id === 'guide-back') { if (state) state.me ? render() : show('join'); else show(lastView); }
});

$$('input[name=kind]').forEach((r) => r.addEventListener('change', () => {
  $('#invited-wrap').classList.toggle('hidden', $('input[name=kind]:checked').value !== 'guest');
}));

$('#join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('#join-error').textContent = '';
  $('#join-btn').disabled = true;
  try {
    const res = await api('/api/join', {
      name: f.name.value,
      phone: f.phone.value,
      kind: f.kind.value,
      invitedBy: f.invitedBy.value,
    });
    if (res.verify) {
      joinRequestId = res.requestId;
      $('#code-phone').textContent = '+' + res.phone;
      f.classList.add('hidden');
      $('#code-form').classList.remove('hidden');
      $('#j-code').focus();
    } else {
      await joined(res);
    }
  } catch (err) {
    $('#join-error').textContent = err.message;
  } finally {
    $('#join-btn').disabled = false;
  }
});

$('#code-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#code-error').textContent = '';
  $('#code-btn').disabled = true;
  try {
    await joined(await api('/api/join/verify', { requestId: joinRequestId, code: $('#j-code').value }));
  } catch (err) {
    $('#code-error').textContent = err.message;
  } finally {
    $('#code-btn').disabled = false;
  }
});

$('#code-back').addEventListener('click', () => {
  $('#code-form').classList.add('hidden');
  $('#join-form').classList.remove('hidden');
});

async function joined(res) {
  token = res.token;
  localStorage.setItem(TOKEN_KEY, token);
  toast(res.returning ? 'Welcome back!' : 'Welcome to Brethren FC! ⚽');
  await load();
  syncSubscription();
}

$('#test-push').addEventListener('click', async () => {
  try {
    const r = await api('/api/test-push', {});
    toast(r.sent ? 'Test sent. It should arrive in a few seconds.' : 'Test could not be delivered. Try turning notifications off and on.');
  } catch (err) { toast(err.message); }
});

$('#switch-user').addEventListener('click', () => {
  if (!confirm('Sign out on this device?')) return;
  localStorage.removeItem(TOKEN_KEY);
  token = null;
  load();
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('#android-install').classList.remove('hidden');
});
$('#android-install').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $('#android-install').classList.add('hidden');
});

document.addEventListener('visibilitychange', () => { if (!document.hidden && token) load(); });
setInterval(() => { if (!document.hidden && token && state?.me) load(); }, REFRESH_MS);

// ---------- start ----------
if (isIOS && !isStandalone) $('#ios-install-banner').classList.remove('hidden');
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(console.error);
load().then(syncSubscription);
