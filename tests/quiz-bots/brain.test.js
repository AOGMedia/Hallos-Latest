const { buildPlan, knowChance, categoryAffinity, optionKeys } = require('../../modules/quizBots/brain/plan');
const { createRng } = require('../../modules/quizBots/brain/rng');
const L = require('../../modules/quizBots/brain/levels');
const { PERSONAS, byKey, publicPersona } = require('../../modules/quizBots/personas/roster');

const OPTIONS = { a: 'One', b: 'Two', c: 'Three', d: 'Four' };
const DIFFICULTIES = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'medium', 'hard', 'hard'];
const questions = (prefix = 'q') =>
  DIFFICULTIES.map((difficulty, i) => ({ id: `${prefix}${i}`, difficulty, correctAnswer: 'abcd'[i % 4], options: OPTIONS }));

// The lobby's own scoring (lobbyService.calculatePoints), with the speed bonus under 5 s.
const points = (difficulty, seconds) => ({ easy: 5, medium: 8, hard: 12 }[difficulty] + (seconds <= 5 ? 3 : 0));
const botScore = (plan, qs) =>
  plan.steps.reduce((sum, s, i) => sum + (s.correct ? points(qs[i].difficulty, s.thinkMs / 1000) : 0), 0);

describe('rng', () => {
  test('the same seed always gives the same numbers', () => {
    const a = createRng('match-1');
    const b = createRng('match-1');
    const c = createRng('match-2');
    const seqA = Array.from({ length: 5 }, a.next);
    expect(Array.from({ length: 5 }, b.next)).toEqual(seqA);
    expect(Array.from({ length: 5 }, c.next)).not.toEqual(seqA);
    seqA.forEach((n) => expect(n >= 0 && n < 1).toBe(true));
  });
});

describe('roster', () => {
  test('six players, each with a different name, two per level', () => {
    expect(PERSONAS).toHaveLength(6);
    expect(new Set(PERSONAS.map((p) => p.name)).size).toBe(6);
    expect(new Set(PERSONAS.map((p) => p.key)).size).toBe(6);
    for (const level of ['rookie', 'pro', 'genius']) expect(PERSONAS.filter((p) => p.level === level)).toHaveLength(2);
  });

  test('every player has a level the brain knows, and sane traits', () => {
    for (const p of PERSONAS) {
      expect(L.LEVELS[p.level]).toBeDefined();
      expect(p.speed).toBeGreaterThan(0.5);
      expect(p.speed).toBeLessThan(1.5);
      expect(p.impulsive).toBeGreaterThanOrEqual(0);
      expect(p.impulsive).toBeLessThan(1);
      expect(p.strong.length).toBeGreaterThan(0);
    }
  });

  test('the public card never carries behaviour numbers', () => {
    const card = publicPersona(byKey('sage'), 42);
    expect(card).toMatchObject({ key: 'sage', userId: 42, nickname: 'Sage', level: 'genius', levelLabel: 'Genius', isBot: true });
    expect(card).not.toHaveProperty('speed');
    expect(card).not.toHaveProperty('impulsive');
  });

  test('looking up ignores case; unknown keys give null', () => {
    expect(byKey('ZARA').name).toBe('Zara');
    expect(byKey('nobody')).toBeNull();
    expect(byKey(undefined)).toBeNull();
  });
});

