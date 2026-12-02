const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error('SUPABASE_URL atau SUPABASE_KEY belum diset di .env');
}

const supabase = createClient(supabaseUrl, supabaseKey);

/**
 * Simpan hasil ekstraksi struk sebagai transaksi baru dengan status "pending".
 * @param {string} telegramUserId
 * @param {object} extracted - hasil parsing dari Gemini (extractReceipt)
 * @param {object} validation - hasil validateReceipt
 * @returns {Promise<object>} row yang baru dibuat (termasuk id)
 */
async function createPendingTransaction(telegramUserId, extracted, validation) {
  const { data, error } = await supabase
    .from('transactions')
    .insert({
      telegram_user_id: String(telegramUserId),
      store_name: extracted.store_name || null,
      transaction_date: extracted.transaction_date || null,
      items: extracted.items || [],
      subtotal: extracted.subtotal ?? null,
      adjustments: extracted.adjustments || [],
      discount: validation.discount_total,
      tax: validation.tax_total,
      // total = total final yang dipakai; null kalau ada selisih dan user belum memilih
      total: validation.final_total,
      printed_total: validation.printed_total,
      computed_total: validation.computed_total,
      validation_status: validation.status,
      validation_notes: validation.notes.length > 0 ? validation.notes.join('\n') : null,
      status: 'pending',
    })
    .select()
    .single();

  if (error) throw error;
  return data;
}

/**
 * Ambil satu transaksi berdasarkan id.
 */
async function getTransactionById(id) {
  const { data, error } = await supabase
    .from('transactions')
    .select('*')
    .eq('id', id)
    .single();

  if (error) throw error;
  return data;
}

/**
 * Update status transaksi (confirmed / cancelled).
 * @param {object} [extraFields] - kolom lain yang ikut diupdate, mis. { total, validation_status }
 */
async function updateTransactionStatus(id, status, extraFields = {}) {
  const { data, error } = await supabase
    .from('transactions')
    .update({ ...extraFields, status })
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;
  return data;
}

/**
 * Ubah kolom transaksi, HANYA kalau statusnya masih "pending".
 * @returns {Promise<object|null>} row terbaru, atau null kalau transaksi sudah disimpan/dibatalkan
 */
async function updatePendingTransaction(id, fields) {
  const { data, error } = await supabase
    .from('transactions')
    .update(fields)
    .eq('id', id)
    .eq('status', 'pending')
    .select()
    .maybeSingle();

  if (error) throw error;
  return data;
}

// ===== Sesi edit: "user X sedang mengedit field Y di transaksi Z" =====

/**
 * Mulai (atau timpa) sesi edit milik user. Satu user hanya punya satu sesi aktif.
 * @param {number} summaryMessageId - pesan ringkasan yang tombolnya ditekan, supaya nanti bisa dirapikan
 * @param {number} promptMessageId - pesan pertanyaan bot, supaya bisa dihapus kalau user pindah field
 */
async function startEditSession(telegramUserId, transactionId, field, summaryMessageId, promptMessageId) {
  const { error } = await supabase.from('edit_sessions').upsert({
    telegram_user_id: String(telegramUserId),
    transaction_id: transactionId,
    field,
    summary_message_id: summaryMessageId,
    prompt_message_id: promptMessageId,
    created_at: new Date().toISOString(),
  });
  if (error) throw error;
}

/** @returns {Promise<object|null>} sesi aktif, atau null kalau user tidak sedang mengedit */
async function getEditSession(telegramUserId) {
  const { data, error } = await supabase
    .from('edit_sessions')
    .select('*')
    .eq('telegram_user_id', String(telegramUserId))
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function clearEditSession(telegramUserId) {
  const { error } = await supabase
    .from('edit_sessions')
    .delete()
    .eq('telegram_user_id', String(telegramUserId));
  if (error) throw error;
}

/**
 * Hapus semua sesi edit untuk satu transaksi (dipakai saat Simpan/Batal).
 * @returns {Promise<object[]>} sesi yang terhapus, supaya pertanyaannya bisa dihapus dari chat
 */
async function deleteEditSessionsForTransaction(transactionId) {
  const { data, error } = await supabase
    .from('edit_sessions')
    .delete()
    .eq('transaction_id', transactionId)
    .select();
  if (error) throw error;
  return data || [];
}

/**
 * Hapus sesi edit yang dibuat sebelum `cutoff`.
 * @param {Date} cutoff
 * @returns {Promise<object[]>} sesi yang terhapus
 */
async function deleteExpiredEditSessions(cutoff) {
  const { data, error } = await supabase
    .from('edit_sessions')
    .delete()
    .lt('created_at', cutoff.toISOString())
    .select();
  if (error) throw error;
  return data || [];
}

module.exports = {
  supabase,
  createPendingTransaction,
  getTransactionById,
  updateTransactionStatus,
  updatePendingTransaction,
  startEditSession,
  getEditSession,
  clearEditSession,
  deleteEditSessionsForTransaction,
  deleteExpiredEditSessions,
};
