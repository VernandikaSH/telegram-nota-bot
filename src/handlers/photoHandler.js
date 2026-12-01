const { extractReceipt } = require('../ai/extractReceipt');
const { createPendingTransaction } = require('../db/supabaseClient');

function formatRupiah(num) {
  if (num === null || num === undefined || num === '') return '-';
  return 'Rp' + Number(num).toLocaleString('id-ID');
}

function buildSummaryText(tx) {
  const lines = [];
  lines.push(`🧾 *${tx.store_name || 'Toko tidak diketahui'}*`);
  lines.push(`📅 ${tx.transaction_date || 'Tanggal tidak terbaca'}`);
  lines.push('');

  if (Array.isArray(tx.items) && tx.items.length > 0) {
    tx.items.forEach((item) => {
      const qty = item.qty ?? 1;
      const price = formatRupiah(item.price);
      lines.push(`• ${item.name} (${qty}x) — ${price}`);
    });
  } else {
    lines.push('• (rincian item tidak terbaca)');
  }

  lines.push('');
  if (tx.subtotal !== null) lines.push(`Subtotal: ${formatRupiah(tx.subtotal)}`);
  if (tx.discount !== null && tx.discount > 0) lines.push(`Diskon: -${formatRupiah(tx.discount)}`);
  if (tx.tax !== null && tx.tax > 0) lines.push(`Pajak: +${formatRupiah(tx.tax)}`);
  lines.push(`*Total: ${formatRupiah(tx.total)}*`);
  lines.push('');
  lines.push('Simpan transaksi ini ke Google Sheets?');

  return lines.join('\n');
}

// Sembunyikan bot token kalau sampai ikut di pesan error (mis. URL file Telegram)
function redact(text) {
  return String(text).replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<redacted>');
}

/**
 * Log satu baris yang gampang dicari di log Render.
 * Sengaja TIDAK mencetak objek error utuh (bisa berisi header/URL rahasia).
 */
function logError(where, stage, type, err) {
  const msg = redact(err && err.message !== undefined ? err.message : err).slice(0, 300);
  const code = (err && (err.code || err.status)) || '';
  // Supabase menaruh penyebab asli (mis. getaddrinfo ENOTFOUND) di err.details
  const detailsCause =
    err && typeof err.details === 'string' ? (err.details.match(/Caused by: ([^\n]*)/) || [])[1] : '';
  const cause = (err && err.cause && err.cause.message) || detailsCause || '';
  console.error(
    `[${where}] stage=${stage} type=${type} code=${code} msg=${JSON.stringify(msg)}` +
      (cause ? ` cause=${JSON.stringify(redact(cause))}` : '')
  );
}

const PHOTO_ERROR_MESSAGES = {
  UNREADABLE: '⚠️ Maaf, struk ini tidak terbaca. Coba kirim ulang dengan foto yang lebih jelas/tidak buram.',
  AI_RATE_LIMIT: '⏳ Bot sedang sibuk (limit AI tercapai). Coba lagi dalam 1-2 menit ya.',
  AI_UNAVAILABLE: '⚠️ Layanan AI pembaca struk sedang gangguan. Coba kirim lagi beberapa menit lagi ya.',
  DB_ERROR: '⚠️ Server penyimpanan sedang bermasalah, bukan karena fotonya. Coba kirim lagi nanti ya.',
  OTHER: '⚠️ Terjadi kesalahan di server. Coba kirim lagi sebentar lagi ya.',
};

function classifyPhotoError(err, stage) {
  if (err && err.code === 'GEMINI_UNREADABLE') return 'UNREADABLE';
  if (stage === 'ai') {
    const isRateLimit = (err && err.status === 429) || String(err && err.message).includes('429');
    return isRateLimit ? 'AI_RATE_LIMIT' : 'AI_UNAVAILABLE';
  }
  if (stage === 'db') return 'DB_ERROR';
  return 'OTHER';
}

/**
 * Dipanggil saat bot menerima pesan berisi foto.
 * @param {import('node-telegram-bot-api')} bot
 * @param {object} msg - Telegram message object
 */
async function handlePhoto(bot, msg) {
  const chatId = msg.chat.id;
  const telegramUserId = msg.from.id;

  let processingMsg;
  let stage = 'download';
  try {
    processingMsg = await bot.sendMessage(chatId, '🔎 Membaca struk, mohon tunggu...');

    // Ambil foto dengan resolusi tertinggi
    const photos = msg.photo;
    const bestPhoto = photos[photos.length - 1];

    const fileLink = await bot.getFileLink(bestPhoto.file_id);
    const response = await fetch(fileLink);
    if (!response.ok) {
      throw new Error(`Gagal unduh foto dari Telegram: HTTP ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const imageBuffer = Buffer.from(arrayBuffer);

    stage = 'ai';
    const extracted = await extractReceipt(imageBuffer, 'image/jpeg');

    stage = 'db';
    const savedRow = await createPendingTransaction(telegramUserId, extracted);

    stage = 'reply';
    const summaryText = buildSummaryText(savedRow);

    await bot.deleteMessage(chatId, processingMsg.message_id).catch(() => {});

    await bot.sendMessage(chatId, summaryText, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Simpan', callback_data: `confirm:${savedRow.id}` },
            { text: '❌ Batal', callback_data: `cancel:${savedRow.id}` },
          ],
        ],
      },
    });
  } catch (err) {
    const type = classifyPhotoError(err, stage);
    logError('handlePhoto', stage, type, err);
    if (processingMsg) {
      await bot.deleteMessage(chatId, processingMsg.message_id).catch(() => {});
    }
    await bot
      .sendMessage(chatId, PHOTO_ERROR_MESSAGES[type])
      .catch((sendErr) => logError('handlePhoto', 'notify_user', 'TELEGRAM_ERROR', sendErr));
  }
}

module.exports = { handlePhoto, logError };
