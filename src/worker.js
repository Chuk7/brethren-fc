// Brethren FC availability & notifications app (Cloudflare Worker).
// Serves the API under /api/*, static files from /public, and runs the
// weekly reminder on a cron trigger. All times are Africa/Lagos (UTC+1, no DST).

import { WorkerEntrypoint } from 'cloudflare:workers';
import { buildPushRequest, generateVapidKeys } from './webpush.js';
import { normalisePhone, nextGameDate, prettyTime, LAGOS_OFFSET_MS, GAME_DAY } from './util.js';

const PUSH_BATCH = 40; // free plan allows 50 outgoing requests per invocation
const PIN_MAX_FAILS = 8;
const PIN_WINDOW_MS = 15 * 60 * 1000;
const CHOICES = ['in', 'maybe', 'out'];
const MAX_GUESTS = 10;

const SCHEMA = [
  // Length of the pitch booking for a confirmed match, in minutes.
  `CREATE TABLE IF NOT EXISTS game_sessions (
     date TEXT PRIMARY KEY,
     minutes INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS players (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     phone TEXT NOT NULL UNIQUE,
     kind TEXT NOT NULL DEFAULT 'member',
     invited_by TEXT,
     verified INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     last_seen TEXT)`,
  `CREATE TABLE IF NOT EXISTS devices (
     token TEXT PRIMARY KEY,
     player_id INTEGER NOT NULL,
     created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS subs (
     endpoint TEXT PRIMARY KEY,
     player_id INTEGER NOT NULL,
     p256dh TEXT NOT NULL,
     auth TEXT NOT NULL,
     created_at TEXT NOT NULL,
     fails INTEGER NOT NULL DEFAULT 0,
     is_admin INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS games (
     date TEXT PRIMARY KEY,
     status TEXT NOT NULL DEFAULT 'open',
     kickoff TEXT,
     venue TEXT,
     note TEXT,
     updated_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS votes (
     game_date TEXT NOT NULL,
     player_id INTEGER NOT NULL,
     choice TEXT NOT NULL,
     guests INTEGER NOT NULL DEFAULT 0,  -- unnamed plus-ones the player is bringing
     updated_at TEXT NOT NULL,
     PRIMARY KEY (game_date, player_id))`,
  `CREATE TABLE IF NOT EXISTS announcements (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     audience TEXT NOT NULL,
     created_at TEXT NOT NULL,
     sent INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS otp_requests (
     id TEXT PRIMARY KEY,
     phone TEXT NOT NULL,
     name TEXT NOT NULL,
     kind TEXT NOT NULL,
     invited_by TEXT,
     pin_id TEXT NOT NULL,
     ip TEXT,
     created_at INTEGER NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS admins (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     role TEXT NOT NULL,
     salt TEXT NOT NULL,
     pin_hash TEXT NOT NULL,
     created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS payments (
     game_date TEXT NOT NULL,
     player_id INTEGER NOT NULL,
     amount INTEGER NOT NULL,
     recorded_by TEXT,
     paid_at TEXT NOT NULL,
     PRIMARY KEY (game_date, player_id))`,
  `CREATE TABLE IF NOT EXISTS attendance (
     game_date TEXT NOT NULL,
     player_id INTEGER NOT NULL,
     recorded_by TEXT,
     recorded_at TEXT NOT NULL,
     PRIMARY KEY (game_date, player_id))`,
  `CREATE TABLE IF NOT EXISTS audit_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ts TEXT NOT NULL,
     admin TEXT NOT NULL,
     role TEXT NOT NULL,
     action TEXT NOT NULL,
     detail TEXT)`,
  `CREATE TABLE IF NOT EXISTS admin_fails (ip TEXT NOT NULL, ts INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS subs_player ON subs(player_id)`,
  `CREATE INDEX IF NOT EXISTS devices_player ON devices(player_id)`,
];

// Times are Lagos hours. Days: 0 = Sunday ... 6 = Saturday.
const DEFAULT_SETTINGS = {
  kickoff: '17:00',
  venue: '',
  reminders: 'on',
  remind1_day: '6', remind1_hour: '15',   // Saturday 3pm
  remind2_day: '0', remind2_hour: '9',    // Sunday 9am
  final_hour: '14',                       // Sunday 2pm final check
  min_players: '12',    // In by 2pm to book 1 hour
  min_players_90: '16', // In by 2pm to book 1 hour 30 mins
  match_fee: '3000',
  pitch_per_hour: '0', // naira per hour, set by admins
  pay_details: '',     // e.g. "GTBank 0123456789 Brethren FC"
  map_link: '',        // Google Maps link to the pitch
  dropout_alerts: 'on', // push admins when someone changes In/Maybe to Out
};

let schemaReady = false;

// ---------- helpers ----------

const nowIso = () => new Date().toISOString();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(24)));
}

function clean(str, max) {
  return String(str ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
  schemaReady = true;
}

// Settings are read on almost every request but change rarely, so each
// Worker instance keeps them for a few seconds. Saving clears the copy.
const SETTINGS_TTL_MS = 10_000;
let settingsCache = null;

function settingsFromRows(results) {
  const s = { ...DEFAULT_SETTINGS };
  for (const r of results) s[r.key] = r.value;
  return s;
}

async function getSettings(env) {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) return { ...settingsCache.s };
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all();
  const s = settingsFromRows(results);
  settingsCache = { s, at: Date.now() };
  return { ...s };
}

async function setSetting(env, key, value) {
  settingsCache = null;
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value)
    .run();
}

// VAPID keys are generated on first use and kept in the database,
// so there are no secrets to copy around.
async function getVapid(env) {
  const s = await getSettings(env);
  if (s.vapid_private && s.vapid_public) {
    return { privateJWK: JSON.parse(s.vapid_private), publicKey: s.vapid_public };
  }
  const { privateJWK: jwk, publicKey } = await generateVapidKeys();
  // INSERT OR IGNORE so two first requests racing each other agree on one key.
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind('vapid_private', JSON.stringify(jwk)),
    env.DB.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind('vapid_public', publicKey),
  ]);
  const again = await getSettings(env);
  return { privateJWK: JSON.parse(again.vapid_private), publicKey: again.vapid_public };
}

async function getGame(env, date = nextGameDate()) {
  const s = await getSettings(env);
  const row = await env.DB.prepare('SELECT * FROM games WHERE date = ?').bind(date).first();
  return {
    date,
    mapLink: s.map_link || '',
    status: row?.status || 'open',
    kickoff: row?.kickoff || s.kickoff,
    venue: row?.venue ?? s.venue,
    note: row?.note || '',
  };
}

async function playerFromRequest(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return null;
  const p = await env.DB.prepare(
    'SELECT p.* FROM devices d JOIN players p ON p.id = d.player_id WHERE d.token = ?'
  ).bind(token).first();
  return p || null;
}

async function requirePlayer(request, env) {
  const p = await playerFromRequest(request, env);
  if (!p) throw new HttpError(401, 'Please join first.');
  return p;
}

// Roles: owner (the ADMIN_PIN secret: everything, incl. adding admins),
// admin (games, announcements, players, settings, payments),
// accountant (payments, and read-only view of players and votes).
const ROLES = ['admin', 'accountant'];

// Records who did what on the admin side (and what the automatic jobs sent).
async function audit(env, who, action, detail = '') {
  try {
    await env.DB.prepare('INSERT INTO audit_log (ts, admin, role, action, detail) VALUES (?, ?, ?, ?, ?)')
      .bind(nowIso(), who.name, who.role, action, String(detail).slice(0, 500)).run();
  } catch (e) {
    console.log('audit failed', String(e));
  }
}
const SYSTEM = { name: 'Automatic', role: 'system' };

function pushSummary(p) {
  return p ? `sent to ${p.sent}/${p.devices} devices` : 'no push';
}

