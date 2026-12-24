// Brethren FC player app.
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const TOKEN_KEY = 'bfc_token';
const REFRESH_MS = 20000;
const STATE_KEY = 'bfc_state';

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
const VIEWS = ['join', 'home', 'updates', 'me', 'guide'];
let currentView = null;

function show(view) {
  for (const v of VIEWS) $(`#view-${v}`).classList.toggle('hidden', v !== view);
  $('#loading').classList.add('hidden');
  const joined = !!state?.me;
  $('#nav').classList.toggle('hidden', !joined || view === 'join');
  for (const b of $$('#nav button')) b.classList.toggle('active', b.dataset.view === view);
  if (view !== currentView) window.scrollTo(0, 0);
  currentView = view;
  if (view !== 'guide') lastView = view;
}

function toast(msg) {
  for (const old of $$('.toast')) old.remove();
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
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Counts up (or down) to a new number instead of jumping.
function setCount(el, value) {
  const from = Number(el.dataset.v ?? el.textContent) || 0;
  el.dataset.v = value;
  if (reduceMotion || from === value) { el.textContent = value; return; }
  const start = performance.now(), dur = 600;
  const step = (t) => {
    const k = Math.min((t - start) / dur, 1);
    el.textContent = Math.round(from + (value - from) * (1 - Math.pow(1 - k, 3)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  if (value > from) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
}

function celebrate() {
  if (reduceMotion) return;
  const box = document.createElement('div');
  box.className = 'confetti';
  const colors = ['#c8102e', '#ffffff', '#14935a', '#f2b51d', '#121318'];
  for (let i = 0; i < 70; i++) {
    const p = document.createElement('i');
    p.style.left = `${Math.random() * 100}%`;
    p.style.background = colors[i % colors.length];
    p.style.setProperty('--x', `${(Math.random() - .5) * 160}px`);
    p.style.setProperty('--r', `${360 + Math.random() * 540}deg`);
    p.style.setProperty('--d', `${1.3 + Math.random() * 1.1}s`);
    p.style.setProperty('--delay', `${Math.random() * .35}s`);
    if (i % 3 === 0) p.style.borderRadius = '50%';
    box.appendChild(p);
  }
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 3200);
}

function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

// Stable colour per name, drawn from a small on-brand set.
const AVATAR_BG = ['#c8102e', '#121318', '#3a3d47', '#8a0b20', '#5b5f6b', '#a3263b'];
function avatarColor(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATAR_BG[h % AVATAR_BG.length];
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
  if (!currentView || currentView === 'join') show('home');
  else if (currentView !== 'guide') show(currentView);
  const g = s.game;
  const first = s.me.name.split(' ')[0];

  // hero
  $('#hello').textContent = `Hi ${first} · Next match`;
  setJerseyName(first);
  $('#game-date').textContent = prettyDate(g.date);
  const meta = $('#game-meta');
  meta.textContent = [g.kickoffLabel, g.venue].filter(Boolean).join(' · ');
  if (g.mapLink) {
    const a = document.createElement('a');
    a.href = g.mapLink; a.target = '_blank'; a.rel = 'noopener';
    a.innerHTML = '<svg width="14" height="14" aria-hidden="true"><use href="#i-pin"/></svg>Directions';
    meta.append(a);
  }
  const pill = $('#game-status');
  pill.className = `status-pill status-${g.status}`;
  pill.textContent = { open: 'Voting open', confirmed: 'Match on', cancelled: 'Cancelled' }[g.status];
  // Celebrate once per match, the first time this phone sees it confirmed.
  const seenKey = `bfc_confirmed_${g.date}`;
  if (g.status === 'confirmed' && !localStorage.getItem(seenKey)) {
    localStorage.setItem(seenKey, '1');
    if (currentView === 'home') { pill.classList.add('celebrate'); setTimeout(celebrate, 250); }
  }

  // headcount
  const c = s.counts;
  setCount($('#n-in'), c.in);
  setCount($('#n-maybe'), c.maybe);
  setCount($('#n-out'), c.out);
  $('#n-in-guests').textContent = c.guestsIn ? `+${c.guestsIn}` : '';
  const min = g.minPlayers || 12;
  const min90 = Math.max(g.minPlayers90 || 16, min);
  const target = c.in < min ? min : min90;
  const pct = Math.min(c.in / target, 1);
  $('#meter-fill').style.width = `${Math.max(pct * 100, c.in ? 4 : 0)}%`;
  $('#meter-fill').classList.toggle('full', c.in >= min);
  const LEN = { 60: '1 hour', 90: '1 hour 30', 120: '2 hours' };
  $('#meter-text').textContent = g.minutes ? `Pitch booked for ${LEN[g.minutes] || g.minutes + ' mins'}`
    : c.in < min ? `${min - c.in} more for 1 hour`
    : c.in < min90 ? `1 hour is on · ${min90 - c.in} more for 1 hour 30`
    : 'Enough for 1 hour 30';
  $('#meter-min').textContent = `${c.in} / ${target}`;
  $('#pitch-note').textContent = `${min} In by ${g.voteDeadline || '2pm'} Sunday books 1 hour, ${min90} books 1 hour 30. Final confirmation of the match depends on pitch availability at the time of booking.`;

  // vote
  const cancelled = g.status === 'cancelled';
  $('#vote-area').classList.toggle('hidden', cancelled);
  $('#cancelled-card').classList.toggle('hidden', !cancelled);
  if (cancelled) $('#cancel-note').textContent = g.note || "The admins have cancelled this week's match. See you next week.";
  $('#vote-prompt').textContent = s.me.vote ? 'Your answer' : 'Are you playing?';
  const closed = !!g.votingClosed;
  const deadline = `${g.voteDeadline || '2pm'} Sunday`;
  const hint = g.status === 'confirmed'
    ? 'The match is confirmed, so answers are locked. Message an admin if your plans change.'
    : closed
    ? `Voting closed at ${deadline}. Message an admin if your plans change.`
    : (s.me.vote ? `You can change it until ${deadline}.` : `Please answer by ${deadline}.`);
  $('#game-note').textContent = cancelled ? '' : [g.note, hint].filter(Boolean).join(' ');
  $('#pitch-note').classList.toggle('hidden', g.status !== 'open');
  if (closed) $('#vote-prompt').textContent = s.me.vote ? 'Your answer' : 'Voting closed';
  for (const b of $$('.vote-btns button, #guests-row button')) b.classList.toggle('locked', closed);
  for (const b of $$('.vote-btns button')) {
    b.disabled = closed;
    const on = b.dataset.choice === s.me.vote;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on);
  }
  $('#guests-row').classList.toggle('hidden', !['in', 'maybe'].includes(s.me.vote));
  $('#guests-n').textContent = s.me.guests || 0;
  $('#guests-minus').disabled = closed || !s.me.guests;
  $('#guests-plus').disabled = closed || (s.me.guests || 0) >= 10;

  // payment
  const pay = s.payment;
  const payBox = $('#pay-box');
  const showPay = !!pay && s.me.vote !== 'out' && !cancelled;
  payBox.className = 'paycard' + (pay?.paid ? ' done' : '') + (showPay ? '' : ' hidden');
  if (pay) {
    payBox.innerHTML = pay.paid
      ? '<div class="eyebrow">Match fee</div><div class="amt">Paid</div><div class="acct">Your payment is recorded. Thank you!</div>'
      : `<div class="eyebrow">Match fee</div><div class="amt">${pay.fee ? '₦' + Number(pay.fee).toLocaleString('en-NG') : 'Pay now'}</div>`
        + `<div class="acct">${esc(pay.details)}</div>`
        + '<button id="copy-acct"><svg width="18" height="18" aria-hidden="true"><use href="#i-copy"/></svg>Copy account number</button>';
  }

  // squad
  const rows = [];
  const item = (p, kind) => `<li><span class="avatar" style="background:${avatarColor(p.name)}">${esc(initials(p.name))}</span>`
    + `<span class="nm">${esc(p.name)}${p.guest ? '<span class="tag">guest</span>' : ''}</span>`
    + (p.plus ? `<span class="plus">+${p.plus}</span>` : '')
    + `<span class="chip ${kind}">${kind === 'in' ? 'In' : 'Maybe'}</span></li>`;
  for (const p of s.names?.in || []) rows.push(item(p, 'in'));
  for (const p of s.names?.maybe || []) rows.push(item(p, 'maybe'));
  $('#names').innerHTML = rows.length ? rows.join('') : '<li class="muted">No one yet. Be the first!</li>';
  const total = c.in + (c.guestsIn || 0);
  $('#squad-count').textContent = c.in ? `${total} playing${c.maybe ? `, ${c.maybe} maybe` : ''}` : '';

  // updates
  $('#announcements').innerHTML = s.announcements.length
    ? s.announcements.map((a) => `<div class="announce"><b>${esc(a.title)}</b>${esc(a.body)}<time>${ago(a.created_at)}</time></div>`).join('')
    : 'No announcements yet.';

  // me
  $('#me-name').textContent = s.me.name;
  $('#me-kind').textContent = s.me.kind === 'guest' ? 'Guest' : 'Member';

  // no-show strikes
  const st = s.me.strikes || { count: 0, limit: 3, dates: [] };
  const short = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  $('#me-quarter').textContent = st.quarter ? `(${st.quarter})` : '';
  $('#me-strikes').innerHTML = Array.from({ length: st.limit }, (_, i) => `<i class="strike${i < st.count ? ' on' : ''}"></i>`).join('');
  $('#me-strikes-text').textContent = st.count
    ? `${st.count} of ${st.limit}: said In but didn't play on ${st.dates.map(short).join(', ')}.`
    : `None this quarter. Strikes count when you say In and don't show up. The limit is ${st.limit} per quarter.`;
  const sb = $('#strike-banner');
  sb.classList.toggle('hidden', st.count < st.limit - 1);
  if (st.count >= st.limit) {
    sb.innerHTML = `<b>You've reached ${st.limit} no-show strikes this quarter.</b><div class="muted">The admins have been told. Please only say In when you're sure you'll come.</div>`;
  } else if (st.count === st.limit - 1) {
    sb.innerHTML = `<b>${st.count} of ${st.limit} no-show strikes this quarter</b><div class="muted">One more and the admins will be told. Only say In if you're sure you'll come.</div>`;
  }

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
    status.textContent = 'On for this device.';
    testBtn.disabled = false;
    return;
  }
  testBtn.disabled = true;
  if (perm === 'denied') {
    banner.innerHTML = '<b>Notifications are blocked.</b><div class="muted">Turn them on in your phone settings for this app/site, then come back.</div>';
    status.textContent = 'Blocked in phone settings.';
  } else {
    banner.innerHTML = '<b>Get game updates on your phone</b><div class="muted">Confirmations, cancellations and vote reminders.</div><button id="enable-push">Turn on notifications</button>';
    status.textContent = 'Off on this device.';
  }
  banner.classList.remove('hidden');
}

// ---------- actions ----------
function saveState() {
  try {
    if (state?.me) localStorage.setItem(STATE_KEY, JSON.stringify(state)); else localStorage.removeItem(STATE_KEY);
  } catch {}
}

// Prints the player's name across the back of the shirt, shrinking long names to fit.
function setJerseyName(name) {
  const t = $('#jersey-name');
  const text = String(name || '').toUpperCase().slice(0, 14);
  if (t.textContent === text) return;
  t.textContent = text;
  t.removeAttribute('textLength');
  t.removeAttribute('lengthAdjust');
  t.setAttribute('font-size', text.length > 8 ? String(Math.max(18, 30 - (text.length - 8) * 2)) : '30');
  try {
    if (t.getComputedTextLength() > 88) { t.setAttribute('textLength', '88'); t.setAttribute('lengthAdjust', 'spacingAndGlyphs'); }
  } catch {}
}

async function load() {
  try {
    const seq = voteSeq;
    const fresh = await api('/api/state');
    if (seq !== voteSeq) return; // an answer was tapped meanwhile; its own reply will update the screen
    state = fresh;
    if (token && !state.me) { localStorage.removeItem(TOKEN_KEY); token = null; }
    saveState();
    $('#sms-note').classList.toggle('hidden', !state.smsVerification);
    $('#sms-note').textContent = state.smsVerification ? "We'll text you a code to confirm your number." : '';
    if (!$('#view-guide').classList.contains('hidden')) return;
    render();
  } catch (err) {
    if (state?.me) return; // keep showing the last known screen; the next refresh will retry
    $('#loading').classList.remove('hidden');
    $('#loading').textContent = `Couldn't load: ${err.message}`;
  }
}

// Shows the new answer straight away, then saves it in the background.
// If saving fails, the screen goes back to what the server has.
let voteSeq = 0;
function applyLocalVote(s, choice, guests) {
  const next = structuredClone(s);
  const me = next.me;
  const oldG = me.vote && me.vote !== 'out' ? me.guests || 0 : 0;
  const newG = choice === 'out' ? 0 : Math.max(0, Math.min(10, guests ?? me.guests ?? 0));
  if (me.vote) {
    next.counts[me.vote] -= 1 + oldG;
    if (me.vote === 'in') next.counts.guestsIn -= oldG;
    if (next.names?.[me.vote]) next.names[me.vote] = next.names[me.vote].filter((p) => p.name !== me.name);
  }
  next.counts[choice] += 1 + newG;
  if (choice === 'in') next.counts.guestsIn += newG;
  if (next.names?.[choice]) next.names[choice].push({ name: me.name, guest: me.kind === 'guest', plus: newG });
  me.vote = choice;
  me.guests = newG;
  return next;
}

async function vote(choice, guests) {
  if (!state?.me || state.game.votingClosed) return false;
  const before = state;
  const seq = ++voteSeq;
  state = applyLocalVote(state, choice, guests);
  render();
  if (guests === undefined) {
    const b = $(`.vote-btns button[data-choice=${choice}]`);
    b.classList.remove('bounce'); void b.offsetWidth; b.classList.add('bounce');
    if (navigator.vibrate && choice === 'in') navigator.vibrate(15);
    toast({ in: "You're in! 💪", maybe: 'Marked as maybe', out: 'Marked as out. Next time!' }[choice]);
  } else {
    toast(state.me.guests ? `Bringing ${state.me.guests} guest${state.me.guests > 1 ? 's' : ''}` : 'No guests');
  }
  try {
    const fresh = await api('/api/vote', { choice, guests });
    if (seq === voteSeq) { state = fresh; render(); saveState(); }
    return true;
  } catch (err) {
    if (seq === voteSeq) {
      state = before;
      render();
      load();
    }
    toast(err.message.includes('fetch') ? "Couldn't save your answer. Check your connection and try again." : err.message);
    return false;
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
// If notifications are allowed but this copy of the app has no subscription yet
// (for example, just installed), it subscribes on its own: no tap needed.
async function syncSubscription() {
  if (!token || !pushSupported) return;
  if (Notification.permission !== 'granted') { maybeAskForPush(); return; }
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub && state?.vapidPublicKey) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(state.vapidPublicKey) });
    }
    if (sub) await api('/api/subscribe', { subscription: sub.toJSON() });
  } catch (err) { console.error(err); }
  renderPush();
}

