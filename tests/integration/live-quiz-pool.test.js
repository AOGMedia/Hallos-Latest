/**
 * Quiz classes: the admin question pool and its taxonomy, end to end against
 * the real server and database. Also checks that the Settings page an older
 * admin app sees is unchanged by the new quiz class settings.
 *
 * Names and question texts carry this run's id, so runs never collide.
 */
const { RUN, api, makeStaff, getSuperAdmin, closeDb } = require('./helpers/client');

const BASE = '/api/live-quiz/admin';
let editor; // livequiz.view + livequiz.pool
let reader; // livequiz.view only

beforeAll(async () => {
  editor = await makeStaff(['livequiz.view', 'livequiz.pool']);
  reader = await makeStaff(['livequiz.view']);
});

afterAll(closeDb);

const as = (person) => ({
  get: (path) => api('GET', BASE + path, { token: person.token }),
  post: (path, body) => api('POST', BASE + path, { token: person.token, body }),
  put: (path, body) => api('PUT', BASE + path, { token: person.token, body }),
  patch: (path, body) => api('PATCH', BASE + path, { token: person.token, body }),
  del: (path) => api('DELETE', BASE + path, { token: person.token }),
});

const question = (categoryId, extra = {}) => ({
  text: `Which gas do plants take in? ${RUN} ${Math.random().toString(36).slice(2, 7)}`,
  options: ['Oxygen', 'Carbon dioxide', 'Nitrogen'],
  correctIndex: 1,
  difficulty: 'easy',
  categoryId,
  ...extra,
});

