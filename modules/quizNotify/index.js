const express = require('express');
const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const authMiddleware = require('../../middleware/authMiddleware');
const inbox = require('../inbox');

/**
 * Notifications for the quiz app's bell. Each one is saved in the shared
 * in-app list (modules/inbox, kind "quiz.<kind>"), pushed at once to every
 * open tab of the person over the quiz's existing socket (event
 * `quiz_notification`), and emailed only for groups the person turned email
 * on for. Nothing polls and nothing runs on a timer: work happens only when
 * something happens to someone.
 *
 * Self-contained and fail-safe like the other modules: `ensure` makes the one
 * settings table at boot (never throws), `router` is mounted at
 * /api/quiz/notifications, and `notify` returns at once and never throws, so a
 * notification can never fail or slow a challenge, a game or a payout.
 */

/** What people can turn on and off, and what they get before they choose. */
const GROUPS = {
  challenges: { app: true, email: false },
  money: { app: true, email: true },
  events: { app: true, email: false },
  progress: { app: true, email: false },
};

/** Every kind of quiz notification, its group, and whether it is worth an email at all. */
const KINDS = {
  challenge_missed: { group: 'challenges', email: true },
  challenge_declined: { group: 'challenges', email: false },
  invite_joined: { group: 'challenges', email: false }, // the invite service already emails this one
  match_won: { group: 'money', email: true },
  tournament_started: { group: 'events', email: true },
  tournament_prize: { group: 'money', email: true },
  club_joined: { group: 'money', email: true },
  club_grace: { group: 'money', email: true },
  club_kept: { group: 'money', email: false },
  club_dropped: { group: 'money', email: true },
  streak_risk: { group: 'progress', email: false },
  league_result: { group: 'progress', email: false },
};

let ready = false;

