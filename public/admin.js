// Brethren FC admin page.
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const PIN_KEY = 'bfc_admin_pin';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let pin = sessionStorage.getItem(PIN_KEY) || '';
let data = null;
let tab = 'game';

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-admin-pin': pin, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(out.error || 'Something went wrong.');
    err.status = res.status;
    throw err;
  }
  return out;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const naira = (n) => '₦' + Number(n || 0).toLocaleString('en-NG');
const prettyDate = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const hourLabel = (h) => (h % 12 || 12) + (h < 12 ? 'am' : 'pm');

function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

function pushResult(p) {
  if (!p) return '';
  return ` Push sent to ${p.sent} of ${p.devices} device${p.devices === 1 ? '' : 's'}.` + (p.failed ? ` ${p.failed} failed.` : '');
}

// "Are you sure?" with a preview of the notification and who gets it. Resolves true if confirmed.
function confirmPush({ title, body, people, devices, extra }) {
  return new Promise((resolve) => {
    $('#cm-title').textContent = title;
    $('#cm-body').textContent = body;
    $('#cm-reach').textContent = devices
      ? `This notification goes to ${people} player${people === 1 ? '' : 's'} (${devices} device${devices === 1 ? '' : 's'}) right away. It can't be unsent.`
      : 'Nobody in this group has notifications on yet, so no one will get a push. It will still show in the app.';
    $('#cm-extra').textContent = extra || '';
    $('#confirm-modal').classList.remove('hidden');
    const done = (v) => {
      $('#confirm-modal').classList.add('hidden');
      $('#cm-ok').onclick = $('#cm-cancel').onclick = null;
      resolve(v);
    };
    $('#cm-ok').onclick = () => done(true);
    $('#cm-cancel').onclick = () => done(false);
  });
}

// ---------- login ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  pin = $('#pin').value.trim();
  $('#login-error').textContent = '';
  try {
    await refresh();
    sessionStorage.setItem(PIN_KEY, pin);
  } catch (err) {
    $('#login-error').textContent = err.message;
    pin = '';
  }
});

$('#logout').addEventListener('click', () => {
  sessionStorage.removeItem(PIN_KEY);
  location.reload();
});

async function refresh() {
  data = await api('/api/admin/overview');
  $('#login').classList.add('hidden');
  $('#panel').classList.remove('hidden');
  $('#logout').classList.remove('hidden');
  $('#who').textContent = data.who.role === 'owner' ? 'Owner' : `${data.who.name} · ${data.who.role}`;
  for (const b of $$('#tabs button')) b.classList.toggle('hidden', !b.dataset.roles.split(' ').includes(data.who.role));
  if (data.who.role === 'accountant' && !['players', 'payments'].includes(tab)) tab = 'payments';
  render();
}

function selectTab(t) {
  tab = t;
  render();
}

function render() {
  for (const b of $$('#tabs button')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const p of $$('[data-pane]')) p.classList.toggle('hidden', p.dataset.pane !== tab);
  if (tab === 'game') renderGame();
  if (tab === 'players') renderPlayers();
  if (tab === 'payments') loadPayments();
  if (tab === 'history') loadHistory();
  if (tab === 'announce') renderAnnounce();
  if (tab === 'settings') renderSettings();
}

// ---------- game ----------
function renderGame() {
  const { game, counts, players, settings } = data;
  $('#g-date').textContent = new Date(game.date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }) + ` · ${game.kickoffLabel}`;
  const pill = $('#g-status');
  pill.className = `status-pill status-${game.status}`;
  pill.textContent = { open: 'Voting open', confirmed: 'Confirmed', cancelled: 'Cancelled' }[game.status];
  $('#g-in').textContent = counts.in;
  $('#g-in').title = counts.guestsIn ? `incl. ${counts.guestsIn} guests` : '';
  $('#g-maybe').textContent = counts.maybe;
  $('#g-out').textContent = counts.out;
  const notVoted = players.filter((p) => !p.vote).length;
  const g = counts.guestsIn + counts.guestsMaybe;
  $('#g-notvoted').textContent = `${notVoted} of ${players.length} players haven't voted yet.` +
    (g ? ` Counts include ${counts.guestsIn} guest${counts.guestsIn === 1 ? '' : 's'} with In players and ${counts.guestsMaybe} with Maybes.` : '');
  $('#g-kickoff').value = game.kickoff.padStart(5, '0');
  $('#g-venue').value = game.venue || '';
  $('#g-note').value = game.note || '';
  $('#g-paynote').textContent = settings.pay_details
    ? `The confirmation will end with: “Those who are in, please pay ${naira(settings.match_fee)} into ${settings.pay_details}.”`
    : 'Tip: add the club account in Settings and it will be included in the confirmation.';
  renderMoney();
}

