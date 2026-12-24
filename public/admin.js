// Brethren FC admin page.
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const PIN_KEY = 'bfc_admin_pin';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let pin = sessionStorage.getItem(PIN_KEY) || '';
let data = null;
let tab = 'dash';
let dash = null;
let pFilter = 'all';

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

// Plain "Are you sure?" for actions that aren't notifications.
function confirmAction({ title, body, warning, ok }) {
  return new Promise((resolve) => {
    const box = $('#confirm-modal');
    const preview = box.querySelector('.push-preview');
    const okBtn = $('#cm-ok');
    const oldOk = okBtn.textContent;
    preview.classList.add('hidden');
    $('#cm-reach').textContent = `${title}. ${body}`;
    $('#cm-extra').textContent = warning || '';
    okBtn.textContent = ok || 'Yes';
    box.classList.remove('hidden');
    const done = (v) => {
      box.classList.add('hidden');
      preview.classList.remove('hidden');
      okBtn.textContent = oldOk;
      okBtn.onclick = $('#cm-cancel').onclick = null;
      resolve(v);
    };
    okBtn.onclick = () => done(true);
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
  $('#bnav').classList.remove('hidden');
  $('#logout').classList.remove('hidden');
  $('#who').textContent = data.who.role === 'owner' ? 'Owner' : `${data.who.name} · ${data.who.role}`;
  for (const b of $$('#tabs button')) b.classList.toggle('hidden', !b.dataset.roles.split(' ').includes(data.who.role));
  if (data.who.role === 'accountant' && !['dash', 'players', 'payments', 'history'].includes(tab)) tab = 'dash';
  for (const el of $$('[data-roles]:not(#tabs button)')) el.classList.toggle('hidden', !el.dataset.roles.split(' ').includes(data.who.role));
  render();
}

const MORE_TABS = ['history', 'announce', 'activity', 'settings'];

// On phones, tables with class "stack" become labelled cards: copy each
// column heading onto its cells so CSS can show it.
function labelStackTables(root = document) {
  for (const t of root.querySelectorAll('table.stack')) {
    const head = t.querySelector('tr');
    if (!head) continue;
    const labels = [...head.children].map((c) => c.textContent.trim());
    for (const tr of [...t.querySelectorAll('tr')].slice(1)) {
      [...tr.children].forEach((td, i) => { if (i > 0 && labels[i]) td.dataset.l = labels[i]; });
    }
  }
}
new MutationObserver(() => labelStackTables()).observe(document.body, { childList: true, subtree: true });

function selectTab(t) {
  window.scrollTo(0, 0);
  tab = t;
  render();
}

function render() {
  for (const b of $$('#tabs button, #bnav button[data-tab]')) b.classList.toggle('active', b.dataset.tab === tab);
  $('#more-btn').classList.toggle('active', MORE_TABS.includes(tab));
  $('#more-modal').classList.add('hidden');
  for (const p of $$('[data-pane]')) p.classList.toggle('hidden', p.dataset.pane !== tab);
  if (tab === 'dash') loadDashboard();
  if (tab === 'activity') loadActivity();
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
  const autoMin = counts.in >= Number(settings.min_players_90 || 16) ? 90 : 60;
  $('#g-minutes').options[0].textContent = `Based on headcount (${DURATION[autoMin]})`;
  if (game.minutes) $('#g-minutes').value = String(game.minutes);
  $('#g-paynote').textContent = settings.pay_details
    ? `The confirmation follows the club format: players and session length, time, amount, venue, and “Pay to: ${settings.pay_details}”. You'll see it before it sends.`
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
    minutes: $('#g-minutes').value ? Number($('#g-minutes').value) : undefined,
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
  const all = data.players;
  const q = ($('#p-search').value || '').trim().toLowerCase();
  const ps = all.filter((p) => {
    if (q && !(p.name.toLowerCase().includes(q) || (p.phone && !p.phone.startsWith('nophone:') ? p.phone : '').includes(q.replace(/\D/g, '') || '###'))) return false;
    if (pFilter === 'member') return p.kind === 'member';
    if (pFilter === 'guest') return p.kind === 'guest';
    if (pFilter === 'novote') return !p.vote;
    if (pFilter === 'nopush') return !p.devices;
    if (pFilter === 'unverified') return !p.verified;
    return true;
  });
  $('#p-count').textContent = `(${all.length}: ${all.filter((p) => p.kind === 'member').length} members, ${all.filter((p) => p.kind === 'guest').length} guests)` + (ps.length !== all.length ? ` · showing ${ps.length}` : '');
  const rows = ps.map((p) => {
    const voteSel = canEdit
      ? `<select data-vote="${p.id}"><option value="">–</option>${['in', 'maybe', 'out'].map((c) => `<option ${p.vote === c ? 'selected' : ''} value="${c}">${c}</option>`).join('')}</select>`
      : (p.vote ? `<span class="chip ${p.vote}">${p.vote}</span>` : '–');
    const kindSel = canEdit
      ? `<select data-kind="${p.id}"><option value="member" ${p.kind === 'member' ? 'selected' : ''}>member</option><option value="guest" ${p.kind === 'guest' ? 'selected' : ''}>guest</option></select>`
      : p.kind;
    const phone = p.phone && !p.phone.startsWith('nophone:') ? `<br><a class="small" href="tel:+${esc(p.phone)}">+${esc(p.phone)}</a>` : (p.phone ? '<br><span class="muted small">No phone yet</span>' : '');
    const invited = p.invited_by ? `<br><span class="muted small">via ${esc(p.invited_by)}</span>` : '';
    return `<tr>
      <td><b>${esc(p.name)}</b> ${p.devices ? '🔔' : ''}${p.verified ? ' ✔︎' : ''}${phone}${invited}</td>
      <td>${voteSel}${p.guests && p.vote !== 'out' ? ` <b>+${p.guests}</b>` : ''}</td><td>${kindSel}</td>
      ${canEdit ? `<td style="white-space:nowrap"><button class="secondary" data-edit="${p.id}">Edit</button> <button class="secondary" data-del="${p.id}" data-name="${esc(p.name)}">Remove</button></td>` : ''}
    </tr>`;
  }).join('');
  $('#p-table').innerHTML = `<tr><th>Name</th><th>Sunday</th><th>Type</th>${canEdit ? '<th></th>' : ''}</tr>${rows}`;
  const nopush = all.filter((p) => !p.devices);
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
  // Opens WhatsApp (app or web) with the message ready; the admin picks the chat.
  // api.whatsapp.com directly: the wa.me redirect garbles emoji.
  window.open('https://api.whatsapp.com/send?text=' + encodeURIComponent(text), '_blank', 'noopener');
}

const DURATION = { 60: '1 hour', 90: '1 hour 30 mins', 120: '2 hours' };

function whatsappText(kind) {
  const { game, counts, settings } = data;
  const when = `${prettyDate(game.date)}, ${game.kickoffLabel}${game.venue ? ' at ' + game.venue : ''}`;
  const link = `${location.origin}/`;
  if (kind === 'status' && game.status === 'confirmed') {
    const minutes = game.minutes || (counts.in >= Number(settings.min_players_90 || 16) ? 90 : 60);
    return [
      `Game hereby confirmed with ${counts.in} players for ${DURATION[minutes]}.`, '',
      `Time - ${game.kickoffLabel}`, '',
      Number(settings.match_fee) ? `Amount - ${naira(settings.match_fee)}` : null, '',
      game.venue ? `Venue - ${game.venue}` : null,
      settings.pay_details || null,
      settings.map_link ? `\nDirections: ${settings.map_link}` : null,
      game.note ? `\n${game.note}` : null,
    ].filter((x) => x !== null).join('\n').replace(/\n{3,}/g, '\n\n');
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
let lastPay = null;
$('#pay-search').addEventListener('input', () => loadPayments());
$('#wi-kind').addEventListener('change', () => { $('#wi-by').disabled = $('#wi-kind').value !== 'guest'; });
$('#wi-by').disabled = true;
$('#wi-add').addEventListener('click', async () => {
  $('#wi-error').textContent = '';
  try {
    const r = await api('/api/admin/walkin', { date: payDate, name: $('#wi-name').value, phone: $('#wi-phone').value, kind: $('#wi-kind').value, invitedBy: $('#wi-by').value });
    toast(r.created ? `${r.name} added and marked played` : `${r.name} is already on the app: marked played`);
    for (const id of ['wi-name', 'wi-phone', 'wi-by']) $('#' + id).value = '';
    loadPayments();
  } catch (err) { $('#wi-error').textContent = err.message; }
});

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
    lastPay = r;
    const q = ($('#pay-search').value || '').trim().toLowerCase();
    const walkins = r.players.filter((p) => p.played && p.vote !== 'in').length;
    if (walkins) $('#pay-expected').textContent += ` ${walkins} walk-in${walkins > 1 ? 's' : ''} so far.`;
    $('#pay-table').innerHTML = '<tr><th>Player</th><th>Vote</th><th>Played</th><th>Paid</th></tr>' + r.players.filter((p) => !q || p.name.toLowerCase().includes(q)).map((p) => `
      <tr>
        <td><b>${esc(p.name)}</b>${p.kind === 'guest' ? ' <span class="chip">guest</span>' : ''}${p.played && p.vote !== 'in' ? ' <span class="chip maybe">walk-in</span>' : ''}
          ${p.paid != null ? `<br><span class="muted small">${naira(p.paid)} · ${esc(p.recorded_by || '')}</span>` : ''}</td>
        <td>${p.vote ? `<span class="chip ${p.vote}">${p.vote}</span>` : '–'}${p.guests && p.vote !== 'out' ? ` <b>+${p.guests}</b>` : ''}</td>
        <td><button class="paid-toggle ${p.played ? 'on' : ''}" data-attend="${p.id}" aria-label="Played"></button></td>
        <td><button class="paid-toggle ${p.paid != null ? 'on' : ''}" data-pay="${p.id}" aria-label="Paid"></button></td>
      </tr>`).join('');
  } catch (err) { toast(err.message); }
}

// ---------- history ----------
let historyGames = [];
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-clear-date]');
  if (!b) return;
  const g = historyGames.find((x) => x.date === b.dataset.clearDate);
  if (!g) return;
  const ok = await confirmAction({
    title: `Remove all records for ${prettyDate(g.date)}`,
    body: `This deletes ${g.voted_in + g.voted_maybe} answers (In and Maybe, guests included), ${g.played} attendance ticks and ${naira(g.collected)} in payments for that day. History, no-show strikes and who owes stop counting it.`,
    warning: "Use this for test runs or mistakes. It can't be undone.",
    ok: 'Yes, remove it',
  });
  if (!ok) return;
  try {
    await api('/api/admin/clear-date', { date: g.date });
    toast(`Removed ${prettyDate(g.date)}`);
    loadHistory();
  } catch (err) { toast(err.message); }
});
async function loadHistory() {
  try {
    const r = await api('/api/admin/history');
    $('#h-players').innerHTML = '<tr><th>Player</th><th>Played</th><th>No-shows</th><th>Voted in</th><th>Maybe / Out</th><th>Guests brought</th><th>Paid</th><th>Last played</th></tr>' +
      r.players.map((p) => `<tr>
        <td><b>${esc(p.name)}</b>${p.kind === 'guest' ? ' <span class="chip">guest</span>' : ''}</td>
        <td>${p.played}</td><td>${p.no_shows ? `<span class="chip out">${p.no_shows}</span>` : 0}</td><td>${p.voted_in}</td><td>${p.voted_maybe} / ${p.voted_out}</td><td>${p.guests_brought}</td>
        <td>${naira(p.paid_total)}</td><td>${p.last_played ? prettyDate(p.last_played) : '–'}</td>
      </tr>`).join('');
    const canClear = data.who.role !== 'accountant';
    historyGames = r.games;
    $('#h-games').innerHTML = '<tr><th>Game</th><th>Status</th><th>In / Maybe</th><th>Guests</th><th>Played</th><th>No-shows</th><th>Walk-ins</th><th>Collected</th>' + (canClear ? '<th></th>' : '') + '</tr>' +
      r.games.map((g) => `<tr>
        <td>${prettyDate(g.date)}</td><td>${g.status || 'open'}</td><td>${g.voted_in} / ${g.voted_maybe}</td><td>${g.guests}</td>
        <td>${g.played}</td><td>${g.no_shows}</td><td>${g.walk_ins}</td><td>${naira(g.collected)}</td>
        ${canClear ? `<td><button class="link" data-clear-date="${esc(g.date)}">Remove</button></td>` : ''}
      </tr>`).join('');
  } catch (err) { toast(err.message); }
}

