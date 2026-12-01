const {
  getTransactionById,
  updateTransactionStatus,
} = require('../db/supabaseClient');
const { appendToSheet } = require('../sheets/appendToSheet');
const { logError } = require('./photoHandler');

// Pesan pop-up (maks. 200 karakter, batas Telegram)
const CALLBACK_ERROR_MESSAGES = {
  DB_ERROR: '⚠️ Server database sedang bermasalah. Coba lagi nanti ya.',
  SHEETS_ERROR: '⚠️ Gagal menyimpan ke Google Sheets. Data BELUM tersimpan, silakan tekan Simpan lagi nanti.',
  PARTIAL_SAVE:
    '⚠️ Data SUDAH tersimpan ke Google Sheets, tapi status gagal diperbarui. Jangan tekan Simpan lagi supaya tidak dobel.',
  REPLY_ERROR: 'Transaksi sudah diproses, tapi tampilan pesan gagal diperbarui.',
};

function classifyCallbackError(stage, action) {
  if (stage === 'sheets') return 'SHEETS_ERROR';
  if (stage === 'db_update' && action === 'confirm') return 'PARTIAL_SAVE';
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
  const data = callbackQuery.data; // format: "confirm:<id>" atau "cancel:<id>"

  const [action, idStr] = data.split(':');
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

    if (action === 'confirm') {
      stage = 'sheets';
      await appendToSheet(tx);
      stage = 'db_update';
      await updateTransactionStatus(transactionId, 'confirmed');

      stage = 'reply';
      await bot.editMessageText(
        `${callbackQuery.message.text}\n\n✅ *Tersimpan ke Google Sheets*`,
        {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: 'Markdown',
        }
      );
      await bot.answerCallbackQuery(callbackQuery.id, { text: 'Tersimpan ✅' });
    } else if (action === 'cancel') {
      stage = 'db_update';
      await updateTransactionStatus(transactionId, 'cancelled');

      stage = 'reply';
      await bot.editMessageText(
        `${callbackQuery.message.text}\n\n❌ *Dibatalkan*`,
        {
          chat_id: chatId,
          message_id: messageId,
          parse_mode: 'Markdown',
        }
      );
      await bot.answerCallbackQuery(callbackQuery.id, { text: 'Dibatalkan' });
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