describe('knowing an answer', () => {
  const pro = byKey('leo'); // strong in Science and Maths, weak in Politics

  test('higher levels know more, at every difficulty', () => {
    for (const difficulty of ['easy', 'medium', 'hard']) {
      const rookie = knowChance({ persona: byKey('kemi'), difficulty, affinity: null });
      const proChance = knowChance({ persona: pro, difficulty, affinity: null });
      const genius = knowChance({ persona: byKey('chidi'), difficulty, affinity: null });
      expect(rookie).toBeLessThan(proChance);
      expect(proChance).toBeLessThan(genius);
    }
  });

  test('harder questions are known less often', () => {
    const c = (difficulty) => knowChance({ persona: pro, difficulty, affinity: null });
    expect(c('easy')).toBeGreaterThan(c('medium'));
    expect(c('medium')).toBeGreaterThan(c('hard'));
  });

  test('strong and weak categories, compared ignoring case and spacing', () => {
    expect(categoryAffinity(pro, '  science ')).toBe('strong');
    expect(categoryAffinity(pro, 'POLITICS')).toBe('weak');
    expect(categoryAffinity(pro, 'Sports')).toBeNull();
    const base = knowChance({ persona: pro, difficulty: 'medium', affinity: null });
    expect(knowChance({ persona: pro, difficulty: 'medium', affinity: 'strong' })).toBeGreaterThan(base);
    expect(knowChance({ persona: pro, difficulty: 'medium', affinity: 'weak' })).toBeLessThan(base);
  });

  test('a streak nudges it, an unsure AI lowers it, and it never reaches 0 or 1', () => {
    const base = knowChance({ persona: pro, difficulty: 'medium', affinity: null });
    expect(knowChance({ persona: pro, difficulty: 'medium', affinity: null, momentum: 2 })).toBeGreaterThan(base);
    expect(knowChance({ persona: pro, difficulty: 'medium', affinity: null, momentum: -2 })).toBeLessThan(base);
    expect(knowChance({ persona: pro, difficulty: 'medium', affinity: null, confidence: 0.2 })).toBeLessThan(base);
    expect(knowChance({ persona: byKey('sage'), difficulty: 'easy', affinity: 'strong', momentum: 2 })).toBeLessThanOrEqual(0.97);
    expect(knowChance({ persona: byKey('zara'), difficulty: 'hard', affinity: 'weak', momentum: -2, confidence: 0 })).toBeGreaterThanOrEqual(0.03);
  });
});

describe('a game plan', () => {
  const qs = questions();

  test('the same game always gets the same plan (so a restart replays it)', () => {
    const a = buildPlan({ persona: byKey('tunde'), categoryName: 'Sports', questions: qs, seed: 'm-1' });
    const b = buildPlan({ persona: byKey('tunde'), categoryName: 'Sports', questions: qs, seed: 'm-1' });
    expect(b).toEqual(a);
    expect(a.steps).toHaveLength(10);
  });

  test('every step is a real option or a timeout, with a human thinking time', () => {
    for (const persona of PERSONAS) {
      for (let g = 0; g < 50; g++) {
        const plan = buildPlan({ persona, categoryName: 'History', questions: qs, seed: `g${g}` });
        plan.steps.forEach((s, i) => {
          expect(s.questionId).toBe(qs[i].id);
          if (s.option === 'timeout') {
            expect(s.thinkMs).toBeNull();
            expect(s.correct).toBe(false);
          } else {
            expect(optionKeys(OPTIONS)).toContain(s.option);
            expect(s.thinkMs).toBeGreaterThanOrEqual(L.THINK_MIN_MS);
            expect(s.thinkMs).toBeLessThanOrEqual(L.THINK_MAX_MS);
            expect(s.correct).toBe(s.option === qs[i].correctAnswer);
          }
        });
      }
    }
  });

  test('when an AI provider answered, a player who "knows" uses that answer, even if it is wrong', () => {
    const wrongAi = new Map(qs.map((q) => [q.id, { answer: q.correctAnswer === 'a' ? 'b' : 'a', confidence: 1 }]));
    const plan = buildPlan({ persona: byKey('chidi'), categoryName: 'History', questions: qs, knowledge: wrongAi, seed: 'm-2' });
    const knewSteps = plan.steps.filter((s) => s.knew);
    expect(knewSteps.length).toBeGreaterThan(0);
    knewSteps.forEach((s) => {
      expect(s.source).toBe('ai');
      expect(s.correct).toBe(false);
    });
  });

  test('an AI answer that is not one of the options is ignored', () => {
    const junk = new Map(qs.map((q) => [q.id, { answer: 'z', confidence: 1 }]));
    const plan = buildPlan({ persona: byKey('chidi'), categoryName: 'History', questions: qs, knowledge: junk, seed: 'm-3' });
    plan.steps.forEach((s) => expect(s.source).toBe('builtin'));
  });
});

