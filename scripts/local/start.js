/**
 * Runs the backend on this computer, so changes can be tried before a push.
 *
 *   npm run local         start everything (Docker database + Redis, then the server)
 *   npm run local:stop    stop the Docker database and Redis (data is kept)
 *   npm run local:reset   delete the local database and start fresh next time
 *
 * It is safe by design, using the same settings as the integration tests:
 *  - its own database in Docker (hallos-local-pg), never the live one,
 *  - email, payments, storage, video and chat services are all switched off,
 *  - the real .env is never loaded: every key in it is blanked.
 *
 * The server restarts by itself when a file is saved (nodemon).
 * Pair it with the quiz app: in hallos-quiz run `npm run dev:local`.
 */
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
// Ports below 49152: Windows reserves blocks of the higher ones (Hyper-V,
// WSL) and the blocks move after a restart, which once took the old 55433.
const PG = { name: 'hallos-local-pg', port: 15433, image: 'postgres:16-alpine', volume: 'hallos-local-pg' };
const REDIS = { name: 'hallos-local-redis', port: 16380, image: 'redis:7-alpine' };
const DB_NAME = 'hallos_local_test'; // must contain "test" for the safety check
const API_PORT = 18100;
const APP_URL = 'http://localhost:8090'; // hallos-quiz `npm run dev:local`
const LOG_FILE = path.join(os.tmpdir(), 'hallos-local-server.log');
const LINKS_FILE = path.join(os.tmpdir(), 'hallos-local-links.txt');

// Read by the integration helpers when they load, so set them first.
Object.assign(process.env, {
  INTEGRATION_DB_HOST: '127.0.0.1',
  INTEGRATION_DB_PORT: String(PG.port),
  INTEGRATION_DB_USER: 'postgres',
  INTEGRATION_DB_PASSWORD: 'postgres',
  INTEGRATION_DB_NAME: DB_NAME,
  INTEGRATION_PORT: String(API_PORT),
});
const { config, assertSafeDatabase } = require('../../tests/integration/helpers/config');
const { serverEnv } = require('../../tests/integration/helpers/server');

const say = (text) => console.log(`[local] ${text}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Docker ----------

const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function containerState(name) {
  try {
    return docker(['inspect', '-f', '{{.State.Running}}', name]) === 'true' ? 'running' : 'stopped';
  } catch {
    return 'missing';
  }
}

/** The host port a container was made with, or null. */
function hostPort(name) {
  try {
    const ports = JSON.parse(docker(['inspect', '-f', '{{json .HostConfig.PortBindings}}', name]));
    const first = Object.values(ports || {})[0];
    return first && first[0] ? Number(first[0].HostPort) : null;
  } catch {
    return null;
  }
}

function ensureContainer(c, runArgs, command = []) {
  let state = containerState(c.name);
  // Made with an older port: make it again. The data is in the volume, so it stays.
  if (state !== 'missing' && hostPort(c.name) !== c.port) {
    docker(['rm', '-f', c.name]);
    state = 'missing';
  }
  if (state === 'running') return;
  if (state === 'stopped') docker(['start', c.name]);
  else docker(['run', '-d', '--name', c.name, ...runArgs, c.image, ...command]);
  say(`${c.name} ${state === 'stopped' ? 'started' : 'created'}`);
}

// The server only connects to its database over SSL, so the local one needs a
// certificate. Made once, kept outside the project, valid for 10 years.
const CERTS = path.join(process.env.LOCALAPPDATA || os.homedir(), 'hallos-local', 'certs');

function makeCertificate() {
  if (fs.existsSync(path.join(CERTS, 'server.crt'))) return;
  fs.mkdirSync(CERTS, { recursive: true });
  // openssl comes with Git for Windows.
  const tools = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'];
  const openssl = tools.find((t) => { try { execFileSync(t, ['version'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!openssl) throw new Error('openssl was not found (it comes with Git for Windows). Install Git, or add openssl to PATH.');
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=localhost',
    '-keyout', path.join(CERTS, 'server.key'), '-out', path.join(CERTS, 'server.crt')], { stdio: 'ignore' });
  say('Made the local database certificate.');
}

async function startDocker() {
  try {
    docker(['version', '--format', '{{.Server.Version}}']);
  } catch {
    throw new Error('Docker is not running. Open Docker Desktop, wait until it says "running", then try again.');
  }
  makeCertificate();
  const withSsl = [
    'sh', '-c',
    'cp /certs/server.* /var/lib/postgresql/ && chown postgres /var/lib/postgresql/server.* && chmod 600 /var/lib/postgresql/server.key'
      + ' && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/var/lib/postgresql/server.crt -c ssl_key_file=/var/lib/postgresql/server.key',
  ];
  ensureContainer(PG, ['-p', `${PG.port}:5432`, '-e', 'POSTGRES_PASSWORD=postgres', '-e', `POSTGRES_DB=${DB_NAME}`,
    '-v', `${PG.volume}:/var/lib/postgresql/data`, '-v', `${CERTS.replace(/\\/g, '/')}:/certs:ro`], withSsl);
  ensureContainer(REDIS, ['-p', `${REDIS.port}:6379`]);
  // Over TCP, so the short first-time setup server doesn't count as ready.
  for (let i = 0; i < 60; i++) {
    try {
      docker(['exec', PG.name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', DB_NAME]);
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error(`The local database didn't start. Check: docker logs ${PG.name}`);
}

