import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import pino from 'pino';
import QRCode from 'qrcode';
import mime from 'mime-types';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidStatusBroadcast,
  Browsers,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';
import WhatsappSession from '../models/WhatsappSession.js';
import WhatsappLog from '../models/WhatsappLog.js';
import WhatsappAuthKey from '../models/WhatsappAuthKey.js';

const SESSION_ID = process.env.OPENWA_SESSION_ID || 'studio-main';
const AUTH_DIR = path.resolve(process.cwd(), '.baileys_auth');
const logger = pino({ level: 'silent' });

let sock = null;
let isInitializing = false;
let isSocketConnecting = false;
let conflictCount = 0;
let backupAuthTimer = null;
let reconnectTimer = null;
let sendQueue = Promise.resolve();
let lastExternalStatusFetch = 0;
const BACKUP_DEBOUNCE_MS = 10 * 1000; // Batch rapid creds.update bursts into 1 Atlas write per 10s
const EXTERNAL_STATUS_CACHE_MS = 3 * 1000;

// Persist only minimal core identity & app-state keys to prevent Bad MAC storms
// from stale lid-mapping/sender-key/session files after Render restarts (and save bandwidth)
const isCoreAuthFile = (fileName) =>
  typeof fileName === 'string' &&
  fileName.endsWith('.json') &&
  (fileName === 'creds.json' || fileName.startsWith('app-state-sync-key-'));

const isSocketReady = (s = sock) => {
  if (!s || !s.user) return false;
  if (memorySessionState.status !== 'connected') return false;
  const ws = s.ws;
  if (ws) {
    if (typeof ws.isOpen === 'boolean' && !ws.isOpen) return false;
    if (typeof ws.readyState === 'number' && ws.readyState !== 1) return false;
  }
  return true;
};

const isTransientSocketError = (err) => {
  if (!err) return false;
  const code = err?.output?.statusCode;
  if ([408, 428, 500, 503, 515].includes(code)) return true;
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('connection closed') ||
    msg.includes('stream errored') ||
    msg.includes('socket') ||
    msg.includes('not open') ||
    msg.includes('timed out') ||
    msg.includes('connection lost')
  );
};

const scheduleReconnect = (delayMs) => {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    initWhatsapp();
  }, delayMs);
};