async function hashPin(pin, salt) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}:${pin}`));
  return b64url(buf);
}

async function requireAdmin(request, env, roles = ['owner', 'admin']) {
  if (!env.ADMIN_PIN) throw new HttpError(503, 'Admin PIN has not been set up yet (ADMIN_PIN secret).');
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const since = Date.now() - PIN_WINDOW_MS;
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM admin_fails WHERE ip = ? AND ts > ?').bind(ip, since).first();
  if ((row?.n || 0) >= PIN_MAX_FAILS) throw new HttpError(429, 'Too many wrong PINs. Try again in 15 minutes.');
  const pin = request.headers.get('x-admin-pin') || '';
  let who = null;
  if (pin && (await safeEqual(pin, String(env.ADMIN_PIN)))) {
    who = { id: 0, name: 'Owner', role: 'owner' };
  } else if (pin) {
    const { results } = await env.DB.prepare('SELECT id, name, role, salt, pin_hash FROM admins').all();
    for (const a of results) {
      if (await safeEqual(await hashPin(pin, a.salt), a.pin_hash)) { who = { id: a.id, name: a.name, role: a.role }; break; }
    }
  }
  if (!who) {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO admin_fails (ip, ts) VALUES (?, ?)').bind(ip, Date.now()),
      env.DB.prepare('DELETE FROM admin_fails WHERE ts < ?').bind(since),
    ]);
    throw new HttpError(403, 'Wrong PIN.');
  }
  if (!roles.includes(who.role)) throw new HttpError(403, 'Your admin role cannot do that.');
  return who;
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'Bad request.');
  }
}

// ---------- push ----------

// Audience: 'all' | 'in_maybe' | 'not_voted' | 'in'
async function subsForAudience(env, audience, gameDate) {
  let sql = 'SELECT s.endpoint, s.p256dh, s.auth, s.player_id FROM subs s';
  const binds = [];
  if (audience === 'in_maybe' || audience === 'in') {
    sql += " JOIN votes v ON v.player_id = s.player_id AND v.game_date = ? AND v.choice IN (" +
      (audience === 'in' ? "'in'" : "'in','maybe'") + ')';
    binds.push(gameDate);
  } else if (audience === 'admins') {
    sql += ' WHERE s.is_admin = 1';
  } else if (audience === 'not_out') {
    sql += " WHERE s.player_id NOT IN (SELECT player_id FROM votes WHERE game_date = ? AND choice = 'out')";
    binds.push(gameDate);
  } else if (audience === 'not_voted') {
    sql += ' WHERE s.player_id NOT IN (SELECT player_id FROM votes WHERE game_date = ?)';
    binds.push(gameDate);
  }
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return results;
}

// Sends one batch (at most PUSH_BATCH subscriptions). Runs in its own
// invocation when called through the SELF service binding.
async function sendBatch(env, subs, payload) {
  const { privateJWK } = await getVapid(env);
  const s = await getSettings(env);
  const adminContact = s.origin || 'mailto:admin@example.com';
  const stats = { sent: 0, failed: 0, removed: 0 };
  const dead = [];
  const failedEndpoints = [];
  await Promise.all(subs.map(async (sub) => {
    try {
      const req = await buildPushRequest({
        subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        privateJWK,
        subject: adminContact,
        ttl: 60 * 60 * 20,
        topic: payload.topic,
      });
      const res = await fetch(req.endpoint, req.init);
      if (res.ok) stats.sent++;
      else if (res.status === 404 || res.status === 410) { dead.push(sub.endpoint); stats.removed++; }
      else { failedEndpoints.push(sub.endpoint); stats.failed++; console.log('push failed', res.status, await res.text()); }
    } catch (err) {
      failedEndpoints.push(sub.endpoint);
      stats.failed++;
      console.log('push error', String(err));
    }
  }));
  const stmts = [
    ...dead.map((e) => env.DB.prepare('DELETE FROM subs WHERE endpoint = ?').bind(e)),
    ...failedEndpoints.map((e) => env.DB.prepare('UPDATE subs SET fails = fails + 1 WHERE endpoint = ?').bind(e)),
  ];
  if (stmts.length) await env.DB.batch(stmts);
  return stats;
}

async function pushToAudience(env, audience, payload, gameDate = nextGameDate()) {
  const subs = await subsForAudience(env, audience, gameDate);
  const total = { devices: subs.length, sent: 0, failed: 0, removed: 0 };
  const chunks = [];
  for (let i = 0; i < subs.length; i += PUSH_BATCH) chunks.push(subs.slice(i, i + PUSH_BATCH));
  const results = await Promise.all(chunks.map((chunk) =>
    env.SELF && chunks.length > 1 ? env.SELF.sendBatch(chunk, payload) : sendBatch(env, chunk, payload)
  ));
  for (const r of results) {
    total.sent += r.sent;
    total.failed += r.failed;
    total.removed += r.removed;
  }
  return total;
}

// ---------- API handlers ----------

// counts.in / counts.maybe include the guests players are bringing.
async function headcount(env, date) {
  const { results } = await env.DB.prepare(
    `SELECT v.choice, v.guests, p.name, p.kind FROM votes v JOIN players p ON p.id = v.player_id
     WHERE v.game_date = ? ORDER BY v.updated_at`
  ).bind(date).all();
  const counts = { in: 0, maybe: 0, out: 0, guestsIn: 0, guestsMaybe: 0 };
  const names = { in: [], maybe: [], out: [] };
  for (const r of results) {
    const g = r.choice === 'out' ? 0 : r.guests || 0;
    counts[r.choice] += 1 + g;
    if (r.choice === 'in') counts.guestsIn += g;
    if (r.choice === 'maybe') counts.guestsMaybe += g;
    names[r.choice].push({ name: r.name, guest: r.kind === 'guest', plus: g });
  }
  return { counts, names };
}

async function paymentInfo(env, date, playerId) {
  const s = await getSettings(env);
  if (!s.pay_details) return null;
  const paid = await env.DB.prepare('SELECT amount FROM payments WHERE game_date = ? AND player_id = ?').bind(date, playerId).first();
  return { fee: Number(s.match_fee) || 0, details: s.pay_details, paid: !!paid };
}

// Everything the player app needs, fetched in one round trip to the database
// (each separate query costs a full trip, which is what made taps feel slow).
async function apiState(request, env, ctx) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const date = nextGameDate();
  const q = currentQuarter();
  const DB = env.DB;
  const mine = (sql) => DB.prepare(sql).bind(token, date);
  const [setRows, gameRow, votes, ann, meRow, myVote, mySubs, session, strikes, payRow] = await DB.batch([
    DB.prepare('SELECT key, value FROM settings'),
    DB.prepare('SELECT * FROM games WHERE date = ?').bind(date),
    DB.prepare(`SELECT v.choice, v.guests, p.name, p.kind FROM votes v JOIN players p ON p.id = v.player_id
                WHERE v.game_date = ? ORDER BY v.updated_at`).bind(date),
    DB.prepare('SELECT id, title, body, created_at FROM announcements ORDER BY id DESC LIMIT 3'),
    DB.prepare('SELECT p.* FROM devices d JOIN players p ON p.id = d.player_id WHERE d.token = ?').bind(token),
    mine('SELECT v.choice, v.guests FROM devices d JOIN votes v ON v.player_id = d.player_id WHERE d.token = ?1 AND v.game_date = ?2'),
    DB.prepare('SELECT COUNT(*) AS n FROM devices d JOIN subs s ON s.player_id = d.player_id WHERE d.token = ?').bind(token),
    DB.prepare('SELECT minutes FROM game_sessions WHERE date = ?').bind(date),
    DB.prepare(
      `SELECT v.game_date AS d FROM devices dv
       JOIN votes v ON v.player_id = dv.player_id
       JOIN games g ON g.date = v.game_date AND g.status = 'confirmed'
       WHERE dv.token = ?1 AND v.choice = 'in' AND v.game_date >= ?2 AND v.game_date < ?3 AND v.game_date < ?4
         AND EXISTS (SELECT 1 FROM attendance a2 WHERE a2.game_date = v.game_date)
         AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.game_date = v.game_date AND a.player_id = v.player_id)
       ORDER BY v.game_date`
    ).bind(token, q.start, q.end, q.today),
    mine('SELECT pm.amount FROM devices d JOIN payments pm ON pm.player_id = d.player_id WHERE d.token = ?1 AND pm.game_date = ?2'),
  ]);

  const settings = settingsFromRows(setRows.results);
  settingsCache = { s: settings, at: Date.now() };
  const row = gameRow.results[0];
  const game = {
    date,
    mapLink: settings.map_link || '',
    status: row?.status || 'open',
    kickoff: row?.kickoff || settings.kickoff,
    venue: row?.venue ?? settings.venue,
    note: row?.note || '',
  };
  const counts = { in: 0, maybe: 0, out: 0, guestsIn: 0, guestsMaybe: 0 };
  const names = { in: [], maybe: [], out: [] };
  for (const r of votes.results) {
    const g = r.choice === 'out' ? 0 : r.guests || 0;
    counts[r.choice] += 1 + g;
    if (r.choice === 'in') counts.guestsIn += g;
    if (r.choice === 'maybe') counts.guestsMaybe += g;
    names[r.choice].push({ name: r.name, guest: r.kind === 'guest', plus: g });
  }
  const me = meRow.results[0] || null;
  if (me) {
    ctx?.waitUntil(DB.prepare('UPDATE players SET last_seen = ? WHERE id = ?').bind(nowIso(), me.id).run().catch(() => {}));
  }
  const publicKey = settings.vapid_public || (await getVapid(env)).publicKey;
  const minPlayers = Number(settings.min_players) || 12;
  const finalHour = Number(settings.final_hour);
  const v = myVote.results[0];
  const strikeDates = strikes.results.map((r) => r.d);
  return json({
    game: {
      ...game, kickoffLabel: prettyTime(game.kickoff), minPlayers,
      minPlayers90: Number(settings.min_players_90) || 16,
      minutes: game.status === 'confirmed' ? session.results[0]?.minutes || null : null,
      voteDeadline: prettyTime(`${String(finalHour).padStart(2, '0')}:00`),
      votingClosed: game.status === 'confirmed' || votingClosed(game.date, finalHour),
    },
    counts,
    names: me ? names : null, // only signed-up players see who's coming
    me: me ? {
      name: me.name, kind: me.kind, vote: v?.choice || null, guests: v?.guests || 0,
      pushDevices: mySubs.results[0]?.n || 0,
      strikes: { count: strikeDates.length, dates: strikeDates, limit: STRIKE_LIMIT, quarter: q.label },
    } : null,
    announcements: ann.results,
    vapidPublicKey: publicKey,
    smsVerification: otpEnabled(env),
    payment: me && game.status === 'confirmed' && settings.pay_details
      ? { fee: Number(settings.match_fee) || 0, details: settings.pay_details, paid: !!payRow.results[0] }
      : null,
  });
}

const OTP_TTL_MIN = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_PER_PHONE_PER_HOUR = 3;
const OTP_PER_IP_PER_HOUR = 10;

export function otpEnabled(env) {
  return !!env.TERMII_API_KEY;
}

function parseJoin(body) {
  const name = clean(body.name, 40);
  const phone = normalisePhone(body.phone);
  const kind = body.kind === 'guest' ? 'guest' : 'member';
  const invitedBy = kind === 'guest' ? clean(body.invitedBy, 40) : '';
  if (name.length < 2) throw new HttpError(400, 'Please enter your name.');
  if (!phone) throw new HttpError(400, 'Please enter a valid phone number.');
  return { name, phone, kind, invitedBy };
}

// Creates the player (or links this device to the existing player with the
// same phone number) and returns a device token.
async function finishJoin(env, { name, phone, kind, invitedBy }, verified) {
  const existing = await env.DB.prepare('SELECT * FROM players WHERE phone = ?').bind(phone).first();
  let playerId;
  if (existing) {
    playerId = existing.id;
    await env.DB.prepare('UPDATE players SET name = ?, last_seen = ?, verified = MAX(verified, ?) WHERE id = ?')
      .bind(name, nowIso(), verified ? 1 : 0, playerId).run();
  } else {
    const r = await env.DB.prepare(
      'INSERT INTO players (name, phone, kind, invited_by, verified, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(name, phone, kind, invitedBy || null, verified ? 1 : 0, nowIso(), nowIso()).run();
    playerId = r.meta.last_row_id;
  }
  const token = randomToken();
  await env.DB.prepare('INSERT INTO devices (token, player_id, created_at) VALUES (?, ?, ?)').bind(token, playerId, nowIso()).run();
  return json({ token, returning: !!existing });
}

// Step 1 of joining. Without SMS set up, joins straight away.
// With SMS set up (TERMII_API_KEY), texts a 6-digit code and returns a request id.
async function apiJoin(request, env) {
  const details = parseJoin(await readJson(request));
  if (!otpEnabled(env)) return finishJoin(env, details, false);

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const hourAgo = Date.now() - 60 * 60 * 1000;
  const [byPhone, byIp] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM otp_requests WHERE phone = ? AND created_at > ?').bind(details.phone, hourAgo).first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM otp_requests WHERE ip = ? AND created_at > ?').bind(ip, hourAgo).first(),
  ]);
  if (byPhone.n >= OTP_PER_PHONE_PER_HOUR || byIp.n >= OTP_PER_IP_PER_HOUR) {
    throw new HttpError(429, 'Too many codes requested. Please wait an hour and try again.');
  }

  const base = (env.TERMII_BASE_URL || 'https://v3.api.termii.com').replace(/\/$/, '');
  const res = await fetch(`${base}/api/sms/otp/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      api_key: env.TERMII_API_KEY,
      message_type: 'NUMERIC',
      pin_type: 'NUMERIC',
      to: details.phone,
      from: env.TERMII_SENDER_ID || 'N-Alert',
      channel: env.TERMII_CHANNEL || 'dnd',
      pin_attempts: OTP_MAX_ATTEMPTS,
      pin_time_to_live: OTP_TTL_MIN,
      pin_length: 6,
      pin_placeholder: '< 1234 >',
      message_text: `Your Brethren FC code is < 1234 >. It expires in ${OTP_TTL_MIN} minutes.`,
    }),
  });
  const data = await res.json().catch(() => ({}));
  const pinId = data.pinId || data.pin_id;
  if (!res.ok || !pinId) {
    console.log('termii send failed', res.status, JSON.stringify(data));
    throw new HttpError(502, 'We could not send the SMS code. Check the number and try again.');
  }
  const id = randomToken();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO otp_requests (id, phone, name, kind, invited_by, pin_id, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(id, details.phone, details.name, details.kind, details.invitedBy || null, pinId, ip, Date.now()),
    env.DB.prepare('DELETE FROM otp_requests WHERE created_at < ?').bind(Date.now() - 24 * 60 * 60 * 1000),
  ]);
  return json({ verify: true, requestId: id, phone: details.phone });
}

