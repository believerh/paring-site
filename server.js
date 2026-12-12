'use strict';

/**
 * WhatsApp Pairing Site
 *
 * Flow per user request:
 *   1. Browser emits  pair:start { phone }
 *   2. Server validates/normalises the number, creates /sessions/<uuid>, boots a temporary
 *      Baileys socket and requests an 8-character pairing code.
 *   3. Server emits   pair:code   { code }          -> user types it into WhatsApp
 *   4. WhatsApp accepts the code, Baileys closes with "restartRequired" (515); we reconnect
 *      with the SAME session folder (this is normal and required for pairing to finish).
 *   5. connection === 'open' -> creds.json is read, encoded as SESSION~<base64>, DM'd to the
 *      user's own WhatsApp chat and emitted to the browser (pair:success).
 *   6. 10 seconds later the socket is closed (NOT logged out) and the session folder deleted.
 *
 * Secrets are never written to logs, and nothing is kept on disk after a session ends.
 */

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const fs = require('fs-extra');
const pino = require('pino');
const baileys = require('@whiskeysockets/baileys');

const makeWASocket = baileys.default || baileys;
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
} = baileys;

/* ------------------------------------------------------------------ */
/* Configuration (environment variables)                               */
/* ------------------------------------------------------------------ */

const PORT = Number(process.env.PORT) || 3000;
const SESSIONS_DIR = path.resolve(process.env.SESSIONS_DIR || path.join(__dirname, 'sessions'));
const BOT_NAME = process.env.BOT_NAME || 'WhatsApp Bot';
const TRUST_PROXY = process.env.TRUST_PROXY === 'true'; // set when behind nginx/Cloudflare/etc.
const DISABLE_CSP = process.env.DISABLE_CSP === 'true';

const PAIR_TIMEOUT_MS = Number(process.env.PAIR_TIMEOUT_MS) || 120_000; // time to type the code
const INIT_TIMEOUT_MS = 45_000; // time allowed to reach WhatsApp and get a code
const FINALIZE_TIMEOUT_MS = 60_000; // time allowed to finish linking after the code is accepted
const CLEANUP_DELAY_MS = 10_000; // socket close + folder delete after success
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 25;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 5; // pairing attempts...
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 10 * 60_000; // ...per window per IP

const SESSION_PREFIX = 'SESSION~';
// Browser identity sent to WhatsApp. Alternative: Browsers.ubuntu('Chrome') from Baileys.
const BROWSER = ['Chrome (Linux)', '', ''];

const log = pino({ level: process.env.LOG_LEVEL || 'info' });

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mask = (phone) => `${phone.slice(0, 3)}***${phone.slice(-2)}`; // never log full numbers

/**
 * Strips spaces, +, -, parentheses and dots, then validates E.164-style digits.
 * Returns { ok: true, phone } or { ok: false, error }.
 */
function normalizePhone(input) {
  if (typeof input !== 'string' || input.length > 40) {
    return { ok: false, error: 'Please enter your phone number.' };
  }
  const phone = input.replace(/[\s+\-().]/g, '');
  if (!phone) return { ok: false, error: 'Please enter your phone number.' };
  if (!/^\d+$/.test(phone)) return { ok: false, error: 'Use digits only, for example 233501234567.' };
  if (phone.startsWith('0')) {
    return { ok: false, error: 'Start with your country code (not 0), for example 233501234567.' };
  }
  if (phone.length < 8) return { ok: false, error: 'That number is too short. Include your country code.' };
  if (phone.length > 15) return { ok: false, error: 'That number is too long (maximum 15 digits).' };
  return { ok: true, phone };
}

let cachedVersion = null;
let cachedVersionAt = 0;
async function getWaVersion() {
  if (cachedVersion && Date.now() - cachedVersionAt < 3_600_000) return cachedVersion;
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedVersion = version;
    cachedVersionAt = Date.now();
  } catch (err) {
    log.warn(`Could not fetch latest WhatsApp Web version (${err.message}); using Baileys default`);
  }
  return cachedVersion;
}