const waitForSocketReady = async (timeoutMs = 15000) => {
  if (isSocketReady(sock)) return true;

  // Fail fast if session explicitly needs QR scan (no point hanging for 15s)
  if (memorySessionState.status === 'authenticating' && memorySessionState.qrCode) {
    throw new Error('WhatsApp is logged out. Please scan the QR code in Settings.');
  }

  // Trigger a single reconnect only if nothing is currently connecting or scheduled
  if (!isInitializing && !isSocketConnecting && !reconnectTimer) {
    initWhatsapp();
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isSocketReady(sock)) return true;
    if (memorySessionState.status === 'authenticating' && memorySessionState.qrCode) {
      throw new Error('WhatsApp is logged out. Please scan the QR code in Settings.');
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return isSocketReady(sock);
};

export const isExternalWorkerMode = () => process.env.WHATSAPP_MODE === 'external';

async function callWhatsappWorker(pathSuffix, options = {}) {
  const baseUrl = (process.env.WHATSAPP_WORKER_URL || '').replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('WHATSAPP_MODE=external requires WHATSAPP_WORKER_URL to be configured.');
  }

  const headers = {
    'Content-Type': 'application/json',
    ...(process.env.WHATSAPP_WORKER_SECRET ? { 'x-worker-secret': process.env.WHATSAPP_WORKER_SECRET } : {}),
    ...options.headers,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 20000);
  try {
    const res = await fetch(`${baseUrl}${pathSuffix}`, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `Worker request failed (HTTP ${res.status})`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export const reconnectWhatsapp = async () => {
  if (isExternalWorkerMode()) {
    return callWhatsappWorker('/reconnect', { method: 'POST' });
  }
  process.env.ENABLE_WHATSAPP = 'true';
  conflictCount = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch {}
    sock = null;
  }
  isSocketConnecting = false;
  isInitializing = false;
  initWhatsapp();
  return { success: true, message: 'Reinitialization triggered.' };
};

// In-Memory Session State (Guarantees zero-crash operation even if MongoDB drops)
let memorySessionState = {
  sessionId: SESSION_ID,
  status: 'disconnected',
  qrCode: null,
  connectedAt: null,
  lastPing: new Date(),
  phone: '',
};

/**
 * Safely syncs session state to MongoDB with in-memory fallback
 */
const syncSessionState = async (updates) => {
  Object.assign(memorySessionState, updates, { lastPing: new Date() });
  try {
    await WhatsappSession.findOneAndUpdate(
      { sessionId: SESSION_ID },
      { ...updates, lastPing: new Date() },
      { upsert: true }
    );
  } catch (err) {
    console.warn('[WhatsApp DB Sync] Operating on in-memory state fallback:', err.message);
  }
};

/**
 * Prunes outdated pre-key and broken whisper session files from AUTH_DIR and MongoDB
 */
const pruneStaleWhisperKeys = async () => {
  try {
    if (!fs.existsSync(AUTH_DIR)) return;
    const files = fs.readdirSync(AUTH_DIR);
    let deletedCount = 0;
    for (const fileName of files) {
      // Keep creds.json, app-state-sync-key, and delete transient pre-keys/broken session whisper keys
      if (fileName.startsWith('session-') || fileName.startsWith('pre-key-')) {
        const filePath = path.join(AUTH_DIR, fileName);
        try {
          fs.unlinkSync(filePath);
          deletedCount++;
        } catch (e) {}
      }
    }
    if (deletedCount > 0) {
      console.log(`[WhatsApp Engine] Pruned ${deletedCount} stale whisper session keys to resolve Bad MAC conflicts.`);
      await WhatsappAuthKey.deleteMany({
        sessionId: SESSION_ID,
        keyId: { $regex: '^(session-|pre-key-)' },
      });
    }
  } catch (err) {
    console.warn('[WhatsApp Engine] Prune warning:', err.message);
  }
};

/**
 * Restores core session credentials from MongoDB Atlas into local AUTH_DIR before Baileys boots
 */
const restoreAuthFromMongo = async () => {
  try {
    const keys = await WhatsappAuthKey.find({
      sessionId: SESSION_ID,
      $or: [
        { keyId: 'creds.json' },
        { keyId: { $regex: '^app-state-sync-key-' } },
      ],
    });
    if (keys && keys.length > 0) {
      if (!fs.existsSync(AUTH_DIR)) {
        fs.mkdirSync(AUTH_DIR, { recursive: true });
      }
      let restoredCount = 0;
      for (const keyObj of keys) {
        if (!isCoreAuthFile(keyObj.keyId)) continue;
        const filePath = path.join(AUTH_DIR, keyObj.keyId);
        fs.writeFileSync(filePath, keyObj.data, 'utf-8');
        restoredCount++;
      }
      console.log(`✅ [WhatsApp Auth Persistence] Restored ${restoredCount} core auth key files from MongoDB Atlas.`);
      return restoredCount > 0;
    }
  } catch (err) {
    console.warn('[WhatsApp Auth Persistence] Failed restoring auth keys from Mongo:', err.message);
  }
  return false;
};

/**
 * Backs up core session credential files from local AUTH_DIR into MongoDB Atlas
 */
const backupAuthToMongo = async () => {
  try {
    if (!fs.existsSync(AUTH_DIR)) return;
    const files = fs.readdirSync(AUTH_DIR);
    for (const fileName of files) {
      if (isCoreAuthFile(fileName)) {
        const filePath = path.join(AUTH_DIR, fileName);
        if (fs.existsSync(filePath)) {
          try {
            const data = fs.readFileSync(filePath, 'utf-8');
            await WhatsappAuthKey.findOneAndUpdate(
              { sessionId: SESSION_ID, keyId: fileName },
              { data },
              { upsert: true }
            );
          } catch (fileErr) {
            // Ignore transient file lock / deletion error
          }
        }
      }
    }
  } catch (err) {
    console.warn('[WhatsApp Auth Persistence] Backup keys to Mongo warning:', err.message);
  }
};

/**
 * Wipes auth keys from MongoDB Atlas when manually disconnecting
 */
const wipeMongoAuthKeys = async () => {
  try {
    await WhatsappAuthKey.deleteMany({ sessionId: SESSION_ID });
    console.log('[WhatsApp Auth Persistence] Purged all session keys from MongoDB Atlas.');
  } catch (err) {
    console.warn('[WhatsApp Auth Persistence] Failed wiping keys from Mongo:', err.message);
  }
};

/**
 * Wipes authentication credentials folder safely
 */
const wipeAuthDirectory = () => {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      console.log('[WhatsApp Engine] Cleaned .baileys_auth session folder.');
    }
  } catch (err) {
    console.warn('[WhatsApp Engine] Failed to wipe auth folder:', err.message);
  }
};