// ---------- dashboard ----------
async function loadDashboard() {
  try {
    dash = await api('/api/admin/dashboard');
    renderDashboard();
  } catch (err) { toast(err.message); }
}

function tile(value, label) {
  return `<div class="tile"><b>${value}</b><span>${label}</span></div>`;
}

function renderDashboard() {
  const d = dash;
  const g = d.game;
  $('#d-date').innerHTML = `${new Date(g.date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}<div class="game-meta">${esc([g.kickoffLabel, g.venue].filter(Boolean).join(' · '))}</div>`;
  const pill = $('#d-status');
  pill.className = `status-pill status-${g.status}`;
  pill.textContent = { open: 'Voting open', confirmed: 'Confirmed', cancelled: 'Cancelled' }[g.status];
  const r = d.reach;
  const pushPct = r.players ? Math.round((r.with_push / r.players) * 100) : 0;
  const min60 = d.settings.min_players, min90 = d.settings.min_players_90;
  const need = d.counts.in < min60 ? [min60 - d.counts.in, 'for 1 hour']
    : d.counts.in < min90 ? [min90 - d.counts.in, 'for 1 hour 30'] : null;
  $('#d-tiles').innerHTML = [
    tile(d.counts.in, `In${d.counts.guestsIn ? ` (incl. ${d.counts.guestsIn} guests)` : ''}`),
    tile(d.counts.maybe, 'Maybe'),
    tile(d.notVoted.length, 'Not voted'),
    tile(need ? `${need[0]} more` : '✓', need ? `needed ${need[1]}${d.counts.in >= min60 ? ' (1 hour is on)' : ''}` : `Enough for 1 hour 30 (${min90}+)`),
    tile(`${pushPct}%`, `${r.with_push} of ${r.players} players get notifications`),
    tile(r.players, `Players (${r.members || 0} members, ${r.guests || 0} guests${r.new_week ? `, ${r.new_week} new this week` : ''})`),
  ].join('');

  // money (reuses the same maths as the Match tab)
  const fee = d.settings.match_fee, perHour = d.settings.pitch_per_hour;
  const low = d.counts.in * fee, high = (d.counts.in + d.counts.maybe) * fee;
  let m = `<div class="tiles" style="margin-top:0">${tile(naira(low), `from ${d.counts.in} In at ${naira(fee)}`)}${tile(naira(high), 'if Maybes come too')}</div>`;
  if (perHour) {
    m += '<table style="margin-top:10px"><tr><th>Session</th><th>Pitch cost</th><th>Players needed</th><th></th></tr>';
    for (const hours of [1, 1.5, 2]) {
      const cost = perHour * hours;
      const verdict = low >= cost ? '<span class="chip in">✓ Covered</span>'
        : high >= cost ? '<span class="chip maybe">If Maybes pay</span>'
        : `<span class="chip out">✗ Short ${naira(cost - low)}</span>`;
      m += `<tr><td>${hours === 1 ? '1 hour' : hours + ' hours'}</td><td>${naira(cost)}</td><td>${fee ? Math.ceil(cost / fee) : '–'}</td><td>${verdict}</td></tr>`;
    }
    m += '</table>';
  } else {
    m += '<p class="muted small">Add the pitch price per hour in Settings to compare against session lengths.</p>';
  }
  $('#d-money').innerHTML = m;

  const t = d.trend;
  columnChart('#c-heads', t.map((x) => ({
    label: shortDate(x.date), value: x.heads_in,
    tip: `<b>${prettyDate(x.date)}</b><br>${x.heads_in} In (with guests)<br>${x.played} marked played${x.status === 'cancelled' ? '<br>Cancelled' : ''}`,
  })), { ref: d.settings.min_players, refLabel: `Min ${d.settings.min_players}` });
  tableView('#c-heads-table', ['Match', 'In (with guests)', 'Played', 'Status'], t.map((x) => [prettyDate(x.date), x.heads_in, x.played, x.status || 'open']));
  columnChart('#c-money', t.map((x) => ({
    label: shortDate(x.date), value: x.collected, fmt: compactNaira,
    tip: `<b>${prettyDate(x.date)}</b><br>${naira(x.collected)} collected<br>${x.played} played`,
  })), { ref: perHour || null, refLabel: perHour ? `1h ${compactNaira(perHour)}` : '', fmt: compactNaira });
  tableView('#c-money-table', ['Match', 'Collected', 'Played'], t.map((x) => [prettyDate(x.date), naira(x.collected), x.played]));

  const se = d.season;
  $('#d-season-h').textContent = `${se.year} season`;
  const avg = se.games ? (se.appearances / se.games).toFixed(1) : '–';
  $('#d-season').innerHTML = `<div class="tiles" style="margin-top:0">${tile(se.games, 'matches with attendance')}${tile(avg, 'average turnout')}${tile(naira(se.collected), 'fees collected')}${tile(se.cancelled, 'cancelled')}</div>
    <div class="grid2" style="margin-top:12px">
      <div><b class="small">Most appearances</b><ul class="mini-list">${se.top.map((p) => `<li><span>${esc(p.name)}</span><b>${p.played}</b></li>`).join('') || '<li class="muted">No attendance yet</li>'}</ul></div>
      <div><b class="small">Most no-shows</b><ul class="mini-list">${se.noShows.map((p) => `<li><span>${esc(p.name)}</span><b>${p.no_shows}</b></li>`).join('') || '<li class="muted">None 🎉</li>'}</ul></div>
    </div>`;

  const st = d.strikes;
  $('#d-strike-q').textContent = `(${st.quarter})`;
  const dots = (n) => Array.from({ length: st.limit }, (_, i) => `<i class="strike${i < n ? ' on' : ''}"></i>`).join('');
  $('#d-strikes').innerHTML = st.players.length
    ? st.players.map((p) => `<li class="${p.strikes >= st.limit ? 'struck' : ''}"><span>${esc(p.name)} <span class="muted small">${p.dates.map(shortDate).join(', ')}</span></span>`
      + `<b class="strikes">${dots(p.strikes)}${p.strikes >= st.limit ? ' <span class="chip out">3 strikes</span>' : ''}</b></li>`).join('')
    : '<li class="muted">No no-shows this quarter 🎉</li>';

  const o = d.owes;
  $('#d-owe-total').textContent = o.total ? `(${naira(o.total)})` : '';
  $('#d-owes').innerHTML = o.players.length
    ? o.players.map((p) => `<li><span>${esc(p.name)} <span class="muted small">${p.games.map((g) => shortDate(g.date) + (g.guests ? ` +${g.guests}` : '')).join(', ')}</span></span><b>${naira(p.total)}</b></li>`).join('')
    : '<li class="muted">Everyone is paid up 🎉</li>';
  $('#d-owes-wa').classList.toggle('hidden', !o.players.length);

  $('#d-nv-count').textContent = `(${d.notVoted.length})`;
  $('#d-notvoted').innerHTML = d.notVoted.length ? d.notVoted.map((p) => esc(p.name) + (p.push ? '' : ' 🔕')).join(', ') : 'Everyone has voted 🎉';
  $('#d-activity-card').classList.toggle('hidden', !d.activity.length && data.who.role === 'accountant');
  $('#d-activity').innerHTML = d.activity.length ? d.activity.map(logRow).join('') : '<p class="muted small">Nothing yet.</p>';
}

