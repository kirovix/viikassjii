// Minimal server: serves the conversions page and forwards events to the
// Meta (Facebook) Conversions API. No dependencies beyond Node 18+.
//
//   PIXEL_ID=...  ACCESS_TOKEN=...  node server.js
//
// Optional: TEST_EVENT_CODE (from Events Manager > Test events) to see events in test mode.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PIXEL_ID = process.env.PIXEL_ID || '1506265218310995';
const ACCESS_TOKEN = process.env.ACCESS_TOKEN;
const TEST_EVENT_CODE = process.env.TEST_EVENT_CODE;
const API_VERSION = process.env.GRAPH_API_VERSION || 'v21.0';

const ALLOWED_EVENTS = new Set(['PageView', 'ViewContent', 'Lead', 'AddToCart', 'InitiateCheckout', 'Purchase', 'CompleteRegistration']);

// Meta requires SHA-256 hashing of personal identifiers (lowercased, trimmed).
const sha256 = (value) =>
  crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (fwd ? fwd.split(',')[0] : req.socket.remoteAddress || '').trim();
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function handleConversion(req, res) {
  if (!PIXEL_ID || !ACCESS_TOKEN) {
    return sendJson(res, 500, { error: 'Server missing PIXEL_ID or ACCESS_TOKEN' });
  }

  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }

  const eventName = input.event_name;
  if (!ALLOWED_EVENTS.has(eventName)) {
    return sendJson(res, 400, { error: `Unsupported event_name: ${eventName}` });
  }

  const userData = {
    client_ip_address: clientIp(req),
    client_user_agent: req.headers['user-agent'] || '',
  };
  // Browser cookies set by the Pixel: improve match rate.
  if (input.fbp) userData.fbp = input.fbp;
  if (input.fbc) userData.fbc = input.fbc;
  if (input.email) userData.em = [sha256(input.email)];
  if (input.phone) userData.ph = [sha256(String(input.phone).replace(/\D/g, ''))];
  if (input.first_name) userData.fn = [sha256(input.first_name)];
  if (input.last_name) userData.ln = [sha256(input.last_name)];

  const event = {
    event_name: eventName,
    event_time: Math.floor(Date.now() / 1000),
    // Same event_id as the browser Pixel call => Meta deduplicates the two.
    event_id: String(input.event_id || crypto.randomUUID()),
    action_source: 'website',
    event_source_url: input.event_source_url || '',
    user_data: userData,
  };
  if (input.custom_data && typeof input.custom_data === 'object') {
    event.custom_data = input.custom_data;
  }

  const payload = { data: [event] };
  if (TEST_EVENT_CODE) payload.test_event_code = TEST_EVENT_CODE;

  try {
    const upstream = await fetch(
      `https://graph.facebook.com/${API_VERSION}/${PIXEL_ID}/events?access_token=${encodeURIComponent(ACCESS_TOKEN)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    const result = await upstream.json();
    if (!upstream.ok) {
      console.error('Conversions API error:', result);
      return sendJson(res, 502, { error: 'Conversions API rejected the event', details: result });
    }
    return sendJson(res, 200, { ok: true, event_id: event.event_id, events_received: result.events_received });
  } catch (err) {
    console.error('Conversions API request failed:', err);
    return sendJson(res, 502, { error: 'Could not reach Conversions API' });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'POST' && url.pathname === '/api/conversions') {
    return handleConversion(req, res);
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/conversions')) {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
      .replace(/__PIXEL_ID__/g, PIXEL_ID || 'YOUR_PIXEL_ID');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
    const types = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
    const file = path.normalize(path.join(__dirname, 'public', url.pathname));
    const type = types[path.extname(file)];
    if (type && file.startsWith(path.join(__dirname, 'public', 'assets') + path.sep) && fs.existsSync(file)) {
      res.writeHead(200, { 'Content-Type': type });
      return res.end(fs.readFileSync(file));
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }

  if (req.method === 'GET' && url.pathname === '/join') {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'join.html'), 'utf8')
      .replace(/__PIXEL_ID__/g, PIXEL_ID || 'YOUR_PIXEL_ID')
      .replace(/__TELEGRAM_URL__/g, process.env.TELEGRAM_URL || 'https://t.me/+rxtpGFkGp2FmODk1');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`Conversions page running at http://localhost:${PORT}/conversions`);
  if (!PIXEL_ID || !ACCESS_TOKEN) console.warn('Warning: PIXEL_ID and ACCESS_TOKEN are not set; server-side events will fail.');
});
