const settings = require('../../services/platformSettingsService');

/**
 * Everything about quiz classes that staff can change without a redeploy.
 * Shown as the "Quiz classes" group on the admin Settings page.
 *
 * Prices and rewards are set in points. A point is a display unit: money moves
 * in naira or dollars through the main wallet, at the values below.
 */
const GROUP = {
  key: 'live_quiz',
  label: 'Quiz classes',
  description: 'Names, rates, shares and limits for quiz live classes. Applies to quizzes created or changed from now on.',
};

const n = (key, label, unit, defaultValue, min, max, extra = {}) => ({
  key, label, type: 'number', unit, integer: true, min, max, default: () => defaultValue, ...extra,
});

const DEFINITIONS = [
  {
    key: 'live_quiz_enabled', label: 'Quiz classes open to everyone', type: 'switch', default: () => false,
    help: 'Off: only staff can see and use quiz classes. Turn on at launch, or off to pause them instantly.',
  },
  { key: 'live_quiz_currency_name', label: 'Points name', type: 'text', maxLength: 30, default: () => 'Morgan Points', help: 'What prices, rewards and gifts are called.' },
  { key: 'live_quiz_currency_short', label: 'Points short name', type: 'text', maxLength: 6, default: () => 'MP', help: 'Shown next to amounts, e.g. 5 MP.' },
  { key: 'live_quiz_point_value_ngn', label: 'Value of 1 point', type: 'money', currency: 'NGN', min: 1, max: 1000000, default: () => 1400 },
  { key: 'live_quiz_point_value_usd', label: 'Value of 1 point', type: 'money', currency: 'USD', min: 0.01, max: 1000, default: () => 1 },
  {
    key: 'live_quiz_registration_fee_percent', label: 'Hallos share of paid registrations', type: 'percent', min: 0, max: 50, default: () => 20,
    help: 'The host gets the rest when the quiz ends.',
  },
  { key: 'live_quiz_gift_host_share_percent', label: 'Host’s share of gifts', type: 'percent', min: 0, max: 100, default: () => 80, help: 'The rest is Hallos’s fee. Players get the same share of the gifts a host sends them.' },
  n('live_quiz_host_gift_max_points', 'Most a host can gift a player at once', 'points', 1000, 1, 100000),
  { key: 'live_quiz_reward_fee_percent', label: 'Hallos fee on rewards', type: 'percent', min: 0, max: 50, default: () => 0, help: 'Taken from rewards before winners are paid.' },
  {
    key: 'live_quiz_entry_price_min', label: 'Lowest entry price', type: 'number', unit: 'points', min: 0.01, max: 1000, default: () => 0.1,
    help: 'For paid quizzes. Free quizzes are always allowed.',
  },
  n('live_quiz_entry_price_max', 'Highest entry price', 'points', 100, 1, 100000),
  n('live_quiz_reward_total_max', 'Highest total rewards per quiz', 'points', 1000, 1, 1000000),
  n('live_quiz_points_easy', 'Points for an easy question', 'points', 10, 1, 1000),
  n('live_quiz_points_medium', 'Points for a medium question', 'points', 20, 1, 1000),
  n('live_quiz_points_hard', 'Points for a hard question', 'points', 30, 1, 1000),
  n('live_quiz_question_seconds_default', 'Question time limit', 'seconds', 20, 5, 600),
  n('live_quiz_question_seconds_min', 'Shortest question time limit', 'seconds', 10, 5, 600),
  n('live_quiz_question_seconds_max', 'Longest question time limit', 'seconds', 120, 5, 600),
  n('live_quiz_answer_seconds', 'Answer timer after being picked', 'seconds', 10, 3, 60),
  n('live_quiz_questions_min', 'Fewest questions per quiz', 'questions', 5, 1, 100),
  n('live_quiz_questions_max', 'Most questions per quiz', 'questions', 100, 5, 500),
  n('live_quiz_contestants_max', 'Most contestants per quiz', 'contestants', 500, 2, 5000),
  n('live_quiz_teams_max', 'Most teams in a competition', 'teams', 4, 2, 8),
  n('live_quiz_submit_notice_hours', 'Shortest notice when submitting for review', 'hours', 24, 0, 336),
  n('live_quiz_fund_deadline_hours', 'Cancel an approved quiz with unpaid rewards this long before it starts', 'hours', 24, 1, 168),
  n('live_quiz_prize_positions_max', 'Most prize positions per quiz', 'positions', 10, 1, 50),
  n('live_quiz_points_max', 'Most points for one question', 'points', 100, 1, 1000),
  n('live_quiz_go_live_early_minutes', 'How early the host can go live', 'minutes', 30, 0, 240),
  n('live_quiz_no_show_minutes', 'Cancel if the host hasn’t gone live after', 'minutes', 30, 5, 240),
  n('live_quiz_live_max_minutes', 'Longest a quiz can stay live', 'minutes', 180, 15, 600),
  n('live_quiz_prune_days', 'Clear the play-by-play of finished quizzes after', 'days', 90, 0, 3650, {
    help: 'Hand raises, answer attempts and who was in the room. Standings, payments, prizes and history are always kept. 0 means never.',
  }),
  n('live_quiz_host_gone_minutes', 'End or refund if nobody runs the quiz for', 'minutes', 10, 1, 60),
  n('live_quiz_live_at_once_max', 'Most quizzes live at the same time', 'quizzes', 0, 0, 1000, {
    help: '0 means no limit. Set it from your GetStream plan. A host who can’t go live sees a message to try again shortly.',
  }),
];

// Never stops the server from booting: if this fails, only quiz classes are affected.
let registered = false;
try {
  settings.register(GROUP, DEFINITIONS);
  registered = true;
} catch (error) {
  console.error('⚠️ Quiz class settings could not be registered; quiz classes stay unavailable:', error.message);
}

/** The current value of one of the settings above. */
const setting = (name) => settings.get(`live_quiz_${name}`);

module.exports = { setting, GROUP, DEFINITIONS, isRegistered: () => registered };
