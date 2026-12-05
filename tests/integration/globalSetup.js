const { startServer, stopServer, serverLog } = require('./helpers/server');

module.exports = async () => {
  try {
    await startServer();
  } catch (error) {
    // Show why it didn't start, then make sure no server is left running.
    console.error(serverLog().split('\n').slice(-60).join('\n'));
    await stopServer();
    throw error;
  }
  // globalTeardown runs in this same process and stops it.
  globalThis.__hallosStopServer = stopServer;
};