const scheduleBackupAuthToMongo = () => {
  if (backupAuthTimer) return;
  backupAuthTimer = setTimeout(async () => {
    backupAuthTimer = null;
    await backupAuthToMongo();
  }, BACKUP_DEBOUNCE_MS);
};

/**
 * Core Socket Initialization & Event Handlers
 */
export const initWhatsapp = async () => {
  if (process.env.ENABLE_WHATSAPP === 'false' || process.env.WHATSAPP_MODE === 'external') {
    console.log('[WhatsApp Engine] Skipped in API process (ENABLE_WHATSAPP=false or WHATSAPP_MODE=external).');
    return;
  }

  if (isInitializing || isSocketConnecting) {
    console.log('[WhatsApp Engine] Initialization or connection already in progress, skipping duplicate call.');
    return;
  }

  if (isSocketReady(sock)) {
    console.log('[WhatsApp Engine] Active WebSocket already running and connected.');
    return;
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  isInitializing = true;

  // 1. Restore auth keys from MongoDB Atlas before checking disk
  await restoreAuthFromMongo();
  await syncSessionState({ status: 'connecting', qrCode: null });

  try {
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    console.log(`[WhatsApp Engine] Initializing Baileys v${version.join('.')} (Pure WebSocket, ~35MB RAM)`);

    // Close any lingering previous socket before creating a new one
    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end(undefined);
      } catch {}
      sock = null;
    }

    // Use makeCacheableSignalKeyStore to prevent Signal in-memory state desync and Bad MAC errors
    const currentSock = makeWASocket({
      version,
      logger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      printQRInTerminal: false,
      browser: Browsers.windows('Desktop'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 20000,
      defaultQueryTimeoutMs: 60000,
      retryRequestDelayMs: 1000,
      maxMsgRetryCount: 2,
      maxRetries: 3,
      shouldIgnoreJid: (jid) => isJidStatusBroadcast(jid),
      getMessage: async () => undefined,
    });
    sock = currentSock;
    isSocketConnecting = true;

    // Safety guard so isSocketConnecting cannot get stuck if neither open nor close fires
    const connectGuardTimer = setTimeout(() => {
      if (currentSock === sock && isSocketConnecting) {
        isSocketConnecting = false;
      }
    }, 30000);

    // 1. Credentials Sync (Local Disk immediately + Debounced MongoDB Atlas Backup)
    currentSock.ev.on('creds.update', async () => {
      if (currentSock !== sock) return;
      await saveCreds();
      scheduleBackupAuthToMongo();
    });

    // 2. Connection State Updates
    currentSock.ev.on('connection.update', async (update) => {
      // Ignore events from stale sockets that have already been replaced
      if (currentSock !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      // Handle QR Event
      if (qr) {
        clearTimeout(connectGuardTimer);
        isSocketConnecting = false;
        try {
          const terminalQr = await QRCode.toString(qr, { type: 'terminal', small: true });
          console.log('\n================ WhatsApp Pairing QR (Scan with Phone) ================');
          console.log(terminalQr);
          console.log('========================================================================\n');

          const base64Qr = await QRCode.toDataURL(qr);

          await syncSessionState({
            status: 'authenticating',
            qrCode: base64Qr,
          });
        } catch (qrErr) {
          console.error('[WhatsApp Engine] Error processing QR code:', qrErr.message);
        }
      }

      // Handle Connection Open
      if (connection === 'open') {
        clearTimeout(connectGuardTimer);
        isSocketConnecting = false;
        conflictCount = 0;
        const userJid = currentSock?.user?.id || '';
        const userPhone = userJid ? '+' + userJid.split(':')[0] : '+91 9479487828';
        console.log(`✅ [WhatsApp Engine] Connected & Authenticated successfully for ${userPhone}!`);

        await backupAuthToMongo();

        await syncSessionState({
          status: 'connected',
          qrCode: null,
          connectedAt: new Date(),
          phone: userPhone,
        });
      }

      // Handle Connection Close
      if (connection === 'close') {
        clearTimeout(connectGuardTimer);
        isSocketConnecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMsg = lastDisconnect?.error?.message || '';
        const isDefinitiveLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isConflict = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;

        console.log(`[WhatsApp Engine] Connection closed. StatusCode: ${statusCode}, Reason: ${errorMsg || 'stream close'}`);

        await syncSessionState({
          status: 'disconnected',
        });

        try {
          currentSock?.ev?.removeAllListeners();
        } catch {}
        if (sock === currentSock) sock = null;

        if (isDefinitiveLoggedOut) {
          console.log(`[WhatsApp Engine] Device unlinked / logged out from phone (Code ${statusCode}). Resetting session keys...`);
          await wipeMongoAuthKeys();
          wipeAuthDirectory();
          scheduleReconnect(1500);
        } else if (isConflict) {
          conflictCount++;
          console.log(`[WhatsApp Engine] Stream conflict / connection replaced (Code 440, count: ${conflictCount}).`);
          
          if (conflictCount <= 2) {
            // Prune broken whisper pre-keys and retry with backoff
            await pruneStaleWhisperKeys();
            scheduleReconnect(6000);
          } else {
            console.log('[WhatsApp Engine] Repeated conflict detected. Pausing automatic retry loop. Ensure no second instance (e.g., local server) is using the same WhatsApp session, then reconnect in Settings.');
          }
        } else {
          conflictCount = 0;
          console.log(`[WhatsApp Engine] Connection interrupted (Code ${statusCode}). Retaining auth credentials and reconnecting in 3s...`);
          scheduleReconnect(3000);
        }
      }
    });

  } catch (err) {
    console.error('[WhatsApp Engine] Fatal init error:', err.message);
    isSocketConnecting = false;
    await syncSessionState({ status: 'disconnected' });
  } finally {
    isInitializing = false;
  }
};

/**
 * Phone Number Normalization with Full International Prefix Flexibility
 */
export const normalizeJid = (mobile) => {
  if (!mobile) return null;
  let str = String(mobile).trim();
  let clean = str.replace(/\D/g, '');
  if (!clean || clean.length < 7) return null;

  // If 10 digits without country code, default to 91 (India)
  if (clean.length === 10) {
    clean = '91' + clean;
  } else if (clean.length === 11 && clean.startsWith('0')) {
    clean = '91' + clean.slice(1);
  }
  // If already contains country code (11-15 digits), keep as-is
  return clean + '@s.whatsapp.net';
};

/**
 * Message Sending Function
 */
export const sendWhatsappMessage = async (mobile, text, mediaPath = null, userId = null, customFileName = null) => {
  if (isExternalWorkerMode()) {
    const payload = {
      mobile,
      text,
      userId,
      customFileName,
      ...(Buffer.isBuffer(mediaPath)
        ? { mediaBase64: mediaPath.toString('base64') }
        : { mediaPath: typeof mediaPath === 'string' ? mediaPath : null }),
    };
    return callWhatsappWorker('/send', { method: 'POST', body: payload, timeoutMs: 30000 });
  }

  const jid = normalizeJid(mobile);
  if (!jid) {
    throw new Error(`Invalid customer phone number (${mobile}). Must be a valid 10-digit number.`);
  }

  const runSendTask = async () => {
    // 1. Wait for actual open WebSocket (not just sock.user) before sending
    const ready = await waitForSocketReady(15000);
    if (!ready) {
      throw new Error('WhatsApp is disconnected or reconnecting. Please check connection in Settings.');
    }

    // Build payload once so transient socket drops can retry cleanly
    let mediaPayload = null;
    if (mediaPath) {
      if (Buffer.isBuffer(mediaPath)) {
        mediaPayload = {
          document: mediaPath,
          mimetype: 'application/pdf',
          fileName: customFileName || 'Invoice.pdf',
          caption: text,
        };
      } else if (typeof mediaPath === 'string' && (mediaPath.startsWith('http://') || mediaPath.startsWith('https://'))) {
        mediaPayload = { image: { url: mediaPath }, caption: text };
      } else if (typeof mediaPath === 'string' && fs.existsSync(mediaPath)) {
        const mimeType = mime.lookup(mediaPath) || 'application/pdf';
        const buffer = fs.readFileSync(mediaPath);
        if (mimeType.startsWith('image/')) {
          mediaPayload = { image: buffer, caption: text };
        } else if (mimeType.startsWith('video/')) {
          mediaPayload = { video: buffer, caption: text };
        } else {
          mediaPayload = { document: buffer, mimetype: mimeType, fileName: customFileName || path.basename(mediaPath), caption: text };
        }
      }
    }

    const sendWithRetry = async (payload, label) => {
      try {
        return await sock.sendMessage(jid, payload);
      } catch (sendErr) {
        if (!isTransientSocketError(sendErr)) throw sendErr;

        console.warn(`[WhatsApp Engine] Transient ${label} error (${sendErr.message}). Waiting for reconnect and retrying once...`);
        memorySessionState.status = 'disconnected';
        if (!isSocketReady(sock) && !isInitializing && !isSocketConnecting && !reconnectTimer) {
          initWhatsapp();
        }
        const reconnected = await waitForSocketReady(15000);
        if (!reconnected) {
          throw new Error('WhatsApp connection closed. Please verify WhatsApp is connected in Settings and try again.');
        }
        return await sock.sendMessage(jid, payload);
      }
    };

    try {
      let sentMsg = null;

      if (mediaPayload) {
        try {
          sentMsg = await sendWithRetry(mediaPayload, 'media');
        } catch (mediaErr) {
          console.error('[WhatsApp Engine] Media attachment failed:', mediaErr);
          throw new Error(`Media attachment delivery failed: ${mediaErr.message}`);
        }
      }

      if (!sentMsg) {
        sentMsg = await sendWithRetry({ text }, 'text');
      }

      // Gentle pacing gap between queued sends so Baileys socket doesn't choke on bursts
      await new Promise((r) => setTimeout(r, 300));

      // Log to Database (non-blocking)
      try {
        await WhatsappLog.create({
          userId,
          recipientMobile: mobile,
          messageType: mediaPath ? 'media' : 'text',
          content: text,
          mediaUrl: typeof mediaPath === 'string' ? mediaPath : null,
          status: 'sent',
          sentAt: new Date(),
        });
      } catch (logErr) {
        console.warn('[WhatsApp DB Log Warning]:', logErr.message);
      }

      return {
        success: true,
        messageId: sentMsg?.key?.id || 'WA_' + Date.now(),
        status: 'sent',
      };
    } catch (err) {
      console.error(`[WhatsApp Engine] Failed to send message to ${mobile}:`, err.message);

      try {
        await WhatsappLog.create({
          userId,
          recipientMobile: mobile,
          messageType: mediaPath ? 'media' : 'text',
          content: text,
          mediaUrl: typeof mediaPath === 'string' ? mediaPath : null,
          status: 'failed',
          errorMessage: err.message,
        });
      } catch (logErr) {
        // Ignore DB log write error
      }

      throw err;
    }
  };

  // Serialize outbound sends so concurrent PDF + Paid/Reminder clicks don't collide on the socket
  const queuedPromise = sendQueue.then(runSendTask, runSendTask);
  sendQueue = queuedPromise.catch(() => {});
  return queuedPromise;
};

/**
 * Session Disconnect & Reset
 */
export const disconnectWhatsapp = async () => {
  if (isExternalWorkerMode()) {
    return callWhatsappWorker('/disconnect', { method: 'POST' });
  }

  try {
    // Cancel pending timers FIRST so a queued backup cannot re-write old keys after wipe
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (backupAuthTimer) {
      clearTimeout(backupAuthTimer);
      backupAuthTimer = null;
    }

    const oldSock = sock;
    sock = null;
    if (oldSock) {
      try {
        oldSock.ev.removeAllListeners();
      } catch {}
      // Bound logout wait so a stuck/dead socket never blocks the Disconnect button
      try {
        await Promise.race([
          oldSock.logout(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Logout timed out')), 3000)),
        ]);
      } catch (logoutErr) {
        console.warn('[WhatsApp Engine] Logout call warning:', logoutErr.message);
      }
      try {
        oldSock.end(undefined);
      } catch {}
    }

    conflictCount = 0;
    await syncSessionState({ status: 'disconnected', qrCode: null, phone: '' });
    await wipeMongoAuthKeys();
    wipeAuthDirectory();

    // Auto-schedule fresh restart for new QR code
    isSocketConnecting = false;
    isInitializing = false;
    scheduleReconnect(1500);

    return {
      success: true,
      message: 'WhatsApp session disconnected and reset. Fresh QR requested.',
    };
  } catch (err) {
    console.error('[WhatsApp Engine] Disconnect error:', err.message);
    throw err;
  }
};

/**
 * Fetch Current Session Status
 */
export const getWhatsappStatus = async (knownQrHash = null) => {
  if (isExternalWorkerMode()) {
    if (process.env.WHATSAPP_WORKER_URL) {
      const suffix = knownQrHash ? `/status?qrHash=${encodeURIComponent(knownQrHash)}` : '/status';
      return callWhatsappWorker(suffix, { timeoutMs: 8000 });
    }
    // Without worker HTTP URL, always refresh from MongoDB with a short 3s cache (never freeze on 'connected')
    if (Date.now() - lastExternalStatusFetch >= EXTERNAL_STATUS_CACHE_MS) {
      try {
        const session = await WhatsappSession.findOne({ sessionId: SESSION_ID }).lean();
        lastExternalStatusFetch = Date.now();
        if (session && session.status) {
          memorySessionState.status = session.status;
          memorySessionState.qrCode = session.qrCode || null;
          memorySessionState.connectedAt = session.connectedAt || null;
          if (session.phone) memorySessionState.phone = session.phone;
        }
      } catch {
        // Keep last known snapshot on transient MongoDB error
      }
    }
  } else if (isSocketReady(sock)) {
    memorySessionState.status = 'connected';
    memorySessionState.qrCode = null;
    memorySessionState.phone = memorySessionState.phone || ('+' + sock.user.id.split(':')[0]);
  } else if (memorySessionState.status === 'connected' && !isSocketReady(sock)) {
    // Never falsely report 'connected' if the underlying WebSocket is closed
    memorySessionState.status = isSocketConnecting || isInitializing ? 'connecting' : 'disconnected';
  } else if (memorySessionState.status !== 'authenticating') {
    try {
      const session = await WhatsappSession.findOne({ sessionId: SESSION_ID });
      if (session && session.status) {
        memorySessionState.status = session.status;
        memorySessionState.qrCode = session.qrCode;
        memorySessionState.connectedAt = session.connectedAt;
        if (session.phone) memorySessionState.phone = session.phone;
      }
    } catch (err) {
      // Rely on memorySessionState if DB query fails
    }
  }

  const qrCode = memorySessionState.qrCode || null;
  const qrHash = qrCode ? crypto.createHash('sha1').update(qrCode).digest('hex').slice(0, 12) : null;
  const qrUnchanged = Boolean(qrHash && knownQrHash && qrHash === knownQrHash);

  return {
    success: true,
    data: {
      sessionId: memorySessionState.sessionId,
      status: memorySessionState.status,
      ...(qrUnchanged ? { qrUnchanged: true } : { qrCode }),
      qrHash,
      connectedAt: memorySessionState.connectedAt,
      lastPing: memorySessionState.lastPing,
      phone: memorySessionState.phone || '+91 9479487828',
      engine: 'Baileys Pure WebSocket Engine (~35MB RAM)',
    },
  };
};
