/**
 * optimus-pair - WhatsApp pairing page for Optimus Bot.
 *
 * Flow, same as knight-bot-paircode.onrender.com:
 *   1. User enters a WhatsApp number (with country code) and picks Pair Code or QR.
 *   2. This server opens a Baileys socket with a throwaway session dir,
 *      requests a pairing code (or shows the QR), and waits for the link.
 *   3. On link, it reads session/creds.json and sends it as a document to
 *      the linked number itself (your own DM), and also offers it as a
 *      download on the page for 10 minutes.
 *   4. You upload that creds.json into the bot's session/ folder and start
 *      the bot. The bot then connects with no phone number needed.
 *   5. The throwaway session dir is deleted from this server after 10 min.
 *
 * SECURITY - read before you host this for anyone else:
 *   creds.json IS the account login. Whoever runs this server holds the
 *   private keys of every session it mints until the dir is deleted.
 *   Host it on YOUR OWN Render account, for YOUR OWN number only, and
 *   never log or keep creds. This code never logs creds, never writes
 *   them anywhere except the throwaway dir, and deletes that dir.
 *
 * Two details that matter for Optimus Bot specifically:
 *   - Browser is ['Chrome', 'Android', '15'], matching index.js after the
 *     2026-12-08 view-once fix. A desktop identity would link fine but
 *     WhatsApp would only send view-once stubs to it, so .vv would fail.
 *   - Numbers are NOT rejected by libphonenumber. +923701609799 is a real
 *     Pakistani number whose 370 prefix validators do not recognise, and
 *     the bot already rejected it once on that basis. WhatsApp decides.
 * v1.0.1: trust proxy is on (Render's router was everyone’s IP, so all
 *   visitors shared one rate-limit bucket), repeat clicks for the same
 *   number reuse the waiting session, and failed sessions free their slot
 *   after 60 seconds instead of sitting in the limit for 15 minutes.
 */
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 3000;
const SESSIONS_ROOT = path.join(__dirname, 'sessions');
const LINKED_KEEP_MS = 10 * 60 * 1000;
const WAITING_KEEP_MS = 15 * 60 * 1000;
const FAILED_KEEP_MS = 60 * 1000;
const PAIR_TIMEOUT_MS = 120 * 1000;
const MAX_ACTIVE_PER_IP = 5;

fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

const app = express();
// Render terminates TLS at its router, so without this every visitor looks
// like the same IP (the router's) and they all share one rate-limit bucket.
// That was the "Too many active pairings" error: a few clicks, from anyone,
// filled the bucket for everybody. Trust the router's X-Forwarded-For.
app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// sessionId -> { id, phone, method, status, code, qr, error, sock, dir, createdAt, linkedAt }
const sessions = new Map();
const activeByIp = new Map();

function digitsOnly(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

function deleteSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  try { s.sock?.end?.(); } catch { /* already closed */ }
  try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch { /* gone */ }
  sessions.delete(id);
  const list = activeByIp.get(s.ip) || [];
  activeByIp.set(s.ip, list.filter((x) => x !== id));
}

function publicState(s) {
  return {
    status: s.status,
    code: s.code || null,
    qr: s.qr || null,
    error: s.error || null,
    phone: s.phone,
  };
}

async function sendCredsToSelf(s) {
  const credsPath = path.join(s.dir, 'creds.json');
  const selfJid = `${s.phone}@s.whatsapp.net`;
  const buf = fs.readFileSync(credsPath);
  await s.sock.sendMessage(selfJid, {
    document: buf,
    fileName: 'creds.json',
    mimetype: 'application/json',
    caption: 'Optimus Bot session. Upload this file into the bot session folder, then start the bot.',
  });
}

function failSession(s, message) {
  if (!s || s.status !== 'waiting') return;
  s.status = 'failed';
  s.error = message;
  s.failedAt = Date.now();
  setTimeout(() => deleteSession(s.id), FAILED_KEEP_MS);
}

