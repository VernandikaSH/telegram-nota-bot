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

module.exports = {
  supabase,
  createPendingTransaction,
  getTransactionById,
  updateTransactionStatus,
};
