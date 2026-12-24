'use strict';
/** GET /api/quiz/game-types/with/:userId: which types of game two players can play together. */
const express = require('express');
const authMiddleware = require('../../middleware/authMiddleware');
const gameTypes = require('./index');

const router = express.Router();
router.use(authMiddleware);
router.get('/with/:userId', async (req, res) => {
  const other = Number(req.params.userId);
  if (!Number.isInteger(other) || other <= 0 || other === Number(req.user.id)) {
    return res.status(400).json({ success: false, message: 'Pick another player.' });
  }
  try {
    res.json({ success: true, data: await gameTypes.forPair(req.user.id, other) });
  } catch (error) {
    console.error('[GameTypes] Could not read the levels:', error.message);
    // The app then shows the window as it always was: normal games only.
    res.json({ success: true, data: { off: true, types: [] } });
  }
});

module.exports = router;
