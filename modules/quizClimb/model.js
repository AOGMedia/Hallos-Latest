'use strict';
/**
 * The climb's rules, as plain functions over one player's row. No database,
 * no clock of its own (every function takes `now`), so it is easy to test.
 *
 * A row: { xp, day, progress, chest_opened, streak, best_streak, last_day,
 *          shields, streak_chests, week, weekly, weekly_done, played_days }
 *
 * Days follow Lagos time (UTC+1, no summer time): missions change and the
 * streak day ends at midnight there.
 */

const LEVEL_XP = 250;
const GAME_XP = 10;
const WIN_XP = 10;
const CHEST_XP = { daily: 50, streak: 100 };
const SHIELD_EVERY = 7;
const MAX_SHIELDS = 3;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

/* ---------- Days ---------- */
const dayOf = (now) => new Date(now + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
const dayNumber = (day) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
const daysBetween = (a, b) => dayNumber(b) - dayNumber(a);
/** The Monday that starts this day's week. */
const weekOf = (day) => {
  const n = dayNumber(day);
  const weekday = (n + 3) % 7; // 1970-01-01 was a Thursday; 0 = Monday
  return new Date((n - weekday) * 86_400_000).toISOString().slice(0, 10);
};
/** When the current day, and week, end, as real times. */
const dayEndsAt = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000 - LAGOS_OFFSET_MS).toISOString();
const weekEndsAt = (day) => new Date(Date.parse(`${weekOf(day)}T00:00:00Z`) + 7 * 86_400_000 - LAGOS_OFFSET_MS).toISOString();

/* ---------- Missions ----------
 * Only things one finished game can show for sure. Each day takes one from
 * each group, so a day always has "play", "win" and "skill" missions.
 * `step(g, now)` is how far one game moves it; `best` keeps the highest
 * single-game figure instead of adding up. */
const POOL = {
  play: [
    { id: 'play2', text: 'Finish 2 games', goal: 2, xp: 30, step: () => 1 },
    { id: 'play3', text: 'Finish 3 games', goal: 3, xp: 40, step: () => 1 },
    { id: 'person1', text: 'Finish a game against a person', goal: 1, xp: 40, step: (g) => (g.ai ? 0 : 1) },
    { id: 'play4', text: 'Finish 4 games', goal: 4, xp: 50, step: () => 1 },
  ],
  win: [
    { id: 'win1', text: 'Win a game', goal: 1, xp: 30, step: (g) => (g.won ? 1 : 0) },
    { id: 'win2', text: 'Win 2 games', goal: 2, xp: 40, step: (g) => (g.won ? 1 : 0) },
    { id: 'pro1', text: 'Beat a Pro or Genius AI player', goal: 1, xp: 50, step: (g) => (g.won && (g.aiLevel === 'pro' || g.aiLevel === 'genius') ? 1 : 0) },
    { id: 'win3', text: 'Win 3 games', goal: 3, xp: 60, step: (g) => (g.won ? 1 : 0) },
    { id: 'genius1', text: 'Beat a Genius AI player', goal: 1, xp: 60, step: (g) => (g.won && g.aiLevel === 'genius' ? 1 : 0) },
  ],
  skill: [
    { id: 'run5', text: 'Answer 5 in a row right', goal: 5, xp: 50, best: true, step: (g) => g.bestRun },
    { id: 'right15', text: 'Get 15 right answers', goal: 15, xp: 40, step: (g) => g.correct },
    { id: 'fast1', text: 'Answer one right in under 3 seconds', goal: 1, xp: 40, step: (g) => (g.fastest !== null && g.fastest < 3 ? 1 : 0) },
    { id: 'run7', text: 'Answer 7 in a row right', goal: 7, xp: 60, best: true, step: (g) => g.bestRun },
    { id: 'right25', text: 'Get 25 right answers', goal: 25, xp: 50, step: (g) => g.correct },
    { id: 'eight1', text: 'Get 8 or more right in one game', goal: 8, xp: 50, best: true, step: (g) => g.correct },
  ],
};
/** The three missions of a day: the same for everyone, different each day. */
const missionsFor = (day) => {
  const n = dayNumber(day);
  return [POOL.play[n % POOL.play.length], POOL.win[(n * 3 + 1) % POOL.win.length], POOL.skill[(n * 5 + 2) % POOL.skill.length]];
};