// Step 2 of joining when SMS codes are on.
async function apiJoinVerify(request, env) {
  const { requestId, code } = await readJson(request);
  const pin = String(code ?? '').replace(/\D/g, '');
  const req = await env.DB.prepare('SELECT * FROM otp_requests WHERE id = ?').bind(String(requestId || '')).first();
  if (!req || Date.now() - req.created_at > OTP_TTL_MIN * 60 * 1000) {
    throw new HttpError(410, 'That code has expired. Please request a new one.');
  }
  if (req.attempts >= OTP_MAX_ATTEMPTS) throw new HttpError(429, 'Too many wrong codes. Please request a new one.');
  if (pin.length !== 6) throw new HttpError(400, 'Enter the 6-digit code from the SMS.');
  await env.DB.prepare('UPDATE otp_requests SET attempts = attempts + 1 WHERE id = ?').bind(req.id).run();

  const base = (env.TERMII_BASE_URL || 'https://v3.api.termii.com').replace(/\/$/, '');
  const res = await fetch(`${base}/api/sms/otp/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: env.TERMII_API_KEY, pin_id: req.pin_id, pin }),
  });
  const data = await res.json().catch(() => ({}));
  const ok = res.ok && (data.verified === true || String(data.verified).toLowerCase() === 'true');
  if (!ok) throw new HttpError(400, 'That code is not right. Please check the SMS and try again.');
  await env.DB.prepare('DELETE FROM otp_requests WHERE id = ?').bind(req.id).run();
  return finishJoin(env, { name: req.name, phone: req.phone, kind: req.kind, invitedBy: req.invited_by }, true);
}

// Players can change their answer until the final check on match day
// (the "final_hour" setting, 2pm by default). After that only admins can.
function votingClosed(gameDate, finalHour, nowMs = Date.now()) {
  if (!Number.isFinite(finalHour)) return false;
  const [y, m, d] = gameDate.split('-').map(Number);
  return nowMs >= Date.UTC(y, m - 1, d, finalHour) - LAGOS_OFFSET_MS;
}

async function apiVote(request, env, ctx) {
  const me = await requirePlayer(request, env);
  const { choice, guests } = await readJson(request);
  if (!CHOICES.includes(choice)) throw new HttpError(400, 'Invalid vote.');
  const game = await getGame(env);
  if (game.status === 'cancelled') throw new HttpError(409, 'This game has been cancelled.');
  const finalHour = Number((await getSettings(env)).final_hour);
  if (game.status === 'confirmed') {
    throw new HttpError(409, 'The match is confirmed, so answers are locked. Message an admin if your plans have changed.');
  }
  if (votingClosed(game.date, finalHour)) {
    throw new HttpError(409, `Voting closed at ${prettyTime(`${String(finalHour).padStart(2, '0')}:00`)} on Sunday. Message an admin if your plans have changed.`);
  }
  const prev = await env.DB.prepare('SELECT choice, guests FROM votes WHERE game_date = ? AND player_id = ?').bind(game.date, me.id).first();
  // (game, settings and player are already in hand; settings come from the short cache)
  let g = guests === undefined ? prev?.guests || 0 : Math.trunc(Number(guests)) || 0;
  g = choice === 'out' ? 0 : Math.max(0, Math.min(MAX_GUESTS, g));
  await env.DB.prepare(
    `INSERT INTO votes (game_date, player_id, choice, guests, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(game_date, player_id) DO UPDATE SET choice = excluded.choice, guests = excluded.guests, updated_at = excluded.updated_at`
  ).bind(game.date, me.id, choice, g, nowIso()).run();

  if (choice === 'out' && (prev?.choice === 'in' || prev?.choice === 'maybe')) {
    const s = await getSettings(env);
    if (s.dropout_alerts === 'on') {
      const { counts } = await headcount(env, game.date);
      const was = prev.choice === 'in' ? 'In' : 'Maybe';
      const extra = prev.guests ? ` (with ${prev.guests} guest${prev.guests > 1 ? 's' : ''})` : '';
      ctx.waitUntil(pushToAudience(env, 'admins', {
        title: `↩️ ${me.name} dropped out`,
        body: `Was ${was}${extra}. Now ${counts.in} in, ${counts.maybe} maybe for ${prettyTime(game.kickoff)} Sunday.`,
        url: '/admin.html',
        topic: 'dropout',
      }, game.date).catch((e) => console.log('dropout alert failed', String(e))));
    }
  }
  return apiState(request, env, ctx);
}

async function apiSubscribe(request, env) {
  const me = await requirePlayer(request, env);
  const { subscription } = await readJson(request);
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  if (!endpoint || !/^https:\/\//.test(endpoint) || !p256dh || !auth) throw new HttpError(400, 'Bad subscription.');
  await env.DB.prepare(
    `INSERT INTO subs (endpoint, player_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET player_id = excluded.player_id, p256dh = excluded.p256dh, auth = excluded.auth, fails = 0`
  ).bind(endpoint, me.id, p256dh, auth, nowIso()).run();
  return json({ ok: true });
}

async function apiTestPush(request, env) {
  const me = await requirePlayer(request, env);
  const { results } = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM subs WHERE player_id = ?').bind(me.id).all();
  if (!results.length) throw new HttpError(400, 'Notifications are not switched on for this device yet.');
  const stats = await sendBatch(env, results.slice(0, PUSH_BATCH), {
    title: 'Brethren FC ⚽',
    body: `Notifications are working, ${me.name.split(' ')[0]}!`,
    url: '/',
    topic: 'test',
  });
  return json(stats);
}

// ---------- admin ----------

async function apiAdminOverview(request, env) {
  const who = await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  const game = await getGame(env);
  const settings = await getSettings(env);
  const { results: players } = await env.DB.prepare(
    `SELECT p.id, p.name, p.phone, p.kind, p.invited_by, p.verified, p.created_at, p.last_seen,
       (SELECT choice FROM votes v WHERE v.player_id = p.id AND v.game_date = ?) AS vote,
       (SELECT guests FROM votes v WHERE v.player_id = p.id AND v.game_date = ?) AS guests,
       (SELECT COUNT(*) FROM subs s WHERE s.player_id = p.id) AS devices,
       (SELECT amount FROM payments pm WHERE pm.player_id = p.id AND pm.game_date = ?) AS paid
     FROM players p ORDER BY p.name COLLATE NOCASE`
  ).bind(game.date, game.date, game.date).all();
  const admins = who.role === 'owner'
    ? (await env.DB.prepare('SELECT id, name, role, created_at FROM admins ORDER BY name').all()).results
    : null;
  const { counts } = await headcount(env, game.date);
  const { results: announcements } = await env.DB.prepare(
    'SELECT * FROM announcements ORDER BY id DESC LIMIT 20'
  ).all();
  return json({
    who,
    game: { ...game, kickoffLabel: prettyTime(game.kickoff), minutes: await sessionMinutes(env, game.date) },
    counts,
    players: who.role === 'accountant' ? players.map(({ phone, ...p }) => p) : players,
    admins,
    announcements,
    settings: Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, settings[k]])),
  });
}

function naira(n) {
  return '₦' + Number(n || 0).toLocaleString('en-NG');
}

// "Those who are in, please pay ₦3,000 into GTBank 0123..." (empty if no details set)
function payLine(settings) {
  if (!settings.pay_details) return '';
  const fee = Number(settings.match_fee) || 0;
  return ` Those who are in, please pay ${fee ? naira(fee) + ' ' : ''}into ${settings.pay_details}.`;
}

const SESSION_MINUTES = [60, 90, 120];

function durationLabel(minutes) {
  return { 60: '1 hour', 90: '1 hour 30 mins', 120: '2 hours' }[minutes] || `${minutes} mins`;
}

// 12 In books 1 hour, 16 In books 1 hour 30 (both adjustable in Settings).
function autoMinutes(inCount, s) {
  return inCount >= (Number(s.min_players_90) || 16) ? 90 : 60;
}

async function sessionMinutes(env, date) {
  const r = await env.DB.prepare('SELECT minutes FROM game_sessions WHERE date = ?').bind(date).first();
  return r?.minutes || null;
}

// The club's usual WhatsApp confirmation, line by line.
function confirmationText({ inCount, minutes, kickoff, venue, note, s }) {
  const fee = Number(s.match_fee) || 0;
  const lines = [`Game confirmed with ${inCount} players for ${durationLabel(minutes)}.`, `Time: ${prettyTime(kickoff)}`];
  if (fee) lines.push(`Amount: ${naira(fee)}`);
  if (venue) lines.push(`Venue: ${venue}`);
  if (s.pay_details) lines.push(`Pay to: ${s.pay_details}`);
  if (note) lines.push(note);
  return lines.join('\n');
}

function gameLabel(game) {
  const d = new Date(game.date + 'T12:00:00Z');
  const day = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
  return day;
}

// Who a push would reach, for the admin's "Are you sure?" step.
async function audienceSize(env, audience, gameDate) {
  const subs = await subsForAudience(env, audience, gameDate);
  return { devices: subs.length, people: new Set(subs.map((x) => x.player_id)).size };
}

async function apiAdminGame(request, env) {
  const who = await requireAdmin(request, env);
  const body = await readJson(request);
  const game = await getGame(env);
  const status = ['open', 'confirmed', 'cancelled'].includes(body.status) ? body.status : game.status;
  const kickoff = /^\d{1,2}:\d{2}$/.test(body.kickoff || '') ? body.kickoff : game.kickoff;
  const venue = body.venue !== undefined ? clean(body.venue, 80) : game.venue;
  const note = body.note !== undefined ? clean(body.note, 200) : game.note;
  const notify = !!body.notify && (status === 'confirmed' || status === 'cancelled');
  const audience = ['all', 'in_maybe', 'in'].includes(body.audience) ? body.audience : 'all';

  const settings = await getSettings(env);
  const { counts } = await headcount(env, game.date);
  const minutes = SESSION_MINUTES.includes(Number(body.minutes)) ? Number(body.minutes) : autoMinutes(counts.in, settings);

  let title = '', msg = '';
  if (notify) {
    const updated = { ...game, status, kickoff, venue, note };
    title = status === 'confirmed' ? '✅ Sunday match confirmed' : '❌ Sunday match cancelled';
    msg = status === 'confirmed'
      ? confirmationText({ inCount: counts.in, minutes, kickoff, venue, note, s: settings })
      : `No match on ${gameLabel(updated)}.${note ? ' ' + note : ''}`;
  }
  if (body.preview) {
    return json({ preview: { title, body: msg, ...(notify ? await audienceSize(env, audience, game.date) : { devices: 0, people: 0 }) } });
  }

  await env.DB.prepare(
    `INSERT INTO games (date, status, kickoff, venue, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET status = excluded.status, kickoff = excluded.kickoff,
       venue = excluded.venue, note = excluded.note, updated_at = excluded.updated_at`
  ).bind(game.date, status, kickoff, venue, note, nowIso()).run();
  if (status === 'confirmed') {
    await env.DB.prepare('INSERT INTO game_sessions (date, minutes) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET minutes = excluded.minutes')
      .bind(game.date, minutes).run();
  }

  let push = null;
  if (notify) {
    push = await pushToAudience(env, audience, { title, body: msg, url: '/', topic: 'game-status' }, game.date);
    await env.DB.prepare('INSERT INTO announcements (title, body, audience, created_at, sent) VALUES (?, ?, ?, ?, ?)')
      .bind(title, msg, audience, nowIso(), push.sent).run();
  }
  if (status !== game.status || notify) {
    await audit(env, who, status === 'confirmed' ? 'Confirmed match' : status === 'cancelled' ? 'Cancelled match' : 'Reopened voting',
      `${game.date} ${prettyTime(kickoff)}${status === 'confirmed' ? ', ' + durationLabel(minutes) : ''}${venue ? ' at ' + venue : ''}; ${pushSummary(push)}`);
  } else {
    await audit(env, who, 'Edited match details', `${game.date} ${prettyTime(kickoff)}${venue ? ' at ' + venue : ''}`);
  }
  return json({ ok: true, push });
}

async function apiAdminAnnounce(request, env) {
  const who = await requireAdmin(request, env);
  const body = await readJson(request);
  const title = clean(body.title, 60) || 'Brethren Football Club';
  const text = String(body.body ?? '').trim().slice(0, 300);
  if (!text) throw new HttpError(400, 'Write a message first.');
  const audience = ['all', 'in_maybe', 'in', 'not_voted'].includes(body.audience) ? body.audience : 'all';
  if (body.preview) return json({ preview: { title, body: text, ...(await audienceSize(env, audience, nextGameDate())) } });
  const push = await pushToAudience(env, audience, { title, body: text, url: '/', topic: 'announce' });
  await env.DB.prepare('INSERT INTO announcements (title, body, audience, created_at, sent) VALUES (?, ?, ?, ?, ?)')
    .bind(title, text, audience, nowIso(), push.sent).run();
  await audit(env, who, 'Sent announcement', `"${title}" to ${audience}; ${pushSummary(push)}`);
  return json({ ok: true, push });
}

async function apiAdminPlayer(request, env) {
  const who = await requireAdmin(request, env);
  const body = await readJson(request);
  const id = Number(body.id);
  if (!id) throw new HttpError(400, 'Missing player.');
  const player = await env.DB.prepare('SELECT name FROM players WHERE id = ?').bind(id).first();
  if (!player) throw new HttpError(404, 'Player not found.');
  if (body.action === 'edit') {
    const name = clean(body.name, 40);
    const phone = normalisePhone(body.phone);
    if (name.length < 2) throw new HttpError(400, 'Name is too short.');
    if (!phone) throw new HttpError(400, 'Enter a valid phone number.');
    const clash = await env.DB.prepare('SELECT id FROM players WHERE phone = ? AND id != ?').bind(phone, id).first();
    if (clash) throw new HttpError(409, 'Another player already has that phone number.');
    await env.DB.prepare('UPDATE players SET name = ?, phone = ? WHERE id = ?').bind(name, phone, id).run();
    await audit(env, who, 'Edited player', `${player.name} → ${name}`);
    return json({ ok: true });
  }
  if (body.action === 'delete') {
    await audit(env, who, 'Removed player', player.name);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM votes WHERE player_id = ?').bind(id),
      env.DB.prepare('DELETE FROM subs WHERE player_id = ?').bind(id),
      env.DB.prepare('DELETE FROM devices WHERE player_id = ?').bind(id),
      env.DB.prepare('DELETE FROM attendance WHERE player_id = ?').bind(id),
      env.DB.prepare('DELETE FROM payments WHERE player_id = ?').bind(id),
      env.DB.prepare('DELETE FROM players WHERE id = ?').bind(id),
    ]);
  } else if (body.kind === 'member' || body.kind === 'guest') {
    await env.DB.prepare('UPDATE players SET kind = ? WHERE id = ?').bind(body.kind, id).run();
    await audit(env, who, 'Changed player type', `${player.name} → ${body.kind}`);
  } else if (CHOICES.includes(body.vote) || body.vote === null) {
    // Admin can record a vote for someone who replied on WhatsApp instead.
    const date = nextGameDate();
    await audit(env, who, 'Recorded vote', `${player.name}: ${body.vote || 'cleared'} for ${date}`);
    if (body.vote === null) {
      await env.DB.prepare('DELETE FROM votes WHERE game_date = ? AND player_id = ?').bind(date, id).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO votes (game_date, player_id, choice, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(game_date, player_id) DO UPDATE SET choice = excluded.choice, updated_at = excluded.updated_at`
      ).bind(date, id, body.vote, nowIso()).run();
    }
  }
  return json({ ok: true });
}

// ----- payments (weekly match fee) -----

async function recentGameDates(env) {
  const { results } = await env.DB.prepare(
    `SELECT game_date AS d FROM votes UNION SELECT game_date FROM payments UNION SELECT date FROM games
     ORDER BY d DESC LIMIT 12`
  ).all();
  const dates = new Set([nextGameDate(), ...results.map((r) => r.d)]);
  return [...dates].sort().reverse().slice(0, 12);
}

// Who still owes match fees, over the last 10 confirmed matches. Each
// person owes the fee for themselves plus any guests they brought.
async function owesSummary(env, s) {
  const fee = Number(s.match_fee) || 0;
  if (!fee) return { fee, total: 0, players: [] };
  const { results: games } = await env.DB.prepare(
    "SELECT date FROM games WHERE status = 'confirmed' AND date <= ? ORDER BY date DESC LIMIT 10"
  ).bind(nextGameDate()).all();
  if (!games.length) return { fee, total: 0, players: [] };
  const dates = games.map((g) => g.date);
  const marks = dates.map(() => '?').join(',');
  const [att, votes, pays, people] = await env.DB.batch([
    env.DB.prepare(`SELECT game_date, player_id FROM attendance WHERE game_date IN (${marks})`).bind(...dates),
    env.DB.prepare(`SELECT game_date, player_id, choice, guests FROM votes WHERE game_date IN (${marks})`).bind(...dates),
    env.DB.prepare(`SELECT game_date, player_id FROM payments WHERE game_date IN (${marks})`).bind(...dates),
    env.DB.prepare('SELECT id, name, kind FROM players'),
  ]);
  const today = new Date(Date.now() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
  const key = (d, p) => `${d}|${p}`;
  const voteBy = new Map(votes.results.map((v) => [key(v.game_date, v.player_id), v]));
  const paid = new Set(pays.results.map((p) => key(p.game_date, p.player_id)));
  const byPlayer = new Map();
  for (const d of dates) {
    const ticked = att.results.filter((a) => a.game_date === d).map((a) => a.player_id);
    const votedIn = votes.results.filter((v) => v.game_date === d && v.choice === 'in').map((v) => v.player_id);
    // Before the match is over, everyone In owes (plus walk-ins already ticked).
    // Afterwards, if Match day was ticked, only those who actually played.
    const liable = d < today && ticked.length ? ticked : [...new Set([...votedIn, ...ticked])];
    for (const pid of liable) {
      if (paid.has(key(d, pid))) continue;
      const v = voteBy.get(key(d, pid));
      const guests = v && v.choice !== 'out' ? v.guests || 0 : 0;
      const entry = byPlayer.get(pid) || { id: pid, games: [], total: 0 };
      entry.games.push({ date: d, amount: fee * (1 + guests), guests });
      entry.total += fee * (1 + guests);
      byPlayer.set(pid, entry);
    }
  }
  const names = new Map(people.results.map((p) => [p.id, p]));
  const players = [...byPlayer.values()]
    .filter((e) => names.has(e.id))
    .map((e) => ({ ...e, name: names.get(e.id).name, kind: names.get(e.id).kind }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  return { fee, total: players.reduce((n, p) => n + p.total, 0), players, matches: dates.length };
}

// No-show strikes: voted In for a confirmed match that's over, Match day was
// ticked, and they weren't ticked as played. Counted per calendar quarter.
const STRIKE_LIMIT = 3;

function currentQuarter(nowMs = Date.now()) {
  const d = new Date(nowMs + LAGOS_OFFSET_MS);
  const y = d.getUTCFullYear();
  const q = Math.floor(d.getUTCMonth() / 3);
  const pad = (n) => String(n).padStart(2, '0');
  const start = `${y}-${pad(q * 3 + 1)}-01`;
  const end = q === 3 ? `${y + 1}-01-01` : `${y}-${pad(q * 3 + 4)}-01`;
  return { label: `Q${q + 1} ${y}`, start, end, today: d.toISOString().slice(0, 10) };
}

async function strikesSummary(env, playerId = null) {
  const q = currentQuarter();
  const { results } = await env.DB.prepare(
    `SELECT v.player_id AS id, p.name, p.kind, COUNT(*) AS strikes, GROUP_CONCAT(v.game_date) AS dates
     FROM votes v
     JOIN players p ON p.id = v.player_id
     JOIN games g ON g.date = v.game_date AND g.status = 'confirmed'
     WHERE v.choice = 'in' AND v.game_date >= ?1 AND v.game_date < ?2 AND v.game_date < ?3
       AND (?4 IS NULL OR v.player_id = ?4)
       AND EXISTS (SELECT 1 FROM attendance a2 WHERE a2.game_date = v.game_date)
       AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.game_date = v.game_date AND a.player_id = v.player_id)
     GROUP BY v.player_id ORDER BY strikes DESC, p.name COLLATE NOCASE`
  ).bind(q.start, q.end, q.today, playerId).all();
  return {
    quarter: q.label, limit: STRIKE_LIMIT,
    players: results.map((r) => ({ ...r, dates: String(r.dates || '').split(',').sort() })),
  };
}

async function myStrikes(env, playerId) {
  const s = await strikesSummary(env, playerId);
  const mine = s.players[0];
  return { count: mine?.strikes || 0, dates: mine?.dates || [], limit: s.limit, quarter: s.quarter };
}

async function apiAdminOwes(request, env) {
  await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  return json(await owesSummary(env, await getSettings(env)));
}

async function apiAdminPayments(request, env) {
  await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  const url = new URL(request.url);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date') || '') ? url.searchParams.get('date') : nextGameDate();
  const s = await getSettings(env);
  const { results: players } = await env.DB.prepare(
    `SELECT p.id, p.name, p.kind,
       (SELECT choice FROM votes v WHERE v.player_id = p.id AND v.game_date = ?1) AS vote,
       (SELECT guests FROM votes v WHERE v.player_id = p.id AND v.game_date = ?1) AS guests,
       pm.amount AS paid, pm.recorded_by, pm.paid_at,
       (SELECT 1 FROM attendance a WHERE a.player_id = p.id AND a.game_date = ?1) AS played
     FROM players p LEFT JOIN payments pm ON pm.player_id = p.id AND pm.game_date = ?1
     ORDER BY CASE (SELECT choice FROM votes v WHERE v.player_id = p.id AND v.game_date = ?1)
       WHEN 'in' THEN 0 WHEN 'maybe' THEN 1 ELSE 2 END, p.name COLLATE NOCASE`
  ).bind(date).all();
  const total = players.reduce((sum, p) => sum + (p.paid || 0), 0);
  const paidCount = players.filter((p) => p.paid != null).length;
  const playedCount = players.filter((p) => p.played).length;
  return json({ date, fee: Number(s.match_fee) || 0, players, total, paidCount, playedCount, dates: await recentGameDates(env) });
}

async function apiAdminPay(request, env) {
  const who = await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  const body = await readJson(request);
  const id = Number(body.playerId);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : null;
  if (!id || !date) throw new HttpError(400, 'Missing player or date.');
  const pname = (await env.DB.prepare('SELECT name FROM players WHERE id = ?').bind(id).first())?.name || `#${id}`;
  await audit(env, who, body.paid ? 'Marked paid' : 'Unmarked paid', `${pname}, ${date}`);
  if (body.paid) {
    const s = await getSettings(env);
    // Default: the fee for the player plus any guests they brought.
    const v = await env.DB.prepare("SELECT guests FROM votes WHERE game_date = ? AND player_id = ? AND choice != 'out'").bind(date, id).first();
    const amount = Number.isInteger(body.amount) && body.amount >= 0 ? body.amount : (Number(s.match_fee) || 0) * (1 + (v?.guests || 0));
    await env.DB.prepare(
      `INSERT INTO payments (game_date, player_id, amount, recorded_by, paid_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(game_date, player_id) DO UPDATE SET amount = excluded.amount, recorded_by = excluded.recorded_by, paid_at = excluded.paid_at`
    ).bind(date, id, amount, who.name, nowIso()).run();
    // Paying for a game implies they played.
    await env.DB.prepare('INSERT OR IGNORE INTO attendance (game_date, player_id, recorded_by, recorded_at) VALUES (?, ?, ?, ?)')
      .bind(date, id, who.name, nowIso()).run();
  } else {
    await env.DB.prepare('DELETE FROM payments WHERE game_date = ? AND player_id = ?').bind(date, id).run();
  }
  return json({ ok: true });
}

async function apiAdminAttend(request, env) {
  const who = await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  const body = await readJson(request);
  const id = Number(body.playerId);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : null;
  if (!id || !date) throw new HttpError(400, 'Missing player or date.');
  const pname = (await env.DB.prepare('SELECT name FROM players WHERE id = ?').bind(id).first())?.name || `#${id}`;
  await audit(env, who, body.played ? 'Marked played' : 'Unmarked played', `${pname}, ${date}`);
  if (body.played) {
    await env.DB.prepare('INSERT OR IGNORE INTO attendance (game_date, player_id, recorded_by, recorded_at) VALUES (?, ?, ?, ?)')
      .bind(date, id, who.name, nowIso()).run();
  } else {
    await env.DB.prepare('DELETE FROM attendance WHERE game_date = ? AND player_id = ?').bind(date, id).run();
  }
  return json({ ok: true });
}

// Someone turned up who never answered in the app. If they give a phone
// number that matches a player, that player is ticked; otherwise a new player
// is created (with a placeholder number if they gave none, which an admin can
// fill in later so they're linked when they join the app themselves).
async function apiAdminWalkin(request, env) {
  const who = await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  const body = await readJson(request);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : nextGameDate();
  const name = clean(body.name, 40);
  if (name.length < 2) throw new HttpError(400, 'Enter their name.');
  const kind = body.kind === 'guest' ? 'guest' : 'member';
  const invitedBy = kind === 'guest' ? clean(body.invitedBy, 40) : '';
  let phone = null;
  if (String(body.phone || '').trim()) {
    phone = normalisePhone(body.phone);
    if (!phone) throw new HttpError(400, 'That phone number doesn\'t look right. Leave it empty if you don\'t have it.');
  }
  let player = phone ? await env.DB.prepare('SELECT id, name FROM players WHERE phone = ?').bind(phone).first() : null;
  let created = false;
  if (!player) {
    const r = await env.DB.prepare(
      'INSERT INTO players (name, phone, kind, invited_by, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id, name'
    ).bind(name, phone || `nophone:${crypto.randomUUID()}`, kind, invitedBy || null, nowIso()).first();
    player = r; created = true;
  }
  await env.DB.prepare('INSERT OR IGNORE INTO attendance (game_date, player_id, recorded_by, recorded_at) VALUES (?, ?, ?, ?)')
    .bind(date, player.id, who.name, nowIso()).run();
  await audit(env, who, 'Added walk-in', `${player.name}${created ? ' (new)' : ''}, ${date}`);
  return json({ ok: true, id: player.id, created, name: player.name });
}

// Attendance history, admin side only. Per player and per game.
// Removes everything recorded for one Sunday (answers, attendance, payments,
// the game itself), for test runs or mistakes. History, strikes and who owes
// are all worked out from these rows, so they stop counting it straight away.
async function apiAdminClearDate(request, env) {
  const who = await requireAdmin(request, env, ['owner', 'admin']);
  const { date } = await readJson(request);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new HttpError(400, 'Pick a game date.');
  if (date > nextGameDate()) throw new HttpError(400, 'That game has not happened yet.');
  const count = (t, col = 'game_date') => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`).bind(date);
  const [v, a, p] = await env.DB.batch([count('votes'), count('attendance'), count('payments')]);
  await env.DB.batch(['votes', 'attendance', 'payments'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE game_date = ?`).bind(date))
    .concat(['games', 'game_sessions'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE date = ?`).bind(date))));
  const detail = `${date}: ${v.results[0].n} answers, ${a.results[0].n} attendance, ${p.results[0].n} payments`;
  await audit(env, who, 'Removed a game\'s records', detail);
  return json({ ok: true, removed: { votes: v.results[0].n, attendance: a.results[0].n, payments: p.results[0].n } });
}

async function apiAdminHistory(request, env) {
  await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  const { results: players } = await env.DB.prepare(
    `SELECT p.id, p.name, p.kind, p.created_at,
       (SELECT COUNT(*) FROM votes v WHERE v.player_id = p.id AND v.choice = 'in') AS voted_in,
       (SELECT COUNT(*) FROM votes v WHERE v.player_id = p.id AND v.choice = 'maybe') AS voted_maybe,
       (SELECT COUNT(*) FROM votes v WHERE v.player_id = p.id AND v.choice = 'out') AS voted_out,
       (SELECT COUNT(*) FROM attendance a WHERE a.player_id = p.id) AS played,
       (SELECT COALESCE(SUM(guests), 0) FROM votes v WHERE v.player_id = p.id AND v.choice != 'out') AS guests_brought,
       (SELECT MAX(game_date) FROM attendance a WHERE a.player_id = p.id) AS last_played,
       (SELECT COUNT(*) FROM votes v WHERE v.player_id = p.id AND v.choice = 'in'
          AND v.game_date IN (SELECT game_date FROM attendance)
          AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.player_id = p.id AND a.game_date = v.game_date)) AS no_shows,
       (SELECT COALESCE(SUM(amount), 0) FROM payments pm WHERE pm.player_id = p.id) AS paid_total,
       (SELECT COUNT(*) FROM payments pm WHERE pm.player_id = p.id) AS paid_games
     FROM players p ORDER BY played DESC, voted_in DESC, p.name COLLATE NOCASE`
  ).all();
  const { results: games } = await env.DB.prepare(
    `WITH d AS (SELECT game_date AS date FROM votes UNION SELECT game_date FROM attendance
                UNION SELECT game_date FROM payments UNION SELECT date FROM games)
     SELECT d.date,
       (SELECT status FROM games g WHERE g.date = d.date) AS status,
       (SELECT COALESCE(SUM(1 + guests), 0) FROM votes v WHERE v.game_date = d.date AND v.choice = 'in') AS voted_in,
       (SELECT COALESCE(SUM(1 + guests), 0) FROM votes v WHERE v.game_date = d.date AND v.choice = 'maybe') AS voted_maybe,
       (SELECT COALESCE(SUM(guests), 0) FROM votes v WHERE v.game_date = d.date AND v.choice != 'out') AS guests,
       (SELECT COUNT(*) FROM attendance a WHERE a.game_date = d.date) AS played,
       (SELECT COUNT(*) FROM votes v WHERE v.game_date = d.date AND v.choice = 'in'
          AND EXISTS (SELECT 1 FROM attendance WHERE game_date = d.date)
          AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.player_id = v.player_id AND a.game_date = d.date)) AS no_shows,
       (SELECT COUNT(*) FROM attendance a WHERE a.game_date = d.date
          AND NOT EXISTS (SELECT 1 FROM votes v WHERE v.player_id = a.player_id AND v.game_date = d.date AND v.choice = 'in')) AS walk_ins,
       (SELECT COALESCE(SUM(amount), 0) FROM payments pm WHERE pm.game_date = d.date) AS collected
     FROM d ORDER BY d.date DESC LIMIT 52`
  ).all();
  return json({ players, games });
}

// ----- dashboard -----

async function apiAdminDashboard(request, env) {
  const who = await requireAdmin(request, env, ['owner', 'admin', 'accountant']);
  const game = await getGame(env);
  const settings = await getSettings(env);
  const { counts } = await headcount(env, game.date);
  const year = game.date.slice(0, 4);
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();

  const [reach, notVoted, trend, season, top, noShows, activity] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) AS players,
         SUM(kind = 'member') AS members, SUM(kind = 'guest') AS guests, SUM(verified) AS verified,
         SUM(EXISTS (SELECT 1 FROM subs s WHERE s.player_id = p.id)) AS with_push,
         (SELECT COUNT(*) FROM subs) AS devices,
         SUM(created_at > ?) AS new_week
       FROM players p`
    ).bind(weekAgo),
    env.DB.prepare(
      `SELECT p.name, EXISTS (SELECT 1 FROM subs s WHERE s.player_id = p.id) AS push
       FROM players p WHERE p.id NOT IN (SELECT player_id FROM votes WHERE game_date = ?)
       ORDER BY p.name COLLATE NOCASE LIMIT 100`
    ).bind(game.date),
    env.DB.prepare(
      `WITH d AS (SELECT game_date AS date FROM votes UNION SELECT game_date FROM attendance
                  UNION SELECT game_date FROM payments UNION SELECT date FROM games)
       SELECT * FROM (
         SELECT d.date,
           (SELECT status FROM games g WHERE g.date = d.date) AS status,
           (SELECT COALESCE(SUM(1 + guests), 0) FROM votes v WHERE v.game_date = d.date AND v.choice = 'in') AS heads_in,
           (SELECT COUNT(*) FROM attendance a WHERE a.game_date = d.date) AS played,
           (SELECT COALESCE(SUM(amount), 0) FROM payments pm WHERE pm.game_date = d.date) AS collected
         FROM d ORDER BY d.date DESC LIMIT 10
       ) ORDER BY date`
    ),
    env.DB.prepare(
      `SELECT
         (SELECT COUNT(DISTINCT game_date) FROM attendance WHERE substr(game_date, 1, 4) = ?1) AS games,
         (SELECT COUNT(*) FROM attendance WHERE substr(game_date, 1, 4) = ?1) AS appearances,
         (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE substr(game_date, 1, 4) = ?1) AS collected,
         (SELECT COUNT(*) FROM games WHERE status = 'cancelled' AND substr(date, 1, 4) = ?1) AS cancelled`
    ).bind(year),
    env.DB.prepare(
      `SELECT p.name, COUNT(*) AS played FROM attendance a JOIN players p ON p.id = a.player_id
       WHERE substr(a.game_date, 1, 4) = ? GROUP BY a.player_id ORDER BY played DESC, p.name LIMIT 5`
    ).bind(year),
    env.DB.prepare(
      `SELECT p.name, COUNT(*) AS no_shows FROM votes v JOIN players p ON p.id = v.player_id
       WHERE v.choice = 'in' AND substr(v.game_date, 1, 4) = ?
         AND v.game_date IN (SELECT game_date FROM attendance)
         AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.player_id = v.player_id AND a.game_date = v.game_date)
       GROUP BY v.player_id ORDER BY no_shows DESC, p.name LIMIT 5`
    ).bind(year),
    env.DB.prepare('SELECT ts, admin, role, action, detail FROM audit_log ORDER BY id DESC LIMIT 6'),
  ]);
  return json({
    who,
    game: { ...game, kickoffLabel: prettyTime(game.kickoff) },
    counts,
    settings: {
      match_fee: Number(settings.match_fee) || 0,
      pitch_per_hour: Number(settings.pitch_per_hour) || 0,
      min_players: Number(settings.min_players) || 12,
      min_players_90: Number(settings.min_players_90) || 16,
      reminders: settings.reminders,
    },
    owes: await owesSummary(env, settings),
    strikes: await strikesSummary(env),
    reach: reach.results[0],
    notVoted: notVoted.results,
    trend: trend.results,
    season: { year, ...season.results[0], top: top.results, noShows: noShows.results },
    activity: who.role === 'accountant' ? [] : activity.results,
  });
}

