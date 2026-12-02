const {
  getEditSession,
  startEditSession,
  deleteEditSessionsForTransaction,
  deleteExpiredEditSessions,
} = require('../db/supabaseClient');

// Pertanyaan edit yang tidak dijawab selama ini dianggap terbengkalai
const EDIT_SESSION_TTL_MS = 60 * 60 * 1000;

/** Sesi tanpa created_at yang terbaca dianggap belum kedaluwarsa (jangan menghapus karena data aneh) */
function isSessionExpired(session, now = Date.now()) {
  const created = Date.parse(session && session.created_at);
  return Number.isFinite(created) && now - created > EDIT_SESSION_TTL_MS;
}

/** Hapus pesan pertanyaan milik sesi-sesi ini. Gagal per pesan diabaikan (mis. pesan > 48 jam). */
async function deletePrompts(bot, sessions, chatIdOf) {
  for (const s of sessions) {
    if (s.prompt_message_id) {
      await bot.deleteMessage(chatIdOf(s), s.prompt_message_id).catch(() => {});
    }
  }
}

/**
 * Kirim pertanyaan edit ke user dan catat sesi editnya. Mencegah tombol "dispam":
 * - tombol yang sama ditekan lagi saat pertanyaannya masih terbuka → tidak kirim pesan baru
 * - pindah ke field lain (atau sesi lama sudah kedaluwarsa) → pertanyaan lama dihapus,
 *   jadi hanya ada satu pertanyaan aktif di chat
 *
 * @param {number} transactionId
 * @param {string} field - mis. "total", "item_amount:3", "item_add"
 * @param {string} text - isi pertanyaan
 */
async function openEditPrompt(bot, callbackQuery, transactionId, field, text) {
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id;

  const existing = await getEditSession(userId);
  const sameQuestion =
    existing &&
    !isSessionExpired(existing) &&
    Number(existing.transaction_id) === Number(transactionId) &&
    existing.field === field;
  if (sameQuestion) {
    await bot.answerCallbackQuery(callbackQuery.id, { text: 'Ketik jawabannya di chat ya 👇' });
    return;
  }
  if (existing) await deletePrompts(bot, [existing], () => chatId);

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

/**
 * Tutup semua sesi edit milik satu transaksi, beserta pertanyaannya di chat.
 * Dipanggil saat transaksi disimpan atau dibatalkan.
 */
async function closeEditSessionsForTransaction(bot, chatId, transactionId) {
  const removed = await deleteEditSessionsForTransaction(transactionId);
  await deletePrompts(bot, removed, () => chatId);
}

/**
 * Hapus sesi edit yang sudah kedaluwarsa, beserta pertanyaannya di chat.
 * Di chat pribadi dengan bot, id chat = id user Telegram.
 * @returns {Promise<number>} jumlah sesi yang dihapus
 */
async function cleanupExpiredEditSessions(bot, now = Date.now()) {
  const removed = await deleteExpiredEditSessions(new Date(now - EDIT_SESSION_TTL_MS));
  await deletePrompts(bot, removed, (s) => s.telegram_user_id);
  return removed.length;
}

module.exports = {
  EDIT_SESSION_TTL_MS,
  isSessionExpired,
  openEditPrompt,
  closeEditSessionsForTransaction,
  cleanupExpiredEditSessions,
};
