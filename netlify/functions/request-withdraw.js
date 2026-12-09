// Netlify Function: netlify/functions/request-withdraw.js
// Принимает заявку на вывод TON, сохраняет её в Upstash Redis и отправляет админу в Telegram с кнопками подтверждения.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

async function upstashSet(key, val) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const res = await fetch(`${url}/set/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(typeof val === 'string' ? val : JSON.stringify(val))
  });
  return res.ok;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method Not Allowed' }) };
  }

  const botToken = process.env.BOT_TOKEN;
  const adminId = process.env.ADMIN_TELEGRAM_ID;
  if (!botToken || !adminId) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: 'Не настроен BOT_TOKEN или ADMIN_TELEGRAM_ID в Netlify' })
    };
  }

  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Invalid JSON' }) };
  }

  const address = typeof body.address === 'string' ? body.address.trim() : '';
  const amountTon = Math.round((Number(body.amountTon) || 0) * 100) / 100;
  const playerKey = typeof body.playerKey === 'string' ? body.playerKey.trim() : '';
  const playerLabel = typeof body.playerLabel === 'string' ? body.playerLabel.trim() : '@guest';
  const userId = body.userId ? String(body.userId) : '';

  if (address.length < 16 || (!address.startsWith('UQ') && !address.startsWith('EQ') && !address.startsWith('kQ') && !address.startsWith('0:'))) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Некорректный TON-адрес' }) };
  }
  if (!amountTon || amountTon < 1) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Минимальный вывод — 1 TON' }) };
  }

  const reqId = `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const reqRecord = {
    reqId,
    address,
    amountTon,
    playerKey,
    playerLabel,
    userId,
    status: 'pending',
    ts: Date.now()
  };

  await upstashSet(`burimchik_withdraw:${reqId}`, JSON.stringify(reqRecord));

  const nano = Math.round(amountTon * 1e9);
  const tonkeeperUrl = `https://app.tonkeeper.com/transfer/${encodeURIComponent(address)}?amount=${nano}`;
  const msgText = [
    `💸 <b>Новая заявка на вывод TON</b>`,
    `🆔 Заявка: <code>${reqId}</code>`,
    `👤 Игрок: <b>${playerLabel.replace(/[<>&]/g, '')}</b>${userId ? ` (ID: <code>${userId}</code>)` : ''}`,
    `💎 Сумма: <b>${amountTon.toFixed(2)} TON</b>`,
    `👛 Кошелёк:\n<code>${address}</code>`
  ].join('\n');

  try {
    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: adminId,
        text: msgText,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '💎 Открыть в Tonkeeper', url: tonkeeperUrl }],
            [
              { text: '✅ Выплачено', callback_data: `wd_ok:${reqId}` },
              { text: '❌ Отклонить', callback_data: `wd_no:${reqId}` }
            ]
          ]
        }
      })
    });
    const tgData = await tgRes.json();
    if (!tgData || !tgData.ok) {
      return {
        statusCode: 502,
        headers: CORS_HEADERS,
        body: JSON.stringify({ ok: false, error: (tgData && tgData.description) || 'Ошибка отправки в Telegram' })
      };
    }

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: true, reqId })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ ok: false, error: err.message || 'Server error' })
    };
  }
};
