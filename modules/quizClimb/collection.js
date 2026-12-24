'use strict';
/**
 * Stage 4 of the climb, as plain rules over one player's row: the card album,
 * trophies, category ranks, the season road and "your look". Like model.js
 * it has no database and no clock of its own, so it is easy to test.
 *
 * Extra row fields: cards {id: copies}, trophies [id], mastery {category: n},
 * look {slot: item}, road_chests n, league_tier n.
 *
 * Nothing here is money, and nothing changes questions or scores.
 */
const model = require('./model');

/* ---------- Cards ---------- */
const CARDS = [
  // Arena cast: beat each AI player.
  { id: 'zara', set: 'cast', rarity: 'Common', how: 'Beat Zara' },
  { id: 'kemi', set: 'cast', rarity: 'Common', how: 'Beat Kemi' },
  { id: 'tunde', set: 'cast', rarity: 'Rare', how: 'Beat Tunde' },
  { id: 'leo', set: 'cast', rarity: 'Rare', how: 'Beat Leo' },
  { id: 'chidi', set: 'cast', rarity: 'Epic', how: 'Beat Chidi' },
  { id: 'sage', set: 'cast', rarity: 'Legendary', how: 'Beat Sage' },
  // Pixel crew
  { id: 'riku', set: 'pixel', rarity: 'Common', how: 'Chests', chest: true },
  { id: 'nova', set: 'pixel', rarity: 'Common', how: 'Chests', chest: true },
  { id: 'titan', set: 'pixel', rarity: 'Rare', how: 'Chests', chest: true },
  { id: 'echo', set: 'pixel', rarity: 'Rare', how: 'Chests', chest: true },
  { id: 'blaze', set: 'pixel', rarity: 'Epic', how: '7 day streak' },
  { id: 'pixel', set: 'pixel', rarity: 'Legendary', how: 'Reach the Diamond league' },
  // Explorers
  { id: 'luna', set: 'explore', rarity: 'Common', how: 'Chests', chest: true },
  { id: 'wren', set: 'explore', rarity: 'Common', how: 'Chests, or level 2', chest: true },
  { id: 'kai', set: 'explore', rarity: 'Rare', how: 'Chests', chest: true },
  { id: 'jade', set: 'explore', rarity: 'Rare', how: 'Chests, or level 6', chest: true },
  { id: 'orion', set: 'explore', rarity: 'Epic', how: 'Chests, or level 17', chest: true },
  { id: 'felix', set: 'explore', rarity: 'Legendary', how: '14 day streak, or level 30' },
  // Sketchbook
  { id: 'ivy', set: 'sketch', rarity: 'Common', how: 'Chests', chest: true },
  { id: 'hana', set: 'sketch', rarity: 'Common', how: 'Chests', chest: true },
  { id: 'cleo', set: 'sketch', rarity: 'Rare', how: 'Chests', chest: true },
  { id: 'femi', set: 'sketch', rarity: 'Rare', how: 'Chests', chest: true },
  { id: 'storm', set: 'sketch', rarity: 'Epic', how: 'Chests, or level 22', chest: true },
  { id: 'yemi', set: 'sketch', rarity: 'Legendary', how: 'Reach the Gold league' },
  // Bosses: beat each AI player when they are the boss of the week.
  { id: 'boss-chidi', set: 'boss', rarity: 'Legendary', how: 'Beat Chidi as boss of the week' },
  { id: 'boss-sage', set: 'boss', rarity: 'Legendary', how: 'Beat Sage as boss of the week' },
  { id: 'boss-tunde', set: 'boss', rarity: 'Legendary', how: 'Beat Tunde as boss of the week' },
  { id: 'boss-zara', set: 'boss', rarity: 'Legendary', how: 'Beat Zara as boss of the week' },
  { id: 'boss-leo', set: 'boss', rarity: 'Legendary', how: 'Beat Leo as boss of the week' },
  { id: 'boss-kemi', set: 'boss', rarity: 'Legendary', how: 'Beat Kemi as boss of the week' },
];
const SETS = [
  { id: 'cast', name: 'Arena cast', reward: { slot: 'title', name: 'Cast Collector' } },
  { id: 'pixel', name: 'Pixel crew', reward: { slot: 'frame', name: 'Pixel' } },
  { id: 'explore', name: 'Explorers', reward: { slot: 'title', name: 'Explorer' } },
  { id: 'sketch', name: 'Sketchbook', reward: { slot: 'frame', name: 'Sketch' } },
  { id: 'boss', name: 'Bosses', reward: { slot: 'frame', name: 'Boss Hunter' } },
];
const CARD_BY_ID = new Map(CARDS.map((c) => [c.id, c]));
const WEIGHT = { Common: 50, Rare: 30, Epic: 15, Legendary: 5 };
const GOLD_AT = 3;