// ---------- Server ----------

let server = null;

function stopServer() {
  if (!server) return;
  // nodemon runs the server as its own child: end the whole tree.
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
  } else {
    server.kill();
  }
  server = null;
}

async function portInUse() {
  try {
    await fetch(`${config.baseUrl}/api/courses/departments`);
    return true;
  } catch {
    return false;
  }
}

async function startServer() {
  if (await portInUse()) throw new Error(`Something is already running on port ${API_PORT}. Is "npm run local" already open in another terminal?`);
  const env = {
    ...serverEnv(),
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: String(REDIS.port),
    REDIS_URL: '',
    REDIS_PASSWORD: '',
    REDIS_USERNAME: '',
    REDIS_TLS: 'false',
    ADMIN_APP_URL: APP_URL, // lets the local quiz app through the server's allowed-address list
    CURRENCY_CONVERSION_RATE_NGN_TO_USD: '1400',
  };
  const nodemon = require.resolve('nodemon/bin/nodemon.js', { paths: [ROOT] });
  const log = fs.createWriteStream(LOG_FILE, { flags: 'w' });
  server = spawn(process.execPath, [nodemon, '--ignore', 'tests/', '--ignore', 'scripts/', 'server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tee = (out) => (chunk) => { out.write(chunk); log.write(chunk); };
  server.stdout.on('data', tee(process.stdout));
  server.stderr.on('data', tee(process.stderr));
  server.on('exit', (code) => {
    if (server) { say(`The server stopped (exit ${code}).`); process.exit(code || 1); }
  });

  for (let i = 0; i < 240; i++) {
    if (await portInUse()) return;
    await sleep(1000);
  }
  throw new Error(`The server didn't start within 4 minutes. See ${LOG_FILE}`);
}

// ---------- main ----------

async function main() {
  const command = process.argv[2] || 'start';
  if (command === 'stop' || command === 'reset') {
    for (const c of [PG, REDIS]) {
      if (containerState(c.name) === 'running') docker(['stop', c.name]);
      if (command === 'reset' && containerState(c.name) !== 'missing') docker(['rm', c.name]);
    }
    if (command === 'reset') {
      try { docker(['volume', 'rm', PG.volume]); } catch { /* not there */ }
    }
    say(command === 'stop' ? 'Stopped. Your local data is kept.' : 'Local database deleted. The next "npm run local" starts fresh.');
    return;
  }

  assertSafeDatabase();
  say('Starting the local database and Redis in Docker...');
  await startDocker();
  say('Starting the server (first start takes a minute while it sets up the tables)...');
  await startServer();
  const { seed } = require('./seed');
  const people = await seed();

  const lines = [
    '',
    '========================================================',
    ` Local backend is running: ${config.baseUrl}`,
    '',
    ' 1. Start the quiz app (in another terminal):',
    '      cd hallos-quiz   then   npm run dev:local',
    '',
    ' 2. Open a link to sign in (one tab per player):',
    ...people.map((p) => `      ${p.name.padEnd(6)} ${APP_URL}/?token=${p.token}`),
    '',
    ` Server log:   ${LOG_FILE}`,
    ` These links:  ${LINKS_FILE}  (good for 7 days)`,
    ' Ctrl+C stops the server. "npm run local:stop" stops Docker too.',
    '========================================================',
    '',
  ];
  fs.writeFileSync(LINKS_FILE, lines.join('\n'));
  console.log(lines.join('\n'));
}

process.on('SIGINT', () => { stopServer(); process.exit(0); });
process.on('SIGTERM', () => { stopServer(); process.exit(0); });

main().catch((error) => {
  console.error(`\n[local] ${error.message}\n`);
  stopServer();
  process.exit(1);
});