/* Simple in-memory rate limiter (per IP) */
const attempts = new Map(); // ip -> [timestamps]
function allowAttempt(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    attempts.set(ip, recent);
    return false;
  }
  recent.push(now);
  attempts.set(ip, recent);
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of attempts) {
    const recent = list.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (recent.length) attempts.set(ip, recent);
    else attempts.delete(ip);
  }
}, 60_000).unref();

function clientIp(client) {
  if (TRUST_PROXY) {
    const forwarded = client.handshake.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
  }
  return client.handshake.address;
}

/* ------------------------------------------------------------------ */
/* Pairing sessions                                                    */
/* ------------------------------------------------------------------ */

const active = new Map(); // sessionId -> session

function emit(s, event, payload) {
  try {
    s.client.emit(event, payload);
  } catch {
    /* client already gone */
  }
}

function emitStatus(s, step, message) {
  emit(s, 'pair:status', { step, message });
}

function setTimer(s, name, ms, fn) {
  clearTimeout(s.timers[name]);
  s.timers[name] = setTimeout(fn, ms);
}

/** Close the socket (without logging out!), drop listeners and delete the temp folder. */
function cleanup(s) {
  if (s.cleaned) return;
  s.cleaned = true;
  s.finished = true;
  Object.values(s.timers).forEach(clearTimeout);
  s.timers = {};

  try {
    for (const event of ['creds.update', 'connection.update', 'messages.upsert']) {
      s.sock?.ev?.removeAllListeners(event);
    }
    s.sock?.ws?.close();
  } catch {
    /* socket may already be closed */
  }

  active.delete(s.id);
  if (s.client?.data?.sessionId === s.id) s.client.data.sessionId = null;
  fs.remove(s.dir).catch((err) => log.warn(`Could not delete ${s.id}: ${err.message}`));
  log.info(`Session ${s.id.slice(0, 8)} cleaned up`);
}

function fail(s, message) {
  if (s.finished) return;
  log.info(`Session ${s.id.slice(0, 8)} failed: ${message}`);
  emit(s, 'pair:error', { message });
  cleanup(s);
}

async function connect(s) {
  const { state, saveCreds } = await useMultiFileAuthState(s.dir);
  const version = await getWaVersion();
  const silent = pino({ level: 'silent' });

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger: silent,
    printQRInTerminal: false,
    browser: BROWSER, // required so WhatsApp accepts the pairing-code request
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, silent),
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
  });

  s.sock = sock;
  s.saveCreds = saveCreds;

  sock.ev.on('creds.update', () => {
    saveCreds().catch(() => {}); // folder may vanish during cleanup; ignore
  });
  sock.ev.on('connection.update', (update) => {
    onConnectionUpdate(s, sock, update).catch((err) => {
      log.error({ err }, 'connection.update handler error');
      fail(s, 'Something went wrong. Please try again.');
    });
  });

  // First socket of a brand-new session: ask for the pairing code.
  if (s.stage === 'init' && !sock.authState.creds.registered && !sock.authState.creds.me) {
    requestCode(s, sock).catch((err) => {
      log.warn(`Pairing code request failed: ${err.message}`);
      fail(s, 'Could not generate a pairing code. Check the number and try again.');
    });
  }
}

async function requestCode(s, sock) {
  await sleep(2000); // give the socket time to finish its handshake
  if (s.finished || s.sock !== sock) return;

  let raw;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      raw = await sock.requestPairingCode(s.phone);
      break;
    } catch (err) {
      if (attempt === 3 || s.finished) throw err;
      await sleep(1500);
    }
  }
  if (s.finished || s.sock !== sock) return;

  const code = (raw.match(/.{1,4}/g) || [raw]).join('-'); // ABCD-1234
  s.stage = 'code';
  setTimer(s, 'expire', PAIR_TIMEOUT_MS, () =>
    fail(s, 'The pairing code expired (2 minutes). Please start again.')
  );
  emitStatus(s, 2, 'Code generated! Enter it on your phone');
  emit(s, 'pair:code', { code, expiresInMs: PAIR_TIMEOUT_MS });
  log.info(`Session ${s.id.slice(0, 8)}: pairing code issued for ${mask(s.phone)}`);
}