function renderMoney() {
  const { counts, settings } = data;
  const fee = Number(settings.match_fee) || 0;
  const perHour = Number(settings.pitch_per_hour) || 0;
  const low = counts.in * fee;
  const high = (counts.in + counts.maybe) * fee;
  let html = `<div class="counts" style="grid-template-columns:1fr 1fr">
      <div><b>${naira(low)}</b>From ${counts.in} In${counts.guestsIn ? ` (incl. ${counts.guestsIn} guests)` : ''}</div>
      <div><b>${naira(high)}</b>If Maybes come too</div>
    </div>`;
  if (!perHour) {
    html += '<p class="muted small">Add the pitch price per hour in Settings to see which session length the numbers cover.</p>';
  } else {
    html += '<table><tr><th>Session</th><th>Pitch cost</th><th>Players needed</th><th></th></tr>';
    for (const hours of [1, 1.5, 2]) {
      const cost = perHour * hours;
      const need = fee ? Math.ceil(cost / fee) : '–';
      const verdict = low >= cost ? '<span class="chip in">Covered</span>'
        : high >= cost ? '<span class="chip maybe">If Maybes pay</span>'
        : `<span class="chip out">Short ${naira(cost - low)}</span>`;
      html += `<tr><td>${hours === 1 ? '1 hour' : hours + ' hours'}</td><td>${naira(cost)}</td><td>${need}</td><td>${verdict}</td></tr>`;
    }
    html += '</table>';
  }
  $('#money').innerHTML = html;
}

async function setGame(status, notify) {
  const payload = {
    status,
    notify,
    kickoff: $('#g-kickoff').value,
    venue: $('#g-venue').value,
    note: $('#g-note').value,
    audience: $('#g-audience').value,
  };
  try {
    if (notify) {
      const { preview } = await api('/api/admin/game', { ...payload, preview: true });
      const extra = status === 'cancelled' ? 'This also marks the match as cancelled in the app and stops reminders.' : 'This also marks the match as confirmed in the app.';
      if (!(await confirmPush({ ...preview, extra }))) return;
    }
    const r = await api('/api/admin/game', payload);
    toast('Saved.' + pushResult(r.push));
    await refresh();
  } catch (err) { toast(err.message); }
}

$('#g-confirm').addEventListener('click', () => setGame('confirmed', true));
$('#g-cancel').addEventListener('click', () => setGame('cancelled', true));
$('#g-reopen').addEventListener('click', () => setGame('open', false));
$('#g-save').addEventListener('click', () => setGame(data.game.status, false));

// ---------- players ----------
function renderPlayers() {
  const canEdit = data.who.role !== 'accountant';
  const ps = data.players;
  $('#p-count').textContent = `(${ps.length}: ${ps.filter((p) => p.kind === 'member').length} members, ${ps.filter((p) => p.kind === 'guest').length} guests)`;
  const rows = ps.map((p) => {
    const voteSel = canEdit
      ? `<select data-vote="${p.id}"><option value="">–</option>${['in', 'maybe', 'out'].map((c) => `<option ${p.vote === c ? 'selected' : ''} value="${c}">${c}</option>`).join('')}</select>`
      : (p.vote ? `<span class="chip ${p.vote}">${p.vote}</span>` : '–');
    const kindSel = canEdit
      ? `<select data-kind="${p.id}"><option value="member" ${p.kind === 'member' ? 'selected' : ''}>member</option><option value="guest" ${p.kind === 'guest' ? 'selected' : ''}>guest</option></select>`
      : p.kind;
    const phone = p.phone ? `<br><a class="small" href="tel:+${esc(p.phone)}">+${esc(p.phone)}</a>` : '';
    const invited = p.invited_by ? `<br><span class="muted small">via ${esc(p.invited_by)}</span>` : '';
    return `<tr>
      <td><b>${esc(p.name)}</b> ${p.devices ? '🔔' : ''}${p.verified ? ' ✔︎' : ''}${phone}${invited}</td>
      <td>${voteSel}${p.guests && p.vote !== 'out' ? ` <b>+${p.guests}</b>` : ''}</td><td>${kindSel}</td>
      ${canEdit ? `<td><button class="secondary" data-del="${p.id}" data-name="${esc(p.name)}">Remove</button></td>` : ''}
    </tr>`;
  }).join('');
  $('#p-table').innerHTML = `<tr><th>Name</th><th>Sunday</th><th>Type</th>${canEdit ? '<th></th>' : ''}</tr>${rows}`;
  const nopush = ps.filter((p) => !p.devices);
  $('#p-nopush').innerHTML = nopush.length ? nopush.map((p) => esc(p.name)).join(', ') : 'Everyone has notifications on 🎉';
}

