// Pure helpers (no Cloudflare APIs) so they can be unit tested with node --test.

export const LAGOS_OFFSET_MS = 60 * 60 * 1000; // Africa/Lagos is UTC+1 all year
export const GAME_DAY = 0; // Sunday
export const GAME_ROLLOVER_HOUR = 22; // after 10pm Lagos on game day, show next week's game

// Nigerian numbers: 0803... -> 234803...; keeps other country codes as typed.
export function normalisePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = '234' + d.slice(1);
  if (d.length === 10 && /^[789]/.test(d)) d = '234' + d;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

// Date of the next game (YYYY-MM-DD, Lagos calendar).
export function nextGameDate(nowMs = Date.now()) {
  const lagos = new Date(nowMs + LAGOS_OFFSET_MS);
  let add = (GAME_DAY - lagos.getUTCDay() + 7) % 7;
  if (add === 0 && lagos.getUTCHours() >= GAME_ROLLOVER_HOUR) add = 7;
  const d = new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate() + add));
  return d.toISOString().slice(0, 10);
}

export function prettyTime(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  if (!m) return hhmm || '';
  let h = Number(m[1]);
  const suffix = h >= 12 ? 'pm' : 'am';
  h = h % 12 || 12;
  return m[2] === '00' ? `${h}${suffix}` : `${h}:${m[2]}${suffix}`;
}

