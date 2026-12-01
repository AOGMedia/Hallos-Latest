const sequelize = require('../config/db');

/**
 * The social links in the site footer, edited from the admin. Created on boot
 * like the other ensure* helpers: safe to repeat, never throws. The first time
 * the table is created it's filled with the links the footer showed before this
 * was editable (plus a few more platforms, hidden until a link is added), so the
 * site looks the same until staff change it. If this can't run, the footer keeps
 * its built-in links.
 */
const SEED = [
  ['facebook', 'https://web.facebook.com/profile.php?id=61573028903471', true],
  ['instagram', 'https://www.instagram.com/learning247live/', true],
  ['tiktok', 'https://www.tiktok.com/@learning247live?lang=en', true],
  ['x', 'https://x.com/Learning247Live', true],
  ['whatsapp', 'https://whatsapp.com/channel/0029VbAuQCzGpLHXVDV17t3u', true],
  ['linkedin', 'https://www.linkedin.com/company/106357438/', true],
  ['youtube', null, false],
  ['threads', null, false],
  ['telegram', null, false],
];

let ready = false;

async function ensureSocialLinks() {
  try {
    const [[existing]] = await sequelize.query("SELECT to_regclass('public.site_social_links') IS NOT NULL AS present");
    await sequelize.query(`CREATE TABLE IF NOT EXISTS site_social_links (
      platform VARCHAR(30) PRIMARY KEY,
      url VARCHAR(500),
      visible BOOLEAN NOT NULL DEFAULT false,
      position INTEGER NOT NULL DEFAULT 0,
      updated_by INTEGER,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    if (!existing.present) {
      for (const [index, [platform, url, visible]] of SEED.entries()) {
        await sequelize.query(
          'INSERT INTO site_social_links (platform, url, visible, position) VALUES (:platform, :url, :visible, :position) ON CONFLICT DO NOTHING',
          { replacements: { platform, url, visible, position: index } }
        );
      }
    }
    ready = true;
    console.log('✅ Social links ready');
  } catch (error) {
    console.error('⚠️ Social links setup failed; the footer keeps its built-in links:', error.message);
  }
}

module.exports = { ensureSocialLinks, isSocialLinksReady: () => ready };