async function onConnectionUpdate(s, sock, update) {
  if (s.finished || s.sock !== sock) return; // stale socket
  const { connection, lastDisconnect, isNewLogin } = update;

  if (isNewLogin && s.stage === 'code') {
    s.stage = 'linking';
    setTimer(s, 'expire', FINALIZE_TIMEOUT_MS, () =>
      fail(s, 'Linking took too long. Please try again.')
    );
    emitStatus(s, 2, 'Code accepted! Finalizing the link...');
  }

  if (connection === 'open') {
    await onOpen(s, sock);
    return;
  }

  if (connection === 'close') {
    if (s.stage === 'connected' || s.stage === 'done') return;

    const statusCode = lastDisconnect?.error?.output?.statusCode;
    const paired = Boolean(sock.authState.creds.me) || s.stage === 'linking';

    if (statusCode === DisconnectReason.loggedOut) {
      return fail(s, 'WhatsApp rejected the link. Please try again.');
    }

    if (paired) {
      // Expected right after pairing (515 restartRequired): reconnect with the same folder.
      if (++s.restarts > 4) return fail(s, 'Could not finish linking. Please try again.');
      log.info(`Session ${s.id.slice(0, 8)}: reconnecting after pairing (code ${statusCode})`);
      await sleep(500);
      if (s.finished) return;
      try {
        await connect(s);
      } catch (err) {
        log.error({ err }, 'Reconnect failed');
        fail(s, 'Could not finish linking. Please try again.');
      }
      return;
    }

    return fail(s, 'Connection to WhatsApp was lost. Please try again.');
  }
}

async function onOpen(s, sock) {
  if (s.stage === 'connected' || s.stage === 'done') return;
  s.stage = 'connected';
  clearTimeout(s.timers.expire);
  setTimer(s, 'safety', 90_000, () => fail(s, 'Something went wrong while finishing. Please try again.'));
  emitStatus(s, 3, 'Connected! Sending session...');

  try {
    await sleep(2500); // let Baileys flush its first creds updates
    await s.saveCreds();

    const raw = await fs.readFile(path.join(s.dir, 'creds.json'), 'utf8');
    const creds = JSON.parse(raw);
    if (!creds?.me?.id) throw new Error('creds.json has no account info yet');

    const sessionId = SESSION_PREFIX + Buffer.from(raw, 'utf8').toString('base64');

    let dmSent = false;
    try {
      await sendSessionToUser(sock, sessionId);
      dmSent = true;
    } catch (err) {
      log.warn(`Could not DM the session to the user: ${err.message}`);
    }

    s.stage = 'done';
    clearTimeout(s.timers.safety);
    emit(s, 'pair:success', { sessionId, dmSent });
    log.info(`Session ${s.id.slice(0, 8)}: linked for ${mask(s.phone)} (dmSent=${dmSent})`);

    // Close the socket and delete the folder after 10 seconds.
    s.timers.cleanup = setTimeout(() => cleanup(s), CLEANUP_DELAY_MS);
  } catch (err) {
    log.error(`Finalize failed: ${err.message}`);
    fail(s, 'Linked, but the session could not be created. Please unlink the device in WhatsApp and try again.');
  }
}

