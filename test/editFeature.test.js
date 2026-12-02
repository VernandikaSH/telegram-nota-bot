const test = require('node:test');
const assert = require('node:assert/strict');

// Nilai palsu supaya modul bisa di-require tanpa .env (tidak ada koneksi sungguhan yang dibuat)
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

// ===== Supabase palsu (di memori) =====
// Diganti SEBELUM editHandler/callbackHandler di-require, karena keduanya mengambil fungsi
// dari supabaseClient saat pertama kali dimuat.
const db = require('../src/db/supabaseClient');
const store = { tx: new Map(), sessions: new Map() };
db.getTransactionById = async (id) => (store.tx.has(id) ? { ...store.tx.get(id) } : null);
db.updatePendingTransaction = async (id, fields) => {
  const tx = store.tx.get(id);
  if (!tx || tx.status !== 'pending') return null;
  Object.assign(tx, fields);
  return { ...tx };
};
db.startEditSession = async (userId, transactionId, field, summaryMessageId) => {
  store.sessions.set(String(userId), {
    telegram_user_id: String(userId),
    transaction_id: transactionId,
    field,
    summary_message_id: summaryMessageId,
  });
};
db.getEditSession = async (userId) => store.sessions.get(String(userId)) ?? null;
db.clearEditSession = async (userId) => {
  store.sessions.delete(String(userId));
};

const { parseEditValue, handleEditReply } = require('../src/handlers/editHandler');
const { handleCallback } = require('../src/handlers/callbackHandler');
const { buildKeyboard, buildSummaryText } = require('../src/handlers/photoHandler');
const { asText, cellRef } = require('../src/sheets/appendToSheet');

// ===== Bot Telegram palsu =====
function makeFakeBot() {
  const calls = [];
  const record = (name) => async (...args) => {
    calls.push({ name, args });
    return { message_id: 100 + calls.length };
  };
  return {
    calls,
    sendMessage: record('sendMessage'),
    editMessageReplyMarkup: record('editMessageReplyMarkup'),
    editMessageText: record('editMessageText'),
    answerCallbackQuery: record('answerCallbackQuery'),
    sent: () => calls.filter((c) => c.name === 'sendMessage'),
  };
}

const USER_ID = 2;
const CHAT_ID = 1;
const SUMMARY_MSG_ID = 10;

const callback = (data) => ({
  id: 'q1',
  data,
  from: { id: USER_ID },
  message: { chat: { id: CHAT_ID }, message_id: SUMMARY_MSG_ID, text: 'ringkasan lama' },
});
const textMsg = (text) => ({ chat: { id: CHAT_ID }, from: { id: USER_ID }, text });

function seedTx(overrides = {}) {
  store.tx.clear();
  store.sessions.clear();
  const tx = {
    id: 1,
    status: 'pending',
    store_name: 'INDOMARET',
    transaction_date: '2026-12-01',
    items: [],
    subtotal: null,
    adjustments: [],
    total: null,
    printed_total: 6000,
    computed_total: 7000,
    validation_status: 'selisih',
    validation_notes: null,
    user_note: null,
    ...overrides,
  };
  store.tx.set(1, tx);
  return tx;
}

const flatButtons = (keyboard) => keyboard.flat().map((b) => b.callback_data);

// ===== parseEditValue =====

test('parseEditValue: total menerima berbagai format rupiah', () => {
  for (const input of ['75400', '75.400', 'Rp 75.400', 'rp75,400', ' 75 400 ']) {
    assert.deepEqual(parseEditValue('total', input), {
      ok: true,
      fields: { total: 75400, validation_status: 'diedit_user' },
    }, input);
  }
  assert.equal(parseEditValue('total', '1.250.000').fields.total, 1250000);
});

test('parseEditValue: total menolak sen, nol, dan teks', () => {
  for (const input of ['75.400,50', '75,4', '0', 'tujuh puluh', '', '-5000']) {
    assert.equal(parseEditValue('total', input).ok, false, input);
  }
});

test('parseEditValue: tanggal berbagai format → YYYY-MM-DD', () => {
  const cases = {
    '01/12/2026': '2026-12-01',
    '1-12-26': '2026-12-01',
    '01.12.2026': '2026-12-01',
    '2026-12-1': '2026-12-01',
    '29/02/2028': '2028-02-29', // tahun kabisat
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.deepEqual(parseEditValue('transaction_date', input), {
      ok: true,
      fields: { transaction_date: expected },
    }, input);
  }
});