const shortDate = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const compactNaira = (n) => (n >= 1000 ? '₦' + (n / 1000).toLocaleString('en-NG', { maximumFractionDigits: 1 }) + 'K' : naira(n));

// Clean axis: a 1/2/5 x 10^n step with at most 5 gridlines.
function niceScale(v) {
  if (v <= 0) return { max: 4, step: 1 };
  const raw = v / 4;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * p).find((x) => x >= raw);
  return { max: step * Math.ceil(v / step), step };
}

// Single-series column chart: thin columns, rounded data-end, hairline grid,
// optional dashed reference line, value on the last column, hover/tap tooltip.
function columnChart(sel, points, { ref = null, refLabel = '', fmt = (n) => String(n) } = {}) {
  const el = $(sel);
  if (!points.length) { el.innerHTML = '<p class="muted small">No matches recorded yet.</p>'; return; }
  const W = 560, H = 200, L = 40, R = ref ? 64 : 12, T = 18, B = 26;
  const { max, step } = niceScale(Math.max(ref || 0, ...points.map((p) => p.value)));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const slot = (W - L - R) / points.length;
  const bw = Math.min(24, slot * 0.6);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc($(sel).previousElementSibling?.textContent || '')}">`;
  for (let v = 0; v <= max + 1e-9; v += step) {
    const yy = y(v);
    svg += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="#e8e8ec" stroke-width="1"/>`;
    svg += `<text x="${L - 6}" y="${yy + 4}" text-anchor="end">${fmt(Math.round(v))}</text>`;
  }
  points.forEach((p, i) => {
    const cx = L + slot * i + slot / 2, x = cx - bw / 2, top = y(p.value), base = y(0), h = Math.max(0, base - top);
    const r = Math.min(4, h);
    if (h > 0) svg += `<path d="M${x},${base} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${base} Z" fill="#c62828"/>`;
    if (i === points.length - 1) svg += `<text class="val" x="${cx}" y="${top - 5}" text-anchor="middle">${fmt(p.value)}</text>`;
    if (points.length <= 12) svg += `<text x="${cx}" y="${H - 8}" text-anchor="middle">${esc(p.label)}</text>`;
    svg += `<rect class="hit" data-i="${i}" x="${L + slot * i}" y="${T}" width="${slot}" height="${H - T - B}" fill="transparent"/>`;
  });
  if (ref) {
    const yy = y(ref);
    svg += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="#5d6b64" stroke-width="1.5" stroke-dasharray="6 4" pointer-events="none"/>`;
    svg += `<text x="${W - R + 6}" y="${yy + 4}" text-anchor="start" pointer-events="none">${esc(refLabel)}</text>`;
  }
  svg += '</svg>';
  el.innerHTML = svg;
  const tip = $('#chart-tip');
  const show = (e) => {
    const i = e.target.dataset?.i;
    if (i === undefined) return;
    tip.innerHTML = points[i].tip;
    tip.classList.remove('hidden');
    const px = (e.clientX ?? 0) + 12, py = (e.clientY ?? 0) - 10;
    tip.style.left = Math.min(px, window.innerWidth - 230) + 'px';
    tip.style.top = Math.max(8, py - tip.offsetHeight) + 'px';
  };
  el.querySelectorAll('.hit').forEach((h) => {
    h.addEventListener('pointerenter', show);
    h.addEventListener('pointermove', show);
    h.addEventListener('pointerdown', show);
    h.addEventListener('pointerleave', () => tip.classList.add('hidden'));
  });
}

