'use strict';

/**
 * Add this to your Baileys bot (e.g. lib/functions.js) and call it BEFORE useMultiFileAuthState().
 *
 *   const { loadSessionFromBase64 } = require('./lib/loadSession');
 *   loadSessionFromBase64(process.env.SESSION_ID, config.sessionDir);
 *   const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
 *
 * Behaviour:
 *   - Accepts "SESSION~<base64>" (the prefix is optional).
 *   - Validates the payload, then writes <sessionDir>/creds.json (mode 0600).
 *   - By default it will NOT overwrite an existing creds.json. Baileys keeps rotating the
 *     credentials while the bot runs, so re-applying the original SESSION_ID on every boot would
 *     roll them back to a stale copy and can get the device logged out. Pass { overwrite: true }
 *     (or delete the session folder) only when you intentionally switch to a new Session ID.
 *
 * Returns: 'written' | 'existing' | 'skipped' (no SESSION_ID provided). Throws on a malformed ID.
 */

const fs = require('fs');
const path = require('path');

const SESSION_PREFIX = 'SESSION~';

function loadSessionFromBase64(sessionId, sessionDir = path.join(process.cwd(), 'session'), options = {}) {
  const { overwrite = false } = options;

  if (!sessionId || !String(sessionId).trim()) return 'skipped';

  const credsPath = path.join(sessionDir, 'creds.json');
  if (fs.existsSync(credsPath) && !overwrite) return 'existing';

  let payload = String(sessionId).trim();
  if (payload.startsWith(SESSION_PREFIX)) payload = payload.slice(SESSION_PREFIX.length);

  let creds;
  try {
    creds = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    throw new Error('SESSION_ID is not valid (could not decode it). Copy the whole SESSION~... string.');
  }
  if (!creds || !creds.noiseKey || !creds.signedIdentityKey || !creds.me || !creds.me.id) {
    throw new Error('SESSION_ID is incomplete: it does not contain a linked WhatsApp account.');
  }

  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(credsPath, JSON.stringify(creds), { mode: 0o600 });
  return 'written';
}

module.exports = { loadSessionFromBase64, SESSION_PREFIX };
