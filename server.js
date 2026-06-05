const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const SITE_URL = process.env.SITE_URL || `http://localhost:${PORT}`;
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || 'Klana <onboarding@resend.dev>';
const EMAIL_REPLY_TO = process.env.EMAIL_REPLY_TO || '';
const EMAIL_NOTIFY_TO = process.env.EMAIL_NOTIFY_TO || '';
const FREE_ITINERARY_URL = process.env.FREE_ITINERARY_URL || `${SITE_URL}/index.html`;
const PAYMENT_LINKS = {
  bundle: process.env.STRIPE_PAYMENT_LINK_BUNDLE || '',
  concierge: process.env.STRIPE_PAYMENT_LINK_CONCIERGE || '',
};

fs.mkdirSync(DATA_DIR, { recursive: true });

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        req.destroy();
        reject(new Error('Request body too large.'));
      }
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error('Invalid JSON.')); }
    });
  });
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function appendRecord(fileName, record) {
  const filePath = path.join(DATA_DIR, fileName);
  fs.appendFileSync(filePath, `${JSON.stringify({ ...record, createdAt: new Date().toISOString() })}\n`);
}

async function sendResendEmail({ to, subject, html, text }) {
  if (!RESEND_API_KEY) return { sent: false, reason: 'RESEND_API_KEY is not configured.' };

  const payload = {
    from: EMAIL_FROM,
    to: [to],
    subject,
    html,
    text,
  };

  if (EMAIL_REPLY_TO) payload.reply_to = EMAIL_REPLY_TO;

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.message || data.error || 'Email provider rejected the message.';
    throw new Error(message);
  }

  return { sent: true, providerId: data.id || null };
}

async function sendFreeItineraryEmail({ firstName, email }) {
  return sendResendEmail({
    to: email,
    subject: 'Your Klana 5-Day Bali Family Itinerary',
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.6;color:#1A1814;max-width:620px;margin:0 auto;padding:24px">
        <h1 style="color:#0F6E56">Your itinerary is ready</h1>
        <p>Hi ${escapeHtml(firstName)},</p>
        <p>Thanks for requesting the Klana free preview. Here is your 5-day Bali family itinerary:</p>
        <p><a href="${FREE_ITINERARY_URL}" style="background:#0F6E56;color:#fff;padding:12px 18px;border-radius:999px;text-decoration:none;display:inline-block">Open the itinerary</a></p>
        <p>If you want the full bundle, you can return to Klana any time.</p>
        <p style="color:#7A7268;font-size:13px">Klana family travel planning</p>
      </div>
    `,
    text: `Hi ${firstName},\n\nThanks for requesting the Klana free preview. Open your itinerary here: ${FREE_ITINERARY_URL}\n\nKlana`,
  });
}

async function sendOwnerNotification({ firstName, email, source, plan }) {
  if (!EMAIL_NOTIFY_TO || EMAIL_NOTIFY_TO === email) return { sent: false, reason: 'EMAIL_NOTIFY_TO is not configured.' };

  return sendResendEmail({
    to: EMAIL_NOTIFY_TO,
    subject: `New Klana lead: ${email}`,
    html: `
      <p><strong>Name:</strong> ${escapeHtml(firstName)}</p>
      <p><strong>Email:</strong> ${escapeHtml(email)}</p>
      <p><strong>Plan:</strong> ${escapeHtml(plan || 'free')}</p>
      <p><strong>Source:</strong> ${escapeHtml(source || 'unknown')}</p>
    `,
    text: `New Klana lead\nName: ${firstName}\nEmail: ${email}\nPlan: ${plan || 'free'}\nSource: ${source || 'unknown'}`,
  });
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function serveStatic(req, res) {
  const requestPath = req.url.split('?')[0] === '/' ? '/index.html' : req.url.split('?')[0];
  const filePath = path.normalize(path.join(ROOT, requestPath));
  if (!filePath.startsWith(ROOT)) return sendJson(res, 403, { ok: false, message: 'Forbidden.' });

  fs.readFile(filePath, (err, data) => {
    if (err) return sendJson(res, 404, { ok: false, message: 'Not found.' });
    const ext = path.extname(filePath).toLowerCase();
    const type = ext === '.html' ? 'text/html; charset=utf-8' : ext === '.css' ? 'text/css' : ext === '.js' ? 'text/javascript' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return sendJson(res, 204, {});

  try {
    if (req.method === 'POST' && req.url === '/api/leads') {
      const body = await readJson(req);
      const email = String(body.email || '').trim().toLowerCase();
      const firstName = String(body.firstName || body.name || '').trim();
      if (!firstName || !isEmail(email)) return sendJson(res, 400, { ok: false, message: 'Name and valid email are required.' });

      const record = { ...body, firstName, email };
      appendRecord('leads.jsonl', record);

      let itineraryEmail = { sent: false, reason: 'Not attempted.' };
      let ownerEmail = { sent: false, reason: 'Not attempted.' };
      try {
        itineraryEmail = await sendFreeItineraryEmail({ firstName, email });
        ownerEmail = await sendOwnerNotification(record);
      } catch (emailError) {
        appendRecord('email-errors.jsonl', { email, firstName, message: emailError.message });
        return sendJson(res, 502, { ok: false, message: `Lead saved, but email failed: ${emailError.message}` });
      }

      return sendJson(res, 200, { ok: true, emailSent: itineraryEmail.sent, ownerNotified: ownerEmail.sent });
    }

    if (req.method === 'POST' && req.url === '/api/orders') {
      const body = await readJson(req);
      const customer = body.customer || {};
      if (!body.plan || !isEmail(customer.email)) return sendJson(res, 400, { ok: false, message: 'Plan and customer email are required.' });
      appendRecord('orders.jsonl', body);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && req.url === '/api/create-checkout-session') {
      const body = await readJson(req);
      const plan = body.plan === 'concierge' ? 'concierge' : 'bundle';
      const customer = body.customer || {};
      if (!isEmail(customer.email)) return sendJson(res, 400, { ok: false, message: 'Valid customer email is required.' });
      const paymentLink = PAYMENT_LINKS[plan];
      if (!paymentLink) return sendJson(res, 501, { ok: false, message: `Missing STRIPE_PAYMENT_LINK_${plan.toUpperCase()} environment variable.` });
      appendRecord('orders.jsonl', { ...body, paymentMethod: 'card', status: 'redirected_to_stripe_payment_link' });
      const url = new URL(paymentLink);
      url.searchParams.set('prefilled_email', customer.email);
      return sendJson(res, 200, { ok: true, url: url.toString() });
    }

    if (req.method === 'GET') return serveStatic(req, res);
    return sendJson(res, 405, { ok: false, message: 'Method not allowed.' });
  } catch (err) {
    return sendJson(res, 500, { ok: false, message: err.message || 'Server error.' });
  }
});

server.listen(PORT, () => {
  console.log(`Klana site running at http://localhost:${PORT}`);
  console.log('Leads will be saved to data/leads.jsonl and manual orders to data/orders.jsonl');
  console.log(RESEND_API_KEY ? 'Email sending is configured.' : 'Email sending is not configured. Set RESEND_API_KEY to send real emails.');
});