async function sendSessionToUser(sock, sessionId) {
  const userJid = jidNormalizedUser(sock.user.id); // the user's own chat ("Message yourself")
  const instructions =
    `✅ *${BOT_NAME} — session linked!*\n\n` +
    'Your Session ID is in the next message. Copy that whole message and add it to your bot:\n\n' +
    '• *.env* → `SESSION_ID=SESSION~...`\n' +
    "• or *config.js* → `sessionId: 'SESSION~...'`\n\n" +
    '⚠️ This ID gives full access to your WhatsApp account. Never share it, and delete these messages once your bot is running. ' +
    'If it ever leaks, remove the linked device in WhatsApp → Settings → Linked devices.';

  await sock.sendMessage(userJid, { text: instructions });
  await sleep(800);
  await sock.sendMessage(userJid, { text: sessionId });
  await sleep(1500); // let the messages leave before the socket is closed
}

async function startPairing(client, phone) {
  const id = crypto.randomUUID();
  const s = {
    id,
    dir: path.join(SESSIONS_DIR, id),
    phone,
    client,
    sock: null,
    saveCreds: null,
    stage: 'init', // init -> code -> linking -> connected -> done
    finished: false,
    cleaned: false,
    restarts: 0,
    timers: {},
  };

  active.set(id, s);
  client.data.sessionId = id;
  await fs.ensureDir(s.dir);

  emitStatus(s, 1, 'Initializing session...');
  setTimer(s, 'expire', INIT_TIMEOUT_MS, () =>
    fail(s, 'Could not reach WhatsApp in time. Please try again.')
  );

  try {
    await connect(s);
  } catch (err) {
    log.error({ err }, 'Failed to start socket');
    fail(s, 'Could not start the pairing session. Please try again.');
  }
}

/* ------------------------------------------------------------------ */
/* HTTP + Socket.IO                                                    */
/* ------------------------------------------------------------------ */

const app = express();
if (TRUST_PROXY) app.set('trust proxy', true);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  if (!DISABLE_CSP) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://cdn.tailwindcss.com; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'"
    );
  }
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true, activeSessions: active.size }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 10_000 }); // same-origin only (no CORS headers)

io.on('connection', (client) => {
  client.on('pair:start', async (payload) => {
    try {
      if (client.data.sessionId) {
        return client.emit('pair:error', { message: 'A pairing session is already running. Cancel it first.' });
      }

      const parsed = normalizePhone(payload && payload.phone);
      if (!parsed.ok) return client.emit('pair:error', { message: parsed.error, field: 'phone' });

      if (!allowAttempt(clientIp(client))) {
        return client.emit('pair:error', { message: 'Too many attempts. Please wait a few minutes and try again.' });
      }
      if (active.size >= MAX_CONCURRENT) {
        return client.emit('pair:error', { message: 'The server is busy right now. Please try again shortly.' });
      }

      await startPairing(client, parsed.phone);
    } catch (err) {
      log.error({ err }, 'pair:start failed');
      client.emit('pair:error', { message: 'Unexpected server error. Please try again.' });
    }
  });

  client.on('pair:cancel', () => {
    const s = active.get(client.data.sessionId);
    if (s && ['init', 'code', 'linking'].includes(s.stage)) cleanup(s);
  });

  client.on('disconnect', () => {
    const s = active.get(client.data.sessionId);
    // If the browser leaves mid-pairing, abort. After "connected" we let delivery finish.
    if (s && ['init', 'code', 'linking'].includes(s.stage)) cleanup(s);
  });
});

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

fs.emptyDirSync(SESSIONS_DIR); // wipe anything left by a previous crash: never keep stale credentials

function shutdown(signal) {
  log.info(`${signal} received, cleaning up ${active.size} session(s)`);
  for (const s of [...active.values()]) cleanup(s);
  try {
    fs.emptyDirSync(SESSIONS_DIR);
  } catch {
    /* best effort */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log.error({ err }, 'Unhandled rejection'));
process.on('uncaughtException', (err) => log.error({ err }, 'Uncaught exception'));

server.listen(PORT, () => log.info(`Pairing site running on http://localhost:${PORT}`));
