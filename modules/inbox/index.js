const express = require('express');
const { QueryTypes } = require('sequelize');
const sequelize = require('../../config/db');
const authMiddleware = require('../../middleware/authMiddleware');

/**
 * In-app notifications: the list behind the bell on the website. Any feature
 * can add one with `send(userId, { kind, title, body, url })`; it never throws
 * and never slows the action that triggered it. People see their own list,
 * newest first, and mark items read.
 *
 * Self-contained like the other modules: `ensure` makes its one table at boot
 * (never throws), `router` is mounted at /api/inbox, `start` schedules the
 * nightly clean-up. If the table can't be made, sending does nothing and the
 * routes answer an empty list, so nothing else in Hallos notices.
 *
 * Two bells read this list: the website's and the quiz app's. Quiz items have
 * kinds starting with "quiz."; `?app=quiz` asks for those only, and without it
 * (the website) they are left out, so each bell shows its own.
 */
const KEEP_DAYS = 120;
const PAGE = 30;

let ready = false;

async function ensure() {
  try {
    await sequelize.query(`CREATE TABLE IF NOT EXISTS user_notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id INTEGER NOT NULL,
      kind VARCHAR(40) NOT NULL,
      title VARCHAR(140) NOT NULL,
      body VARCHAR(400) NOT NULL DEFAULT '',
      url VARCHAR(300),
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await sequelize.query('CREATE INDEX IF NOT EXISTS user_notifications_user ON user_notifications (user_id, created_at DESC)');
    await sequelize.query('CREATE INDEX IF NOT EXISTS user_notifications_unread ON user_notifications (user_id) WHERE read_at IS NULL');
    ready = true;
    console.log('✅ In-app notifications ready');
  } catch (error) {
    console.error('⚠️ In-app notifications setup failed; the bell stays empty, everything else is unaffected:', error.message);
  }
}

const clip = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
/** Only paths on our own site: a notification can never send someone elsewhere. */
const safePath = (url) => (typeof url === 'string' && /^\/[a-zA-Z0-9/_\-?=&.%]*$/.test(url) && !url.startsWith('//') ? url.slice(0, 300) : null);

/** Adds a notification for one person. Returns at once; errors are logged, never thrown. */
function send(userId, { kind, title, body = '', url = null }) {
  if (!ready || !Number.isInteger(Number(userId)) || !title) return;
  sequelize
    .query('INSERT INTO user_notifications (user_id, kind, title, body, url) VALUES (:userId, :kind, :title, :body, :url)', {
      replacements: { userId: Number(userId), kind: clip(kind, 40), title: clip(title, 140), body: clip(body, 400), url: safePath(url) },
    })
    .catch((error) => console.error(`[Inbox] Couldn’t save a "${kind}" notification:`, error.message));
}

/** The SQL condition that keeps one app's items: quiz kinds for the quiz app, everything else for the website. */
const scope = (app) => (app === 'quiz' ? "AND kind LIKE 'quiz.%'" : "AND kind NOT LIKE 'quiz.%'");

/**
 * Like `send`, but waits and gives back the saved item (or null), for callers
 * that also push it live. Never throws.
 */
async function add(userId, { kind, title, body = '', url = null }) {
  if (!ready || !Number.isInteger(Number(userId)) || !title) return null;
  try {
    const [row] = await sequelize.query(
      `INSERT INTO user_notifications (user_id, kind, title, body, url) VALUES (:userId, :kind, :title, :body, :url)
       RETURNING id, kind, title, body, url, read_at, created_at`,
      { replacements: { userId: Number(userId), kind: clip(kind, 40), title: clip(title, 140), body: clip(body, 400), url: safePath(url) }, type: QueryTypes.SELECT }
    );
    return row ? toItem(row) : null;
  } catch (error) {
    console.error(`[Inbox] Couldn’t save a "${kind}" notification:`, error.message);
    return null;
  }
}

const toItem = (row) => ({ id: row.id, kind: row.kind, title: row.title, body: row.body, url: row.url, read: !!row.read_at, createdAt: row.created_at });

async function list(userId, { before, app } = {}) {
  if (!ready) return { items: [], unread: 0, more: false };
  const cursor = before && !Number.isNaN(Date.parse(before)) ? new Date(before) : null;
  const rows = await sequelize.query(
    `SELECT id, kind, title, body, url, read_at, created_at FROM user_notifications
      WHERE user_id = :userId ${scope(app)} ${cursor ? 'AND created_at < :cursor' : ''}
      ORDER BY created_at DESC LIMIT :limit`,
    { replacements: { userId, cursor, limit: PAGE + 1 }, type: QueryTypes.SELECT }
  );
  return { items: rows.slice(0, PAGE).map(toItem), unread: await unreadCount(userId, app), more: rows.length > PAGE };
}

async function unreadCount(userId, app) {
  if (!ready) return 0;
  const [row] = await sequelize.query(`SELECT COUNT(*)::int AS n FROM user_notifications WHERE user_id = :userId AND read_at IS NULL ${scope(app)}`, {
    replacements: { userId },
    type: QueryTypes.SELECT,
  });
  return row?.n ?? 0;
}

/** Marks the given ids read, or all of them when `ids` is missing. Only the person's own. */
async function markRead(userId, ids, app) {
  if (!ready) return 0;
  const some = Array.isArray(ids);
  const valid = some ? ids.filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)).slice(0, 200) : [];
  if (some && !valid.length) return 0;
  const [, meta] = await sequelize.query(
    `UPDATE user_notifications SET read_at = NOW() WHERE user_id = :userId AND read_at IS NULL ${scope(app)} ${some ? 'AND id IN (:ids)' : ''}`,
    { replacements: { userId, ids: valid } }
  );
  return meta?.rowCount ?? 0;
}

const answer = (fn) => async (req, res) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (error) {
    console.error('[Inbox] Request failed:', error.message);
    res.status(500).json({ success: false, message: 'Couldn’t load your notifications. Please try again.' });
  }
};

const router = express.Router();
router.use(authMiddleware);
const appOf = (req) => (req.query.app === 'quiz' ? 'quiz' : undefined);
router.get('/', answer((req) => list(req.user.id, { before: req.query.before, app: appOf(req) })));
router.get('/unread-count', answer(async (req) => ({ unread: await unreadCount(req.user.id, appOf(req)) })));
router.post('/read', answer(async (req) => ({ marked: await markRead(req.user.id, req.body?.ids, appOf(req)) })));

/** Nightly: notifications older than KEEP_DAYS go (never throws). */
function start() {
  try {
    require('node-cron').schedule('40 4 * * *', () => {
      if (!ready) return;
      sequelize
        .query('DELETE FROM user_notifications WHERE created_at < NOW() - make_interval(days => :days)', { replacements: { days: KEEP_DAYS } })
        .catch((error) => console.error('[Inbox] Clean-up failed:', error.message));
    });
  } catch (error) {
    console.error('⚠️ In-app notification clean-up could not start:', error.message);
  }
}

module.exports = { router, ensure, start, send, add };
