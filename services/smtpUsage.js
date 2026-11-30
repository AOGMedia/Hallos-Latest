/**
 * Rolling one-hour count of everything sent through the SMTP mailbox (campaigns, tests, OTPs,
 * receipts), so campaigns can stay under the mail host's hourly limit. Stored in smtp_send_log so a
 * restart does not reset the count; an in-memory copy covers the case where the table cannot be read.
 */
const DEFAULT_HOURLY_LIMIT = 480;
const HOUR_MS = 60 * 60 * 1000;

let recent = [];
let lastPrunedAt = 0;

const database = () => require('../config/db');

const hourlyLimit = () => {
  const configured = parseInt(process.env.SMTP_HOURLY_LIMIT, 10);
  return configured > 0 ? configured : DEFAULT_HOURLY_LIMIT;
};

const sumRecent = () => {
  const since = Date.now() - HOUR_MS;
  recent = recent.filter((entry) => entry.at > since);
  return recent.reduce((total, entry) => total + entry.count, 0);
};

const persist = async (count) => {
  const sequelize = database();
  await sequelize.query('INSERT INTO smtp_send_log (recipients) VALUES (:count)', { replacements: { count } });
  if (Date.now() - lastPrunedAt > HOUR_MS) {
    lastPrunedAt = Date.now();
    await sequelize.query(`DELETE FROM smtp_send_log WHERE sent_at < NOW() - INTERVAL '1 day'`);
  }
};

/** Never delays or fails the email that was just sent. */
const record = (count = 1) => {
  recent.push({ at: Date.now(), count });
  return persist(count).catch((error) => console.warn('[Mail] Could not log SMTP send:', error.message));
};

const sentLastHour = async () => {
  const inMemory = sumRecent();
  try {
    const [rows] = await database().query(
      `SELECT COALESCE(SUM(recipients), 0)::int AS n FROM smtp_send_log WHERE sent_at > NOW() - INTERVAL '1 hour'`
    );
    return Math.max(rows[0].n, inMemory);
  } catch (error) {
    console.warn('[Mail] Could not read the SMTP send log:', error.message);
    return inMemory;
  }
};

module.exports = { hourlyLimit, record, sentLastHour, DEFAULT_HOURLY_LIMIT };
