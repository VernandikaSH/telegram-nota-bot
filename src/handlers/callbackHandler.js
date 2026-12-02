const {
  getTransactionById,
  updateTransactionStatus,
  startEditSession,
} = require('../db/supabaseClient');
const { appendToSheet } = require('../sheets/appendToSheet');
const { logError, formatRupiah, buildKeyboard } = require('./photoHandler');
const { EDIT_FIELDS, buildEditMenuKeyboard, promptText } = require('./editHandler');

const CONFIRM_ACTIONS = ['confirm', 'confirm_printed', 'confirm_computed'];

// Pesan pop-up (maks. 200 karakter, batas Telegram)
const CALLBACK_ERROR_MESSAGES = {
  DB_ERROR: '⚠️ Server database sedang bermasalah. Coba lagi nanti ya.',
  SHEETS_ERROR: '⚠️ Gagal menyimpan ke Google Sheets. Data BELUM tersimpan, silakan tekan Simpan lagi nanti.',
  PARTIAL_SAVE:
    '⚠️ Data SUDAH tersimpan ke Google Sheets, tapi status gagal diperbarui. Jangan tekan Simpan lagi supaya tidak dobel.',
  REPLY_ERROR: 'Transaksi sudah diproses, tapi tampilan pesan gagal diperbarui.',
  EDIT_ERROR: '⚠️ Gagal membuka menu edit. Coba tekan lagi sebentar lagi ya.',
};

function classifyCallbackError(stage, action) {
  if (action && action.startsWith('edit')) return 'EDIT_ERROR';
  if (stage === 'sheets') return 'SHEETS_ERROR';
  if (stage === 'db_update' && CONFIRM_ACTIONS.includes(action)) return 'PARTIAL_SAVE';
  if (stage === 'reply') return 'REPLY_ERROR';
  return 'DB_ERROR'; // db_read, atau db_update saat Batal
}

/**
 * Dipanggil saat user menekan tombol inline "✅ Simpan" / "❌ Batal".
 * @param {import('node-telegram-bot-api')} bot
 * @param {object} callbackQuery
 */
async function handleCallback(bot, callbackQuery) {
  const chatId = callbackQuery.message.chat.id;
  const messageId = callbackQuery.message.message_id;
  // format: "confirm:<id>", "confirm_printed:<id>", "confirm_computed:<id>", "cancel:<id>",
  // "edit:<id>", "edit_back:<id>", atau "edit_field:<id>:<field>"
  const data = callbackQuery.data;

  const [action, idStr, field] = data.split(':');
  const transactionId = Number(idStr);

  let stage = 'db_read';
  try {
    const tx = await getTransactionById(transactionId);

    if (!tx || tx.status !== 'pending') {
      await bot.answerCallbackQuery(callbackQuery.id, {
        text: 'Transaksi ini sudah diproses sebelumnya.',
      });
      return;
    }

    if (CONFIRM_ACTIONS.includes(action)) {
      // Kalau total struk ≠ hitungan bot, user wajib memilih salah satu
      if (action === 'confirm' && tx.validation_status === 'selisih') {
        await bot.answerCallbackQuery(callbackQuery.id, {
          text: 'Pilih dulu total yang benar: total struk atau hitungan bot.',
          show_alert: true,
        });
        return;
      }

      let total = tx.total;
      let validationStatus = tx.validation_status;
      let choiceText = '';
      if (action === 'confirm_printed') {
        total = tx.printed_total;
        validationStatus = 'selisih_pakai_struk';
        choiceText = ` (pakai total struk ${formatRupiah(total)})`;
      } else if (action === 'confirm_computed') {
        total = tx.computed_total;
        validationStatus = 'selisih_pakai_hitungan';
        choiceText = ` (pakai hitungan bot ${formatRupiah(total)})`;
      }

      stage = 'sheets';
      const { startRow } = await appendToSheet({ ...tx, total, validation_status: validationStatus });
      stage = 'db_update';
      await updateTransactionStatus(transactionId, 'confirmed', {
        total,
        validation_status: validationStatus,
        sheet_row: startRow, // persiapan sinkron Sheets ↔ Supabase nanti
      });

      stage = 'reply';
      // Tanpa parse_mode: message.text sudah teks polos, dikirim ulang sebagai Markdown bisa gagal
      await bot.editMessageText(
        `${callbackQuery.message.text}\n\n✅ Tersimpan ke Google Sheets${choiceText}`,
        { chat_id: chatId, message_id: messageId }
      );
      await bot.answerCallbackQuery(callbackQuery.id, { text: 'Tersimpan ✅' });
    } else if (action === 'cancel') {
      stage = 'db_update';
      await updateTransactionStatus(transactionId, 'cancelled');

      stage = 'reply';
      await bot.editMessageText(`${callbackQuery.message.text}\n\n❌ Dibatalkan`, {
        chat_id: chatId,
        message_id: messageId,
      });
      await bot.answerCallbackQuery(callbackQuery.id, { text: 'Dibatalkan' });
    } else if (action === 'edit') {
      // Ganti tombol Simpan/Batal dengan menu pilihan field; teks ringkasan tidak diubah
      stage = 'reply';
      await bot.editMessageReplyMarkup(
        { inline_keyboard: buildEditMenuKeyboard(transactionId) },
        { chat_id: chatId, message_id: messageId }
      );
      await bot.answerCallbackQuery(callbackQuery.id);
    } else if (action === 'edit_field') {
      if (!EDIT_FIELDS[field]) {
        await bot.answerCallbackQuery(callbackQuery.id, { text: 'Field ini tidak bisa diedit.' });
        return;
      }
      stage = 'db_update';
      await startEditSession(callbackQuery.from.id, transactionId, field, messageId);

      stage = 'reply';
      // force_reply: Telegram langsung membuka kolom balasan ke pertanyaan ini
      await bot.sendMessage(chatId, promptText(field, tx), {
        reply_markup: { force_reply: true },
      });
      await bot.answerCallbackQuery(callbackQuery.id);
    } else if (action === 'edit_back') {
      stage = 'reply';
      await bot.editMessageReplyMarkup(
        { inline_keyboard: buildKeyboard(tx) },
        { chat_id: chatId, message_id: messageId }
      );
      await bot.answerCallbackQuery(callbackQuery.id);
    }
  } catch (err) {
    const type = classifyCallbackError(stage, action);
    logError('handleCallback', stage, type, err);

    if (type === 'PARTIAL_SAVE') {
      // Peringatan permanen di chat + hapus tombol, supaya Simpan tidak ditekan lagi
      await bot
        .editMessageText(
          `${callbackQuery.message.text}\n\n⚠️ Sudah tersimpan ke Google Sheets, tapi status belum diperbarui. Jangan tekan Simpan lagi.`,
          { chat_id: chatId, message_id: messageId }
        )
        .catch((editErr) => logError('handleCallback', 'notify_user', 'TELEGRAM_ERROR', editErr));
    }

    await bot
      .answerCallbackQuery(callbackQuery.id, {
        text: CALLBACK_ERROR_MESSAGES[type],
        show_alert: true,
      })
      .catch((ansErr) => logError('handleCallback', 'notify_user', 'TELEGRAM_ERROR', ansErr));
  }
}

module.exports = { handleCallback };
