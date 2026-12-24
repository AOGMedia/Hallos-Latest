/**
 * Fills the local database with what the quiz needs to be tried out. Safe to
 * run on every start: anything already there is kept as it is.
 *  - Ada and Bola: two players (for games against each other or the AI),
 *  - Root: a super admin (used here to switch the AI players on),
 *  - three categories of practice questions (scripts/local/questions.js).
 * Only ever runs against the local database (see start.js).
 */
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { config } = require('../../tests/integration/helpers/config');
const { query, api } = require('../../tests/integration/helpers/client');
const QUESTIONS = require('./questions');

const PASSWORD = 'local-password-1';

async function person(firstname, email, role = 'viewer') {
  const { rows: [old] } = await query('SELECT id, role FROM "Users" WHERE email = $1', [email]);
  const user = old || (await query(
    `INSERT INTO "Users" (firstname, lastname, email, password, role, "createdAt", "updatedAt")
     VALUES ($1, 'Local', $2, $3, $4, NOW(), NOW()) RETURNING id, role`,
    [firstname, email, await bcrypt.hash(PASSWORD, 4), role]
  )).rows[0];
  const token = jwt.sign({ id: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });
  return { id: user.id, name: firstname, token };
}

async function quizProfile(p) {
  // Ignored when the player already has one.
  await api('POST', '/api/quiz/user/register', {
    token: p.token,
    body: { nickname: p.name, avatarUrl: `https://api.dicebear.com/9.x/lorelei/svg?seed=${p.name.toLowerCase()}` },
  });
}

async function questions(adminId) {
  for (const [name, list] of Object.entries(QUESTIONS)) {
    const { rows: [old] } = await query('SELECT id FROM quiz_categories WHERE name = $1', [name]);
    if (old) continue;
    const { rows: [cat] } = await query(
      `INSERT INTO quiz_categories (id, name, is_active, question_count, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, true, $2, NOW(), NOW()) RETURNING id`,
      [name, list.length]
    );
    for (const [difficulty, text, options, correct] of list) {
      await query(
        `INSERT INTO quiz_questions (id, category_id, question_text, options, correct_answer, difficulty, usage_count, created_by, is_active, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 0, $6, true, NOW(), NOW())`,
        [cat.id, text, JSON.stringify(options), correct, difficulty, adminId]
      );
    }
  }
}

async function seed() {
  const admin = await person('Root', 'root@hallos.local', 'admin');
  const players = [await person('Ada', 'ada@hallos.local'), await person('Bola', 'bola@hallos.local')];
  for (const p of players) await quizProfile(p);
  await questions(admin.id);
  const on = await api('PUT', '/api/admin/settings/quiz_bots_enabled', { token: admin.token, body: { value: true } });
  if (on.status !== 200) console.warn(`[local] Couldn't switch the AI players on (${on.status}). Turn them on in the admin settings.`);
  return players;
}

module.exports = { seed };
