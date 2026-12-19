/**
 * What is sent to an AI service, and how its reply is read.
 *
 * Only the question text and its options leave the server: never the right
 * answer, the category's players, or anything about a person. Questions are
 * numbered 1..n (not their ids), which is shorter and stops a model echoing
 * back ids it made up.
 *
 * The reply is untrusted text. parseReply keeps only entries whose number is
 * one we asked and whose answer is one of that question's own option letters.
 */
const SYSTEM = [
  'You are a strong quiz contestant.',
  'For each numbered multiple-choice question, choose the single best option letter.',
  'Also say how sure you are, from 0 (pure guess) to 1 (certain).',
  'Reply with JSON only, no other text, exactly in this shape:',
  '{"answers":[{"n":1,"answer":"b","confidence":0.9}]}',
].join(' ');

const MAX_TEXT = 600;
const clip = (text) => String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);

/** The option letters a question has, in order ('a'..'e'). */
function optionLetters(options) {
  if (!options || typeof options !== 'object') return [];
  return Object.keys(options)
    .map((k) => k.toLowerCase())
    .filter((k) => /^[a-e]$/.test(k))
    .sort();
}

/** @param questions [{ questionText, options }] */
function buildMessages(questions) {
  const body = questions
    .map((q, i) => {
      const lines = optionLetters(q.options).map((k) => `${k}) ${clip(q.options[k] ?? q.options[k.toUpperCase()])}`);
      return `${i + 1}. ${clip(q.questionText)}\n${lines.join('\n')}`;
    })
    .join('\n\n');
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `${body}\n\nAnswer all ${questions.length} questions as JSON.` },
  ];
}

/** The JSON object in a reply: tolerates code fences, "thinking" blocks and chatter around it. */
function extractJson(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?/gi, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * @param text       the model's reply
 * @param questions  the questions as asked (same order)
 * @returns Map index (0-based) → { answer, confidence }, or null if the reply isn't usable at all
 */
function parseReply(text, questions) {
  const json = extractJson(text);
  const list = Array.isArray(json) ? json : Array.isArray(json?.answers) ? json.answers : null;
  if (!list) return null;

  const result = new Map();
  list.forEach((entry, position) => {
    if (!entry || typeof entry !== 'object') return;
    const n = Number.isInteger(Number(entry.n)) ? Number(entry.n) : position + 1;
    const index = n - 1;
    if (index < 0 || index >= questions.length || result.has(index)) return;
    // "b", "B)", "(c)" or "d) Paris" all name a letter; "Paris" alone does not.
    const letter = String(entry.answer ?? '').trim().toLowerCase().match(/^\(?([a-e])(?![a-z])/);
    const answer = letter ? letter[1] : '';
    if (!optionLetters(questions[index].options).includes(answer)) return;
    let confidence = Number(entry.confidence);
    if (!Number.isFinite(confidence)) confidence = 0.6;
    if (confidence > 1 && confidence <= 100) confidence /= 100; // "85" meaning 85%
    result.set(index, { answer, confidence: Math.min(1, Math.max(0, confidence)) });
  });
  return result;
}

module.exports = { buildMessages, parseReply, extractJson, optionLetters, SYSTEM };