async function ensure() {
  try {
    await sequelize.query(`CREATE TABLE IF NOT EXISTS quiz_notification_prefs (
      user_id INTEGER PRIMARY KEY,
      prefs JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    ready = true;
    console.log('✅ Quiz notifications ready');
  } catch (error) {
    console.error('⚠️ Quiz notification settings setup failed; everyone gets the defaults, nothing else is affected:', error.message);
  }
}

/** The person's settings, with defaults for anything they never chose. */
async function prefsOf(userId) {
  const out = JSON.parse(JSON.stringify(GROUPS));
  if (!ready) return out;
  const [row] = await sequelize.query('SELECT prefs FROM quiz_notification_prefs WHERE user_id = :userId', {
    replacements: { userId: Number(userId) },
    type: QueryTypes.SELECT,
  });
  const saved = row?.prefs || {};
  for (const group of Object.keys(out)) {
    for (const way of ['app', 'email']) {
      if (typeof saved?.[group]?.[way] === 'boolean') out[group][way] = saved[group][way];
    }
  }
  return out;
}

/** Saves only known groups and true/false values; anything else is ignored. */
async function savePrefs(userId, input) {
  const clean = {};
  for (const group of Object.keys(GROUPS)) {
    for (const way of ['app', 'email']) {
      if (typeof input?.[group]?.[way] === 'boolean') {
        clean[group] = clean[group] || {};
        clean[group][way] = input[group][way];
      }
    }
  }
  const merged = await prefsOf(userId);
  for (const group of Object.keys(clean)) Object.assign(merged[group], clean[group]);
  if (!ready) throw new Error('Settings are unavailable right now. Please try again later.');
  await sequelize.query(
    `INSERT INTO quiz_notification_prefs (user_id, prefs, updated_at) VALUES (:userId, CAST(:prefs AS jsonb), NOW())
     ON CONFLICT (user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = NOW()`,
    { replacements: { userId: Number(userId), prefs: JSON.stringify(merged) } }
  );
  return merged;
}

const SITE = () => (process.env.CLIENT_URL || 'https://hallos.net').replace(/\/$/, '');
/** The quiz app lives under the website; `url` is a path inside it, like "/lobby". */
const quizLink = (path) => `${SITE()}/dashboard/games${path || '/lobby'}`;
const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function emailTo(userId, { title, body, url, action }) {
  const [who] = await sequelize.query('SELECT firstname, email FROM "Users" WHERE id = :userId', {
    replacements: { userId: Number(userId) },
    type: QueryTypes.SELECT,
  });
  if (!who?.email) return;
  const transporter = require('../../services/mailTransport');
  await transporter.sendMail({
    from: `"hallos Team" <${process.env.EMAIL_USER}>`,
    to: who.email,
    subject: String(title).slice(0, 150),
    html: `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; max-width: 560px;">
      <p style="color: #6a57e5; font-weight: bold; margin: 0 0 8px;">Hallos quiz</p>
      <h2 style="margin: 0 0 12px;">${escapeHtml(title)}</h2>
      <p style="margin: 0 0 12px; color: #333;">Hi ${escapeHtml(who.firstname || 'there')},</p>
      <p style="margin: 0 0 12px; color: #333;">${escapeHtml(body)}</p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(quizLink(url))}" style="background: #6a57e5; color: #ffffff; padding: 12px 22px; border-radius: 999px; text-decoration: none; font-weight: bold;">${escapeHtml(action || 'Open the quiz')}</a>
      </p>
      <p style="margin: 0; color: #888; font-size: 13px;">You can choose which quiz emails you get under Notifications, Settings in the quiz app.</p>
    </div>`,
  });
}

/** Straight to every open tab of the person. Saved already, so a closed app just finds it later. */
function pushLive(userId, item) {
  try {
    const ws = require('../../services/websocketManager');
    if (ws.io) ws.io.to(ws.userRoom(userId)).emit('quiz_notification', item);
  } catch (error) {
    console.error('[QuizNotify] Live push failed:', error.message);
  }
}

/**
 * Tells one person something. `kind` is a key of KINDS; `message` has title,
 * body, url (a quiz path) and action (the button). Returns at once, never throws.
 */
/** AI players have accounts the server plays itself (modules/quizBots); they get nothing. */
function isAiPlayer(userId) {
  try {
    return require('../../services/websocketManager').serverPlayers?.has(Number(userId)) === true;
  } catch {
    return false;
  }
}

function notify(userId, kind, message) {
  const meta = KINDS[kind];
  if (!meta || !userId || !message?.title || isAiPlayer(userId)) return;
  setImmediate(async () => {
    try {
      const prefs = await prefsOf(userId);
      const choice = prefs[meta.group];
      if (choice.app) {
        const item = await inbox.add(userId, { kind: `quiz.${kind}`, title: message.title, body: message.body, url: message.url });
        if (item) pushLive(userId, { ...item, action: message.action || null });
      }
      if (meta.email && choice.email) await emailTo(userId, message);
    } catch (error) {
      console.error(`[QuizNotify] "${kind}" for user ${userId} failed:`, error.message);
    }
  });
}

/** A player's quiz name, for messages about them. */
async function nameOf(userId) {
  try {
    const [row] = await sequelize.query('SELECT nickname FROM user_quiz_stats WHERE user_id = :userId', {
      replacements: { userId: Number(userId) },
      type: QueryTypes.SELECT,
    });
    return row?.nickname || 'A player';
  } catch {
    return 'A player';
  }
}

const mp = (n) => `${Number(n || 0).toLocaleString('en-US')} MP`;

/* ---------- The quiz events, worded once ---------- */
const days = (n) => `${n} day${n === 1 ? '' : 's'}`;

const tell = {
  /** A challenge sent to `opponentId` ran out before they answered. */
  async challengeMissed({ opponentId, challengerId, wager }) {
    const name = await nameOf(challengerId);
    notify(opponentId, 'challenge_missed', {
      title: `You missed a challenge from ${name}`,
      body: wager > 0 ? `${mp(wager)} each. It ran out before you answered.` : 'It ran out before you answered.',
      url: '/lobby', action: 'Challenge back',
    });
  },
  async challengeDeclined({ challengerId, opponentId, refund }) {
    const name = await nameOf(opponentId);
    notify(challengerId, 'challenge_declined', {
      title: `${name} said no this time`,
      body: refund > 0 ? `Your ${mp(refund)} is back in your wallet.` : 'Try someone else in the lobby.',
      url: '/lobby', action: 'Find someone',
    });
  },
  async matchWon({ winnerId, loserId, amount, score }) {
    const name = await nameOf(loserId);
    notify(winnerId, 'match_won', {
      title: `You beat ${name}, +${mp(amount)}`,
      body: `${score ? `${score}. ` : ''}The MP is in your wallet.`,
      url: '/wallet', action: 'Open wallet',
    });
  },
  async inviteJoined({ inviterId, friendName }) {
    notify(inviterId, 'invite_joined', {
      title: `${friendName} joined from your invite`,
      body: 'Challenge them to their first game.',
      url: '/lobby', action: 'Find them',
    });
  },
  tournamentStarted({ userIds, name }) {
    for (const id of userIds) {
      notify(id, 'tournament_started', { title: `${name || 'Your tournament'} has started`, body: 'Your first game is ready.', url: '/tournament', action: 'Go to the tournament' });
    }
  },
  clubJoined({ userId, name }) {
    notify(userId, 'club_joined', { title: `Welcome to the ${name} club`, body: 'Your new look is on your picture now, everywhere you play.', url: '/lobby?club=1', action: 'See your club' });
  },
  clubGrace({ userId, name, at, short }) {
    notify(userId, 'club_grace', {
      title: `Keep your ${name} club`,
      body: `You're ${mp(short)} under ${mp(at)}. Get back within ${days(require('../quizClubs').GRACE_DAYS)} to keep it.`,
      url: '/wallet?reach=1', action: 'Top up',
    });
  },
  clubKept({ userId, name }) {
    notify(userId, 'club_kept', { title: `You kept your ${name} club`, body: "You're back above the line. Nothing changes.", url: '/lobby?club=1', action: 'See your club' });
  },
  leagueResult({ userId, place, of, from, to, move }) {
    const nth = (n) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : n % 10] || 'th'}`;
    notify(userId, 'league_result', {
      title: move > 0 ? `You moved up to the ${to} league` : move < 0 ? `You're in the ${to} league this week` : `You finished ${nth(place)} in the ${from} league`,
      body: move > 0 ? `You finished ${nth(place)} of ${of}. A new race starts today.` : move < 0 ? `You finished ${nth(place)} of ${of} in ${from}. A new race starts today.` : 'A new race starts today. The top 3 move up.',
      url: '/missions?tab=league', action: 'See your league',
    });
  },
  streakRisk({ userId, days }) {
    notify(userId, 'streak_risk', {
      title: `Your ${days} day streak ends tonight`,
      body: 'Finish one game before midnight to keep it. Any game counts, even a loss.',
      url: '/lobby', action: 'Play a game',
    });
  },
  clubDropped({ userId, name, to }) {
    notify(userId, 'club_dropped', {
      title: `You've left the ${name} club`,
      body: to ? `You're in the ${to} club now. Hold enough MP again to get back in.` : 'Hold enough MP again to get back in.',
      url: '/lobby?club=1', action: 'See the clubs',
    });
  },
  tournamentPrize({ userId, name, placement, amount }) {
    const place = ['', '1st', '2nd', '3rd'][placement] || `${placement}th`;
    notify(userId, 'tournament_prize', {
      title: `You came ${place} in ${name || 'the tournament'}, +${mp(amount)}`,
      body: 'Your prize is in your wallet.',
      url: '/wallet', action: 'Open wallet',
    });
  },
};

/** Runs one of `tell`, swallowing anything it throws. For call sites in services. */
function safely(event, details) {
  try {
    Promise.resolve(tell[event](details)).catch((error) => console.error(`[QuizNotify] ${event} failed:`, error.message));
  } catch (error) {
    console.error(`[QuizNotify] ${event} failed:`, error.message);
  }
}

const answer = (fn) => async (req, res) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (error) {
    console.error('[QuizNotify] Request failed:', error.message);
    res.status(500).json({ success: false, message: error.message || 'Couldn’t save your settings. Please try again.' });
  }
};

const router = express.Router();
router.use(authMiddleware);
router.get('/prefs', answer((req) => prefsOf(req.user.id)));
router.put('/prefs', answer((req) => savePrefs(req.user.id, req.body)));

module.exports = { router, ensure, notify, safely, prefsOf, savePrefs, GROUPS, KINDS };