function tableView(sel, head, rows) {
  $(sel).innerHTML = `<table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table>`;
}

function logRow(a) {
  const when = new Date(a.ts).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  return `<div class="log-row"><time>${when}</time><br><span class="${a.role === 'system' ? 'sys' : 'who'}">${esc(a.admin)}</span> ${esc(a.action)}${a.detail ? `<div class="muted small">${esc(a.detail)}</div>` : ''}</div>`;
}

// ---------- activity ----------
let oldestLog = null;
async function loadActivity(more = false) {
  try {
    const r = await api('/api/admin/audit' + (more && oldestLog ? `?before=${oldestLog}` : ''));
    if (r.log.length) oldestLog = r.log[r.log.length - 1].id;
    const html = r.log.map(logRow).join('');
    $('#act-log').innerHTML = more ? $('#act-log').innerHTML + html : (html || '<p class="muted small">Nothing yet.</p>');
    $('#act-more').classList.toggle('hidden', r.log.length < 100);
    const aud = { all: 'everyone', in_maybe: 'In + Maybe', in: 'In', not_voted: 'not voted', not_out: 'everyone not Out' };
    $('#act-notes').innerHTML = r.announcements.length ? r.announcements.map((a) => `<div class="announce"><b>${esc(a.title)}</b>${esc(a.body)}<br><time>${new Date(a.created_at).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })} · to ${aud[a.audience] || a.audience} · ${a.sent} delivered</time></div>`).join('') : '<p class="muted small">Nothing sent yet.</p>';
  } catch (err) { toast(err.message); }
}
$('#act-more').addEventListener('click', () => loadActivity(true));

