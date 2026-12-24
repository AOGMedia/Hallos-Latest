/**
 * Closing one of two tabs must never forfeit a game the person is still in.
 * Leaving for real (every tab gone, or the game tab closed and not reopened)
 * still forfeits after the grace period, as before.
 */
jest.mock('../services/lobbyService', () => ({
  markChallengeSeen: jest.fn(),
  forfeitMatch: jest.fn(() => Promise.resolve()),
  getMatch: jest.fn(),
}));
jest.mock('../services/tournamentService', () => ({ forfeitTournament: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/activeUserTracker', () => ({
  markUserActive: jest.fn(() => Promise.resolve()),
  markUserInactive: jest.fn(() => Promise.resolve()),
  getActiveUserCount: jest.fn(() => Promise.resolve(0)),
}));
jest.mock('../middleware/quizRateLimiter', () => ({ checkLimit: jest.fn(() => Promise.resolve({ allowed: true })) }));

const lobbyService = require('../services/lobbyService');
const tournamentService = require('../services/tournamentService');
const manager = require('../services/websocketManager');

const GRACE = manager.RECONNECTION_GRACE_PERIOD;
const T_GRACE = manager.TOURNAMENT_RECONNECTION_GRACE_PERIOD;

function fakeIo() {
  const sockets = new Map();
  const io = { sockets: { sockets, adapter: { rooms: new Map() } }, to: () => ({ emit: jest.fn() }), emit: jest.fn() };
  const connect = (id, userId) => {
    const handlers = {};
    const s = { id, userId, connected: true, sent: [], handlers, join: jest.fn(), on: (e, h) => { handlers[e] = h; }, emit(event, payload) { this.sent.push([event, payload]); } };
    sockets.set(id, s);
    manager.connectedUsers.set(userId, { socketId: id, lastHeartbeat: Date.now() });
    manager.userSockets.set(id, userId);
    return s;
  };
  const inRoom = (rooms, key, s) => { if (!rooms.has(key)) rooms.set(key, new Set()); rooms.get(key).add(s.id); };
  const drop = (s) => { s.connected = false; sockets.delete(s.id); manager.handleDisconnection(s); };
  return { io, connect, inRoom, drop };
}

beforeEach(() => {
  jest.useFakeTimers();
  [manager.connectedUsers, manager.userSockets, manager.pendingEvents, manager.matchRooms, manager.tournamentRooms, manager.disconnectedUsers].forEach((m) => m.clear());
  manager.reconnectionTimers.forEach(clearTimeout);
  manager.reconnectionTimers.clear();
  jest.clearAllMocks();
});
afterEach(() => jest.useRealTimers());

const settle = async (ms) => { jest.advanceTimersByTime(ms); await Promise.resolve(); await Promise.resolve(); };

test('two tabs in the same game: closing one is not leaving', async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const a = connect('a', 7); const b = connect('b', 7);
  inRoom(manager.matchRooms, 'm1', a); inRoom(manager.matchRooms, 'm1', b);

  drop(a);
  await settle(GRACE + 1000);
  expect(lobbyService.forfeitMatch).not.toHaveBeenCalled();
  expect(manager.disconnectedUsers.has(7)).toBe(false);
});

test("the other player's tab in the same game doesn't count as yours", async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const mine = connect('mine', 7); const theirs = connect('theirs', 8);
  inRoom(manager.matchRooms, 'm1', mine); inRoom(manager.matchRooms, 'm1', theirs);

  drop(mine);
  await settle(GRACE + 1000);
  expect(lobbyService.forfeitMatch).toHaveBeenCalledWith('m1', 7);
});

test('closing the only game tab still forfeits after the grace period, as before', async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const game = connect('game', 7); connect('lobby', 7); // a lobby tab is not in the game
  inRoom(manager.matchRooms, 'm1', game);

  drop(game);
  await settle(GRACE - 1000);
  expect(lobbyService.forfeitMatch).not.toHaveBeenCalled();
  await settle(2000);
  expect(lobbyService.forfeitMatch).toHaveBeenCalledWith('m1', 7);
});

test('going back to the game from a tab that stayed open stops the countdown', async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const game = connect('game', 7); const other = connect('other', 7);
  inRoom(manager.matchRooms, 'm1', game);
  manager.registerMatchEvents(other);
  lobbyService.getMatch.mockResolvedValue({ participants: [{ userId: 7 }, { userId: 8 }] });

  drop(game);
  expect(manager.disconnectedUsers.has(7)).toBe(true);
  await other.handlers.join_match({ matchId: 'm1' });
  await settle(GRACE + 1000);
  expect(lobbyService.forfeitMatch).not.toHaveBeenCalled();
});

test('joining a different game does not cancel the countdown for this one', async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const game = connect('game', 7); const other = connect('other', 7);
  inRoom(manager.matchRooms, 'm1', game);
  manager.registerMatchEvents(other);
  lobbyService.getMatch.mockResolvedValue({ participants: [{ userId: 7 }] });

  drop(game);
  await other.handlers.join_match({ matchId: 'm2' });
  await settle(GRACE + 1000);
  expect(lobbyService.forfeitMatch).toHaveBeenCalledWith('m1', 7);
});

test('a knockout match still open in another tab keeps the tournament too', async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const standings = connect('standings', 7); const match = connect('match', 7);
  inRoom(manager.matchRooms, 'm1', standings); inRoom(manager.tournamentRooms, 't1', standings);
  inRoom(manager.matchRooms, 'm1', match); // the game tab never joined the tournament room

  drop(standings);
  await settle(T_GRACE + 1000);
  expect(lobbyService.forfeitMatch).not.toHaveBeenCalled();
  expect(tournamentService.forfeitTournament).not.toHaveBeenCalled();
});

test('two tournament tabs: closing one keeps you in', async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const a = connect('a', 7); const b = connect('b', 7);
  inRoom(manager.tournamentRooms, 't1', a); inRoom(manager.tournamentRooms, 't1', b);

  drop(a);
  await settle(T_GRACE + 1000);
  expect(tournamentService.forfeitTournament).not.toHaveBeenCalled();
});

test('every tab closed: the tournament forfeit still happens, as before', async () => {
  const { io, connect, inRoom, drop } = fakeIo();
  manager.io = io;
  const a = connect('a', 7);
  inRoom(manager.tournamentRooms, 't1', a);

  drop(a);
  await settle(T_GRACE + 1000);
  expect(tournamentService.forfeitTournament).toHaveBeenCalledWith('t1', 7);
});
