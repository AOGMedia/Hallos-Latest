const socials = require('../services/socialLinksService');

/** Admin: the footer social links. Saves are recorded by the staff action log. */
const handle = (fn, what) => async (req, res) => {
  try {
    return res.json({ success: true, data: await fn(req) });
  } catch (error) {
    if (error instanceof socials.SocialLinksError) {
      return res.status(error.status).json({ success: false, message: error.message, field: error.field });
    }
    console.error(`[Admin SocialLinks] ${what} failed:`, error);
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
};

exports.list = handle(() => socials.listAll(), 'Listing');
exports.save = handle((req) => socials.save(req.body?.links, req.user), 'Saving');
