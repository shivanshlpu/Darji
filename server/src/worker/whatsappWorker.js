/**
 * Dedicated Standalone WhatsApp Baileys Worker (Phase 2 Horizontal Scaling).
 * Run with: npm run start:whatsapp
 * Exposes a fail-closed, authenticated internal HTTP bridge for the REST API (WHATSAPP_MODE=external).
 */
import http from 'http';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { connectDB } from '../config/db.js';
import {
  initWhatsapp,
  getWhatsappStatus,
  disconnectWhatsapp,
  sendWhatsappMessage,
} from '../services/whatsapp.service.js';

dotenv.config();

// Force embedded mode inside the dedicated worker process
process.env.WHATSAPP_MODE = 'embedded';
process.env.ENABLE_WHATSAPP = 'true';

const WORKER_PORT = Number(process.env.WHATSAPP_WORKER_PORT || 5051);
const WORKER_HOST = process.env.WHATSAPP_WORKER_HOST || '127.0.0.1';
const WORKER_SECRET = process.env.WHATSAPP_WORKER_SECRET || '';
const MAX_BODY_BYTES = 25 * 1024 * 1024; // 25MB max PDF payload

function isAuthorized(req) {
  if (!WORKER_SECRET) return false;
  const provided = String(req.headers['x-worker-secret'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(WORKER_SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        const err = new Error('Payload too large');
        err.statusCode = 413;
        return reject(err);
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function createWorkerServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${WORKER_PORT}`);

    // Unauthenticated liveness probe only
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { status: 'healthy', service: 'DARJI WhatsApp Worker' });
    }

    // Fail closed: require non-empty WHATSAPP_WORKER_SECRET for every command route
    if (!WORKER_SECRET) {
      return sendJson(res, 503, { success: false, error: 'WHATSAPP_WORKER_SECRET is not configured.' });
    }
    if (!isAuthorized(req)) {
      return sendJson(res, 401, { success: false, error: 'Unauthorized worker call' });
    }

    try {
      if (req.method === 'GET' && url.pathname === '/status') {
        const result = await getWhatsappStatus(url.searchParams.get('qrHash') || null);
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/reconnect') {
        initWhatsapp();
        return sendJson(res, 200, { success: true, message: 'Reinitialization triggered.' });
      }
      if (req.method === 'POST' && url.pathname === '/disconnect') {
        const result = await disconnectWhatsapp();
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/send') {
        const body = await readJsonBody(req);
        // Only allow base64 PDF buffer or https:// media URL — never arbitrary local filesystem paths
        let media = null;
        if (body.mediaBase64 && typeof body.mediaBase64 === 'string') {
          media = Buffer.from(body.mediaBase64, 'base64');
        } else if (typeof body.mediaPath === 'string' && /^https?:\/\//i.test(body.mediaPath)) {
          media = body.mediaPath;
        }
        const result = await sendWhatsappMessage(body.mobile, body.text, media, body.userId || null, body.customFileName || null);
        return sendJson(res, 200, result);
      }
      return sendJson(res, 404, { success: false, error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { success: false, error: err.message });
    }
  });
}

async function startWorker() {
  console.log('🔌 Starting dedicated DARJI WhatsApp Worker...');
  if (!WORKER_SECRET) {
    console.warn('⚠️ WHATSAPP_WORKER_SECRET is unset; bridge endpoints will fail closed until configured.');
  }

  // Listen immediately so /health and /status respond while MongoDB/Baileys initialize
  const server = createWorkerServer();
  server.listen(WORKER_PORT, WORKER_HOST, () => {
    console.log(`✅ DARJI WhatsApp Worker bridge listening on http://${WORKER_HOST}:${WORKER_PORT}.`);
  });

  await connectDB();
  await initWhatsapp();
  console.log('✅ DARJI WhatsApp Worker active (standalone mode).');
}

startWorker().catch((err) => {
  console.error('❌ WhatsApp Worker startup error:', err.message);
  process.exit(1);
});
