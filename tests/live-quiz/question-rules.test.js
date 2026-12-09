/**
 * Quiz classes: what makes a question valid, and how a spreadsheet row is read.
 * Pure rules, no database.
 */
const { checkQuestion, validateQuestion, validateName, textKey } = require('../../modules/liveQuiz/rules/question');
const { checkImportRow } = require('../../modules/liveQuiz/rules/importRow');
const { LiveQuizError } = require('../../modules/liveQuiz/errors');

const good = { text: 'What is the capital of Nigeria?', options: ['Lagos', 'Abuja', 'Kano'], correctIndex: 1, difficulty: 'easy' };
const fields = (input) => checkQuestion(input).problems.map((p) => p.field);

describe('checkQuestion', () => {
  test('accepts a well-formed question and tidies its spacing', () => {
    const { problems, question } = checkQuestion({ ...good, text: '  What is   the capital\nof Nigeria? ', options: [' Lagos ', 'Abuja', 'Kano'], difficulty: 'EASY' });
    expect(problems).toEqual([]);
    expect(question).toEqual({
      text: 'What is the capital of Nigeria?',
      textKey: 'what is the capital of nigeria?',
      options: ['Lagos', 'Abuja', 'Kano'],
      correctIndex: 1,
      difficulty: 'easy',
    });
  });

  test.each([
    ['missing text', { text: '' }, 'text'],
    ['too short', { text: 'Hi?' }, 'text'],
    ['too long', { text: 'x'.repeat(501) }, 'text'],
    ['control characters', { text: 'What is \u0007 this?' }, 'text'],
    ['no options', { options: undefined }, 'options'],
    ['one option', { options: ['Only'], correctIndex: 0 }, 'options'],
    ['six options', { options: ['a', 'b', 'c', 'd', 'e', 'f'] }, 'options'],
    ['an empty option', { options: ['Lagos', '  ', 'Kano'] }, 'options.1'],
    ['a repeated option', { options: ['Lagos', 'lagos', 'Kano'], correctIndex: 2 }, 'options.1'],
    ['a long option', { options: ['Lagos', 'x'.repeat(201)] }, 'options.1'],
    ['no correct option', { correctIndex: undefined }, 'correctIndex'],
    ['correct option out of range', { correctIndex: 3 }, 'correctIndex'],
    ['fractional correct option', { correctIndex: 1.5 }, 'correctIndex'],
    ['unknown difficulty', { difficulty: 'expert' }, 'difficulty'],
  ])('rejects %s', (_, change, field) => {
    expect(fields({ ...good, ...change })).toContain(field);
  });

  test('reports every problem at once', () => {
    expect(fields({ text: '', options: ['a'], correctIndex: 4, difficulty: '' })).toEqual(['text', 'options', 'correctIndex', 'difficulty']);
  });

  test('duplicates are found ignoring case and spacing', () => {
    expect(textKey('  What IS\tthis? ')).toBe(textKey('what is this?'));
  });
});

describe('validateQuestion and validateName', () => {
  test('throw a 400 naming the first problem', () => {
    expect(() => validateQuestion({ ...good, difficulty: 'expert' })).toThrow(LiveQuizError);
    try {
      validateQuestion({ ...good, options: ['Lagos', ''] });
    } catch (error) {
      expect(error.status).toBe(400);
      expect(error.field).toBe('options.1');
    }
  });

  test('names are tidied and bounded', () => {
    expect(validateName('  General   Knowledge ', 'category')).toBe('General Knowledge');
    expect(() => validateName('   ', 'category')).toThrow('Name the category.');
    expect(() => validateName('x'.repeat(81), 'topic')).toThrow(/80 characters/);
  });
});

describe('checkImportRow', () => {
  const row = {
    question: 'Which planet is known as the red planet?',
    options: ['Venus', 'Mars', 'Jupiter', '', ''],
    correct: 'b',
    difficulty: 'Medium',
    category: ' Science ',
    subject: 'Astronomy',
    topic: 'Planets',
  };

  test('reads a good row: trailing blank options dropped, letter to index, names tidied', () => {
    const { problems, question, path } = checkImportRow(row);
    expect(problems).toEqual([]);
    expect(question.options).toEqual(['Venus', 'Mars', 'Jupiter']);
    expect(question.correctIndex).toBe(1);
    expect(question.difficulty).toBe('medium');
    expect(path).toEqual({ category: 'Science', subject: 'Astronomy', topic: 'Planets' });
  });

  test('a correct letter pointing at a blank option is explained in plain words', () => {
    const { problems } = checkImportRow({ ...row, correct: 'D' });
    expect(problems).toEqual([{ field: 'correct', message: 'The correct answer is D, but option D is empty.' }]);
  });

  test('an unknown letter is one problem, not two', () => {
    const { problems } = checkImportRow({ ...row, correct: 'Z' });
    expect(problems.map((p) => p.field)).toEqual(['correct']);
  });

  test('a gap in the middle of the options is an error', () => {
    const { problems } = checkImportRow({ ...row, options: ['Venus', '', 'Jupiter'], correct: 'A' });
    expect(problems.map((p) => p.field)).toContain('options.1');
  });

  test('category is required and a topic needs a subject', () => {
    const { problems } = checkImportRow({ ...row, category: '', subject: '', topic: 'Planets' });
    expect(problems.map((p) => p.field)).toEqual(['category', 'subject']);
  });

  test('question problems are reported against the spreadsheet column names', () => {
    const { problems } = checkImportRow({ ...row, question: 'Hm' });
    expect(problems.map((p) => p.field)).toEqual(['question']);
  });

  test('copes with junk input without throwing', () => {
    expect(() => checkImportRow(null)).not.toThrow();
    expect(checkImportRow({ options: 'nope' }).problems.length).toBeGreaterThan(0);
  });
});
