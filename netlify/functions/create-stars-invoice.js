// Netlify Function: netlify/functions/create-stars-invoice.js
// Создаёт нативную ссылку на оплату Telegram Stars (XTR) без сторонних npm-зависимостей.
const crypto = require('crypto');

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return false;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return false;
    params.delete('hash');
    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    return expectedHash === hash;
  } catch {
    return false;
  }
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  const botToken = process.env.BOT_TOKEN;
  if (!botToken) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'BOT_TOKEN is not configured' }) };
  }

  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  const stars = Math.floor(Number(body.stars) || 0);
  const gramAmt = Number(body.gramAmt) || 0;
  if (stars < 10 || stars > 100000) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Minimum 10 stars required' }) };
  }

  if (body.initData && !verifyTelegramInitData(body.initData, botToken)) {
    return { statusCode: 403, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid Telegram initData signature' }) };
  }

  const payload = JSON.stringify({
    userId: body.userId || null,
    stars,
    gramAmt,
    ts: Date.now()
  });

  const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Пополнение burimchik case',
      description: `Зачисление на баланс (${gramAmt.toFixed(2)} TON)`,
      payload,
      provider_token: '',
      currency: 'XTR',
      prices: [{ label: `${stars} Telegram Stars`, amount: stars }]
    })
  });

  const tgData = await tgRes.json();
  if (!tgData.ok || !tgData.result) {
    return {
      statusCode: 502,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: tgData.description || 'Telegram API error' })
    };
  }

  return {
    statusCode: 200,
    headers: CORS_HEADERS,
    body: JSON.stringify({ ok: true, invoiceLink: tgData.result })
  };
};
