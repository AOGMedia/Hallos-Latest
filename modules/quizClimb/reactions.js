'use strict';
/**
 * Quick reactions: fixed words ("GG", "Good one", "Rematch?") sent during a
 * 1v1 lobby game, against a person or an AI player. Nothing is typed, so
 * nothing rude can be sent, and nothing here touches answers, scores or money.
 *
 * Load: one small read of the game per reaction (cached for the game), and a
 * limit of one reaction every 1.5 s and 15 a game per player. Kept in memory:
 * a restart only resets the limits.
 */
const QuizMatch = require('../../models/QuizMatch');
const play = require('./play');

const GAP_MS = 1500;
const PER_GAME = 15;
const AI_REPLY_CHANCE = 0.35;

/** userId -> { at, perGame: Map(matchId -> n) } */
const sent = new Map();
/** matchId -> { players: [ids], bot: { userId, personaKey } | null, at } (a minute) */
const games = new Map();

async function gameOf(matchId) {
  const hit = games.get(matchId);
  if (hit && Date.now() - hit.at < 60_000) return hit;
  const m = await QuizMatch.findByPk(matchId, { attributes: ['id', 'status', 'matchType', 'participants'] });
  if (!m || m.status !== 'active' || m.matchType !== 'lobby') return null;
  const list = Array.isArray(m.participants) ? m.participants : [];
  const bot = list.find((p) => p && p.isBot);
  const g = { players: list.map((p) => Number(p.userId)), bot: bot ? { userId: Number(bot.userId), personaKey: bot.personaKey } : null, at: Date.now(), words: new Map() };
  if (games.size > 2000) games.clear();
  games.set(matchId, g);
  return g;
}

function allowed(userId, matchId) {
  const now = Date.now();
  const s = sent.get(userId) || { at: 0, perGame: new Map() };
  if (now - s.at < GAP_MS) return false;
  const n = s.perGame.get(matchId) || 0;
  if (n >= PER_GAME) return false;
  s.at = now;
  if (s.perGame.size > 20) s.perGame.clear();
  s.perGame.set(matchId, n + 1);
  if (sent.size > 5000) sent.clear();
  sent.set(userId, s);
  return true;
}

/** What an AI player sometimes says back. */
const REPLIES = { GG: ['GG'], 'Good one': ['Thanks', 'GG'], Wow: ['Good one'], 'Too easy': ['Rematch?', 'Wow'], 'Rematch?': ['GG'] };

/**
 * A player sent `data` = { matchId, word }. `ws` is the websocketManager.
 * Never throws; a reaction that isn't allowed is simply dropped.
 */
async function send(ws, userId, data) {
  try {
    const matchId = String(data?.matchId || '');
    const word = String(data?.word || '');
    if (!matchId || !play.ALL_WORDS.includes(word)) return;
    // The in-memory limit comes first, so a burst of taps never reaches the database.
    if (!allowed(Number(userId), matchId)) return;
    const g = await gameOf(matchId);
    if (!g || !g.players.includes(Number(userId))) return;
    // A level can't change mid-game: the words are read once per game and player.
    let words = g.words.get(Number(userId));
    if (!words) { words = await require('./index').wordsOf(Number(userId)); g.words.set(Number(userId), words); }
    if (!words.includes(word)) return;

    for (const other of g.players) {
      if (other === Number(userId) || (g.bot && other === g.bot.userId)) continue;
      ws.io?.to(ws.userRoom(other)).emit('quiz_reaction', { matchId, from: Number(userId), word });
    }
    // The AI player sometimes answers back, a moment later, like a person would.
    if (g.bot && Math.random() < AI_REPLY_CHANCE) {
      const options = REPLIES[word] || ['GG'];
      const reply = options[Math.floor(Math.random() * options.length)];
      setTimeout(() => {
        try { ws.io?.to(ws.userRoom(Number(userId))).emit('quiz_reaction', { matchId, from: g.bot.userId, word: reply }); } catch { /* gone */ }
      }, 1200 + Math.floor(Math.random() * 1200)).unref?.();
    }
  } catch (error) {
    console.error('[Climb] A reaction failed (the game is fine):', error.message);
  }
}

module.exports = { send, GAP_MS, PER_GAME, _reset: () => { sent.clear(); games.clear(); } };
