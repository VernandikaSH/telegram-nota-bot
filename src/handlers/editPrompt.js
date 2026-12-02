const { getEditSession, startEditSession } = require('../db/supabaseClient');

/**
 * Kirim pertanyaan edit ke user dan catat sesi editnya. Mencegah tombol "dispam":
 * - tombol yang sama ditekan lagi saat pertanyaannya masih terbuka → tidak kirim pesan baru
 * - pindah ke field lain → pertanyaan lama dihapus, jadi hanya ada satu pertanyaan aktif di chat
 *
 * @param {number} transactionId
 * @param {string} field - mis. "total", "item_amount:3", "item_add"
 * @param {string} text - isi pertanyaan
 */
async function openEditPrompt(bot, callbackQuery, transactionId, field, text) {
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id;

  const existing = await getEditSession(userId);
  if (existing && Number(existing.transaction_id) === Number(transactionId) && existing.field === field) {
    await bot.answerCallbackQuery(callbackQuery.id, { text: 'Ketik jawabannya di chat ya 👇' });
    return;
  }
  if (existing && existing.prompt_message_id) {
    await bot.deleteMessage(chatId, existing.prompt_message_id).catch(() => {});
  }

  // force_reply: Telegram langsung membuka kolom balasan ke pertanyaan ini
  const prompt = await bot.sendMessage(chatId, text, { reply_markup: { force_reply: true } });
  try {
    await startEditSession(userId, transactionId, field, callbackQuery.message.message_id, prompt.message_id);
  } catch (err) {
    // Jangan tinggalkan pertanyaan yang jawabannya tidak akan diproses
    await bot.deleteMessage(chatId, prompt.message_id).catch(() => {});
    throw err;
  }
  await bot.answerCallbackQuery(callbackQuery.id);
}

module.exports = { openEditPrompt };
