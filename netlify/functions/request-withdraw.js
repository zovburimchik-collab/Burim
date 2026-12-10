// Netlify Function: netlify/functions/request-withdraw.js
// POST: принимает заявки на вывод TON и NFT-подарков, сохраняет в Upstash Redis и отправляет админу в Telegram.
// GET ?playerKey=...: возвращает и очищает очередь отклонённых выводов (возврат TON или подарка в приложение).

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json'
};

async function upstashGet(key) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const res = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  return data ? data.result : null;
}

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

  // GET: проверка возвратов (отклонённые выводы TON или подарков)
  if (event.httpMethod === 'GET') {
    const qs = event.queryStringParameters || {};
    const playerKey = typeof qs.playerKey === 'string' ? qs.playerKey.trim() : '';
    if (!playerKey) {
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunds: [] }) };
    }
    try {
      const refKey = `burimchik_refunds:${playerKey}`;
      const raw = await upstashGet(refKey);
      let refunds = [];
      try { refunds = raw ? JSON.parse(raw) : []; } catch {}
      if (!Array.isArray(refunds)) refunds = [];
      if (refunds.length > 0) {
        await upstashSet(refKey, JSON.stringify([]));
      }
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunds }) };
    } catch (_) {
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunds: [] }) };
    }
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

  const type = body.type === 'gift' ? 'gift' : 'ton';
  const playerKey = typeof body.playerKey === 'string' ? body.playerKey.trim() : '';
  const playerLabel = typeof body.playerLabel === 'string' ? body.playerLabel.trim() : '@guest';
  const userId = body.userId ? String(body.userId) : '';
  const reqId = `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  let msgText = '';
  let inlineKeyboard = [];
  let reqRecord = { reqId, type, playerKey, playerLabel, userId, status: 'pending', ts: Date.now() };

  if (type === 'gift') {
    const giftId = typeof body.giftId === 'string' ? body.giftId.trim() : '';
    const giftEmoji = typeof body.giftEmoji === 'string' ? body.giftEmoji.trim() : '🎁';
    const giftName = typeof body.giftName === 'string' ? body.giftName.trim() : '';
    const giftPrice = Math.round((Number(body.giftPrice) || 0) * 100) / 100;
    const isBlackBg = !!body.isBlackBg;
    let recipient = typeof body.recipientUsername === 'string' ? body.recipientUsername.trim() : '';
    if (!giftName || !recipient || recipient.length < 2) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Укажите подарок и @username получателя' }) };
    }
    if (!recipient.startsWith('@')) recipient = '@' + recipient;
    const cleanUser = recipient.replace(/^@+/, '').replace(/[^a-zA-Z0-9_]/g, '');

    reqRecord = { ...reqRecord, giftId, giftEmoji, giftName, giftPrice, isBlackBg, recipientUsername: recipient };
    const msgLines = [
      `🎁 <b>Новая заявка на вывод подарка</b>`,
      `🆔 Заявка: <code>${reqId}</code>`,
      `👤 Игрок: <b>${playerLabel.replace(/[<>&]/g, '')}</b>${userId ? ` (ID: <code>${userId}</code>)` : ''}`,
      `🎁 Подарок: <b>${giftName.replace(/[<>&]/g, '')}</b> (${giftPrice.toFixed(2)} TON)`
    ];
    if (isBlackBg) msgLines.push(`🖤 Фон: <b>Чёрный фон</b>`);
    msgLines.push(`📩 Получатель: ${recipient.replace(/[<>&]/g, '')}`);
    msgText = msgLines.join('\n');

    if (cleanUser) {
      inlineKeyboard.push([{ text: `💬 Открыть ${recipient}`, url: `https://t.me/${cleanUser}` }]);
    }
    inlineKeyboard.push([
      { text: '✅ Выдано', callback_data: `wd_ok:${reqId}` },
      { text: '❌ Отклонить', callback_data: `wd_no:${reqId}` }
    ]);
  } else {
    const address = typeof body.address === 'string' ? body.address.trim() : '';
    const amountTon = Math.round((Number(body.amountTon) || 0) * 100) / 100;
    if (address.length < 16 || (!address.startsWith('UQ') && !address.startsWith('EQ') && !address.startsWith('kQ') && !address.startsWith('0:'))) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Некорректный TON-адрес' }) };
    }
    if (!amountTon || amountTon < 1) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ ok: false, error: 'Минимальный вывод — 1 TON' }) };
    }

    reqRecord = { ...reqRecord, address, amountTon };
    msgText = [
      `💸 <b>Новая заявка на вывод TON</b>`,
      `🆔 Заявка: <code>${reqId}</code>`,
      `👤 Игрок: <b>${playerLabel.replace(/[<>&]/g, '')}</b>${userId ? ` (ID: <code>${userId}</code>)` : ''}`,
      `💎 Сумма: <b>${amountTon.toFixed(2)} TON</b>`,
      `👛 Кошелёк (нажмите, чтобы скопировать):\n<code>${address}</code>`
    ].join('\n');

    inlineKeyboard = [
      [{ text: '👛 Открыть Walt (@wallet)', url: 'https://t.me/wallet' }],
      [
        { text: '✅ Выплачено', callback_data: `wd_ok:${reqId}` },
        { text: '❌ Отклонить', callback_data: `wd_no:${reqId}` }
      ]
    ];
  }

  await upstashSet(`burimchik_withdraw:${reqId}`, JSON.stringify(reqRecord));

  try {
    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: adminId,
        text: msgText,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: inlineKeyboard }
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