/* ---------- This week ---------- */
const WEEKLY = [
  { id: 'w1', text: 'Win 15 games this week', goal: 15, xp: 200, reward: '200 XP' },
  { id: 'w2', text: 'Beat 5 different AI players', goal: 5, xp: 150, reward: '150 XP' },
  { id: 'w3', text: 'Play on all 7 days this week', goal: 7, xp: 250, shield: true, reward: 'Streak shield and 250 XP' },
];
const weeklyProgress = (row, id) => {
  const w = row.weekly || {};
  if (id === 'w1') return w.wins || 0;
  if (id === 'w2') return (w.beat || []).length;
  return (row.played_days || []).length;
};

/* ---------- Levels ---------- */
const levelOf = (xp) => Math.floor(Math.max(0, xp) / LEVEL_XP) + 1;

/** A fresh row, or the stored one moved on to today and this week. */
function roll(row, now) {
  const day = dayOf(now);
  const r = {
    xp: 0, day, progress: {}, chest_opened: false, streak: 0, best_streak: 0, last_day: null, shields: 0, streak_chests: 0,
    week: weekOf(day), weekly: {}, weekly_done: [], played_days: [],
    ...(row || {}),
  };
  r.progress = { ...(r.progress || {}) };
  r.weekly = { ...(r.weekly || {}) };
  r.weekly_done = [...(r.weekly_done || [])];
  r.played_days = [...(r.played_days || [])];
  if (r.day !== day) Object.assign(r, { day, progress: {}, chest_opened: false });
  if (r.week !== weekOf(day)) Object.assign(r, { week: weekOf(day), weekly: {}, weekly_done: [], played_days: [] });
  return r;
}

/** Is the streak still alive today, and how many shields would keep it? */
function streakNow(r, day) {
  if (!r.last_day || !r.streak) return { days: 0, alive: false, playedToday: false, needShields: 0 };
  const gap = daysBetween(r.last_day, day);
  if (gap <= 0) return { days: r.streak, alive: true, playedToday: true, needShields: 0 };
  const missed = gap - 1; // days with no game in between
  if (missed <= r.shields) return { days: r.streak, alive: true, playedToday: false, needShields: missed };
  return { days: 0, alive: false, playedToday: false, needShields: 0 };
}

/**
 * One finished game for this player. `g`: { won, ai, aiKey, aiLevel,
 * correct, bestRun, fastest }. Returns the new row and what it gave
 * (`gain`), for the result screen.
 */
function applyGame(row, g, now) {
  const r = roll(row, now);
  const fromXp = r.xp;
  const tokens = [];
  let xp = GAME_XP + (g.won ? WIN_XP : 0);

  // Missions
  let finished = 0;
  for (const m of missionsFor(r.day)) {
    const before = r.progress[m.id] || 0;
    if (before >= m.goal) continue;
    const step = Math.max(0, Number(m.step(g)) || 0);
    const after = Math.min(m.goal, m.best ? Math.max(before, step) : before + step);
    r.progress[m.id] = after;
    if (after >= m.goal) { xp += m.xp; finished += 1; }
  }
  const doneToday = missionsFor(r.day).filter((m) => (r.progress[m.id] || 0) >= m.goal).length;
  if (finished) tokens.push({ t: 'mission', n: doneToday, of: 3, xp: 0 });

  // Streak: the first finished game of the day keeps it going.
  const s = streakNow(r, r.day);
  if (!s.playedToday) {
    if (s.alive) { r.shields -= s.needShields; r.streak += 1; if (s.needShields) tokens.push({ t: 'saved', n: s.needShields }); }
    else r.streak = 1;
    r.last_day = r.day;
    r.best_streak = Math.max(r.best_streak || 0, r.streak);
    tokens.push({ t: 'streak', n: r.streak });
    if (r.streak % SHIELD_EVERY === 0) {
      r.streak_chests += 1;
      if (r.shields < MAX_SHIELDS) { r.shields += 1; tokens.push({ t: 'shield', n: r.shields }); }
    }
  }
  if (!r.played_days.includes(r.day)) r.played_days.push(r.day);

  // This week
  if (g.won) r.weekly.wins = (r.weekly.wins || 0) + 1;
  if (g.won && g.ai && g.aiKey && !(r.weekly.beat || []).includes(g.aiKey)) r.weekly.beat = [...(r.weekly.beat || []), g.aiKey];
  for (const w of WEEKLY) {
    if (r.weekly_done.includes(w.id) || weeklyProgress(r, w.id) < w.goal) continue;
    r.weekly_done.push(w.id);
    xp += w.xp;
    if (w.shield && r.shields < MAX_SHIELDS) r.shields += 1;
    tokens.push({ t: 'weekly', id: w.id, text: w.text, reward: w.reward });
  }

  r.xp += xp;
  if (levelOf(r.xp) > levelOf(fromXp)) tokens.push({ t: 'level', n: levelOf(r.xp) });
  const chestReady = doneToday === 3 && !r.chest_opened;
  if (finished && chestReady) tokens.push({ t: 'chest', kind: 'daily' });
  if (tokens.some((x) => x.t === 'streak') && r.streak % SHIELD_EVERY === 0) tokens.push({ t: 'chest', kind: 'streak' });

  return { row: r, gain: { xp, fromXp, toXp: r.xp, won: !!g.won, tokens } };
}