// ---------- CSV ----------
function downloadCsv(name, head, rows) {
  const cell = (v) => {
    let t = String(v ?? '');
    if (/^[=+\-@]/.test(t)) t = "'" + t; // stop spreadsheet formulas
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const csv = [head, ...rows].map((r) => r.map(cell).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$('#p-csv').addEventListener('click', () => {
  const showPhone = data.who.role !== 'accountant';
  downloadCsv('brethren-fc-players.csv',
    ['Name', ...(showPhone ? ['Phone'] : []), 'Type', 'Invited by', 'Verified', 'Notifications', 'This Sunday', 'Guests', 'Joined'],
    data.players.map((p) => [p.name, ...(showPhone ? [p.phone && !p.phone.startsWith('nophone:') ? '+' + p.phone : ''] : []), p.kind, p.invited_by || '', p.verified ? 'yes' : 'no', p.devices ? 'on' : 'off', p.vote || '', p.guests || 0, (p.created_at || '').slice(0, 10)]));
});

$('#h-csv').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/history');
    downloadCsv('brethren-fc-attendance.csv',
      ['Player', 'Type', 'Played', 'No-shows', 'Voted In', 'Maybe', 'Out', 'Guests brought', 'Paid total (NGN)', 'Last played'],
      r.players.map((p) => [p.name, p.kind, p.played, p.no_shows, p.voted_in, p.voted_maybe, p.voted_out, p.guests_brought, p.paid_total, p.last_played || '']));
  } catch (err) { toast(err.message); }
});

