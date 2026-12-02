const {
  getTransactionById,
  updatePendingTransaction,
  getEditSession,
  clearEditSession,
} = require('../db/supabaseClient');
const { buildSummaryText, buildKeyboard, logError, formatRupiah } = require('./photoHandler');
const { parseRupiah, parseDate } = require('../validation/parseInput');
const { isItemField, applyItemEdit } = require('./itemEditHandler');
const { isSessionExpired, EDIT_SESSION_TTL_MS } = require('./editPrompt');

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
    [{ text: '🧾 Item', callback_data: `edit_items:${txId}:0` }],
    [{ text: '↩️ Kembali', callback_data: `edit_back:${txId}` }],
  ];
}

function promptText(field, tx) {
  return `✏️ ${EDIT_FIELDS[field].prompt(tx)}\n\n(Ketik "batal" untuk membatalkan edit.)`;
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
    const total = parseRupiah(text);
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

    // Pertanyaan yang sudah lama tidak dijawab: jangan anggap ketikan ini sebagai jawabannya
    if (isSessionExpired(session)) {
      stage = 'db_update';
      await clearEditSession(userId);
      if (session.prompt_message_id) {
        await bot.deleteMessage(chatId, session.prompt_message_id).catch(() => {});
      }
      await bot.sendMessage(
        chatId,
        `⌛ Pertanyaan edit sebelumnya sudah lewat ${EDIT_SESSION_TTL_MS / 60000} menit, jadi dibatalkan. ` +
          'Tekan ✏️ Edit lagi kalau masih ingin mengubah.'
      );
      return;
    }

    if (/^batal$/i.test(text.trim())) {
      stage = 'db_update';
      await clearEditSession(userId);
      await bot.sendMessage(chatId, 'Edit dibatalkan. Tombol di ringkasan sebelumnya masih bisa dipakai.');
      return;
    }

    let parsed;
    if (isItemField(session.field)) {
      // Edit item butuh daftar item terbaru dari database
      const tx = await getTransactionById(session.transaction_id);
      if (!tx || tx.status !== 'pending') {
        stage = 'db_update';
        await clearEditSession(userId);
        await bot.sendMessage(chatId, 'Transaksi ini sudah disimpan atau dibatalkan, jadi tidak bisa diedit lagi.');
        return;
      }
      parsed = applyItemEdit(tx, session.field, text);
    } else {
      parsed = parseEditValue(session.field, text);
    }

    if (!parsed.ok) {
      if (parsed.endSession) {
        stage = 'db_update';
        await clearEditSession(userId);
        await bot.sendMessage(chatId, `⚠️ ${parsed.error}`);
        return;
      }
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
