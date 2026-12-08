// Netlify Function: netlify/functions/telegram-webhook.js
// Обрабатывает pre_checkout_query (обязательно для оплаты Telegram Stars) и successful_payment.

async function tgCall(botToken, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.json();
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 200, body: 'OK' };
  }

  const botToken = process.env.BOT_TOKEN;
  if (!botToken) {
    return { statusCode: 500, body: 'BOT_TOKEN missing' };
  }

  let update = {};
  try {
    update = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, body: 'Bad JSON' };
  }

  // 1. Обязательное подтверждение перед списанием Telegram Stars
  if (update.pre_checkout_query) {
    await tgCall(botToken, 'answerPreCheckoutQuery', {
      pre_checkout_query_id: update.pre_checkout_query.id,
      ok: true
    });
    return { statusCode: 200, body: 'OK' };
  }

  // 2. Успешная оплата Telegram Stars — зачисление в Upstash Redis (если подключен) и уведомление
  if (update.message && update.message.successful_payment) {
    const sp = update.message.successful_payment;
    const chatId = update.message.chat.id;
    let payloadData = {};
    try { payloadData = JSON.parse(sp.invoice_payload || '{}'); } catch {}
    const addTon = Number(payloadData.gramAmt) || Math.round(((sp.total_amount * 1.92) / 100) * 100) / 100;

    if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
      try {
        const from = update.message.from || {};
        const key = from.username
          ? `burimchik_player:u_${from.username.toLowerCase()}`
          : `burimchik_player:id_${from.id || chatId}`;
        const headers = {
          Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`,
          'Content-Type': 'application/json'
        };
        const getRes = await fetch(`${process.env.UPSTASH_REDIS_REST_URL}/get/${encodeURIComponent(key)}`, { headers });
        const getData = await getRes.json();
        const player = getData && getData.result ? JSON.parse(getData.result) : { balance: 0 };
        player.balance = Math.round(((Number(player.balance) || 0) + addTon) * 100) / 100;
        await fetch(`${process.env.UPSTASH_REDIS_REST_URL}/set/${encodeURIComponent(key)}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(JSON.stringify(player))
        });
      } catch (_) {}
    }

    await tgCall(botToken, 'sendMessage', {
      chat_id: chatId,
      text: `✅ Оплата ${sp.total_amount} ⭐ получена! На баланс зачислено +${addTon.toFixed(2)} TON.`
    });
    return { statusCode: 200, body: 'OK' };
  }

  // 3. Команда /start — кнопка открытия мини-приложения
  if (update.message && update.message.text === '/start') {
    const webAppUrl = process.env.URL || 'https://polite-unicorn-ca513e.netlify.app';
    await tgCall(botToken, 'sendMessage', {
      chat_id: update.message.chat.id,
      text: '🌴 Добро пожаловать в burimchik case • Vice Edition!',
      reply_markup: {
        inline_keyboard: [[
          { text: '🎮 Открыть приложение', web_app: { url: webAppUrl } }
        ]]
      }
    });
  }

  return { statusCode: 200, body: 'OK' };
};