/** Opens a chest if there is one. Returns null when there's nothing to open. */
function openChest(row, kind, now) {
  const r = roll(row, now);
  if (kind === 'daily') {
    const ready = missionsFor(r.day).every((m) => (r.progress[m.id] || 0) >= m.goal) && !r.chest_opened;
    if (!ready) return null;
    r.chest_opened = true;
  } else if (kind === 'streak') {
    if (!(r.streak_chests > 0)) return null;
    r.streak_chests -= 1;
  } else return null;
  const xp = CHEST_XP[kind];
  const fromXp = r.xp;
  r.xp += xp;
  return { row: r, opened: { kind, xp, fromXp, toXp: r.xp, levelUp: levelOf(r.xp) > levelOf(fromXp) ? levelOf(r.xp) : null } };
}

/** What the app shows. */
function view(row, now) {
  const r = roll(row, now);
  const s = streakNow(r, r.day);
  const missions = missionsFor(r.day).map((m) => ({ id: m.id, text: m.text, goal: m.goal, xp: m.xp, progress: Math.min(m.goal, r.progress[m.id] || 0) }));
  const done = missions.filter((m) => m.progress >= m.goal).length;
  return {
    xp: r.xp,
    level: levelOf(r.xp),
    into: r.xp % LEVEL_XP,
    levelXp: LEVEL_XP,
    day: r.day,
    dayEnds: dayEndsAt(r.day),
    missions,
    chest: { ready: done === 3 && !r.chest_opened, opened: !!r.chest_opened, xp: CHEST_XP.daily },
    streak: {
      days: s.days, alive: s.alive, playedToday: s.playedToday, best: r.best_streak || 0,
      shields: r.shields || 0, maxShields: MAX_SHIELDS, every: SHIELD_EVERY,
      chests: r.streak_chests || 0, chestXp: CHEST_XP.streak,
      week: weekDays(r),
    },
    week: {
      ends: weekEndsAt(r.day),
      goals: WEEKLY.map((w) => ({ id: w.id, text: w.text, goal: w.goal, xp: w.xp, reward: w.reward, progress: Math.min(w.goal, weeklyProgress(r, w.id)), done: r.weekly_done.includes(w.id) })),
    },
  };
}
/** Monday to Sunday: played, today, or still to come. */
function weekDays(r) {
  const start = dayNumber(r.week);
  const today = dayNumber(r.day);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date((start + i) * 86_400_000).toISOString().slice(0, 10);
    return { day: d, played: r.played_days.includes(d), today: start + i === today, future: start + i > today };
  });
}

/** One player's figures from their answers in one game, oldest first. */
function summarise(answers) {
  let run = 0; let bestRun = 0; let correct = 0; let fastest = null;
  for (const a of answers) {
    if (a.isCorrect) {
      correct += 1; run += 1; bestRun = Math.max(bestRun, run);
      const secs = Number(a.responseTime);
      if (Number.isFinite(secs) && secs >= 0 && (fastest === null || secs < fastest)) fastest = secs;
    } else run = 0;
  }
  return { correct, bestRun, fastest };
}

module.exports = {
  LEVEL_XP, GAME_XP, WIN_XP, CHEST_XP, SHIELD_EVERY, MAX_SHIELDS, POOL, WEEKLY,
  dayOf, weekOf, weekEndsAt, daysBetween, missionsFor, levelOf, roll, streakNow, applyGame, openChest, view, summarise,
};