document.addEventListener('change', async (e) => {
  const t = e.target;
  try {
    if (t.dataset.vote) {
      await api('/api/admin/player', { id: Number(t.dataset.vote), vote: t.value || null });
      toast('Vote recorded.');
      await refresh();
    } else if (t.dataset.kind) {
      await api('/api/admin/player', { id: Number(t.dataset.kind), kind: t.value });
      toast('Updated.');
      await refresh();
    } else if (t.id === 'pay-date') {
      loadPayments(t.value);
    }
  } catch (err) { toast(err.message); }
});

function shareWhatsApp(text) {
  // wa.me opens WhatsApp (app or web) with the message ready; the admin picks the chat.
  window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener');
}

function whatsappText(kind) {
  const { game, counts, settings } = data;
  const when = `${prettyDate(game.date)}, ${game.kickoffLabel}${game.venue ? ' at ' + game.venue : ''}`;
  const link = `${location.origin}/`;
  if (kind === 'status' && game.status === 'confirmed') {
    return `✅ Brethren FC: game confirmed for ${when}.\n${counts.in} in so far.` +
      (settings.pay_details ? `\nThose who are in, please pay ${naira(settings.match_fee)} into ${settings.pay_details}.` : '') +
      (settings.map_link ? `\nDirections: ${settings.map_link}` : '') +
      `\nNot voted yet? ${link}`;
  }
  if (kind === 'status' && game.status === 'cancelled') {
    return `❌ Brethren FC: no game on ${prettyDate(game.date)}.${game.note ? ' ' + game.note : ''}`;
  }
  return `⚽ Brethren FC: ${when}\nSo far: ${counts.in} in, ${counts.maybe} maybe.\n` +
    `Tap to say if you're in: ${link}\nAdd it to your home screen to get game updates.`;
}

$('#copy-whatsapp').addEventListener('click', () => shareWhatsApp(whatsappText('vote')));
$('#g-whatsapp').addEventListener('click', () => shareWhatsApp(whatsappText('status')));

// ---------- payments ----------
let payDate = null;
async function loadPayments(date = payDate) {
  try {
    const r = await api('/api/admin/payments' + (date ? `?date=${date}` : ''));
    payDate = r.date;
    $('#pay-date').innerHTML = r.dates.map((d) => `<option value="${d}" ${d === r.date ? 'selected' : ''}>${prettyDate(d)}</option>`).join('');
    $('#pay-total').textContent = naira(r.total);
    $('#pay-count').textContent = r.paidCount;
    $('#pay-played').textContent = r.playedCount;
    const ins = r.players.filter((p) => p.vote === 'in').reduce((n, p) => n + 1 + (p.guests || 0), 0);
    $('#pay-expected').textContent = `${ins} In (with guests) → expected ${naira(ins * r.fee)} at ${naira(r.fee)} each. Paying marks the player's guests too.`;
    $('#pay-table').innerHTML = '<tr><th>Player</th><th>Vote</th><th>Played</th><th>Paid</th></tr>' + r.players.map((p) => `
      <tr>
        <td><b>${esc(p.name)}</b>${p.kind === 'guest' ? ' <span class="chip">guest</span>' : ''}
          ${p.paid != null ? `<br><span class="muted small">${naira(p.paid)} · ${esc(p.recorded_by || '')}</span>` : ''}</td>
        <td>${p.vote ? `<span class="chip ${p.vote}">${p.vote}</span>` : '–'}${p.guests && p.vote !== 'out' ? ` <b>+${p.guests}</b>` : ''}</td>
        <td><button class="paid-toggle ${p.played ? 'on' : ''}" data-attend="${p.id}" aria-label="Played"></button></td>
        <td><button class="paid-toggle ${p.paid != null ? 'on' : ''}" data-pay="${p.id}" aria-label="Paid"></button></td>
      </tr>`).join('');
  } catch (err) { toast(err.message); }
}

