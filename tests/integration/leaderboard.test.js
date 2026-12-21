/**
 * The global leaderboard: everyone gets the same list, but "your rank" and
 * the players around you are worked out for whoever asks. They used to be
 * cached along with the list, so the first player's rank was shown to everyone.
 */
const { RUN, api, query, makeUser, closeDb } = require('./helpers/client');

jest.setTimeout(60000);

const players = [];

beforeAll(async () => {
  // Far above anything else in the test database, so these five are ranks 1 to 5.
  const winnings = [9000500, 9000400, 9000300, 9000200, 9000100];
  for (const [i, mp] of winnings.entries()) {
    const u = await makeUser({ firstname: `Board${i}` });
    const reg = await api('POST', '/api/quiz/user/register', {
      token: u.token, body: { nickname: `Board${i}${RUN.slice(-5)}`, avatarUrl: `https://api.dicebear.com/9.x/micah/svg?seed=b${i}` },
    });
    expect(reg.status).toBeLessThan(300);
    await query(
      `UPDATE user_quiz_stats SET lobby_stats = jsonb_set(lobby_stats, '{totalWinnings}', to_jsonb($2::numeric)) WHERE user_id = $1`,
      [u.id, mp]
    );
    players.push(u);
  }
});

afterAll(async () => {
  await query('DELETE FROM user_quiz_stats WHERE user_id = ANY($1)', [players.map((p) => p.id)]);
  await closeDb();
});

const board = (who) => api('GET', '/api/quiz/leaderboard/global?page=1&limit=50', { token: who.token });

test('each player gets their own rank and the players around them', async () => {
  const third = await board(players[2]);
  expect(third.status).toBe(200);
  expect(third.body.userRank).toBe(3);
  expect(third.body.around.map((r) => r.userId)).toEqual(players.map((p) => p.id)); // ranks 1 to 5
  expect(third.body.around[2]).toMatchObject({ rank: 3, userId: players[2].id, totalWinnings: 9000300 });

  // Asked straight after, by someone else: the list may be the cached one, the rank is theirs.
  const first = await board(players[0]);
  expect(first.body.userRank).toBe(1);
  expect(first.body.rankings.slice(0, 5).map((r) => r.userId)).toEqual(players.map((p) => p.id));
  // First place: nobody above, so the next players below fill the list.
  expect(first.body.around.map((r) => r.userId)).toEqual(players.map((p) => p.id));
});

test('players with the same points each get one exact place, the same in every list', async () => {
  // Two players level on points, just below the five above: they are 6th and 7th, earlier joiner first.
  const tied = [];
  for (const i of [0, 1]) {
    const u = await makeUser({ firstname: `Level${i}` });
    await api('POST', '/api/quiz/user/register', {
      token: u.token, body: { nickname: `Level${i}${RUN.slice(-5)}`, avatarUrl: `https://api.dicebear.com/9.x/micah/svg?seed=l${i}` },
    });
    await query(
      `UPDATE user_quiz_stats SET lobby_stats = jsonb_set(lobby_stats, '{totalWinnings}', to_jsonb(9000050::numeric)) WHERE user_id = $1`,
      [u.id]
    );
    tied.push(u);
    players.push(u); // cleaned up in afterAll
  }
  tied.sort((a, b) => a.id - b.id);

  for (const [i, who] of tied.entries()) {
    // A page size no earlier test used, so the list is fresh, not from the cache.
    const res = await api('GET', '/api/quiz/leaderboard/global?page=1&limit=49', { token: who.token });
    expect(res.body.userRank).toBe(6 + i);
    expect(res.body.rankings[5 + i]).toMatchObject({ rank: 6 + i, userId: who.id });
    expect(res.body.around.find((r) => r.userId === who.id)).toMatchObject({ rank: 6 + i });
  }
});

test('a player with no quiz stats gets no rank and nobody around them, and the list still loads', async () => {
  const stranger = await makeUser();
  const res = await board(stranger);
  expect(res.status).toBe(200);
  expect(res.body.userRank).toBeNull();
  expect(res.body.around).toEqual([]);
  expect(res.body.rankings.length).toBeGreaterThan(0);
});
