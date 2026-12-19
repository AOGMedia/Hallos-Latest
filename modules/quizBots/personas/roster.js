/**
 * The AI players. Data only: how each one behaves comes from its level
 * (brain/levels.js) shaped by the traits below.
 *
 * Category names match quiz_categories.name, compared ignoring case and spacing.
 *
 *   level      rookie | pro | genius
 *   strong     categories they know better than their level suggests
 *   weak       categories they know worse
 *   speed      multiplies their thinking time (below 1 is quicker)
 *   impulsive  chance they blurt out a quick guess when they don't know
 */
const avatar = (seed) => `https://api.dicebear.com/9.x/lorelei/svg?seed=${encodeURIComponent(`hallos-ai-${seed}`)}`;

const PERSONAS = [
  {
    key: 'zara', name: 'Zara', level: 'rookie',
    tagline: 'Still learning. Guesses fast and laughs it off.',
    strong: ['Arts', 'Riddles'], weak: ['Maths', 'Programming'],
    speed: 0.85, impulsive: 0.45,
  },
  {
    key: 'kemi', name: 'Kemi', level: 'rookie',
    tagline: 'Careful and a little slow. Follows the news.',
    strong: ['Current Affairs', 'General Knowledge'], weak: ['Science'],
    speed: 1.15, impulsive: 0.1,
  },
  {
    key: 'tunde', name: 'Tunde', level: 'pro',
    tagline: 'Sports fanatic. Very fast on what he knows.',
    strong: ['Sports', 'Business'], weak: ['Arts'],
    speed: 0.8, impulsive: 0.3,
  },
  {
    key: 'leo', name: 'Leo', level: 'pro',
    tagline: 'Steady. Rarely runs out of time.',
    strong: ['Science', 'Maths'], weak: ['Politics'],
    speed: 1.0, impulsive: 0.15,
  },
  {
    // Was 'amara' until 2026-12: renamed so every name matches its avatar. Old
    // 'amara' games still show (summary falls back to the saved nickname).
    key: 'chidi', name: 'Chidi', level: 'genius',
    tagline: 'Calm and sure of himself. Knows his history.',
    strong: ['History', 'Politics', 'Economics'], weak: ['Programming'],
    speed: 1.05, impulsive: 0.1,
  },
  {
    key: 'sage', name: 'Sage', level: 'genius',
    tagline: 'Quick thinker. Sometimes too confident.',
    strong: ['Programming', 'Logical Reasoning', 'Finance'], weak: ['Sports'],
    speed: 0.85, impulsive: 0.35,
  },
].map((p) => Object.freeze({ ...p, avatarUrl: avatar(p.key), strong: Object.freeze(p.strong), weak: Object.freeze(p.weak) }));

const BY_KEY = new Map(PERSONAS.map((p) => [p.key, p]));

const LEVEL_LABELS = { rookie: 'Rookie', pro: 'Pro', genius: 'Genius' };

/** What the quiz app shows on an AI player's card. Never includes behaviour numbers. */
const publicPersona = (p, userId) => ({
  key: p.key,
  userId,
  nickname: p.name,
  avatarUrl: p.avatarUrl,
  level: p.level,
  levelLabel: LEVEL_LABELS[p.level],
  tagline: p.tagline,
  strong: [...p.strong],
  weak: [...p.weak],
  isBot: true,
});

module.exports = { PERSONAS, byKey: (key) => BY_KEY.get(String(key || '').toLowerCase()) || null, publicPersona, LEVEL_LABELS };
