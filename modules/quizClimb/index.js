'use strict';
const express = require('express');
const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const authMiddleware = require('../../middleware/authMiddleware');
const model = require('./model');
const collection = require('./collection');
const league = require('./league');
const play = require('./play');

/**
 * The climb: daily missions, the weekly goals, the streak with its shields,
 * chests and XP levels. XP is a progress figure only: it is never money,
 * never changes questions or scores, and never touches the wallet or the
 * stats. Games against AI players count here too (the stats still ignore them).
 *
 * Load: nothing polls. One row per player in quiz_climb, written once after
 * each finished game (lobbyService.endMatch, after the game is saved) and
 * when a chest is opened. One small query a day finds streaks to remind.
 *
 * Self-contained and fail-safe: `ensure` makes the table at boot and never
 * throws; `gameEnded` runs after the game is over and swallows its errors,
 * so the climb can never fail or slow a game.
 */

const BASE_COLUMNS = ['xp', 'day', 'progress', 'chest_opened', 'streak', 'best_streak', 'last_day', 'shields', 'streak_chests', 'week', 'weekly', 'weekly_done', 'played_days', 'last_gain'];
/** Stage 4 (album, trophies, ranks, road, look, league). Saved only once their columns surely exist. */
const MORE_COLUMNS = ['cards', 'trophies', 'mastery', 'look', 'road_chests', 'league_tier', 'league_last'];
/** Stage 4b (ways to play: the ladder and the boss). Saved only once its column surely exists. */
const PLAY_COLUMNS = ['play'];
const JSON_COLUMNS = new Set(['progress', 'weekly', 'weekly_done', 'played_days', 'last_gain', 'cards', 'trophies', 'mastery', 'look', 'league_last', 'play']);

let ready = false;
/** Stage 4 is on: its columns and the league tables exist. If not, stage 3 carries on exactly as before. */
let more = false;
/** Stage 4b is on: ways to play, the boss and reactions. If not, stage 4a carries on exactly as before. */
let modesOn = false;
const columns = () => (more ? [...BASE_COLUMNS, ...MORE_COLUMNS, ...(modesOn ? PLAY_COLUMNS : [])] : BASE_COLUMNS);

