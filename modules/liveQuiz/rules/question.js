const { LiveQuizError } = require('../errors');

/**
 * What makes a quiz question valid. Pure functions only (no database), shared by
 * the admin question pool and, later, the host's quiz builder.
 */
const LIMITS = {
  textMin: 5,
  textMax: 500,
  optionsMin: 2,
  optionsMax: 5,
  optionMax: 200,
  nameMax: 80,
};
const DIFFICULTIES = ['easy', 'medium', 'hard'];
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** Trims, joins runs of spaces and line breaks into one space. */
const tidy = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

/** The text compared to find duplicates: case and spacing ignored. */
const textKey = (text) => tidy(text).toLowerCase();

/**
 * Every problem with a question, as [{ field, message }] (empty when valid),
 * plus the cleaned question. Fields: text, options, options.N, correctIndex, difficulty.
 */
function checkQuestion(input) {
  const problems = [];
  const add = (field, message) => problems.push({ field, message });

  const text = tidy(input?.text);
  if (!text) add('text', 'Write the question.');
  else if (text.length < LIMITS.textMin) add('text', `The question needs at least ${LIMITS.textMin} characters.`);
  else if (text.length > LIMITS.textMax) add('text', `Keep the question to ${LIMITS.textMax} characters.`);
  else if (CONTROL_CHARS.test(input.text)) add('text', 'The question has characters that can’t be shown.');

  const rawOptions = Array.isArray(input?.options) ? input.options : null;
  const options = (rawOptions ?? []).map(tidy);
  if (!rawOptions) add('options', 'Add the answer options.');
  else if (options.length < LIMITS.optionsMin) add('options', `Add at least ${LIMITS.optionsMin} options.`);
  else if (options.length > LIMITS.optionsMax) add('options', `Use at most ${LIMITS.optionsMax} options.`);
  else {
    const seen = new Set();
    options.forEach((option, i) => {
      const letter = String.fromCharCode(65 + i);
      if (!option) add(`options.${i}`, `Option ${letter} is empty.`);
      else if (option.length > LIMITS.optionMax) add(`options.${i}`, `Keep option ${letter} to ${LIMITS.optionMax} characters.`);
      else if (CONTROL_CHARS.test(rawOptions[i])) add(`options.${i}`, `Option ${letter} has characters that can’t be shown.`);
      else if (seen.has(option.toLowerCase())) add(`options.${i}`, `Option ${letter} repeats another option.`);
      seen.add(option.toLowerCase());
    });
  }

  const correctIndex = Number(input?.correctIndex);
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= Math.max(options.length, 1)) {
    add('correctIndex', 'Mark the correct option.');
  }

  const difficulty = typeof input?.difficulty === 'string' ? input.difficulty.trim().toLowerCase() : '';
  if (!DIFFICULTIES.includes(difficulty)) add('difficulty', 'Choose easy, medium or hard.');

  return { problems, question: { text, textKey: textKey(text), options, correctIndex, difficulty } };
}

/** The cleaned question, or a 400 LiveQuizError naming the first problem's field. */
function validateQuestion(input) {
  const { problems, question } = checkQuestion(input);
  if (problems.length) throw new LiveQuizError(400, problems[0].message, { field: problems[0].field });
  return question;
}

/** A category, subject or topic name, cleaned; or a 400 LiveQuizError. */
function validateName(value, what) {
  const name = tidy(value);
  if (!name) throw new LiveQuizError(400, `Name the ${what}.`, { field: 'name' });
  if (name.length > LIMITS.nameMax) throw new LiveQuizError(400, `Keep the ${what} name to ${LIMITS.nameMax} characters.`, { field: 'name' });
  if (CONTROL_CHARS.test(value)) throw new LiveQuizError(400, 'Use plain text for the name.', { field: 'name' });
  return name;
}

module.exports = { LIMITS, DIFFICULTIES, tidy, textKey, checkQuestion, validateQuestion, validateName };