describe('taxonomy', () => {
  let category;
  let subject;
  let topic;

  test('categories, subjects and topics are created as a tree', async () => {
    const e = as(editor);
    const c = await e.post('/taxonomy/categories', { name: `  Science   ${RUN} ` });
    expect(c.status).toBe(201);
    expect(c.body.data.name).toBe(`Science ${RUN}`);
    category = c.body.data;

    const s = await e.post('/taxonomy/subjects', { parentId: category.id, name: 'Biology' });
    expect(s.status).toBe(201);
    subject = s.body.data;
    const t = await e.post('/taxonomy/topics', { parentId: subject.id, name: 'Plants' });
    expect(t.status).toBe(201);
    topic = t.body.data;

    const tree = await as(reader).get('/taxonomy');
    expect(tree.status).toBe(200);
    const node = tree.body.data.find((n) => n.id === category.id);
    expect(node).toMatchObject({ name: `Science ${RUN}`, questionCount: 0, subjects: [{ name: 'Biology', topics: [{ name: 'Plants' }] }] });
  });

  test('names are unique ignoring case, per parent', async () => {
    const dup = await as(editor).post('/taxonomy/categories', { name: `SCIENCE ${RUN}` });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ success: false, field: 'name' });
    const missingParent = await as(editor).post('/taxonomy/subjects', { parentId: '00000000-0000-4000-8000-000000000000', name: 'X' });
    expect(missingParent.status).toBe(404);
    const unknownLevel = await as(editor).post('/taxonomy/planets', { name: 'X' });
    expect(unknownLevel.status).toBe(404);
  });

  test('a level in use cannot be deleted; an empty one can', async () => {
    const e = as(editor);
    const q = await e.post('/questions', question(category.id, { subjectId: subject.id, topicId: topic.id }));
    expect(q.status).toBe(201);
    const blocked = await e.del(`/taxonomy/topics/${topic.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toMatch(/has 1 question/);

    const spare = await e.post('/taxonomy/topics', { parentId: subject.id, name: 'Spare' });
    expect((await e.del(`/taxonomy/topics/${spare.body.data.id}`)).status).toBe(200);
    expect((await e.del(`/taxonomy/topics/${spare.body.data.id}`)).status).toBe(404);
  });

  test('rename', async () => {
    const r = await as(editor).put(`/taxonomy/subjects/${subject.id}`, { name: 'Life science' });
    expect(r.status).toBe(200);
    expect(r.body.data.name).toBe('Life science');
  });

  test('a view-only staff member cannot change anything', async () => {
    expect((await as(reader).post('/taxonomy/categories', { name: `Nope ${RUN}` })).status).toBe(403);
    expect((await as(reader).del(`/taxonomy/categories/${category.id}`)).status).toBe(403);
  });
});

describe('questions', () => {
  let category;
  let otherCategory;

  beforeAll(async () => {
    category = (await as(editor).post('/taxonomy/categories', { name: `Questions ${RUN}` })).body.data;
    otherCategory = (await as(editor).post('/taxonomy/categories', { name: `Other ${RUN}` })).body.data;
  });

  test('create, read, edit', async () => {
    const e = as(editor);
    const created = await e.post('/questions', question(category.id, { difficulty: 'hard' }));
    expect(created.status).toBe(201);
    const item = created.body.data;
    expect(item).toMatchObject({ options: ['Oxygen', 'Carbon dioxide', 'Nitrogen'], correctIndex: 1, difficulty: 'hard', active: true, usageCount: 0 });
    expect(item.category).toEqual({ id: category.id, name: `Questions ${RUN}` });

    expect((await as(reader).get(`/questions/${item.id}`)).body.data.id).toBe(item.id);

    const edited = await e.put(`/questions/${item.id}`, { ...question(category.id), text: item.text, options: ['A', 'B'], correctIndex: 0 });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({ options: ['A', 'B'], correctIndex: 0 });
  });

  test('bad input names the field', async () => {
    const res = await as(editor).post('/questions', question(category.id, { options: ['Same', 'same'] }));
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('options.1');
    const noCategory = await as(editor).post('/questions', question(undefined));
    expect(noCategory.status).toBe(400);
    expect(noCategory.body.field).toBe('categoryId');
    const wrongSubject = await as(editor).post('/questions', question(category.id, { subjectId: '00000000-0000-4000-8000-000000000000' }));
    expect(wrongSubject.body.field).toBe('subjectId');
  });

  test('the same question twice is refused, ignoring case and spacing', async () => {
    const body = question(category.id);
    expect((await as(editor).post('/questions', body)).status).toBe(201);
    const again = await as(editor).post('/questions', { ...body, text: `  ${body.text.toUpperCase()} ` });
    expect(again.status).toBe(409);
  });

  test('filters, search and paging', async () => {
    const e = as(editor);
    await e.post('/questions', question(otherCategory.id, { text: `Is 100% of water wet? ${RUN}`, difficulty: 'medium' }));
    await e.post('/questions', question(otherCategory.id, { text: `Is 1000 a big number? ${RUN}`, difficulty: 'easy' }));

    const byCategory = await as(reader).get(`/questions?categoryId=${otherCategory.id}`);
    expect(byCategory.body.data.pagination.total).toBe(2);

    const search = await as(reader).get(`/questions?categoryId=${otherCategory.id}&q=${encodeURIComponent('100%')}`);
    expect(search.body.data.items.map((i) => i.text)).toEqual([`Is 100% of water wet? ${RUN}`]);

    const medium = await as(reader).get(`/questions?categoryId=${otherCategory.id}&difficulty=medium`);
    expect(medium.body.data.items).toHaveLength(1);

    const page = await as(reader).get(`/questions?categoryId=${otherCategory.id}&limit=1&page=2`);
    expect(page.body.data.pagination).toMatchObject({ page: 2, limit: 1, total: 2, totalPages: 2 });
    expect(page.body.data.items).toHaveLength(1);

    const junk = await as(reader).get('/questions?categoryId=not-an-id');
    expect(junk.status).toBe(200);
    expect(junk.body.data.items).toEqual([]);
  });

  test('switching a question off hides it from the default list', async () => {
    const e = as(editor);
    const item = (await e.post('/questions', question(otherCategory.id))).body.data;
    const off = await e.patch(`/questions/${item.id}`, { active: false });
    expect(off.body.data.active).toBe(false);
    const active = await as(reader).get(`/questions?categoryId=${otherCategory.id}`);
    expect(active.body.data.items.map((i) => i.id)).not.toContain(item.id);
    const inactive = await as(reader).get(`/questions?categoryId=${otherCategory.id}&status=inactive`);
    expect(inactive.body.data.items.map((i) => i.id)).toEqual([item.id]);
    expect((await e.patch(`/questions/${item.id}`, { active: 'yes' })).status).toBe(400);
  });

  test('a view-only staff member cannot add or edit', async () => {
    expect((await as(reader).post('/questions', question(category.id))).status).toBe(403);
  });
});

describe('import', () => {
  const row = (text, extra = {}) => ({
    question: `${text} ${RUN}`,
    options: ['Red', 'Blue', '', '', ''],
    correct: 'B',
    difficulty: 'easy',
    category: `Imported ${RUN}`,
    subject: 'Colours',
    topic: '',
    ...extra,
  });

  test('preview says what would happen and changes nothing', async () => {
    const rows = [row('What colour is the sky?'), row('What colour is the sky?'), row('What colour is a tomato?', { correct: 'A' })];
    const res = await as(editor).post('/questions/import/preview', { rows });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      rows: 3,
      toAdd: 2,
      errors: [],
      duplicates: [{ line: 3, reason: 'Repeated in this file' }],
      creates: [`category: Imported ${RUN}`, 'subject: Colours'],
    });
    const tree = await as(reader).get('/taxonomy');
    expect(tree.body.data.find((c) => c.name === `Imported ${RUN}`)).toBeUndefined();
  });

  test('one bad row means nothing is imported', async () => {
    const rows = [row('Is grass green?'), row('Broken row?', { correct: 'D' })];
    const res = await as(editor).post('/questions/import', { rows });
    expect(res.status).toBe(400);
    expect(res.body.details.errors).toEqual([{ line: 3, field: 'correct', message: 'The correct answer is D, but option D is empty.' }]);
    const tree = await as(reader).get('/taxonomy');
    expect(tree.body.data.find((c) => c.name === `Imported ${RUN}`)).toBeUndefined();
  });

  test('commit adds everything, creates the taxonomy, and skips what is already there', async () => {
    const rows = [row('What colour is the sky?'), row('What colour is a tomato?', { correct: 'A' })];
    const first = await as(editor).post('/questions/import', { rows });
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ added: 2, skipped: 0, created: [`category: Imported ${RUN}`, 'subject: Colours'] });

    const again = await as(editor).post('/questions/import', { rows: [...rows, row('Is snow white?')] });
    expect(again.body.data).toEqual({ added: 1, skipped: 2, created: [] });

    const tree = await as(reader).get('/taxonomy');
    const imported = tree.body.data.find((c) => c.name === `Imported ${RUN}`);
    expect(imported).toMatchObject({ questionCount: 3, subjects: [{ name: 'Colours', questionCount: 3 }] });
  });

  test('empty and oversized files are refused', async () => {
    expect((await as(editor).post('/questions/import/preview', { rows: [] })).status).toBe(400);
    const many = Array.from({ length: 1001 }, (_, i) => row(`Q${i}?`));
    expect((await as(editor).post('/questions/import/preview', { rows: many })).status).toBe(400);
  });

  test('a view-only staff member cannot import, even a preview', async () => {
    expect((await as(reader).post('/questions/import/preview', { rows: [row('Hello there?')] })).status).toBe(403);
  });
});

describe('settings page', () => {
  test('an admin app that does not ask for new types sees no quiz class settings', async () => {
    const root = await getSuperAdmin();
    const old = await api('GET', '/api/admin/settings', { token: root.token });
    expect(old.status).toBe(200);
    expect(old.body.data.groups.map((g) => g.key)).not.toContain('live_quiz');
    for (const group of old.body.data.groups) {
      for (const s of group.settings) expect(['money', 'percent']).toContain(s.type);
    }
  });

  test('a new admin app sees them, and text settings save and reset', async () => {
    const root = await getSuperAdmin();
    const all = await api('GET', '/api/admin/settings?types=all', { token: root.token });
    const group = all.body.data.groups.find((g) => g.key === 'live_quiz');
    expect(group.settings.find((s) => s.key === 'live_quiz_enabled')).toMatchObject({ type: 'switch', value: false });
    expect(group.settings.find((s) => s.key === 'live_quiz_currency_name')).toMatchObject({ type: 'text', value: 'Morgan Points' });

    const saved = await api('PUT', '/api/admin/settings/live_quiz_currency_short?types=all', { token: root.token, body: { value: 'PTS' } });
    expect(saved.status).toBe(200);
    const after = saved.body.data.groups.find((g) => g.key === 'live_quiz').settings.find((s) => s.key === 'live_quiz_currency_short');
    expect(after).toMatchObject({ value: 'PTS', isCustom: true });
    expect(saved.body.data.changes[0]).toMatchObject({ key: 'live_quiz_currency_short', type: 'text', from: 'MP', to: 'PTS' });

    const reset = await api('DELETE', '/api/admin/settings/live_quiz_currency_short?types=all', { token: root.token });
    expect(reset.body.data.groups.find((g) => g.key === 'live_quiz').settings.find((s) => s.key === 'live_quiz_currency_short').value).toBe('MP');
  });
});