async function startPairing({ id, phone, method, ip }) {
  const dir = path.join(SESSIONS_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);

  if (state.creds?.registered) {
    throw new Error('This session is already linked.');
  }

  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Chrome', 'Android', '15'],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }).child({ level: 'fatal' })),
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    defaultQueryTimeoutMs: 60000,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 10000,
  });

  const s = sessions.get(id);
  s.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  // If WhatsApp never answers with a code or a QR, do not leave the session
  // waiting for 15 minutes blocking the limit. Fail it and free the slot.
  setTimeout(() => {
    const cur = sessions.get(id);
    if (!cur || cur.status !== 'waiting') return;
    if (!cur.code && !cur.qr) {
      failSession(cur, 'WhatsApp did not answer in time. Try again.');
    }
  }, PAIR_TIMEOUT_MS);

  if (method === 'code') {
    setTimeout(async () => {
      const cur = sessions.get(id);
      if (!cur || cur.status !== 'waiting') return;
      try {
        let code = await sock.requestPairingCode(phone);
        code = code?.match(/.{1,4}/g)?.join('-') || code;
        cur.code = code;
      } catch (err) {
        failSession(cur, `Could not request a pairing code: ${err.message}`);
      }
    }, 3000);
  }

  sock.ev.on('connection.update', async (update) => {
    const cur = sessions.get(id);
    if (!cur) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr && method === 'qr' && cur.status === 'waiting') {
      try { cur.qr = await QRCode.toDataURL(qr); } catch { /* retry on next qr */ }
    }

    if (connection === 'open') {
      cur.status = 'linked';
      cur.linkedAt = Date.now();
      try {
        await new Promise((r) => setTimeout(r, 1000));
        await sendCredsToSelf(cur);
        cur.dmSent = true;
      } catch (err) {
        cur.dmSent = false;
        cur.error = `Linked, but the DM send failed: ${err.message}. Use the download button on the page instead.`;
      }
      setTimeout(() => { try { cur.sock?.end?.(); } catch { /* closed */ } }, 2000);
      setTimeout(() => deleteSession(id), LINKED_KEEP_MS);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (cur.status === 'linked') return;
      // A close before linking means this socket is dead, Baileys does not
      // reconnect it on its own, so a QR or code from it would be useless.
      // Fail fast and free the slot instead of waiting out the 15 minutes.
      if (code === DisconnectReason.loggedOut) {
        failSession(cur, 'WhatsApp rejected the link. Check the number and try again.');
      } else {
        failSession(cur, 'Connection to WhatsApp closed before linking. Try again.');
      }
    }
  });
}

app.post('/api/pair', async (req, res) => {
  const phone = digitsOnly(req.body?.number);
  const method = req.body?.method === 'qr' ? 'qr' : 'code';

  if (!phone || phone.length < 10 || phone.length > 15) {
    return res.status(400).json({ error: 'Enter a WhatsApp number with country code, digits only, for example 923701609799.' });
  }

  const ip = req.ip || 'unknown';
  const ids = activeByIp.get(ip) || [];
  const waiting = ids
    .map((id) => sessions.get(id))
    .filter((s) => s && s.status === 'waiting');

  // Clicking again for the same number must reuse the session that is already
  // waiting, not open another one. Every click used to mint a fresh socket
  // and each one sat in the limit for 15 minutes.
  const existing = waiting.find((s) => s.phone === phone && s.method === method);
  if (existing) {
    return res.json({ sessionId: existing.id, reused: true });
  }

  if (waiting.length >= MAX_ACTIVE_PER_IP) {
    return res.status(429).json({ error: 'Too many active pairings from this address. Wait for one to finish or expire.' });
  }

  const id = crypto.randomUUID().slice(0, 8);
  sessions.set(id, {
    id, phone, method, ip, status: 'waiting',
    code: null, qr: null, error: null, sock: null, failedAt: null,
    dir: path.join(SESSIONS_ROOT, id), createdAt: Date.now(), linkedAt: null,
  });
  activeByIp.set(ip, [...ids, id]);

  try {
    await startPairing({ id, phone, method, ip });
  } catch (err) {
    deleteSession(id);
    return res.status(500).json({ error: err.message });
  }
  return res.json({ sessionId: id });
});

app.get('/api/status/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Session not found or expired.' });
  return res.json(publicState(s));
});

app.get('/api/download/:id', (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).send('Session not found or expired.');
  if (s.status !== 'linked') return res.status(409).send('Not linked yet.');
  const credsPath = path.join(s.dir, 'creds.json');
  if (!fs.existsSync(credsPath)) return res.status(404).send('creds.json not found.');
  return res.download(credsPath, 'creds.json');
});

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    const age = now - s.createdAt;
    if (s.status === 'linked' && now - (s.linkedAt || s.createdAt) > LINKED_KEEP_MS) deleteSession(id);
    else if (s.status === 'failed' && s.failedAt && now - s.failedAt > FAILED_KEEP_MS) deleteSession(id);
    else if (s.status !== 'linked' && s.status !== 'failed' && age > WAITING_KEEP_MS) deleteSession(id);
  }
}, 60 * 1000);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`optimus-pair listening on ${PORT}`);
});
