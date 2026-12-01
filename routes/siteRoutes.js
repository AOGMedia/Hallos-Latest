const express = require('express');
const socials = require('../services/socialLinksService');

const router = express.Router();

/**
 * Public: the footer's social links. The site caches this and only asks again
 * after a change (see services/socialLinksService.js). 503 (not an empty list)
 * if they can't be read, so the site keeps its built-in links.
 */
router.get('/social-links', async (req, res) => {
  const links = await socials.listPublic();
  if (!links) return res.status(503).json({ success: false, message: 'Unavailable right now.' });
  res.setHeader('Cache-Control', 'public, max-age=60');
  return res.json({ success: true, data: { links } });
});

module.exports = router;