test('parseEditValue: tanggal mustahil ditolak', () => {
  for (const input of ['31/02/2026', '29/02/2026', '13/13/2026', 'kemarin', '2026/12/01']) {
    assert.equal(parseEditValue('transaction_date', input).ok, false, input);
  }
});

test('parseEditValue: nama toko & catatan', () => {
  assert.deepEqual(parseEditValue('store_name', '  Alfamart  '), { ok: true, fields: { store_name: 'Alfamart' } });
  assert.equal(parseEditValue('store_name', '   ').ok, false);
  assert.equal(parseEditValue('store_name', 'x'.repeat(101)).ok, false);

  assert.deepEqual(parseEditValue('user_note', 'belanja kantor'), { ok: true, fields: { user_note: 'belanja kantor' } });
  assert.deepEqual(parseEditValue('user_note', '-'), { ok: true, fields: { user_note: null } });
  assert.equal(parseEditValue('user_note', 'x'.repeat(501)).ok, false);

  assert.equal(parseEditValue('items', 'apa saja').ok, false);
});

// ===== Tombol & ringkasan =====

test('buildKeyboard: tombol Edit ada di struk normal dan struk selisih', () => {
  assert.deepEqual(flatButtons(buildKeyboard({ id: 5, validation_status: 'ok' })), [
    'confirm:5',
    'cancel:5',
    'edit:5',
  ]);
  assert.deepEqual(flatButtons(buildKeyboard({ id: 5, validation_status: 'selisih', printed_total: 1, computed_total: 2 })), [
    'confirm_printed:5',
    'confirm_computed:5',
    'edit:5',
    'cancel:5',
  ]);
});

test('buildSummaryText: total diedit & catatan user tampil (karakter Markdown di-escape)', () => {
  const text = buildSummaryText({
    store_name: 'Toko',
    transaction_date: '2026-12-01',
    items: [],
    subtotal: null,
    adjustments: [],
    total: 75400,
    validation_status: 'diedit_user',
    user_note: 'beli_untuk *kantor*',
  });
  assert.match(text, /\*Total \(diisi manual\): Rp75\.400\*/);
  assert.match(text, /✏️ Total diisi manual\./);
  assert.match(text, /🗒️ Catatan Anda: beli\\_untuk \\\*kantor\\\*/);
});

// ===== Alur lengkap di Telegram =====

test('Alur edit total: Edit → Total → ketik salah → ketik benar → ringkasan baru', async () => {
  seedTx();
  const bot = makeFakeBot();

  // 1. Tekan ✏️ Edit → tombol berganti jadi menu field
  await handleCallback(bot, callback('edit:1'));
  const menu = bot.calls.find((c) => c.name === 'editMessageReplyMarkup');
  assert.ok(flatButtons(menu.args[0].inline_keyboard).includes('edit_field:1:total'));
  assert.equal(menu.args[1].message_id, SUMMARY_MSG_ID);

  // 2. Pilih 💰 Total → sesi tercatat, bot bertanya dengan force_reply
  await handleCallback(bot, callback('edit_field:1:total'));
  assert.deepEqual(store.sessions.get(String(USER_ID)), {
    telegram_user_id: String(USER_ID),
    transaction_id: 1,
    field: 'total',
    summary_message_id: SUMMARY_MSG_ID,
  });
  const prompt = bot.sent().at(-1);
  assert.match(prompt.args[1], /Kirim total yang benar/);
  assert.equal(prompt.args[2].reply_markup.force_reply, true);

  // 3. Ketikan salah → dijelaskan, sesi tetap aktif, data tidak berubah
  await handleEditReply(bot, textMsg('tujuh puluh ribu'));
  assert.match(bot.sent().at(-1).args[1], /Total harus angka rupiah/);
  assert.ok(store.sessions.has(String(USER_ID)));
  assert.equal(store.tx.get(1).total, null);

  // 4. Ketikan benar → tersimpan, sesi selesai, tombol lama dihapus, ringkasan baru dikirim
  await handleEditReply(bot, textMsg('Rp 75.400'));
  assert.equal(store.tx.get(1).total, 75400);
  assert.equal(store.tx.get(1).validation_status, 'diedit_user');
  assert.equal(store.sessions.has(String(USER_ID)), false);

  const removed = bot.calls.filter((c) => c.name === 'editMessageReplyMarkup').at(-1);
  assert.deepEqual(removed.args[0], { inline_keyboard: [] });
  assert.equal(removed.args[1].message_id, SUMMARY_MSG_ID);

  const summary = bot.sent().at(-1);
  assert.match(summary.args[1], /Total \(diisi manual\): Rp75\.400/);
  // Sudah bukan "selisih" lagi → tombol Simpan biasa
  assert.deepEqual(flatButtons(summary.args[2].reply_markup.inline_keyboard), ['confirm:1', 'cancel:1', 'edit:1']);
});