// ---------- player search / filter / edit ----------
$('#p-search').addEventListener('input', () => renderPlayers());
$('#p-filters').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-filter]');
  if (!b) return;
  pFilter = b.dataset.filter;
  for (const x of $$('#p-filters button')) x.classList.toggle('active', x === b);
  renderPlayers();
});

let editingId = null;
function openEdit(id) {
  const p = data.players.find((x) => x.id === id);
  if (!p) return;
  editingId = id;
  $('#em-name').value = p.name;
  $('#em-phone').value = p.phone && !p.phone.startsWith('nophone:') ? '+' + p.phone : '';
  $('#em-error').textContent = '';
  $('#edit-modal').classList.remove('hidden');
}
$('#em-cancel').addEventListener('click', () => $('#edit-modal').classList.add('hidden'));
$('#em-save').addEventListener('click', async () => {
  try {
    await api('/api/admin/player', { id: editingId, action: 'edit', name: $('#em-name').value, phone: $('#em-phone').value });
    $('#edit-modal').classList.add('hidden');
    toast('Player updated.');
    await refresh();
  } catch (err) { $('#em-error').textContent = err.message; }
});

$('#d-goto-match').addEventListener('click', () => selectTab('game'));
$('#d-whatsapp').addEventListener('click', () => shareWhatsApp(whatsappText('vote')));
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-table],[data-goto]');
  if (!t) return;
  if (t.dataset.goto) { selectTab(t.dataset.goto); return; }
  const box = $(`#${t.dataset.table}-table`);
  box.classList.toggle('hidden');
  t.textContent = box.classList.contains('hidden') ? 'Show as table' : 'Hide table';
});
setInterval(() => { if (!document.hidden && data && tab === 'dash') loadDashboard(); }, 30000);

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
  $('#s-min').value = s.min_players;
  $('#s-min90').value = s.min_players_90;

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
      min_players: Number($('#s-min').value),
      min_players_90: Number($('#s-min90').value),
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
    if (t.id === 'd-owes-wa') {
      const lines = dash.owes.players.map((p) => `${p.name}: ${naira(p.total)} (${p.games.map((g) => shortDate(g.date)).join(', ')})`);
      shareWhatsApp(`💰 Brethren FC match fees still outstanding:\n${lines.join('\n')}` +
        (data.settings.pay_details ? `\n\nPlease pay to: ${data.settings.pay_details}` : '') + '\nThank you!');
    } else if (t.id === 'more-btn') $('#more-modal').classList.remove('hidden');
    else if (t.id === 'more-close') $('#more-modal').classList.add('hidden');
    else if (t.dataset.tab) selectTab(t.dataset.tab);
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
    } else if (t.dataset.edit) {
      openEdit(Number(t.dataset.edit));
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
