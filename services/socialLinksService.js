const { QueryTypes } = require('sequelize');
const sequelize = require('../config/db');
const { isSocialLinksReady } = require('../utils/ensureSocialLinks');

/**
 * Footer social links. The site keeps its own cached copy and only fetches
 * again when told to: after a save, this asks the site (CLIENT_URL) to drop its
 * "social-links" cache, using the shared REVALIDATE_SECRET. If that call fails
 * or isn't set up, the site still refreshes on its own once a day.
 *
 * Reads here are cached in memory for 30 seconds (refreshed by traffic, no
 * timers), and a save refreshes them at once.
 */
const PLATFORMS = {
  facebook: { label: 'Facebook', hosts: ['facebook.com', 'fb.com'] },
  instagram: { label: 'Instagram', hosts: ['instagram.com'] },
  tiktok: { label: 'TikTok', hosts: ['tiktok.com'] },
  x: { label: 'X', hosts: ['x.com', 'twitter.com'] },
  whatsapp: { label: 'WhatsApp', hosts: ['whatsapp.com', 'wa.me'] },
  linkedin: { label: 'LinkedIn', hosts: ['linkedin.com'] },
  youtube: { label: 'YouTube', hosts: ['youtube.com', 'youtu.be'] },
  threads: { label: 'Threads', hosts: ['threads.net', 'threads.com'] },
  telegram: { label: 'Telegram', hosts: ['t.me', 'telegram.me', 'telegram.org'] },
};
const MAX_AGE_MS = 30 * 1000;

class SocialLinksError extends Error {
  constructor(status, message, field) {
    super(message);
    this.status = status;
    this.field = field;
  }
}

const select = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

const toItem = (row) => ({
  platform: row.platform,
  label: PLATFORMS[row.platform]?.label ?? row.platform,
  url: row.url,
  visible: row.visible,
  position: row.position,
});

// ---------- Reading ----------

let cache = { at: 0, rows: null };
let loading = null;

async function load() {
  try {
    const rows = await select('SELECT platform, url, visible, position, updated_at FROM site_social_links ORDER BY position, platform');
    cache = { at: Date.now(), rows: rows.filter((r) => PLATFORMS[r.platform]) };
  } catch (error) {
    cache.at = Date.now();
    console.warn('[SocialLinks] Could not load links:', error.message);
  }
}

function refresh(force = false) {
  if (loading || (!force && cache.rows && Date.now() - cache.at < MAX_AGE_MS)) return loading;
  loading = load().finally(() => {
    loading = null;
  });
  return loading;
}

/** What the footer shows: visible links with an address, in order. Null if they can't be read. */
async function listPublic() {
  if (!isSocialLinksReady()) return null;
  if (!cache.rows) await refresh(true);
  else refresh();
  if (!cache.rows) return null;
  return cache.rows.filter((r) => r.visible && r.url).map(({ platform, url }) => ({ platform, label: PLATFORMS[platform].label, url }));
}

/** Every platform (shown or not) for the admin, including any added since the table was made. */
async function listAll() {
  if (!isSocialLinksReady()) throw new SocialLinksError(503, 'Social links are unavailable right now. Check the server logs.');
  await refresh(true);
  const rows = cache.rows ?? [];
  const known = new Set(rows.map((r) => r.platform));
  const missing = Object.keys(PLATFORMS)
    .filter((p) => !known.has(p))
    .map((platform, i) => ({ platform, url: null, visible: false, position: rows.length + i }));
  const [meta] = await select(
    `SELECT s.updated_at AS "updatedAt", NULLIF(TRIM(CONCAT(u.firstname, ' ', u.lastname)), '') AS "updatedBy"
       FROM site_social_links s LEFT JOIN "Users" u ON u.id = s.updated_by
      ORDER BY s.updated_at DESC LIMIT 1`
  );
  return { links: [...rows, ...missing].map(toItem), updatedAt: meta?.updatedAt ?? null, updatedBy: meta?.updatedBy ?? null };
}

// ---------- Saving ----------

/** A link must be https and on that platform's own site (an Instagram link on instagram.com). */
function checkUrl(platform, value) {
  const label = PLATFORMS[platform].label;
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return null;
  if (s.length > 500) throw new SocialLinksError(400, `The ${label} link is too long.`, platform);
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new SocialLinksError(400, `The ${label} link isn't a web address.`, platform);
  }
  const host = url.hostname.toLowerCase();
  const onPlatform = PLATFORMS[platform].hosts.some((h) => host === h || host.endsWith(`.${h}`));
  if (url.protocol !== 'https:' || !onPlatform) {
    throw new SocialLinksError(400, `The ${label} link must start with https:// and be on ${PLATFORMS[platform].hosts[0]}.`, platform);
  }
  return url.toString();
}

/**
 * Saves every platform at once (in the order given). `links` lists each known
 * platform exactly once: { platform, url, visible }.
 */
async function save(links, actor) {
  if (!isSocialLinksReady()) throw new SocialLinksError(503, 'Social links are unavailable right now. Check the server logs.');
  if (!Array.isArray(links)) throw new SocialLinksError(400, 'Send the list of links.');
  const seen = new Set();
  const clean = links.map((item, position) => {
    const platform = String(item?.platform || '');
    if (!PLATFORMS[platform] || seen.has(platform)) throw new SocialLinksError(400, 'The list of platforms isn’t right. Reload and try again.');
    seen.add(platform);
    const url = checkUrl(platform, item.url);
    const visible = item.visible === true;
    if (visible && !url) throw new SocialLinksError(400, `Add the ${PLATFORMS[platform].label} link, or hide it.`, platform);
    return { platform, url, visible, position };
  });
  await sequelize.transaction(async (transaction) => {
    for (const l of clean) {
      await sequelize.query(
        `INSERT INTO site_social_links (platform, url, visible, position, updated_by, updated_at)
         VALUES (:platform, :url, :visible, :position, :actorId, NOW())
         ON CONFLICT (platform) DO UPDATE SET url = EXCLUDED.url, visible = EXCLUDED.visible,
           position = EXCLUDED.position, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        { replacements: { ...l, actorId: actor.id }, transaction }
      );
    }
  });
  await refresh(true);
  const siteRefreshed = await refreshSite();
  console.log(`[SocialLinks] Saved by staff ${actor.id}; site refreshed: ${siteRefreshed}`);
  return { ...(await listAll()), siteRefreshed };
}

/**
 * Asks the site to drop its cached copy of the links so the next page load
 * fetches them once. Never throws. False if not set up or the site didn't confirm.
 */
async function refreshSite() {
  const site = String(process.env.CLIENT_URL || '').trim().replace(/\/+$/, '');
  const secret = String(process.env.REVALIDATE_SECRET || '').trim();
  if (!site || !secret) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${site}/api/revalidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-revalidate-secret': secret },
      body: JSON.stringify({ tag: 'social-links' }),
      signal: controller.signal,
    });
    if (!res.ok) console.warn(`[SocialLinks] The site didn't refresh (HTTP ${res.status}); it will within a day.`);
    return res.ok;
  } catch (error) {
    console.warn('[SocialLinks] Couldn’t reach the site to refresh it; it will within a day:', error.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { PLATFORMS, SocialLinksError, listPublic, listAll, save, refreshSite, checkUrl };