test('Catatan: isi lalu hapus dengan "-"', async () => {
  seedTx({ validation_status: 'ok', total: 5000 });
  const bot = makeFakeBot();

  await handleCallback(bot, callback('edit_field:1:user_note'));
  await handleEditReply(bot, textMsg('untuk arisan'));
  assert.equal(store.tx.get(1).user_note, 'untuk arisan');
  assert.match(bot.sent().at(-1).args[1], /Catatan Anda: untuk arisan/);

  await handleCallback(bot, callback('edit_field:1:user_note'));
  assert.match(bot.sent().at(-1).args[1], /Catatan sekarang: untuk arisan/);
  await handleEditReply(bot, textMsg('-'));
  assert.equal(store.tx.get(1).user_note, null);
  // Status validasi tidak berubah kalau yang diedit bukan total
  assert.equal(store.tx.get(1).validation_status, 'ok');
});

test('Ketik "batal" → sesi dihapus, data tidak berubah', async () => {
  seedTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:store_name'));
  await handleEditReply(bot, textMsg('Batal'));
  assert.equal(store.sessions.has(String(USER_ID)), false);
  assert.equal(store.tx.get(1).store_name, 'INDOMARET');
  assert.match(bot.sent().at(-1).args[1], /Edit dibatalkan/);
});

test('Kembali → tombol semula dipulihkan', async () => {
  seedTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_back:1'));
  const restored = bot.calls.find((c) => c.name === 'editMessageReplyMarkup');
  assert.deepEqual(flatButtons(restored.args[0].inline_keyboard), [
    'confirm_printed:1',
    'confirm_computed:1',
    'edit:1',
    'cancel:1',
  ]);
});

test('Pesan teks biasa tanpa sesi edit → diabaikan', async () => {
  seedTx();
  const bot = makeFakeBot();
  await handleEditReply(bot, textMsg('halo bot'));
  assert.equal(bot.calls.length, 0);
});

test('Transaksi sudah disimpan → tombol Edit ditolak', async () => {
  seedTx({ status: 'confirmed' });
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit:1'));
  assert.equal(bot.calls.length, 1);
  assert.match(bot.calls[0].args[1].text, /sudah diproses/);
});

test('Simpan ditekan saat pertanyaan edit masih terbuka → ketikan berikutnya tidak mengubah data', async () => {
  seedTx({ validation_status: 'ok', total: 5000 });
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:total'));
  store.tx.get(1).status = 'confirmed'; // seolah Simpan ditekan di sela-sela

  await handleEditReply(bot, textMsg('9000'));
  assert.equal(store.tx.get(1).total, 5000);
  assert.equal(store.sessions.has(String(USER_ID)), false);
  assert.match(bot.sent().at(-1).args[1], /sudah disimpan atau dibatalkan/);
});

// ===== Penulisan ke Google Sheets =====

test('asText: teks yang bisa dianggap rumus diberi awalan petik', () => {
  assert.equal(asText('=IMPORTXML("x")'), `'=IMPORTXML("x")`);
  assert.equal(asText('+62812'), `'+62812`);
  assert.equal(asText('-diskon'), `'-diskon`);
  assert.equal(asText('@toko'), `'@toko`);
  assert.equal(asText('Indomaret'), 'Indomaret');
  assert.equal(asText(null), '');
});

test('cellRef: rumus rujukan aman untuk nama sheet berspasi/berpetik', () => {
  assert.equal(cellRef('Sheet1', 'D15'), `=IF('Sheet1'!D15="","",'Sheet1'!D15)`);
  assert.equal(cellRef("Nota Bu'Ani", 'B2'), `=IF('Nota Bu''Ani'!B2="","",'Nota Bu''Ani'!B2)`);
});