/* ---------- Season road: 30 stops, then a crown every 500 XP ---------- */
// "soon": a reward still to come in a later update (none right now: ways to play and quick reactions are live).
const ROAD = [
  { kind: 'badge', name: 'Season 1 badge' },
  { kind: 'card', name: 'Wren', ref: 'wren' },
  { kind: 'reaction', name: 'Good one, Wow' },
  { kind: 'mode', name: 'Category roulette' },
  { kind: 'title', name: 'Night Owl' },
  { kind: 'card', name: 'Jade', ref: 'jade' },
  { kind: 'entrance', name: 'Slide in' },
  { kind: 'frame', name: 'Gold edge' },
  { kind: 'chest', name: 'Chest', n: 1 },
  { kind: 'board', name: 'Night city' },
  { kind: 'reaction', name: 'Too easy, Rematch?' },
  { kind: 'mode', name: 'Survival ladder' },
  { kind: 'ringtone', name: 'Rising call' },
  { kind: 'chest', name: 'Chest', n: 1 },
  { kind: 'mode', name: 'Speed round' },
  { kind: 'title', name: 'Quiz Machine' },
  { kind: 'card', name: 'Orion', ref: 'orion' },
  { kind: 'entrance', name: 'Spotlight' },
  { kind: 'chest', name: 'Chest', n: 1 },
  { kind: 'board', name: 'Stadium' },
  { kind: 'sound', name: 'Arcade sounds' },
  { kind: 'card', name: 'Storm', ref: 'storm' },
  { kind: 'frame', name: 'Neon line' },
  { kind: 'chest', name: 'Chest', n: 1 },
  { kind: 'mode', name: 'Sudden death' },
  { kind: 'ringtone', name: 'Pulse alarm' },
  { kind: 'title', name: 'Unstoppable' },
  { kind: 'entrance', name: 'Thunder' },
  { kind: 'chest', name: 'Big chest', n: 2 },
  { kind: 'crown', name: 'Season crown', ref: 'felix' },
];
const ROAD_TOP_XP = (ROAD.length - 1) * model.LEVEL_XP; // level 30
const CROWN_XP = 500;
const crownsOf = (xp) => (xp >= ROAD_TOP_XP ? Math.floor((xp - ROAD_TOP_XP) / CROWN_XP) + 1 : 0);
const ROAD_CHEST_XP = 50;

/* ---------- Category ranks ---------- */
const TIERS = [{ name: 'Bronze', at: 20 }, { name: 'Silver', at: 60 }, { name: 'Gold', at: 150 }, { name: 'Master', at: 300 }];
const tierOf = (n) => [...TIERS].reverse().find((t) => n >= t.at) || null;

/* ---------- Leagues ---------- */
const LEAGUES = ['Bronze', 'Silver', 'Gold', 'Diamond', 'Legend'];

/* ---------- Trophies ---------- */
const TROPHIES = [
  { id: 'first', name: 'First win', how: 'Win your first game' },
  { id: 'streak7', name: 'On fire', how: 'Keep a 7 day streak' },
  { id: 'genius', name: 'Giant killer', how: 'Beat a Genius AI player' },
  { id: 'perfect', name: 'Perfect game', how: 'Answer every question right in one game' },
  { id: 'cards10', name: 'Collector', how: 'Own 10 different cards' },
  { id: 'gold', name: 'Gold league', how: 'Reach the Gold league' },
  { id: 'top3', name: 'Podium', how: 'Finish a week in the top 3 of your league' },
  { id: 'master', name: 'Master mind', how: 'Reach Master in any category' },
  { id: 'shield', name: 'Saved', how: 'Let a streak shield save your streak' },
  { id: 'night', name: 'Night owl', how: 'Win a game between midnight and 5 am', hidden: true },
  { id: 'sweep', name: 'Clean sweep', how: 'Collect all six Arena cast cards', hidden: true },
  { id: 'boss', name: 'Boss slayer', how: 'Beat the boss of the week' },
  { id: 'ladder', name: 'Top of the ladder', how: 'Climb all six steps of the Survival ladder' },
];

