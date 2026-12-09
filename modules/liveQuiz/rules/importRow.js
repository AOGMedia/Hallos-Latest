const { checkQuestion, tidy, LIMITS } = require('./question');

/**
 * One row of an imported question spreadsheet, as the admin app sends it after
 * reading the CSV:
 *
 *   { question, options: [A, B, C, D, E], correct: 'A'–'E', difficulty, category, subject, topic }
 *
 * Empty options at the end are dropped (a two-option question leaves C–E blank).
 * The category is required; a topic needs a subject. Pure: no database.
 */
const LETTERS = ['A', 'B', 'C', 'D', 'E'];

function checkImportRow(row) {
  const problems = [];

  const rawOptions = Array.isArray(row?.options) ? row.options.slice(0, LIMITS.optionsMax + 1) : [];
  const options = rawOptions.map((o) => (typeof o === 'string' ? o : o == null ? '' : String(o)));
  while (options.length && !tidy(options[options.length - 1])) options.pop();

  const letter = tidy(row?.correct).toUpperCase();
  const correctIndex = LETTERS.indexOf(letter);
  if (correctIndex === -1) problems.push({ field: 'correct', message: 'The correct answer must be a letter from A to E.' });
  else if (correctIndex >= options.length) problems.push({ field: 'correct', message: `The correct answer is ${letter}, but option ${letter} is empty.` });

  const checked = checkQuestion({ text: row?.question, options, correctIndex: correctIndex === -1 ? 0 : correctIndex, difficulty: row?.difficulty });
  // The letter problem above says it better than "mark the correct option".
  for (const p of checked.problems) {
    if (p.field === 'correctIndex' && problems.some((q) => q.field === 'correct')) continue;
    problems.push({ ...p, field: p.field === 'text' ? 'question' : p.field === 'correctIndex' ? 'correct' : p.field });
  }

  const path = { category: tidy(row?.category), subject: tidy(row?.subject), topic: tidy(row?.topic) };
  if (!path.category) problems.push({ field: 'category', message: 'Add a category.' });
  if (path.topic && !path.subject) problems.push({ field: 'subject', message: 'A topic needs a subject.' });
  for (const field of ['category', 'subject', 'topic']) {
    if (path[field].length > LIMITS.nameMax) problems.push({ field, message: `Keep the ${field} to ${LIMITS.nameMax} characters.` });
  }

  return { problems, question: checked.question, path };
}

module.exports = { checkImportRow, LETTERS };