// Asks once per launch of the installed app, and right after joining in the
// browser, until notifications are on. "Not now" waits two days.
const PUSH_ASK_KEY = 'bfc_push_later';
let pushAskedThisLaunch = false;
function maybeAskForPush(force = false) {
  if (pushAskedThisLaunch || !state?.me || !pushSupported || Notification.permission !== 'default') return;
  if (!force && !isStandalone) return;
  const later = Number(localStorage.getItem(PUSH_ASK_KEY) || 0);
  if (!force && Date.now() - later < 2 * 864e5) return;
  pushAskedThisLaunch = true;
  $('#push-sheet').classList.remove('hidden');
}
$('#ps-on').addEventListener('click', async () => {
  $('#push-sheet').classList.add('hidden');
  await enablePush();
});
$('#ps-later').addEventListener('click', () => {
  $('#push-sheet').classList.add('hidden');
  localStorage.setItem(PUSH_ASK_KEY, String(Date.now()));
});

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
  if (t.matches('#nav button')) show(t.dataset.view);
  else if (t.matches('[data-open-guide]')) openGuide();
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
  else if (t.id === 'guide-back') { if (state?.me) { show(lastView === 'join' ? 'home' : lastView); render(); } else show('join'); }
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
  await syncSubscription();
  maybeAskForPush(true);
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
  localStorage.removeItem(STATE_KEY);
  token = null;
  currentView = null;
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
// Open instantly with the last known screen, then refresh it.
if (token) {
  try {
    const cached = JSON.parse(localStorage.getItem(STATE_KEY) || 'null');
    if (cached?.me) { state = cached; render(); }
  } catch {}
}
load().then(syncSubscription);
