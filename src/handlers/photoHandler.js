const { extractReceipt } = require('../ai/extractReceipt');
const { createPendingTransaction } = require('../db/supabaseClient');
const { validateReceipt, rp } = require('../validation/validateReceipt');

function formatRupiah(num) {
  if (num === null || num === undefined || num === '') return '-';
  return rp(Number(num));
}

// Teks dari struk (nama toko/item) bisa berisi _ * ` [ yang merusak format Markdown Telegram
function md(text) {
  return String(text).replace(/([_*`[])/g, '\\$1');
}

function formatItemLine(item) {
  const name = md(item.name) + (item.added_by_user ? ' (tambahan)' : '');
  if (item.type === 'item_discount') return `   ↳ ${name}: ${formatRupiah(item.line_total)}`;
  if (item.type === 'void') return `• ${name} (batal): ${formatRupiah(item.line_total)}`;

  const amount = formatRupiah(item.line_total ?? (item.qty != null && item.price != null ? item.qty * item.price : null));
  if (item.qty != null && item.price != null) {
    return `• ${name} — ${item.qty} × ${formatRupiah(item.price)} = ${amount}`;
  }
  if (item.qty != null) return `• ${name} (${item.qty}x) — ${amount}`;
  return `• ${name} — ${amount}`;
}

function buildSummaryText(tx) {
  const lines = [];
  // Tidak ditebalkan: karakter _ * di dalam teks tebal tidak bisa di-escape di Markdown Telegram
  lines.push(`🧾 ${md(tx.store_name || 'Toko tidak diketahui')}`);
  lines.push(`📅 ${tx.transaction_date || 'Tanggal tidak terbaca'}`);
  lines.push('');

  if (Array.isArray(tx.items) && tx.items.length > 0) {
    tx.items.forEach((item) => lines.push(formatItemLine(item)));
  } else {
    lines.push('• (rincian item tidak terbaca)');
  }

  lines.push('');
  if (tx.subtotal !== null) lines.push(`Subtotal: ${formatRupiah(tx.subtotal)}`);
  (Array.isArray(tx.adjustments) ? tx.adjustments : []).forEach((a) => {
    lines.push(`${md(a.label)}: ${a.amount > 0 ? '+' : ''}${formatRupiah(a.amount)}`);
  });

  if (tx.validation_status === 'selisih') {
    lines.push(`*Total di struk: ${formatRupiah(tx.printed_total)}*`);
    lines.push(`*Hitungan bot: ${formatRupiah(tx.computed_total)}*`);
  } else if (tx.validation_status === 'total_dihitung_bot') {
    lines.push(`*Total (hitungan bot): ${formatRupiah(tx.total)}*`);
  } else if (tx.validation_status === 'diedit_user') {
    lines.push(`*Total (diisi manual): ${formatRupiah(tx.total)}*`);
  } else {
    lines.push(`*Total: ${formatRupiah(tx.total)}*`);
  }

  lines.push('');
  if (tx.validation_status === 'ok') lines.push('✅ Total cocok dengan rincian item.');
  if (tx.validation_status === 'selisih') {
    lines.push('⚠️ Total di struk tidak cocok dengan jumlah item. Cek struknya, lalu pilih total yang benar.');
  }
  if (tx.validation_status === 'total_dihitung_bot') {
    lines.push('⚠️ Kalau fotonya terpotong, kirim ulang foto yang lengkap.');
  }
  if (tx.validation_status === 'diedit_user') lines.push('✏️ Total diisi manual.');
  if (tx.validation_notes) {
    lines.push('📝 Catatan:');
    tx.validation_notes.split('\n').forEach((n) => lines.push(`- ${md(n)}`));
  }
  if (tx.user_note) lines.push(`🗒️ Catatan Anda: ${md(tx.user_note)}`);

  lines.push('');
  lines.push(
    tx.validation_status === 'selisih'
      ? 'Simpan dengan total yang mana?'
      : 'Simpan transaksi ini ke Google Sheets?'
  );

  return lines.join('\n');
}

function buildKeyboard(tx) {
  if (tx.validation_status === 'selisih') {
    return [
      [{ text: `✅ Simpan total struk (${formatRupiah(tx.printed_total)})`, callback_data: `confirm_printed:${tx.id}` }],
      [{ text: `✅ Simpan hitungan bot (${formatRupiah(tx.computed_total)})`, callback_data: `confirm_computed:${tx.id}` }],
      [{ text: '✏️ Edit / isi total sendiri', callback_data: `edit:${tx.id}` }],
      [{ text: '❌ Batal', callback_data: `cancel:${tx.id}` }],
    ];
  }
  return [
    [
      { text: '✅ Simpan', callback_data: `confirm:${tx.id}` },
      { text: '❌ Batal', callback_data: `cancel:${tx.id}` },
    ],
    [{ text: '✏️ Edit', callback_data: `edit:${tx.id}` }],
  ];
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
    const validation = validateReceipt(extracted);
    if (validation.status === 'total_tidak_terbaca') {
      const unreadable = new Error('Tidak ada nominal yang bisa dipakai untuk total');
      unreadable.code = 'GEMINI_UNREADABLE';
      throw unreadable;
    }

    stage = 'db';
    const savedRow = await createPendingTransaction(telegramUserId, extracted, validation);

    stage = 'reply';
    const summaryText = buildSummaryText(savedRow);

    await bot.deleteMessage(chatId, processingMsg.message_id).catch(() => {});

    await bot.sendMessage(chatId, summaryText, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buildKeyboard(savedRow) },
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

module.exports = { handlePhoto, logError, formatRupiah, buildSummaryText, buildKeyboard };