async function apiAdminAudit(request, env) {
  await requireAdmin(request, env, ['owner', 'admin']);
  const url = new URL(request.url);
  const before = Number(url.searchParams.get('before')) || 1e12;
  const { results } = await env.DB.prepare(
    'SELECT id, ts, admin, role, action, detail FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT 100'
  ).bind(before).all();
  const { results: announcements } = await env.DB.prepare(
    'SELECT id, title, body, audience, created_at, sent FROM announcements ORDER BY id DESC LIMIT 50'
  ).all();
  return json({ log: results, announcements });
}

// ----- admin accounts (owner only) -----

async function apiAdminAdmins(request, env) {
  const who = await requireAdmin(request, env, ['owner']);
  const body = await readJson(request);
  if (body.action === 'delete') {
    const a = await env.DB.prepare('SELECT name FROM admins WHERE id = ?').bind(Number(body.id)).first();
    await audit(env, who, 'Removed admin', a?.name || '');
    await env.DB.prepare('DELETE FROM admins WHERE id = ?').bind(Number(body.id)).run();
    return json({ ok: true });
  }
  const name = clean(body.name, 40);
  const role = ROLES.includes(body.role) ? body.role : null;
  const pin = String(body.pin ?? '');
  if (name.length < 2 || !role) throw new HttpError(400, 'Give the admin a name and a role.');
  if (!/^\d{4,8}$/.test(pin)) throw new HttpError(400, 'PIN must be 4 to 8 digits.');
  if (pin === String(env.ADMIN_PIN)) throw new HttpError(400, 'Choose a different PIN.');
  const { results } = await env.DB.prepare('SELECT salt, pin_hash FROM admins').all();
  for (const a of results) {
    if ((await hashPin(pin, a.salt)) === a.pin_hash) throw new HttpError(400, 'Another admin already uses that PIN.');
  }
  const salt = randomToken();
  await env.DB.prepare('INSERT INTO admins (name, role, salt, pin_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(name, role, salt, await hashPin(pin, salt), nowIso()).run();
  await audit(env, who, 'Added admin', `${name} (${role})`);
  return json({ ok: true });
}

// Lets an admin's phone get "decide today's game" alerts.
async function apiAdminSubscribe(request, env) {
  await requireAdmin(request, env);
  const { subscription, playerToken } = await readJson(request);
  const endpoint = subscription?.endpoint;
  if (!endpoint || !/^https:\/\//.test(endpoint) || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new HttpError(400, 'Bad subscription.');
  }
  const dev = playerToken
    ? await env.DB.prepare('SELECT player_id FROM devices WHERE token = ?').bind(String(playerToken)).first()
    : null;
  await env.DB.prepare(
    `INSERT INTO subs (endpoint, player_id, p256dh, auth, created_at, is_admin) VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(endpoint) DO UPDATE SET is_admin = 1, p256dh = excluded.p256dh, auth = excluded.auth, fails = 0`
  ).bind(endpoint, dev?.player_id ?? 0, subscription.keys.p256dh, subscription.keys.auth, nowIso()).run();
  return json({ ok: true });
}

async function apiAdminSettings(request, env) {
  const who = await requireAdmin(request, env);
  const body = await readJson(request);
  await audit(env, who, 'Saved settings', '');
  if (/^\d{1,2}:\d{2}$/.test(body.kickoff || '')) await setSetting(env, 'kickoff', body.kickoff);
  if (body.venue !== undefined) await setSetting(env, 'venue', clean(body.venue, 80));
  for (const key of ['reminders']) {
    if (body[key] === 'on' || body[key] === 'off') await setSetting(env, key, body[key]);
  }
  for (const key of ['remind1_day', 'remind2_day']) {
    if (/^[0-6]$/.test(String(body[key] ?? ''))) await setSetting(env, key, String(body[key]));
  }
  for (const key of ['remind1_hour', 'remind2_hour', 'final_hour']) {
    const h = Number(body[key]);
    if (body[key] !== undefined && Number.isInteger(h) && h >= 0 && h <= 23) await setSetting(env, key, String(h));
  }
  for (const key of ['match_fee', 'pitch_per_hour']) {
    const n = Number(body[key]);
    if (body[key] !== undefined && Number.isInteger(n) && n >= 0 && n <= 10000000) await setSetting(env, key, String(n));
  }
  if (body.pay_details !== undefined) await setSetting(env, 'pay_details', clean(body.pay_details, 120));
  if (body.map_link !== undefined) {
    const link = clean(body.map_link, 300);
    if (link && !/^https:\/\//.test(link)) throw new HttpError(400, 'The map link must start with https://');
    await setSetting(env, 'map_link', link);
  }
  if (body.dropout_alerts === 'on' || body.dropout_alerts === 'off') await setSetting(env, 'dropout_alerts', body.dropout_alerts);
  const mp = Number(body.min_players);
  if (body.min_players !== undefined && Number.isInteger(mp) && mp >= 2 && mp <= 40) await setSetting(env, 'min_players', String(mp));
  const mp90 = Number(body.min_players_90);
  if (body.min_players_90 !== undefined && Number.isInteger(mp90) && mp90 >= 2 && mp90 <= 60) await setSetting(env, 'min_players_90', String(mp90));
  return json({ ok: true });
}

// ---------- scheduled reminders ----------
// The cron runs every hour; settings decide which hour does what, so admins
// can change the times from the admin page without redeploying.

async function claimSlot(env, key) {
  const r = await env.DB.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind(key, nowIso()).run();
  return r.meta.changes === 1; // false if this slot already ran
}

export async function runScheduled(env, nowMs = Date.now()) {
  await ensureSchema(env);
  const s = await getSettings(env);
  const lagos = new Date(nowMs + LAGOS_OFFSET_MS);
  const day = lagos.getUTCDay();
  const hour = lagos.getUTCHours();
  const game = await getGame(env, nextGameDate(nowMs));
  const { counts } = await headcount(env, game.date);
  const isGameDay = day === GAME_DAY;
  const when = isGameDay ? 'today' : 'Sunday';
  const done = [];

  if (game.status === 'cancelled') return { skipped: 'game cancelled' };

  // Vote reminders, only to people who haven't voted yet.
  for (const n of ['1', '2']) {
    if (s.reminders !== 'on') break;
    if (Number(s[`remind${n}_day`]) !== day || Number(s[`remind${n}_hour`]) !== hour) continue;
    if (!(await claimSlot(env, `ran_remind${n}_${game.date}`))) continue;
    const title = isGameDay ? '⚽ Sunday match today: are you in?' : '⚽ Sunday match: are you in?';
    const body = `${counts.in} in, ${counts.maybe} maybe so far for ${prettyTime(game.kickoff)} ${when}. Tap to vote.`;
    const p = await pushToAudience(env, 'not_voted', { title, body, url: '/', topic: 'reminder' }, game.date);
    await audit(env, SYSTEM, `Vote reminder ${n}`, `${body} (${pushSummary(p)})`);
    done.push({ remind: n, ...p });
  }

  // Final check on game day. The match is never confirmed automatically:
  // the pitch has to be booked first, so admins confirm by hand.
  if (isGameDay && Number(s.final_hour) === hour && game.status === 'open' &&
      (await claimSlot(env, `ran_final_${game.date}`))) {
    const min = Number(s.min_players) || 12;
    const enough = counts.in >= min;
    const short = Math.max(0, min - counts.in);
    const length = durationLabel(autoMinutes(counts.in, s));
    const title = enough ? `⚽ We have ${counts.in} for today` : `⚠️ Only ${counts.in} in for today`;
    const body = enough
      ? `Enough for ${length} at ${prettyTime(game.kickoff)}. Voting is closed and the admins are booking the pitch. Confirmation and payment details will follow.`
      : `We need ${short} more for ${prettyTime(game.kickoff)}. The admins will decide shortly.`;
    const players = await pushToAudience(env, 'not_out', { title, body, url: '/', topic: 'reminder' }, game.date);
    const admins = await pushToAudience(env, 'admins', {
      title: enough ? '🛠️ Book the pitch, then confirm' : '🛠️ Decide today\'s game',
      body: enough
        ? `${counts.in} in, ${counts.maybe} maybe: enough for ${length}. Book the pitch, then tap Confirm on the admin page.`
        : `${counts.in} in, ${counts.maybe} maybe (minimum ${min}). Open the admin page to confirm or cancel.`,
      url: '/admin.html',
      topic: 'admin',
    }, game.date);
    await audit(env, SYSTEM, enough ? 'Final check: enough players' : 'Final check: short of players',
      `${counts.in} in (min ${min}); players ${pushSummary(players)}; admins ${pushSummary(admins)}`);
    done.push({ final: enough ? 'enough' : 'short', players, admins });
  }
  return done;
}

// ---------- router ----------

const ROUTES = {
  'GET /api/state': apiState,
  'POST /api/join': apiJoin,
  'POST /api/join/verify': apiJoinVerify,
  'POST /api/vote': apiVote,
  'POST /api/subscribe': apiSubscribe,
  'POST /api/test-push': apiTestPush,
  'GET /api/admin/overview': apiAdminOverview,
  'POST /api/admin/game': apiAdminGame,
  'POST /api/admin/announce': apiAdminAnnounce,
  'POST /api/admin/player': apiAdminPlayer,
  'POST /api/admin/settings': apiAdminSettings,
  'POST /api/admin/subscribe': apiAdminSubscribe,
  'GET /api/admin/payments': apiAdminPayments,
  'GET /api/admin/owes': apiAdminOwes,
  'POST /api/admin/pay': apiAdminPay,
  'POST /api/admin/attend': apiAdminAttend,
  'POST /api/admin/walkin': apiAdminWalkin,
  'POST /api/admin/clear-date': apiAdminClearDate,
  'GET /api/admin/history': apiAdminHistory,
  'POST /api/admin/admins': apiAdminAdmins,
  'GET /api/admin/dashboard': apiAdminDashboard,
  'GET /api/admin/audit': apiAdminAudit,
};

export default class BrethrenFC extends WorkerEntrypoint {
  async fetch(request) {
    const env = this.env;
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const handler = ROUTES[`${request.method} ${url.pathname}`];
    if (!handler) return json({ error: 'Not found' }, 404);
    try {
      await ensureSchema(env);
      if (!url.hostname.includes('localhost') && !url.hostname.startsWith('127.')) {
        this.ctx.waitUntil(rememberOrigin(env, url.origin));
      }
      return await handler(request, env, this.ctx);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  }

  async scheduled(event) {
    const result = await runScheduled(this.env, event.scheduledTime);
    console.log('scheduled', new Date(event.scheduledTime).toISOString(), JSON.stringify(result));
  }

  // Called through the SELF service binding so each batch of pushes
  // gets its own outgoing-request allowance.
  async sendBatch(subs, payload) {
    await ensureSchema(this.env);
    return sendBatch(this.env, subs.slice(0, PUSH_BATCH), payload);
  }
}

let originSaved = null;
async function rememberOrigin(env, origin) {
  if (originSaved === origin) return;
  await setSetting(env, 'origin', origin);
  originSaved = origin;
}
