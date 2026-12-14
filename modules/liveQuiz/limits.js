const { setting } = require('./settings');

/**
 * The admin settings the quiz class rules need, read once per request so one
 * save is checked against one consistent set of values.
 */
function currentLimits() {
  return {
    questionsMin: setting('questions_min'),
    questionsMax: setting('questions_max'),
    secondsDefault: setting('question_seconds_default'),
    secondsMin: setting('question_seconds_min'),
    secondsMax: setting('question_seconds_max'),
    answerSeconds: setting('answer_seconds'),
    prizePositionsMax: setting('prize_positions_max'),
    teamsMax: setting('teams_max'),
    contestantsMax: setting('contestants_max'),
    liveMaxMinutes: setting('live_max_minutes'),
    pointsMax: setting('points_max'),
    points: { easy: setting('points_easy'), medium: setting('points_medium'), hard: setting('points_hard') },
    priceMin: setting('entry_price_min'),
    priceMax: setting('entry_price_max'),
    rewardTotalMax: setting('reward_total_max'),
    noticeHours: setting('submit_notice_hours'),
    fundDeadlineHours: setting('fund_deadline_hours'),
  };
}

/** Money per point in minor units (kobo or cents), from the admin settings. */
const minorPerPoint = (currency) => Math.round(Number(setting(currency === 'USD' ? 'point_value_usd' : 'point_value_ngn')) * 100);

/** What the builder needs to know: names, limits and point values. */
function publicConfig() {
  const limits = currentLimits();
  return {
    enabled: setting('enabled') === true,
    pointsName: setting('currency_name'),
    pointsShort: setting('currency_short'),
    pointValue: { NGN: Number(setting('point_value_ngn')), USD: Number(setting('point_value_usd')) },
    // So the builder can explain where the money goes (percent, 0 to 50).
    fees: { entry: Number(setting('registration_fee_percent')), rewards: Number(setting('reward_fee_percent')) },
    limits,
  };
}

module.exports = { currentLimits, minorPerPoint, publicConfig };