async function ensure() {
  try {
    await sequelize.query(`CREATE TABLE IF NOT EXISTS quiz_climb (
      user_id INTEGER PRIMARY KEY,
      xp INTEGER NOT NULL DEFAULT 0,
      day VARCHAR(10),
      progress JSONB NOT NULL DEFAULT '{}'::jsonb,
      chest_opened BOOLEAN NOT NULL DEFAULT false,
      streak INTEGER NOT NULL DEFAULT 0,
      best_streak INTEGER NOT NULL DEFAULT 0,
      last_day VARCHAR(10),
      shields INTEGER NOT NULL DEFAULT 0,
      streak_chests INTEGER NOT NULL DEFAULT 0,
      week VARCHAR(10),
      weekly JSONB NOT NULL DEFAULT '{}'::jsonb,
      weekly_done JSONB NOT NULL DEFAULT '[]'::jsonb,
      played_days JSONB NOT NULL DEFAULT '[]'::jsonb,
      last_gain JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await sequelize.query('CREATE INDEX IF NOT EXISTS quiz_climb_streak_idx ON quiz_climb (last_day) WHERE streak >= 2');
    ready = true;
    console.log('✅ Quiz climb ready');
  } catch (error) {
    console.error('⚠️ Quiz climb setup failed; missions and XP stay hidden, nothing else is affected:', error.message);
    return;
  }
  try {
    await sequelize.query(`ALTER TABLE quiz_climb
      ADD COLUMN IF NOT EXISTS cards JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS trophies JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS mastery JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS look JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS road_chests INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS league_tier SMALLINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS league_last JSONB`);
    await league.ensure();
    more = true;
    console.log('✅ Quiz album, road, looks and leagues ready');
  } catch (error) {
    console.error('⚠️ Quiz album and leagues setup failed; missions, streak and XP carry on:', error.message);
    return;
  }
  try {
    await sequelize.query(`ALTER TABLE quiz_climb ADD COLUMN IF NOT EXISTS play JSONB NOT NULL DEFAULT '{}'::jsonb`);
    modesOn = true;
    console.log('✅ Quiz ways to play, boss and reactions ready');
  } catch (error) {
    console.error('⚠️ Quiz ways to play setup failed; the album, road and leagues carry on:', error.message);
  }
}

/** Reads one player's row under a lock, lets `change` work out the new one, saves it. */
async function update(userId, change) {
  return sequelize.transaction(async (t) => {
    await sequelize.query('INSERT INTO quiz_climb (user_id) VALUES (:id) ON CONFLICT (user_id) DO NOTHING', { replacements: { id: userId }, transaction: t });
    const [row] = await sequelize.query('SELECT * FROM quiz_climb WHERE user_id = :id FOR UPDATE', { replacements: { id: userId }, type: QueryTypes.SELECT, transaction: t });
    const out = change(clean(row));
    if (!out || !out.row) return out;
    const replacements = { id: userId };
    const COLUMNS = columns();
    for (const c of COLUMNS) replacements[c] = JSON_COLUMNS.has(c) ? JSON.stringify(out.row[c] ?? null) : out.row[c] ?? null;
    await sequelize.query(
      `UPDATE quiz_climb SET ${COLUMNS.map((c) => `${c} = :${c}${JSON_COLUMNS.has(c) ? '::jsonb' : ''}`).join(', ')}, updated_at = NOW() WHERE user_id = :id`,
      { replacements, transaction: t }
    );
    return out;
  });
}
/** A stored row as the model expects it (a brand-new row has no day yet). */
function clean(row) {
  if (!row) return null;
  const r = { ...row };
  if (!r.day) { delete r.day; delete r.week; }
  return r;
}

async function read(userId) {
  const [row] = await sequelize.query('SELECT * FROM quiz_climb WHERE user_id = :id', { replacements: { id: userId }, type: QueryTypes.SELECT });
  return clean(row || null);
}

const isAiAccount = (id) => {
  try { return !!require('../../services/websocketManager').serverPlayers?.has(Number(id)); } catch { return false; }
};

/**
 * A game was saved as finished. Every person who answered every question
 * moves on: XP, missions, streak, the week. Runs after the game, never throws.
 */
function gameEnded(match, winnerId) {
  if (!ready || !match) return;
  setImmediate(async () => {
    try {
      const people = (match.participants || []).filter((p) => p && !p.isBot && !isAiAccount(p.userId));
      if (!people.length) return;
      const QuizMatchAnswer = require('../../models/QuizMatchAnswer');
      const answers = await QuizMatchAnswer.findAll({ where: { matchId: match.id }, order: [['createdAt', 'ASC']], attributes: ['userId', 'isCorrect', 'responseTime'], raw: true });
      const total = Array.isArray(match.questions) ? match.questions.length : 0;
      const roster = require('../quizBots/personas/roster');
      // A way to play (only AI games have one: modules/quizBots/modes.js).
      const bot = (match.participants || []).find((x) => x && x.isBot);
      const mode = bot?.mode || null;
      // Category roulette has a new category every question: no one category's rank moves.
      const category = more && mode !== 'roulette' ? await categoryName(match.categoryId) : null;

      for (const p of people) {
        const mine = answers.filter((a) => a.userId === p.userId);
        const other = (match.participants || []).find((x) => x && x.userId !== p.userId);
        // Sudden death ends when someone misses: finished means both played the same questions.
        const theirs = answers.filter((a) => other && a.userId === other.userId).length;
        const need = mode === 'sudden' ? Math.max(1, theirs) : total;
        if (!total || mine.length < need) continue; // left before the end: not a finished game
        const persona = other?.isBot ? roster.byKey(other.personaKey) : null;
        const g = {
          won: Number(winnerId) === Number(p.userId),
          ai: !!other?.isBot,
          aiKey: persona?.key || null,
          aiLevel: persona?.level || null,
          category,
          total,
          mode,
          ladderStep: Number.isInteger(bot?.ladderStep) ? bot.ladderStep : null,
          ...model.summarise(mine),
        };
        const out = await update(p.userId, (row) => {
          if (row?.last_gain?.matchId === match.id) return null; // already counted
          const res = model.applyGame(row, g, Date.now());
          withMore(() => collection.afterGame(res, g, Date.now()), 'a game');
          if (modesOn) withMore(() => play.afterGame(res, g, Date.now()), 'a way to play');
          res.row.last_gain = { matchId: match.id, at: new Date().toISOString(), ...res.gain };
          return res;
        });
        if (out?.row) {
          tellApp(p.userId, { matchId: match.id, ...out.gain });
          toLeague(p.userId, out.gain.xp, out.row.league_tier);
        }
      }
    } catch (error) {
      console.error('[Climb] Counting a finished game failed (the game itself is fine):', error.message);
    }
  });
}

/** Runs a stage 4 step; if it fails, the stage 3 result stands untouched. */
function withMore(step, what) {
  if (!more) return;
  try { step(); } catch (error) { console.error(`[Climb] Album and road step failed for ${what} (missions and XP still counted):`, error.message); }
}
/** Every XP earned also runs in this week's league race (never throws). */
function toLeague(userId, xp, tier) {
  if (!more || !(xp > 0)) return;
  league.addXp(userId, xp, Number(tier) || 0).catch((error) => console.error('[Climb] League XP failed (XP itself is saved):', error.message));
}
const categoryNames = new Map();
async function categoryName(id) {
  if (!id) return null;
  if (categoryNames.has(id)) return categoryNames.get(id);
  try {
    const [row] = await sequelize.query('SELECT name FROM quiz_categories WHERE id = :id', { replacements: { id }, type: QueryTypes.SELECT });
    const name = row?.name ? String(row.name).slice(0, 60) : null;
    if (categoryNames.size > 500) categoryNames.clear();
    categoryNames.set(id, name);
    return name;
  } catch { return null; }
}
async function clubOf(userId) {
  try { return (await require('../quizClubs').clubsOf([userId]))[userId] || null; } catch { return null; }
}

/** Lets the player's open screens refresh at once (same room the bell uses). */
function tellApp(userId, gain) {
  try {
    const ws = require('../../services/websocketManager');
    if (ws.io) ws.io.to(ws.userRoom(userId)).emit('quiz_climb', gain);
  } catch { /* no socket server in scripts */ }
}

async function stateOf(userId) {
  const row = await read(userId);
  const v = model.view(row, Date.now());
  let more_ = null;
  if (more) {
    try { more_ = collection.collectionView(row, await clubOf(userId)); } catch (error) { console.error('[Climb] Album view failed:', error.message); }
  }
  let play_ = null;
  if (more && modesOn) {
    try { play_ = play.view(row, Date.now()); } catch (error) { console.error('[Climb] Ways to play view failed:', error.message); }
  }
  return { ...v, lastGain: row?.last_gain || null, collection: more_, play: play_ };
}

/* ---------- Ways to play (asked by modules/quizBots when a game starts) ---------- */
/** May this player start `mode`? See play.gate. Reads only. */
async function modeGate(userId, mode) {
  if (!more || !modesOn) return { off: true };
  return play.gate(await read(userId), mode, Date.now());
}
/** A game with `mode` really started (uses a boss try). Never throws. */
function modeStarted(userId, mode) {
  if (!more || !modesOn || mode !== 'boss') return;
  update(userId, (row) => play.started(row, mode, Date.now()))
    .catch((error) => console.error('[Climb] Boss try not counted:', error.message));
}
/** The reaction words this player can send (GG for anyone, more as they climb). */
async function wordsOf(userId) {
  if (!more || !modesOn) return ['GG'];
  try { const row = await read(userId); return play.wordsFor(model.levelOf(row?.xp || 0)); } catch { return ['GG']; }
}

/* ---------- League week results ---------- */
async function settleLeagues() {
  if (!more) return;
  const n = await league.settleEnded(async (res) => {
    let told = null;
    await update(res.user_id, (row) => {
      if (row?.league_last?.week === res.week) return null; // already settled
      const r = collection.fill(model.roll(row, Date.now()));
      const tokens = [];
      r.league_tier = res.to;
      if (res.place <= 3 && res.of >= 2) collection.earn(r, 'top3', tokens);
      if (res.to >= 2) collection.earn(r, 'gold', tokens);
      if (res.to >= 2 && !(r.cards.yemi > 0)) collection.giveCard(r, 'yemi', tokens);
      if (res.to >= 3 && !(r.cards.pixel > 0)) collection.giveCard(r, 'pixel', tokens);
      r.league_last = { week: res.week, place: res.place, of: res.of, xp: res.xp, from: res.tier, to: res.to, tokens };
      told = r.league_last;
      return { row: r };
    });
    if (told) {
      const names = collection.LEAGUES;
      require('../quizNotify').safely('leagueResult', { userId: res.user_id, place: told.place, of: told.of, from: names[told.from], to: names[told.to], move: told.to - told.from });
    }
  });
  if (n) console.log(`[Climb] League week settled for ${n} players`);
}

/* ---------- Streak reminder: once a day, 7 pm Lagos ---------- */
async function remindStreaks() {
  if (!ready) return;
  const today = model.dayOf(Date.now());
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const rows = await sequelize.query(
    'SELECT user_id, streak FROM quiz_climb WHERE streak >= 2 AND last_day = :yesterday LIMIT 5000',
    { replacements: { yesterday }, type: QueryTypes.SELECT }
  );
  const notify = require('../quizNotify');
  for (const r of rows) notify.safely('streakRisk', { userId: r.user_id, days: r.streak });
  if (rows.length) console.log(`[Climb] Reminded ${rows.length} streaks`);
}

function start() {
  try {
    const cron = require('node-cron');
    cron.schedule('0 18 * * *', () => remindStreaks().catch((error) => console.error('[Climb] Streak reminders failed:', error.message)), { timezone: 'UTC' });
    // Monday 00:05 in Lagos. Also once soon after start, for a week missed while the server was down.
    cron.schedule('5 23 * * 0', () => settleLeagues().catch((error) => console.error('[Climb] League week failed:', error.message)), { timezone: 'UTC' });
    setTimeout(() => settleLeagues().catch((error) => console.error('[Climb] League catch-up failed:', error.message)), 60_000).unref?.();
  } catch (error) {
    console.error('⚠️ Streak reminders could not start:', error.message);
  }
}

const answer = (fn) => async (req, res) => {
  try {
    if (!ready) return res.status(503).json({ success: false, message: 'Missions are not ready just now. Please try again soon.' });
    const data = await fn(req, res);
    if (data !== undefined) res.json({ success: true, data });
  } catch (error) {
    console.error('[Climb] Request failed:', error.message);
    res.status(500).json({ success: false, message: 'Couldn’t load your missions just now. Please try again.' });
  }
};

const router = express.Router();
router.use(authMiddleware);
router.get('/me', answer((req) => stateOf(req.user.id)));
router.post('/chest', answer(async (req, res) => {
  const kind = ['streak', 'road'].includes(req.body?.kind) ? req.body.kind : 'daily';
  if (kind === 'road' && !more) { res.status(409).json({ success: false, message: 'There is no chest to open.' }); return undefined; }
  const out = await update(req.user.id, (row) => {
    if (kind === 'road') return collection.openRoadChest(row, Date.now());
    const o = model.openChest(row, kind, Date.now());
    if (o) withMore(() => collection.afterChest(o, kind), 'a chest');
    return o;
  });
  if (!out) {
    res.status(409).json({ success: false, message: kind === 'daily' ? 'Finish all 3 missions to open today’s chest.' : 'There is no chest to open.' });
    return undefined;
  }
  toLeague(req.user.id, out.opened.xp, out.row.league_tier);
  return { opened: out.opened, state: await stateOf(req.user.id) };
}));

/** Wear something from your locker. Only what you own. */
router.put('/look', answer(async (req, res) => {
  const slot = String(req.body?.slot || ''); const name = String(req.body?.name || '');
  if (!more || !collection.ITEMS[slot]) { res.status(400).json({ success: false, message: 'That can’t be worn.' }); return undefined; }
  const club = await clubOf(req.user.id);
  const out = await update(req.user.id, (row) => collection.wear(model.roll(row, Date.now()), slot, name, club));
  if (!out) { res.status(409).json({ success: false, message: 'You haven’t opened that one yet.' }); return undefined; }
  return { look: collection.lookOf(out.row, club) };
}));

/** What other players show: level, title and frame, for up to 100 at once. */
router.get('/looks', answer(async (req) => {
  const ids = [...new Set(String(req.query.ids || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 100);
  if (!more || !ids.length) return { looks: {} };
  const [rows, clubs] = await Promise.all([
    sequelize.query('SELECT user_id, xp, look, cards, trophies FROM quiz_climb WHERE user_id IN (:ids)', { replacements: { ids }, type: QueryTypes.SELECT }),
    require('../quizClubs').clubsOf(ids).catch(() => ({})),
  ]);
  const looks = {};
  for (const r of rows) {
    const l = collection.lookOf(r, clubs[r.user_id] || null);
    looks[r.user_id] = { level: model.levelOf(r.xp || 0), title: l.title, frame: l.frame };
  }
  return { looks };
}));

/** This week's league race. */
router.get('/league', answer(async (req) => {
  if (!more) return { joined: false, rows: [] };
  const [g, row] = await Promise.all([league.groupOf(req.user.id), read(req.user.id)]);
  const tier = Number(row?.league_tier) || 0;
  return { ...g, tier: g?.tier ?? tier, name: collection.LEAGUES[g?.tier ?? tier], leagues: collection.LEAGUES, last: row?.league_last || null };
}));

module.exports = { router, ensure, start, gameEnded, stateOf, remindStreaks, settleLeagues, modeGate, modeStarted, wordsOf, model, collection, league, play };
