/**
 * A person can have the quiz open in several tabs or devices. Closing one used to
 * erase them from the server's memory even with another still open, so challenges
 * sent to them went nowhere while they still showed online.
 */
jest.mock('../services/lobbyService', () => ({ markChallengeSeen: jest.fn() }));
jest.mock('../services/activeUserTracker', () => ({
  markUserActive: jest.fn(() => Promise.resolve()),
  markUserInactive: jest.fn(() => Promise.resolve()),
  getActiveUserCount: jest.fn(() => Promise.resolve(0)),
}));
jest.mock('../middleware/quizRateLimiter', () => ({}));

const activeUserTracker = require('../services/activeUserTracker');
const manager = require('../services/websocketManager');

/** A stand-in for Socket.IO: sockets, rooms, and what each socket was sent. */
function fakeIo() {
  const sockets = new Map();
  const rooms = new Map();
  const io = {
    sockets: { sockets, adapter: { rooms } },
    to: (room) => ({ emit: (event, payload) => [...(rooms.get(room) || [])].forEach((id) => sockets.get(id).sent.push([event, payload])) }),
    emit: jest.fn(),
  };
  const connect = (id, userId) => {
    const s = { id, userId, connected: true, sent: [], emit(event, payload) { this.sent.push([event, payload]); } };
    sockets.set(id, s);
    const room = `user:${userId}`;
    if (!rooms.has(room)) rooms.set(room, new Set());
    rooms.get(room).add(id);
    manager.connectedUsers.set(userId, { socketId: id, lastHeartbeat: Date.now() });
    manager.userSockets.set(id, userId);
    return s;
  };
  // Socket.IO takes a socket out of its rooms before 'disconnect' runs.
  const drop = (s) => { s.connected = false; sockets.delete(s.id); rooms.get(`user:${s.userId}`)?.delete(s.id); manager.handleDisconnection(s); };
  return { io, connect, drop };
}

beforeEach(() => {
  jest.useFakeTimers();
  manager.connectedUsers.clear();
  manager.userSockets.clear();
  manager.pendingEvents.clear();
  manager.matchRooms.clear();
  manager.tournamentRooms.clear();
  activeUserTracker.markUserInactive.mockClear();
});
afterEach(() => jest.useRealTimers());

test('closing an older tab keeps the person reachable and online', () => {
  const { io, connect, drop } = fakeIo();
  manager.io = io;
  const oldTab = connect('old', 7);
  const newTab = connect('new', 7);

  drop(oldTab);

  expect(manager.connectedUsers.get(7)?.socketId).toBe('new');
  expect(activeUserTracker.markUserInactive).not.toHaveBeenCalled();
  manager.sendOrQueue(7, 'challenge_received', { challengeId: 'c1' });
  expect(newTab.sent).toContainEqual(['challenge_received', { challengeId: 'c1' }]);
  expect(manager.pendingEvents.has(7)).toBe(false);
});

test('closing the newest tab hands over to the one still open', () => {
  const { io, connect, drop } = fakeIo();
  manager.io = io;
  const oldTab = connect('old', 7);
  const newTab = connect('new', 7);

  drop(newTab);

  expect(manager.connectedUsers.get(7)?.socketId).toBe('old');
  manager.sendOrQueue(7, 'challenge_accepted', { matchId: 'm1' });
  expect(oldTab.sent).toContainEqual(['challenge_accepted', { matchId: 'm1' }]);
});

test('a challenge reaches every open tab; game messages go to one', () => {
  const { io, connect } = fakeIo();
  manager.io = io;
  const a = connect('a', 7);
  const b = connect('b', 7);

  manager.sendOrQueue(7, 'challenge_received', { challengeId: 'c1' });
  manager.sendOrQueue(7, 'opponent_progress', { n: 1 });

  expect(a.sent.filter(([e]) => e === 'challenge_received')).toHaveLength(1);
  expect(b.sent.filter(([e]) => e === 'challenge_received')).toHaveLength(1);
  expect([...a.sent, ...b.sent].filter(([e]) => e === 'opponent_progress')).toHaveLength(1);
});

test('the last tab closing still marks them offline and holds messages', () => {
  const { io, connect, drop } = fakeIo();
  manager.io = io;
  drop(connect('only', 7));

  expect(manager.connectedUsers.has(7)).toBe(false);
  expect(activeUserTracker.markUserInactive).toHaveBeenCalledWith(7);
  manager.sendOrQueue(7, 'challenge_received', { challengeId: 'c1', expiresAt: new Date(Date.now() + 60000) });
  expect(manager.pendingEvents.get(7)).toHaveLength(1);
});

test('a held challenge that has run out is not delivered later', () => {
  const { io, connect } = fakeIo();
  manager.io = io;
  manager.pendingEvents.set(7, [
    { event: 'challenge_received', payload: { challengeId: 'old', expiresAt: new Date(Date.now() - 1000) }, queuedAt: Date.now() - 61000 },
    { event: 'challenge_received', payload: { challengeId: 'fresh', expiresAt: new Date(Date.now() + 30000) }, queuedAt: Date.now() - 30000 },
  ]);
  const s = connect('s', 7);

  manager.flushPendingEvents(7, s);

  expect(s.sent.map(([, p]) => p.challengeId)).toEqual(['fresh']);
});

test('a heartbeat from a live tab repairs a lost record', () => {
  const { io, connect } = fakeIo();
  manager.io = io;
  const s = connect('s', 7);
  manager.connectedUsers.delete(7);
  const handlers = {};
  s.on = (event, fn) => { handlers[event] = fn; };
  manager.registerHeartbeatEvents(s);

  handlers.heartbeat({ timestamp: Date.now() });

  expect(manager.connectedUsers.get(7)?.socketId).toBe('s');
});
