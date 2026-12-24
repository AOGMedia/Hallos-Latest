const express = require('express');
const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const authMiddleware = require('../../middleware/authMiddleware');

/**
 * Morgan clubs. A player is in the highest club their Morgan Points reach.
 * When their MP drops below their club, they keep it for GRACE_DAYS to get
 * back; after that they move down. Clubs only change looks and access: they
 * never change questions, scores, or what any game pays.
 *
 * Load: nothing polls. A club is re-checked only when that player's MP moves
 * (quizWalletService.recordTransaction, after the money is saved) or when
 * they open the app, plus one sweep every 15 minutes over the few players
 * who are in a grace period. Other players' clubs are read from one small
 * table, never worked out from the ledger.
 *
 * Self-contained and fail-safe: `ensure` makes the table at boot and never
 * throws; every entry point swallows its own errors, so a club can never
 * fail or slow a payment, a wager or a game.
 */

const CLUBS = [
  { id: 'insider', name: 'Insider', at: 1000 },
  { id: 'elite', name: 'Elite', at: 5000 },
  { id: 'royal', name: 'Royal', at: 10000 },
  { id: 'icon', name: 'Icon', at: 50000 },
];
const GRACE_DAYS = 3;
/** Putting MP into a game lowers the balance for a few minutes: only warn if it's still low after this. */
const NOTICE_AFTER_MINUTES = 60;

const rankOf = (id) => CLUBS.findIndex((c) => c.id === id);
const clubFor = (mp) => [...CLUBS].reverse().find((c) => mp >= c.at)?.id ?? null;
const byId = (id) => CLUBS.find((c) => c.id === id) || null;

let ready = false;

