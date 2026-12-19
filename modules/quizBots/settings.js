const settings = require('../../services/platformSettingsService');

/**
 * What staff can change about AI players without a redeploy. Shown as the
 * "AI players" group on the admin Settings page.
 *
 * AI players start switched off, so deploying this module changes nothing
 * anyone can see until staff turn them on.
 */
const GROUP = {
  key: 'quiz_bots',
  label: 'AI players',
  description: 'Free practice games against AI players in the quiz lobby. No points are staked or won, and the games never count toward anyone’s record.',
};

const DEFINITIONS = [
  {
    key: 'quiz_bots_enabled', label: 'AI players in the quiz lobby', type: 'switch', default: () => false,
    help: 'Off: nobody sees AI players and no new AI games can start. Games already running finish normally.',
  },
  {
    key: 'quiz_bots_games_per_hour', label: 'AI games per player per hour', type: 'number', unit: 'games', integer: true,
    min: 1, max: 500, default: () => 20,
    help: 'A player who reaches this is told to take a short break and when they can play again.',
  },
  {
    key: 'quiz_bots_live_max', label: 'Most AI games at the same time', type: 'number', unit: 'games', integer: true,
    min: 1, max: 5000, default: () => 200,
    help: 'Protects the server on busy nights. Above this, players are told every AI player is in a game and to try again in a minute.',
  },
  {
    key: 'quiz_bots_llm_enabled', label: 'Use real AI to answer', type: 'switch', default: () => false,
    help: 'On: free AI services (Groq, Gemini, OpenRouter, Cloudflare) answer each question once, in the background, and AI players use those answers. Only the question and its options are sent. Off, or when the services are busy, AI players use their built-in brain. Players never notice the difference.',
  },
];

// Never stops the server from booting: if this fails, only AI players are affected.
let registered = false;
try {
  settings.register(GROUP, DEFINITIONS);
  registered = true;
} catch (error) {
  console.error('⚠️ AI player settings could not be registered; AI players stay unavailable:', error.message);
}

/** The current value of one of the settings above, by its short name (e.g. 'enabled'). */
const setting = (name) => settings.get(`quiz_bots_${name}`);

/** Whether players can see and start AI games right now. */
const isEnabled = () => registered && setting('enabled') === true;

module.exports = { setting, isEnabled, GROUP, DEFINITIONS, isRegistered: () => registered };