describe('plays like a person (10,000 games per level)', () => {
  const qs = questions();
  const GAMES = 10000;
  const results = {};

  beforeAll(() => {
    for (const persona of PERSONAS) {
      let right = 0; let wrong = 0; let timeouts = 0; let fast = 0; let slow = 0; let total = 0; let score = 0;
      for (let g = 0; g < GAMES / 2; g++) {
        const plan = buildPlan({ persona, categoryName: 'General Knowledge', questions: qs, seed: `${persona.key}-${g}` });
        for (const s of plan.steps) {
          total++;
          if (s.option === 'timeout') timeouts++;
          else if (s.correct) right++;
          else wrong++;
          if (s.thinkMs !== null && s.thinkMs < 3000) fast++;
          if (s.thinkMs !== null && s.thinkMs > 6500) slow++;
        }
        score += botScore(plan, qs);
      }
      const level = persona.level;
      results[level] = results[level] || { right: 0, wrong: 0, timeouts: 0, fast: 0, slow: 0, total: 0, score: 0, games: 0 };
      Object.assign(results[level], {
        right: results[level].right + right,
        wrong: results[level].wrong + wrong,
        timeouts: results[level].timeouts + timeouts,
        fast: results[level].fast + fast,
        slow: results[level].slow + slow,
        total: results[level].total + total,
        score: results[level].score + score,
        games: results[level].games + GAMES / 2,
      });
    }
  });

  const share = (level, key) => results[level][key] / results[level].total;

  test('accuracy rises with level, and nobody is perfect or hopeless', () => {
    expect(share('rookie', 'right')).toBeLessThan(share('pro', 'right'));
    expect(share('pro', 'right')).toBeLessThan(share('genius', 'right'));
    expect(share('rookie', 'right')).toBeGreaterThan(0.3);
    expect(share('genius', 'right')).toBeLessThan(0.9);
  });

  test('every level gets some wrong, runs out of time sometimes, and varies its speed', () => {
    for (const level of ['rookie', 'pro', 'genius']) {
      expect(share(level, 'wrong')).toBeGreaterThan(0.05);
      expect(share(level, 'timeouts')).toBeGreaterThan(0.002);
      expect(share(level, 'fast')).toBeGreaterThan(0.05);
      expect(share(level, 'slow')).toBeGreaterThan(0.01);
    }
  });

  test('a good player can beat even a Genius, and a weaker player can lose to a Rookie', () => {
    // A simple player: knows a share of questions by difficulty, answers known ones in ~4 s.
    const rng = createRng('a-person');
    const personGame = (know) => qs.reduce((sum, q) => {
      const knows = rng.next() < know[q.difficulty];
      const right = knows || rng.next() < 0.25;
      const seconds = knows ? 3 + rng.next() * 3 : 5 + rng.next() * 4;
      return sum + (right ? points(q.difficulty, seconds) : 0);
    }, 0);
    const winRate = (persona, know, games = 4000) => {
      let wins = 0;
      for (let g = 0; g < games; g++) {
        const bot = botScore(buildPlan({ persona, categoryName: 'General Knowledge', questions: qs, seed: `vs-${persona.key}-${g}` }), qs);
        if (personGame(know) > bot) wins++;
      }
      return wins / games;
    };
    const goodPlayer = { easy: 0.9, medium: 0.75, hard: 0.55 };
    const casualPlayer = { easy: 0.5, medium: 0.3, hard: 0.15 };

    const goodVsGenius = winRate(byKey('chidi'), goodPlayer);
    const casualVsRookie = winRate(byKey('kemi'), casualPlayer);
    expect(goodVsGenius).toBeGreaterThan(0.2); // beatable
    expect(goodVsGenius).toBeLessThan(0.8); // but a real challenge
    expect(casualVsRookie).toBeGreaterThan(0.2);
    expect(casualVsRookie).toBeLessThan(0.8); // rookies can still win
  });
});
