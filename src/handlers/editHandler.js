const {
  updatePendingTransaction,
  getEditSession,
  clearEditSession,
} = require('../db/supabaseClient');
const { buildSummaryText, buildKeyboard, logError, formatRupiah } = require('./photoHandler');

const MAX_STORE_NAME = 100;
const MAX_NOTE = 500;

/** Field yang boleh diedit user lewat Telegram, sebelum transaksi disimpan ke Sheets */
const EDIT_FIELDS = {
  store_name: {
    button: '🏪 Toko',
    prompt: (tx) => `Nama toko sekarang: ${tx.store_name || '-'}\nKirim nama toko yang benar.`,
  },
  transaction_date: {
    button: '📅 Tanggal',
    prompt: (tx) =>
      `Tanggal sekarang: ${tx.transaction_date || '-'}\nKirim tanggal yang benar, contoh: 01/12/2026`,
  },
  total: {
    button: '💰 Total',
    prompt: (tx) => `Total sekarang: ${formatRupiah(tx.total)}\nKirim total yang benar, contoh: 75.400`,
  },
  user_note: {
    button: '🗒️ Catatan',
    prompt: (tx) =>
      (tx.user_note ? `Catatan sekarang: ${tx.user_note}\n` : '') +
      'Kirim catatan untuk nota ini. Kirim - untuk menghapus catatan.',
  },
};

function buildEditMenuKeyboard(txId) {
  const btn = (field) => ({ text: EDIT_FIELDS[field].button, callback_data: `edit_field:${txId}:${field}` });
  return [
    [btn('store_name'), btn('transaction_date')],
    [btn('total'), btn('user_note')],
    [{ text: '↩️ Kembali', callback_data: `edit_back:${txId}` }],
  ];
}

function promptText(field, tx) {
  return `✏️ ${EDIT_FIELDS[field].prompt(tx)}\n\n(Ketik "batal" untuk membatalkan edit.)`;
}

/** "01/12/2026", "1-12-26", "01.12.2026", "2026-12-01" → "2026-12-01". Tanggal mustahil → null */
function parseDate(text) {
  const s = text.trim();
  let y;
  let m;
  let d;
  let match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) {
    [, y, m, d] = match;
  } else {
    match = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
    if (!match) return null;
    [, d, m, y] = match;
    if (y.length === 2) y = `20${y}`;
  }
  [y, m, d] = [Number(y), Number(m), Number(d)];
  // Date otomatis "menggeser" tanggal mustahil (31/02 → 03/03), jadi dicek ulang
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "75400", "75.400", "Rp 75.400", "75,400" → 75400. Format sen ("75.400,50") ditolak → null */
function parseTotal(text) {
  const s = text.replace(/rp\.?/i, '').replace(/\s/g, '');
  if (!/^\d[\d.,]*$/.test(s)) return null;
  if (/[.,]\d{1,2}$/.test(s)) return null;
  const n = Number(s.replace(/[.,]/g, ''));
  return n > 0 && Number.isSafeInteger(n) ? n : null;
}

/**
 * Cek ketikan user untuk satu field.
 * @returns {{ok: true, fields: object} | {ok: false, error: string}} fields = kolom Supabase yang diubah
 */
function parseEditValue(field, rawText) {
  const text = String(rawText ?? '').trim();

  if (field === 'store_name') {
    if (!text) return { ok: false, error: 'Nama toko tidak boleh kosong.' };
    if (text.length > MAX_STORE_NAME) {
      return { ok: false, error: `Nama toko maksimal ${MAX_STORE_NAME} karakter.` };
    }
    return { ok: true, fields: { store_name: text } };
  }

  if (field === 'transaction_date') {
    const date = parseDate(text);
    if (!date) return { ok: false, error: 'Format tanggal tidak dikenali. Contoh: 01/12/2026 atau 2026-12-01.' };
    return { ok: true, fields: { transaction_date: date } };
  }

  if (field === 'total') {
    const total = parseTotal(text);
    if (total === null) {
      return { ok: false, error: 'Total harus angka rupiah tanpa sen, contoh: 75400 atau 75.400.' };
    }
    return { ok: true, fields: { total, validation_status: 'diedit_user' } };
  }

  if (field === 'user_note') {
    if (text === '-' || text === '') return { ok: true, fields: { user_note: null } };
    if (text.length > MAX_NOTE) return { ok: false, error: `Catatan maksimal ${MAX_NOTE} karakter.` };
    return { ok: true, fields: { user_note: text } };
  }

  return { ok: false, error: 'Field ini tidak bisa diedit.' };
}

/**
 * Dipanggil untuk setiap pesan teks (bukan perintah /...).
 * Kalau user sedang dalam sesi edit, ketikannya dipakai sebagai nilai baru.
 */
async function handleEditReply(bot, msg) {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const text = msg.text || '';

  let stage = 'db_read';
  try {
    const session = await getEditSession(userId);
    if (!session) return; // tidak sedang mengedit → abaikan, sama seperti sebelumnya

    if (/^batal$/i.test(text.trim())) {
      stage = 'db_update';
      await clearEditSession(userId);
      await bot.sendMessage(chatId, 'Edit dibatalkan. Tombol di ringkasan sebelumnya masih bisa dipakai.');
      return;
    }

    const parsed = parseEditValue(session.field, text);
    if (!parsed.ok) {
      await bot.sendMessage(chatId, `⚠️ ${parsed.error}\nCoba kirim lagi, atau ketik "batal".`);
      return;
    }

    stage = 'db_update';
    const updated = await updatePendingTransaction(session.transaction_id, parsed.fields);
    await clearEditSession(userId);
    if (!updated) {
      await bot.sendMessage(chatId, 'Transaksi ini sudah disimpan atau dibatalkan, jadi tidak bisa diedit lagi.');
      return;
    }

    stage = 'reply';
    // Hapus tombol di ringkasan lama supaya yang dipakai hanya ringkasan terbaru
    if (session.summary_message_id) {
      await bot
        .editMessageReplyMarkup(
          { inline_keyboard: [] },
          { chat_id: chatId, message_id: session.summary_message_id }
        )
        .catch(() => {});
    }
    await bot.sendMessage(chatId, buildSummaryText(updated), {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buildKeyboard(updated) },
    });
  } catch (err) {
    logError('handleEditReply', stage, 'EDIT_ERROR', err);
    await bot
      .sendMessage(chatId, '⚠️ Gagal menyimpan perubahan. Coba kirim lagi sebentar lagi ya.')
      .catch((sendErr) => logError('handleEditReply', 'notify_user', 'TELEGRAM_ERROR', sendErr));
  }
}

module.exports = {
  EDIT_FIELDS,
  buildEditMenuKeyboard,
  promptText,
  parseEditValue,
  handleEditReply,
};
