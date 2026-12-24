'use strict';
/**
 * Weekly leagues. Every XP a person earns in a week also counts in their
 * league race: groups of up to 12 people in the same league, filled in the
 * order people join that week. When the week ends (Monday 00:05 Lagos) the
 * top 3 of each group move up and, in groups big enough to make it fair, the
 * bottom 3 move down. AI players are never in a league.
 *
 * Load: one small upsert when XP is earned, one read when the league is
 * shown, one batch a week to settle. Never throws into a game.
 */
const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const model = require('./model');
const { LEAGUES } = require('./collection');

const GROUP_SIZE = 12;
const MOVE = 3;
/** Fewer people than this in a group: nobody moves down (a tiny group isn't a fair race). */
const DOWN_FROM = 8;

let ready = false;

async function ensure() {
  await sequelize.query(`CREATE TABLE IF NOT EXISTS quiz_league (
    week VARCHAR(10) NOT NULL,
    user_id INTEGER NOT NULL,
    tier SMALLINT NOT NULL DEFAULT 0,
    grp INTEGER NOT NULL,
    xp INTEGER NOT NULL DEFAULT 0,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (week, user_id)
  )`);
  await sequelize.query('CREATE INDEX IF NOT EXISTS quiz_league_group_idx ON quiz_league (week, tier, grp)');
  await sequelize.query(`CREATE TABLE IF NOT EXISTS quiz_league_weeks (
    week VARCHAR(10) PRIMARY KEY,
    settled_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  ready = true;
}

/** Where each person in one finished group goes. `members` sorted best first. Pure. */
function settleGroup(members) {
  const n = members.length;
  return members.map((m, i) => {
    const place = i + 1;
    let move = 0;
    if (place <= MOVE && m.xp > 0 && m.tier < LEAGUES.length - 1) move = 1;
    else if (n >= DOWN_FROM && place > n - MOVE && m.tier > 0) move = -1;
    return { user_id: m.user_id, place, of: n, xp: m.xp, tier: m.tier, to: m.tier + move, move };
  });
}

/** Adds XP to this week's race, joining a group first if needed. `tier` is their league now. */
async function addXp(userId, xp, tier, now = Date.now()) {
  if (!ready || !(xp > 0)) return;
  const week = model.weekOf(model.dayOf(now));
  const [hit] = await sequelize.query(
    'UPDATE quiz_league SET xp = xp + :xp WHERE week = :week AND user_id = :id RETURNING user_id',
    { replacements: { xp, week, id: userId }, type: QueryTypes.SELECT }
  );
  if (hit) return;
  await sequelize.transaction(async (t) => {
    // One joiner at a time per league, so groups never pass 12.
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `quiz_league:${week}:${tier}` }, transaction: t });
    const [open] = await sequelize.query(
      `SELECT grp FROM quiz_league WHERE week = :week AND tier = :tier GROUP BY grp HAVING COUNT(*) < ${GROUP_SIZE} ORDER BY grp LIMIT 1`,
      { replacements: { week, tier }, type: QueryTypes.SELECT, transaction: t }
    );
    let grp = open?.grp;
    if (grp == null) {
      const [{ next }] = await sequelize.query('SELECT COALESCE(MAX(grp), 0) + 1 AS next FROM quiz_league WHERE week = :week AND tier = :tier', { replacements: { week, tier }, type: QueryTypes.SELECT, transaction: t });
      grp = Number(next);
    }
    await sequelize.query(
      `INSERT INTO quiz_league (week, user_id, tier, grp, xp) VALUES (:week, :id, :tier, :grp, :xp)
       ON CONFLICT (week, user_id) DO UPDATE SET xp = quiz_league.xp + EXCLUDED.xp`,
      { replacements: { week, id: userId, tier, grp, xp }, transaction: t }
    );
  });
}

/** This week's group for a person, best first, with names and pictures. */
async function groupOf(userId, now = Date.now()) {
  if (!ready) return null;
  const week = model.weekOf(model.dayOf(now));
  const [me] = await sequelize.query('SELECT tier, grp FROM quiz_league WHERE week = :week AND user_id = :id', { replacements: { week, id: userId }, type: QueryTypes.SELECT });
  if (!me) return { week, joined: false, rows: [] };
  const rows = await sequelize.query(
    `SELECT m.user_id, m.xp, s.nickname, s.avatar_url FROM quiz_league m
       LEFT JOIN user_quiz_stats s ON s.user_id = m.user_id
      WHERE m.week = :week AND m.tier = :tier AND m.grp = :grp
      ORDER BY m.xp DESC, m.joined_at ASC LIMIT ${GROUP_SIZE + 4}`,
    { replacements: { week, tier: me.tier, grp: me.grp }, type: QueryTypes.SELECT }
  );
  return {
    week, joined: true, tier: me.tier, name: LEAGUES[me.tier],
    ends: new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000 - 3600_000).toISOString(),
    moveUp: MOVE, moveDown: rows.length >= DOWN_FROM ? MOVE : 0,
    rows: rows.map((r) => ({ userId: r.user_id, xp: r.xp, nickname: r.nickname || 'Player', avatarUrl: r.avatar_url || null, me: r.user_id === Number(userId) })),
  };
}

/**
 * Settles every week that has ended and isn't settled yet. `apply(result)`
 * is called once per person (index.js saves it under their lock and tells
 * them). Safe to run twice: a settled week is skipped.
 */
async function settleEnded(apply, now = Date.now()) {
  if (!ready) return 0;
  const thisWeek = model.weekOf(model.dayOf(now));
  const weeks = await sequelize.query(
    `SELECT DISTINCT week FROM quiz_league WHERE week < :thisWeek AND week NOT IN (SELECT week FROM quiz_league_weeks) ORDER BY week LIMIT 8`,
    { replacements: { thisWeek }, type: QueryTypes.SELECT }
  );
  let people = 0;
  for (const { week } of weeks) {
    const rows = await sequelize.query('SELECT user_id, tier, grp, xp FROM quiz_league WHERE week = :week ORDER BY tier, grp, xp DESC, joined_at ASC', { replacements: { week }, type: QueryTypes.SELECT });
    const groups = new Map();
    for (const r of rows) {
      const k = `${r.tier}:${r.grp}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    for (const members of groups.values()) {
      for (const res of settleGroup(members)) {
        try { await apply({ week, ...res }); people += 1; } catch (error) { console.error('[Climb] League result failed for one player:', error.message); }
      }
    }
    await sequelize.query('INSERT INTO quiz_league_weeks (week) VALUES (:week) ON CONFLICT DO NOTHING', { replacements: { week } });
  }
  return people;
}

module.exports = { ensure, addXp, groupOf, settleEnded, settleGroup, GROUP_SIZE, MOVE, DOWN_FROM };