/* ---------- Your look ----------
 * at: the road level that opens it. from: what else opens it. */
const ITEMS = {
  title: [
    { name: 'Rookie' }, { name: 'Night Owl', at: 5 }, { name: 'Quiz Machine', at: 16 }, { name: 'Unstoppable', at: 27 },
    { name: 'Cast Collector', from: 'set:cast' }, { name: 'Explorer', from: 'set:explore' }, { name: 'Master Mind', from: 'trophy:master' },
    { name: 'Boss Slayer', from: 'trophy:boss' },
  ],
  frame: [
    { name: 'None' }, { name: 'Gold edge', at: 8 }, { name: 'Neon line', at: 23 }, { name: 'Crown', at: 30 },
    { name: 'Pixel', from: 'set:pixel' }, { name: 'Sketch', from: 'set:sketch' },
    { name: 'Insider', from: 'club:insider' }, { name: 'Royal', from: 'club:royal' },
    { name: 'Boss Hunter', from: 'set:boss' },
  ],
  board: [{ name: 'Classic' }, { name: 'Night city', at: 10 }, { name: 'Stadium', at: 20 }, { name: 'Elite hall', from: 'club:elite' }],
  entrance: [{ name: 'Classic' }, { name: 'Slide in', at: 7 }, { name: 'Spotlight', at: 18 }, { name: 'Thunder', at: 28 }],
  ringtone: [{ name: 'Arena bell' }, { name: 'Rising call', at: 13 }, { name: 'Pulse alarm', at: 26 }, { name: 'Royal fanfare', from: 'club:royal' }],
  sound: [{ name: 'Standard' }, { name: 'Arcade', at: 21 }],
};
const DEFAULT_LOOK = Object.fromEntries(Object.entries(ITEMS).map(([slot, list]) => [slot, list[0].name]));
const CLUB_RANK = { insider: 0, elite: 1, royal: 2, icon: 3 };

/* ---------- Helpers ---------- */
const lagosHour = (now) => new Date(now + 3600_000).getUTCHours();
const ownedIds = (r) => Object.keys(r.cards || {}).filter((id) => (r.cards[id] || 0) > 0);
const setDone = (r, setId) => CARDS.filter((c) => c.set === setId).every((c) => (r.cards?.[c.id] || 0) > 0);

function fill(row) {
  const r = row;
  r.cards = { ...(r.cards || {}) };
  r.trophies = [...(r.trophies || [])];
  r.mastery = { ...(r.mastery || {}) };
  r.look = { ...DEFAULT_LOOK, ...(r.look || {}) };
  r.road_chests = r.road_chests || 0;
  r.league_tier = r.league_tier || 0;
  return r;
}

/** Adds one copy of a card. Returns the token for the result screen, or null for an unknown card. */
function giveCard(r, id, tokens) {
  if (!CARD_BY_ID.has(id)) return null;
  const copies = (r.cards[id] || 0) + 1;
  r.cards[id] = copies;
  const t = { t: 'card', id, copies, fresh: copies === 1, gold: copies === GOLD_AT };
  tokens.push(t);
  for (const s of SETS) {
    if (CARD_BY_ID.get(id).set === s.id && copies === 1 && setDone(r, s.id)) tokens.push({ t: 'set', id: s.id, name: s.name, reward: s.reward });
  }
  return t;
}

/** A card from chests: one you don't have yet if there is one (rarer ones less often), else a copy. `rand` is 0..1. */
function chestCard(r, rand) {
  const pool = CARDS.filter((c) => c.chest);
  const missing = pool.filter((c) => !(r.cards[c.id] > 0));
  const from = missing.length ? missing : pool;
  const total = from.reduce((n, c) => n + WEIGHT[c.rarity], 0);
  let x = Math.min(0.999999, Math.max(0, rand)) * total;
  for (const c of from) { x -= WEIGHT[c.rarity]; if (x < 0) return c.id; }
  return from[from.length - 1].id;
}