// ---------- history ----------
async function loadHistory() {
  try {
    const r = await api('/api/admin/history');
    $('#h-players').innerHTML = '<tr><th>Player</th><th>Played</th><th>No-shows</th><th>Voted in</th><th>Maybe / Out</th><th>Guests brought</th><th>Paid</th><th>Last played</th></tr>' +
      r.players.map((p) => `<tr>
        <td><b>${esc(p.name)}</b>${p.kind === 'guest' ? ' <span class="chip">guest</span>' : ''}</td>
        <td>${p.played}</td><td>${p.no_shows ? `<span class="chip out">${p.no_shows}</span>` : 0}</td><td>${p.voted_in}</td><td>${p.voted_maybe} / ${p.voted_out}</td><td>${p.guests_brought}</td>
        <td>${naira(p.paid_total)}</td><td>${p.last_played ? prettyDate(p.last_played) : '–'}</td>
      </tr>`).join('');
    $('#h-games').innerHTML = '<tr><th>Game</th><th>Status</th><th>In / Maybe</th><th>Guests</th><th>Played</th><th>No-shows</th><th>Walk-ins</th><th>Collected</th></tr>' +
      r.games.map((g) => `<tr>
        <td>${prettyDate(g.date)}</td><td>${g.status || 'open'}</td><td>${g.voted_in} / ${g.voted_maybe}</td><td>${g.guests}</td>
        <td>${g.played}</td><td>${g.no_shows}</td><td>${g.walk_ins}</td><td>${naira(g.collected)}</td>
      </tr>`).join('');
  } catch (err) { toast(err.message); }
}

// ---------- announce ----------
function renderAnnounce() {
  $('#a-history').innerHTML = data.announcements.length
    ? data.announcements.map((a) => `<div class="announce"><b>${esc(a.title)}</b>${esc(a.body)}<br><time>${new Date(a.created_at).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })} · ${a.sent} delivered</time></div>`).join('')
    : 'Nothing sent yet.';
}

$('#a-send').addEventListener('click', async () => {
  const body = $('#a-body').value.trim();
  if (!body) { toast('Write a message first.'); return; }
  try {
    const payload = { title: $('#a-title').value, body, audience: $('#a-audience').value };
    const { preview } = await api('/api/admin/announce', { ...payload, preview: true });
    if (!(await confirmPush(preview))) return;
    const r = await api('/api/admin/announce', payload);
    toast('Sent.' + pushResult(r.push));
    $('#a-body').value = '';
    await refresh();
  } catch (err) { toast(err.message); }
});

// ---------- settings ----------
function fillSelect(sel, options, value) {
  sel.innerHTML = options.map(([v, l]) => `<option value="${v}" ${String(v) === String(value) ? 'selected' : ''}>${l}</option>`).join('');
}

function renderSettings() {
  const s = data.settings;
  const days = DAYS.map((d, i) => [i, d]);
  const hours = Array.from({ length: 24 }, (_, h) => [h, hourLabel(h)]);
  $('#s-kickoff').value = s.kickoff.padStart(5, '0');
  $('#s-venue').value = s.venue || '';
  $('#s-fee').value = s.match_fee;
  $('#s-pitch').value = s.pitch_per_hour === '0' ? '' : s.pitch_per_hour;
  $('#s-pay').value = s.pay_details || '';
  $('#s-map').value = s.map_link || '';
  $('#s-dropout').checked = s.dropout_alerts === 'on';
  $('#s-reminders').checked = s.reminders === 'on';
  fillSelect($('#s-r1-day'), days, s.remind1_day);
  fillSelect($('#s-r1-hour'), hours, s.remind1_hour);
  fillSelect($('#s-r2-day'), days, s.remind2_day);
  fillSelect($('#s-r2-hour'), hours, s.remind2_hour);
  fillSelect($('#s-final-hour'), hours, s.final_hour);
  $('#s-auto').checked = s.auto_confirm === 'on';
  $('#s-min').value = s.min_players;

  const owner = data.who.role === 'owner';
  $('#admins-card').classList.toggle('hidden', !owner);
  if (owner) {
    $('#admins-list').innerHTML = data.admins.length
      ? '<table>' + data.admins.map((a) => `<tr><td><b>${esc(a.name)}</b></td><td>${a.role}</td><td><button class="secondary" data-deladmin="${a.id}" data-name="${esc(a.name)}">Remove</button></td></tr>`).join('') + '</table>'
      : '<p class="muted small">No other admins yet. You are signed in with the owner PIN.</p>';
  }
}

