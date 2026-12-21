/**
 * Accepting a quiz invite: a game (and both players' points) only starts when
 * the inviter is free to play it, the email button leads to a page that exists,
 * and people read "Morgan Points".
 */
jest.mock('../models/QuizInvite', () => ({ findOne: jest.fn() }));
jest.mock('../models/QuizInviteClaim', () => ({ findOne: jest.fn(), create: jest.fn() }));
jest.mock('../models/QuizCategory', () => ({}));
jest.mock('../models/QuizMatch', () => ({ findOne: jest.fn() }));
jest.mock('../models/UserQuizStats', () => ({ findOne: jest.fn() }));
jest.mock('../models/User', () => ({ findByPk: jest.fn() }));
jest.mock('../services/activeUserTracker', () => ({ isUserActive: jest.fn(), markUserActive: jest.fn() }));
jest.mock('../services/quizWalletService', () => ({ verifyBalance: jest.fn() }));
jest.mock('../services/suspiciousActivityService', () => ({ flagSuspiciousPattern: jest.fn() }));
jest.mock('../services/lobbyService', () => ({ createChallenge: jest.fn(), acceptChallenge: jest.fn(), cancelChallenge: jest.fn() }));
jest.mock('../services/websocketManager', () => ({ getUserSocket: jest.fn(() => null) }));
jest.mock('../utils/email', () => ({ sendQuizInviteEmail: jest.fn(), sendQuizFriendJoinedEmail: jest.fn() }));

const QuizMatch = require('../models/QuizMatch');
const UserQuizStats = require('../models/UserQuizStats');
const User = require('../models/User');
const activeUserTracker = require('../services/activeUserTracker');
const lobbyService = require('../services/lobbyService');
const email = require('../utils/email');
const service = require('../services/quizInviteService');

const invite = { id: 'i1', token: 'abc', inviterUserId: 1, categoryId: 'c1', wagerAmount: '50.00' };

beforeEach(() => {
  jest.clearAllMocks();
  activeUserTracker.isUserActive.mockResolvedValue(true);
  UserQuizStats.findOne.mockResolvedValue({ userId: 2, nickname: 'Bola' });
  User.findByPk.mockResolvedValue({ email: 'x@example.test', firstname: 'Ada' });
  QuizMatch.findOne.mockResolvedValue(null);
  lobbyService.createChallenge.mockResolvedValue({ challengeId: 'm1' });
  lobbyService.acceptChallenge.mockResolvedValue({ matchId: 'm1' });
});

it('starts the game when the inviter is online and free', async () => {
  await expect(service._attemptAutoMatch(invite, 2)).resolves.toMatchObject({ matched: true, matchId: 'm1' });
  expect(lobbyService.createChallenge).toHaveBeenCalledWith(1, 50, 'c1', 2);
});

it('starts nothing, and takes no points, while the inviter is in another game', async () => {
  QuizMatch.findOne.mockResolvedValue({ id: 'other' });
  await expect(service._attemptAutoMatch(invite, 2)).resolves.toEqual({ matched: false, reason: 'inviter_busy' });
  expect(lobbyService.createChallenge).not.toHaveBeenCalled();
});

it('emails a link to the invite when the game started, and to the lobby otherwise', async () => {
  const claim = { update: jest.fn() };
  await service._notifyInviter(invite, claim, 2, { matched: true, matchId: 'm1' });
  expect(email.sendQuizFriendJoinedEmail.mock.calls[0][3]).toMatch(/\/dashboard\/games\/invite\/abc$/);
  await service._notifyInviter(invite, claim, 2, { matched: false });
  expect(email.sendQuizFriendJoinedEmail.mock.calls[1][3]).toMatch(/\/dashboard\/games$/);
});

it('invites people to win Morgan Points', () => {
  const whatsapp = decodeURIComponent(service.buildWhatsAppShareUrl('Ada', 'https://x'));
  const { smsBody } = service.buildSmsContent('Ada', 'https://x');
  for (const text of [whatsapp, smsBody]) {
    expect(text).toContain('Morgan Points');
    expect(text).not.toMatch(/chuta/i);
  }
});