function earn(r, id, tokens) {
  if (r.trophies.includes(id) || !TROPHIES.some((t) => t.id === id)) return;
  r.trophies.push(id);
  tokens.push({ t: 'trophy', id });
}

/** Everything the climb opened between two XP totals: road stops (cards, chests), crowns. */
function levelRewards(r, fromXp, toXp, tokens) {
  const from = model.levelOf(fromXp); const to = model.levelOf(toXp);
  for (let n = from + 1; n <= Math.min(to, ROAD.length); n += 1) {
    const stop = ROAD[n - 1];
    tokens.push({ t: 'unlock', level: n, kind: stop.kind, name: stop.name, soon: !!stop.soon });
    if ((stop.kind === 'card' || stop.kind === 'crown') && stop.ref && !(r.cards[stop.ref] > 0)) giveCard(r, stop.ref, tokens);
    if (stop.kind === 'chest') r.road_chests += stop.n;
  }
  // Crown 1 is the road's last stop itself; each one after it is its own moment.
  if (crownsOf(toXp) > crownsOf(fromXp) && crownsOf(toXp) >= 2) tokens.push({ t: 'crown', n: crownsOf(toXp) });
  checkCollection(r, tokens);
}

function checkCollection(r, tokens) {
  if (ownedIds(r).length >= 10) earn(r, 'cards10', tokens);
  if (setDone(r, 'cast')) earn(r, 'sweep', tokens);
}

/**
 * After model.applyGame: the parts of one finished game that stage 4 adds.
 * `g` also carries `category` (a name or null) and `total` (questions).
 * Changes `res.row` and `res.gain.tokens` in place.
 */
function afterGame(res, g, now) {
  const r = fill(res.row);
  const tokens = res.gain.tokens;

  // A won game against an AI player gives that player's card.
  // (A boss game gives the boss card instead: play.js.)
  if (g.won && g.ai && g.aiKey && g.mode !== 'boss' && CARD_BY_ID.has(g.aiKey)) giveCard(r, g.aiKey, tokens);

  // Category rank
  if (g.category && g.correct > 0) {
    const before = r.mastery[g.category] || 0;
    const after = before + g.correct;
    r.mastery[g.category] = after;
    const t = tierOf(after);
    if (t && t !== tierOf(before)) tokens.push({ t: 'mastery', category: g.category, tier: t.name });
    if (t && t.name === 'Master') earn(r, 'master', tokens);
  }

  // Streak cards and the shield trophy
  if (tokens.some((x) => x.t === 'saved')) earn(r, 'shield', tokens);
  if (r.streak >= 7) { earn(r, 'streak7', tokens); if (!(r.cards.blaze > 0)) giveCard(r, 'blaze', tokens); }
  if (r.streak >= 14 && !(r.cards.felix > 0)) giveCard(r, 'felix', tokens);

  // Trophies from the game itself
  if (g.won) earn(r, 'first', tokens);
  if (g.won && g.aiLevel === 'genius') earn(r, 'genius', tokens);
  if (g.total >= 5 && g.correct >= g.total) earn(r, 'perfect', tokens);
  if (g.won && lagosHour(now) < 5) earn(r, 'night', tokens);

  levelRewards(r, res.gain.fromXp, res.gain.toXp, tokens);
  return res;
}

/** A chest gives cards too: daily 1, streak (Blaze first) 1 or 2, road 1. */
function afterChest(out, kind, rand = Math.random) {
  const r = fill(out.row);
  const tokens = [];
  if (kind === 'streak' && !(r.cards.blaze > 0)) giveCard(r, 'blaze', tokens);
  giveCard(r, chestCard(r, rand()), tokens);
  levelRewards(r, out.opened.fromXp, out.opened.toXp, tokens);
  out.opened.cards = tokens.filter((t) => t.t === 'card');
  out.opened.extras = tokens.filter((t) => t.t !== 'card');
  return out;
}