$('#s-save').addEventListener('click', async () => {
  try {
    await api('/api/admin/settings', {
      kickoff: $('#s-kickoff').value,
      venue: $('#s-venue').value,
      match_fee: Number($('#s-fee').value || 0),
      pitch_per_hour: Number($('#s-pitch').value || 0),
      pay_details: $('#s-pay').value,
      map_link: $('#s-map').value.trim(),
      dropout_alerts: $('#s-dropout').checked ? 'on' : 'off',
      reminders: $('#s-reminders').checked ? 'on' : 'off',
      remind1_day: $('#s-r1-day').value,
      remind1_hour: $('#s-r1-hour').value,
      remind2_day: $('#s-r2-day').value,
      remind2_hour: $('#s-r2-hour').value,
      final_hour: $('#s-final-hour').value,
      auto_confirm: $('#s-auto').checked ? 'on' : 'off',
      min_players: Number($('#s-min').value),
    });
    toast('Settings saved.');
    await refresh();
  } catch (err) { toast(err.message); }
});

$('#ad-add').addEventListener('click', async () => {
  try {
    await api('/api/admin/admins', { name: $('#ad-name').value, role: $('#ad-role').value, pin: $('#ad-pin').value.trim() });
    toast('Admin added. Give them their PIN.');
    $('#ad-name').value = '';
    $('#ad-pin').value = '';
    await refresh();
  } catch (err) { toast(err.message); }
});

$('#admin-push').addEventListener('click', async () => {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('This browser cannot get notifications. On iPhone, open the Home Screen app first.');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notifications not allowed.');
    await navigator.serviceWorker.register('/sw.js');
    const reg = await navigator.serviceWorker.ready;
    const st = await (await fetch('/api/state')).json();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const pad = '='.repeat((4 - (st.vapidPublicKey.length % 4)) % 4);
      const key = Uint8Array.from(atob((st.vapidPublicKey + pad).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    }
    await api('/api/admin/subscribe', { subscription: sub.toJSON(), playerToken: localStorage.getItem('bfc_token') });
    toast('Admin alerts are on for this phone.');
  } catch (err) { toast(err.message); }
});

// ---------- clicks ----------
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  try {
    if (t.dataset.tab) selectTab(t.dataset.tab);
    else if (t.dataset.pay) {
      const on = !t.classList.contains('on');
      t.classList.toggle('on', on);
      await api('/api/admin/pay', { playerId: Number(t.dataset.pay), date: payDate, paid: on });
      loadPayments();
    } else if (t.dataset.attend) {
      const on = !t.classList.contains('on');
      t.classList.toggle('on', on);
      await api('/api/admin/attend', { playerId: Number(t.dataset.attend), date: payDate, played: on });
      loadPayments();
    } else if (t.dataset.del) {
      if (!confirm(`Remove ${t.dataset.name}? Their votes and notifications are deleted.`)) return;
      await api('/api/admin/player', { id: Number(t.dataset.del), action: 'delete' });
      toast('Removed.');
      await refresh();
    } else if (t.dataset.deladmin) {
      if (!confirm(`Remove admin ${t.dataset.name}?`)) return;
      await api('/api/admin/admins', { id: Number(t.dataset.deladmin), action: 'delete' });
      await refresh();
    }
  } catch (err) { toast(err.message); }
});

if (pin) refresh().catch(() => { sessionStorage.removeItem(PIN_KEY); pin = ''; });
