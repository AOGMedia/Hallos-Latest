module.exports = async () => {
  if (globalThis.__hallosStopServer) await globalThis.__hallosStopServer();
};