/** Opens a chest from the season road. */
function openRoadChest(row, now, rand = Math.random) {
  const r = fill(model.roll(row, now));
  if (!(r.road_chests > 0)) return null;
  r.road_chests -= 1;
  const fromXp = r.xp;
  r.xp += ROAD_CHEST_XP;
  const out = { row: r, opened: { kind: 'road', xp: ROAD_CHEST_XP, fromXp, toXp: r.xp, levelUp: model.levelOf(r.xp) > model.levelOf(fromXp) ? model.levelOf(r.xp) : null } };
  return afterChest(out, 'road', rand);
}

/* ---------- Your look ---------- */
/** Does this player own this item? `club` is their Morgan club id or null. */
function owns(r, slot, name, club) {
  const it = (ITEMS[slot] || []).find((i) => i.name === name);
  if (!it) return false;
  if (it.at) return model.levelOf(r.xp || 0) >= it.at;
  if (!it.from) return true;
  const [kind, what] = it.from.split(':');
  if (kind === 'set') return setDone(r, what);
  if (kind === 'trophy') return (r.trophies || []).includes(what);
  if (kind === 'club') return club != null && CLUB_RANK[club] >= CLUB_RANK[what];
  return false;
}
/** The look as worn: anything no longer owned (a club left, say) falls back to the default. */
function lookOf(row, club) {
  const r = fill({ ...(row || {}) });
  return Object.fromEntries(Object.keys(ITEMS).map((slot) => [slot, owns(r, slot, r.look[slot], club) ? r.look[slot] : DEFAULT_LOOK[slot]]));
}
function wear(row, slot, name, club) {
  const r = fill(row);
  if (!owns(r, slot, name, club)) return null;
  r.look[slot] = name;
  return { row: r };
}

/** What the app shows for stage 4. */
function collectionView(row, club) {
  const r = fill({ ...(row || {}) });
  const level = model.levelOf(r.xp || 0);
  return {
    cards: CARDS.map((c) => ({ ...c, copies: r.cards[c.id] || 0 })),
    sets: SETS.map((s) => ({ ...s, owned: CARDS.filter((c) => c.set === s.id && r.cards[c.id] > 0).length, of: CARDS.filter((c) => c.set === s.id).length, done: setDone(r, s.id) })),
    goldAt: GOLD_AT,
    trophies: TROPHIES.map((t) => {
      const got = r.trophies.includes(t.id);
      return { id: t.id, got, name: got || !t.hidden ? t.name : 'Hidden', how: got || !t.hidden ? t.how : 'Hidden until you earn it' };
    }),
    mastery: Object.entries(r.mastery).sort((a, b) => b[1] - a[1]).map(([category, n]) => {
      const t = tierOf(n); const next = TIERS.find((x) => n < x.at) || null;
      return { category, points: n, tier: t?.name || null, next: next ? { tier: next.name, at: next.at } : null, from: t?.at || 0 };
    }),
    tiers: TIERS,
    road: ROAD.map((s, i) => ({ level: i + 1, kind: s.kind, name: s.name, ref: s.ref || null, soon: !!s.soon, got: level >= i + 1 })),
    roadChests: r.road_chests,
    roadChestXp: ROAD_CHEST_XP,
    crowns: crownsOf(r.xp || 0),
    crownXp: CROWN_XP,
    look: lookOf(r, club),
    items: Object.fromEntries(Object.entries(ITEMS).map(([slot, list]) => [slot, list.map((it) => ({
      name: it.name, owned: owns(r, slot, it.name, club),
      need: it.at ? `Level ${it.at}` : it.from ? needText(it.from) : null,
    }))])),
    league: { tier: r.league_tier, name: LEAGUES[r.league_tier], last: r.league_last || null },
  };
}
function needText(from) {
  const [kind, what] = from.split(':');
  if (kind === 'set') return `Finish ${SETS.find((s) => s.id === what)?.name || 'a set'}`;
  if (kind === 'trophy') return what === 'boss' ? 'Beat a boss of the week' : 'Reach Master in a category';
  if (kind === 'club') return `${what[0].toUpperCase()}${what.slice(1)} club`;
  return null;
}

module.exports = {
  CARDS, SETS, ROAD, TIERS, TROPHIES, ITEMS, DEFAULT_LOOK, LEAGUES, GOLD_AT, ROAD_CHEST_XP, CROWN_XP,
  fill, giveCard, chestCard, earn, levelRewards, afterGame, afterChest, openRoadChest, owns, lookOf, wear, collectionView, crownsOf, tierOf,
};