async function ensure() {
  try {
    await sequelize.query(`CREATE TABLE IF NOT EXISTS quiz_clubs (
      user_id INTEGER PRIMARY KEY,
      club VARCHAR(16),
      since TIMESTAMPTZ,
      grace_from TIMESTAMPTZ,
      grace_until TIMESTAMPTZ,
      grace_told BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await sequelize.query('CREATE INDEX IF NOT EXISTS quiz_clubs_grace_idx ON quiz_clubs (grace_until) WHERE grace_until IS NOT NULL');
    // First run only: place players who already hold enough MP, quietly.
    const [{ n }] = await sequelize.query('SELECT COUNT(*)::int AS n FROM quiz_clubs', { type: QueryTypes.SELECT });
    if (n === 0) {
      await sequelize.query(
        `INSERT INTO quiz_clubs (user_id, club, since)
         SELECT user_id,
           CASE ${[...CLUBS].reverse().map((c) => `WHEN total >= ${c.at} THEN '${c.id}'`).join(' ')} END,
           NOW()
         FROM (SELECT user_id, SUM(amount) AS total FROM chuta_coin_transactions WHERE status = 'completed' GROUP BY user_id) t
         WHERE total >= ${CLUBS[0].at}
         ON CONFLICT (user_id) DO NOTHING`
      );
    }
    ready = true;
    console.log('✅ Morgan clubs ready');
  } catch (error) {
    console.error('⚠️ Morgan clubs setup failed; nobody shows a club, nothing else is affected:', error.message);
  }
}

const balanceOf = (userId) => require('../../services/quizWalletService').getBalance(userId);

/**
 * Brings one player's club up to date with their MP and returns where they
 * stand. Tells them (bell and email, by their settings) when they join a
 * club, when they've been below for an hour and the grace has started
 * counting, when they're back in time, and when they move down.
 */
async function check(userId) {
  const id = Number(userId);
  if (!ready || !Number.isInteger(id)) return null;
  const mp = await balanceOf(id);
  const target = clubFor(mp);
  const events = [];

  const row = await sequelize.transaction(async (t) => {
    await sequelize.query('INSERT INTO quiz_clubs (user_id) VALUES (:id) ON CONFLICT (user_id) DO NOTHING', { replacements: { id }, transaction: t });
    const [cur] = await sequelize.query('SELECT * FROM quiz_clubs WHERE user_id = :id FOR UPDATE', { replacements: { id }, type: QueryTypes.SELECT, transaction: t });
    const set = (sql, extra = {}) => sequelize.query(`UPDATE quiz_clubs SET ${sql}, updated_at = NOW() WHERE user_id = :id RETURNING *`, { replacements: { id, ...extra }, type: QueryTypes.SELECT, transaction: t }).then((r) => r[0]);
    const now = Date.now();

    if (rankOf(target) >= rankOf(cur.club)) {
      if (target !== cur.club) {
        events.push({ kind: 'joined', club: target });
        return set('club = :target, since = NOW(), grace_from = NULL, grace_until = NULL, grace_told = false', { target });
      }
      if (cur.grace_until) {
        if (cur.grace_told) events.push({ kind: 'kept', club: cur.club });
        return set('grace_from = NULL, grace_until = NULL, grace_told = false');
      }
      return cur;
    }

    // Below their club.
    if (!cur.grace_until) {
      return set(`grace_from = NOW(), grace_until = NOW() + make_interval(days => ${GRACE_DAYS}), grace_told = false`);
    }
    if (new Date(cur.grace_until).getTime() <= now) {
      events.push({ kind: 'dropped', club: cur.club, to: target });
      return set('club = :target, since = NOW(), grace_from = NULL, grace_until = NULL, grace_told = false', { target });
    }
    if (!cur.grace_told && new Date(cur.grace_from).getTime() <= now - NOTICE_AFTER_MINUTES * 60_000) {
      events.push({ kind: 'grace', club: cur.club, until: cur.grace_until });
      return set('grace_told = true');
    }
    return cur;
  });

  for (const e of events) tellAbout(id, e, mp);
  return stateOf(row, mp);
}

function tellAbout(userId, e, mp) {
  const notify = require('../quizNotify');
  const club = byId(e.club);
  if (!club) return;
  if (e.kind === 'joined') notify.safely('clubJoined', { userId, name: club.name });
  if (e.kind === 'kept') notify.safely('clubKept', { userId, name: club.name });
  if (e.kind === 'grace') notify.safely('clubGrace', { userId, name: club.name, at: club.at, short: Math.max(0, club.at - mp) });
  if (e.kind === 'dropped') notify.safely('clubDropped', { userId, name: club.name, to: byId(e.to)?.name || null });
}

/** What the app shows: your club, the grace if any, and the next club up. */
function stateOf(row, mp) {
  const club = row?.club || null;
  const next = CLUBS[rankOf(club) + 1] || null;
  return {
    club,
    balance: mp,
    grace: row?.grace_until ? { until: new Date(row.grace_until).toISOString(), need: Math.max(0, (byId(club)?.at || 0) - mp) } : null,
    next: next ? { id: next.id, at: next.at, need: Math.max(0, next.at - mp) } : null,
    ladder: CLUBS,
    graceDays: GRACE_DAYS,
  };
}

/* ---------- MP moved: check soon after (many ledger rows in a burst become one check) ---------- */
const waiting = new Map();
function changed(userId) {
  const id = Number(userId);
  if (!ready || !Number.isInteger(id) || waiting.has(id)) return;
  try {
    if (require('../../services/websocketManager').serverPlayers?.has(id)) return; // AI players
  } catch { /* no socket server in scripts */ }
  waiting.set(id, setTimeout(() => {
    waiting.delete(id);
    check(id).catch((error) => console.error(`[Clubs] Check for user ${id} failed:`, error.message));
  }, 3000));
}

/** Clubs of many players at once, for lists. Unknown or clubless players are left out. */
async function clubsOf(ids) {
  const clean = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 100);
  if (!ready || !clean.length) return {};
  const rows = await sequelize.query('SELECT user_id, club FROM quiz_clubs WHERE user_id IN (:ids) AND club IS NOT NULL', { replacements: { ids: clean }, type: QueryTypes.SELECT });
  return Object.fromEntries(rows.map((r) => [r.user_id, r.club]));
}

/** Every 15 minutes: only players in a grace period, to warn them once and to move them down when it ends. */
function start() {
  try {
    require('node-cron').schedule('*/15 * * * *', async () => {
      if (!ready) return;
      try {
        const rows = await sequelize.query(
          `SELECT user_id FROM quiz_clubs WHERE grace_until IS NOT NULL
             AND (grace_until <= NOW() OR (grace_told = false AND grace_from <= NOW() - make_interval(mins => ${NOTICE_AFTER_MINUTES})))
           LIMIT 500`,
          { type: QueryTypes.SELECT }
        );
        for (const r of rows) await check(r.user_id).catch((error) => console.error('[Clubs] Sweep check failed:', error.message));
      } catch (error) {
        console.error('[Clubs] Sweep failed:', error.message);
      }
    });
  } catch (error) {
    console.error('⚠️ Morgan clubs sweep could not start:', error.message);
  }
}

const answer = (fn) => async (req, res) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (error) {
    console.error('[Clubs] Request failed:', error.message);
    res.status(500).json({ success: false, message: 'Couldn’t load clubs just now. Please try again.' });
  }
};

const router = express.Router();
router.use(authMiddleware);
router.get('/me', answer(async (req) => (await check(req.user.id)) || stateOf(null, 0)));
router.get('/', answer(async (req) => ({ clubs: await clubsOf(String(req.query.ids || '').split(',')) })));

module.exports = { router, ensure, start, check, changed, clubsOf, clubFor, CLUBS, GRACE_DAYS };
