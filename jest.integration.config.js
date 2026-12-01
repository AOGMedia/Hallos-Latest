/**
 * Integration tests: the real server against a throwaway test database.
 * Run with `npm run test:integration` (see tests/integration/README.md).
 * The normal `npm test` leaves these out.
 */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/integration/**/*.test.js'],
  testTimeout: 120000,
  globalSetup: '<rootDir>/tests/integration/globalSetup.js',
  globalTeardown: '<rootDir>/tests/integration/globalTeardown.js',
  // fetch keeps idle connections to the test server open; don't wait on them.
  forceExit: true,
};
