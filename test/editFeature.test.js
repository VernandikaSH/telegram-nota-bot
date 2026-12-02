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
db.startEditSession = async (userId, transactionId, field, summaryMessageId, promptMessageId) => {
  if (store.failNextSession) {
    store.failNextSession = false;
    throw new Error('column prompt_message_id does not exist');
  }
  store.sessions.set(String(userId), {
    telegram_user_id: String(userId),
    transaction_id: transactionId,
    field,
    summary_message_id: summaryMessageId,
    prompt_message_id: promptMessageId,
    created_at: new Date().toISOString(),
  });
};
db.getEditSession = async (userId) => store.sessions.get(String(userId)) ?? null;
db.clearEditSession = async (userId) => {
  store.sessions.delete(String(userId));
};
db.updateTransactionStatus = async (id, status, extraFields = {}) => {
  const tx = store.tx.get(id);
  Object.assign(tx, extraFields, { status });
  return { ...tx };
};
/** Hapus sesi yang cocok dengan `match`, kembalikan yang terhapus (seperti .delete().select()) */
const deleteSessionsWhere = (match) => {
  const removed = [...store.sessions.values()].filter(match);
  removed.forEach((s) => store.sessions.delete(s.telegram_user_id));
  return removed;
};
db.deleteEditSessionsForTransaction = async (transactionId) => {
  if (store.failNextClose) {
    store.failNextClose = false;
    throw new Error('supabase down');
  }
  return deleteSessionsWhere((s) => s.transaction_id === transactionId);
};
db.deleteExpiredEditSessions = async (cutoff) =>
  deleteSessionsWhere((s) => Date.parse(s.created_at) < cutoff.getTime());

// ===== Google Sheets palsu =====
// Diganti SEBELUM callbackHandler di-require, alasannya sama dengan Supabase palsu di atas.
const sheetsModule = require('../src/sheets/appendToSheet');
sheetsModule.appendToSheet = async () => {
  store.sheetWrites = (store.sheetWrites || 0) + 1;
  return { startRow: 10 };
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
    deleteMessage: record('deleteMessage'),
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
  const { prompt_message_id: promptId, created_at: _createdAt, ...session } = store.sessions.get(String(USER_ID));
  assert.deepEqual(session, {
    telegram_user_id: String(USER_ID),
    transaction_id: 1,
    field: 'total',
    summary_message_id: SUMMARY_MSG_ID,
  });
  assert.equal(typeof promptId, 'number');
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

// ===================================================================
// ===== Tahap 2: edit item =====
// ===================================================================

const { parseRupiah, parseQtyPrice } = require('../src/validation/parseInput');
const { parseNewItem, parseItemEdit, revalidate, buildItemListKeyboard } = require('../src/handlers/itemEditHandler');

const it2 = (name, qty, price, line_total) => ({ type: 'item', name, qty, price, line_total });

/** Struk "2rb + 5rb tapi total tercetak 6rb" → selisih. Item B sebenarnya 4rb. */
function seedItemsTx(overrides = {}) {
  return seedTx({
    items: [it2('A', 1, 2000, 2000), it2('B', 1, 5000, 5000)],
    printed_total: 6000,
    computed_total: 7000,
    total: null,
    validation_status: 'selisih',
    ...overrides,
  });
}

// ----- Pembaca input -----

test('parseRupiah: opsi nol & minus', () => {
  assert.equal(parseRupiah('0'), null);
  assert.equal(parseRupiah('0', { allowZero: true }), 0);
  assert.equal(parseRupiah('-800'), null);
  assert.equal(parseRupiah('-800', { allowNegative: true }), -800);
  assert.equal(parseRupiah('-Rp 1.500', { allowNegative: true }), -1500);
  assert.equal(parseRupiah('Rp 75.400'), 75400);
});

test('parseQtyPrice: berbagai penulisan qty × harga', () => {
  assert.deepEqual(parseQtyPrice('2 x 5.500'), { qty: 2, price: 5500, line_total: 11000 });
  assert.deepEqual(parseQtyPrice('2x5500'), { qty: 2, price: 5500, line_total: 11000 });
  assert.deepEqual(parseQtyPrice('3 @ 3.190'), { qty: 3, price: 3190, line_total: 9570 });
  assert.deepEqual(parseQtyPrice('0,512 x 25.000'), { qty: 0.512, price: 25000, line_total: 12800 });
  assert.equal(parseQtyPrice('5500'), null);
  assert.equal(parseQtyPrice('0 x 5500'), null);
});

test('parseNewItem: "nama : jumlah" dan "nama : qty x harga"', () => {
  assert.deepEqual(parseNewItem('Aqua 600ml : 3.500'), {
    ok: true,
    item: { type: 'item', name: 'Aqua 600ml', qty: 1, price: 3500, line_total: 3500, added_by_user: true },
  });
  assert.deepEqual(parseNewItem('Aqua 600ml : 2 x 3.500'), {
    ok: true,
    item: { type: 'item', name: 'Aqua 600ml', qty: 2, price: 3500, line_total: 7000, added_by_user: true },
  });
  // Titik dua terakhir yang dipakai sebagai pemisah
  assert.equal(parseNewItem('Kopi 2:1 : 5.000').item.name, 'Kopi 2:1');
  for (const bad of ['Aqua 3500', ': 3500', 'Aqua :', 'Aqua : abc']) {
    assert.equal(parseNewItem(bad).ok, false, bad);
  }
});

test('parseItemEdit: diskon/batal selalu negatif, qty × harga hanya untuk barang', () => {
  const disc = { type: 'item_discount', name: 'Disc.', qty: null, price: null, line_total: -800 };
  assert.equal(parseItemEdit('amount', '500', disc).item.line_total, -500);
  assert.equal(parseItemEdit('amount', '-500', disc).item.line_total, -500);
  assert.equal(parseItemEdit('qtyprice', '2 x 500', disc).ok, false);

  const item = it2('A', 1, 2000, 2000);
  assert.equal(parseItemEdit('amount', '0', item).item.line_total, 0); // barang gratis boleh
  assert.equal(parseItemEdit('amount', '-500', item).ok, false);
  assert.deepEqual(parseItemEdit('qtyprice', '3 x 2.000', item).item, it2('A', 3, 2000, 6000));
  assert.equal(parseItemEdit('name', '  ', item).ok, false);
});

// ----- Validasi ulang -----

test('revalidate: memperbaiki item yang salah baca → selisih jadi cocok', () => {
  const tx = seedItemsTx();
  const fields = revalidate(tx, [it2('A', 1, 2000, 2000), it2('B', 1, 4000, 4000)]);
  assert.equal(fields.validation_status, 'ok');
  assert.equal(fields.total, 6000);
  assert.equal(fields.computed_total, 6000);
  assert.equal(fields.validation_notes, null);
});

test('revalidate: total yang diisi manual tidak ditimpa', () => {
  const tx = seedItemsTx({ total: 9999, validation_status: 'diedit_user' });
  const fields = revalidate(tx, [it2('A', 1, 2000, 2000), it2('B', 1, 4000, 4000)]);
  assert.equal('total' in fields, false);
  assert.equal('validation_status' in fields, false);
  assert.equal(fields.computed_total, 6000);
  assert.match(fields.validation_notes, /Hitungan bot dari item sekarang Rp6\.000/);
});

// ----- Alur di Telegram -----

test('Menu edit punya tombol 🧾 Item → daftar item', async () => {
  seedItemsTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit:1'));
  assert.ok(flatButtons(bot.calls[0].args[0].inline_keyboard).includes('edit_items:1:0'));

  await handleCallback(bot, callback('edit_items:1:0'));
  const list = bot.calls.filter((c) => c.name === 'editMessageReplyMarkup').at(-1).args[0].inline_keyboard;
  assert.deepEqual(flatButtons(list), ['item_pick:1:0', 'item_pick:1:1', 'item_add:1', 'edit:1']);
  assert.equal(list[1][0].text, '2. B · Rp5.000');
});

test('Daftar item lebih dari 8 → dibagi per halaman', () => {
  const items = Array.from({ length: 10 }, (_, i) => it2(`Item ${i + 1}`, 1, 1000, 1000));
  const page0 = flatButtons(buildItemListKeyboard({ id: 1, items }, 0));
  assert.equal(page0.filter((d) => d.startsWith('item_pick')).length, 8);
  assert.ok(page0.includes('edit_items:1:1'));
  assert.ok(!page0.includes('edit_items:1:-1'));

  const page1 = flatButtons(buildItemListKeyboard({ id: 1, items }, 1));
  assert.deepEqual(page1.filter((d) => d.startsWith('item_pick')), ['item_pick:1:8', 'item_pick:1:9']);
  assert.ok(page1.includes('edit_items:1:0'));
});

test('Alur edit jumlah item: pilih item → Jumlah → ketik → selisih jadi cocok', async () => {
  seedItemsTx();
  const bot = makeFakeBot();

  await handleCallback(bot, callback('item_pick:1:1'));
  const menu = bot.calls.find((c) => c.name === 'editMessageReplyMarkup').args[0].inline_keyboard;
  assert.deepEqual(flatButtons(menu), [
    'item_field:1:1:name',
    'item_field:1:1:amount',
    'item_field:1:1:qtyprice',
    'item_del:1:1',
    'edit_items:1:0',
  ]);
  assert.match(bot.calls.find((c) => c.name === 'answerCallbackQuery').args[1].text, /Item 2: B/);

  await handleCallback(bot, callback('item_field:1:1:amount'));
  assert.equal(store.sessions.get(String(USER_ID)).field, 'item_amount:1');
  assert.match(bot.sent().at(-1).args[1], /Jumlah sekarang: Rp5\.000/);

  await handleEditReply(bot, textMsg('4.000'));
  const tx = store.tx.get(1);
  assert.equal(tx.items[1].line_total, 4000);
  assert.equal(tx.validation_status, 'ok');
  assert.equal(tx.total, 6000);
  assert.equal(store.sessions.has(String(USER_ID)), false);

  const summary = bot.sent().at(-1);
  assert.match(summary.args[1], /✅ Total cocok/);
  assert.deepEqual(flatButtons(summary.args[2].reply_markup.inline_keyboard), ['confirm:1', 'cancel:1', 'edit:1']);
});

test('Edit qty × harga → jumlah dihitung otomatis', async () => {
  seedItemsTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('item_field:1:0:qtyprice'));
  await handleEditReply(bot, textMsg('2 x 500'));
  assert.deepEqual(store.tx.get(1).items[0], it2('A', 2, 500, 1000));
});

test('Tambah item', async () => {
  seedItemsTx({ printed_total: 10500 });
  const bot = makeFakeBot();
  await handleCallback(bot, callback('item_add:1'));
  assert.match(bot.sent().at(-1).args[1], /nama : jumlah/);

  await handleEditReply(bot, textMsg('Aqua : 3.500'));
  const tx = store.tx.get(1);
  assert.equal(tx.items.length, 3);
  assert.equal(tx.items[2].name, 'Aqua');
  assert.equal(tx.validation_status, 'ok'); // 2.000 + 5.000 + 3.500 = 10.500
});

// ----- Penanda item tambahan -----

test('Item tambahan: catatan, ringkasan, dan daftar item memberi tanda', async () => {
  // Kasus dari tes manual: subtotal tercetak 130.650, total tidak terlihat, lalu tambah Aqua 3 x 1000
  seedItemsTx({
    items: [it2('Belanja', 1, 130650, 130650)],
    subtotal: 130650,
    printed_total: null,
    validation_status: 'total_dihitung_bot',
  });
  const bot = makeFakeBot();
  await handleCallback(bot, callback('item_add:1'));
  await handleEditReply(bot, textMsg('Aqua : 3 x 1000'));

  const tx = store.tx.get(1);
  assert.equal(tx.items[1].added_by_user, true);
  assert.match(tx.validation_notes, /Subtotal tercetak Rp130\.650, tapi jumlah baris item Rp133\.650/);
  assert.match(tx.validation_notes, /Termasuk 1 item tambahan dari user/);

  assert.match(bot.sent().at(-1).args[1], /• Aqua \(tambahan\) — 3 × Rp1\.000 = Rp3\.000/);
  assert.equal(buildItemListKeyboard(tx, 0)[1][0].text, '2. ➕ Aqua · Rp3.000');

  // Mengedit item tambahan tidak menghilangkan tandanya
  await handleCallback(bot, callback('item_field:1:1:name'));
  await handleEditReply(bot, textMsg('Aqua 600ml'));
  assert.equal(store.tx.get(1).items[1].added_by_user, true);
});

// ----- Tombol edit tidak bisa "dispam" -----

test('Tombol yang sama ditekan lagi → tidak kirim pertanyaan baru', async () => {
  seedTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:total'));
  await handleCallback(bot, callback('edit_field:1:total'));
  await handleCallback(bot, callback('edit_field:1:total'));

  assert.equal(bot.sent().length, 1);
  const toasts = bot.calls.filter((c) => c.name === 'answerCallbackQuery').slice(1);
  assert.equal(toasts.length, 2);
  toasts.forEach((t) => assert.match(t.args[1].text, /Ketik jawabannya di chat/));
});

test('Pindah ke field lain → pertanyaan lama dihapus, hanya satu pertanyaan aktif', async () => {
  seedItemsTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:store_name'));
  const firstPromptId = store.sessions.get(String(USER_ID)).prompt_message_id;

  await handleCallback(bot, callback('edit_field:1:total'));
  const deleted = bot.calls.filter((c) => c.name === 'deleteMessage');
  assert.deepEqual(deleted.map((c) => c.args), [[CHAT_ID, firstPromptId]]);
  assert.equal(store.sessions.get(String(USER_ID)).field, 'total');

  // Berlaku juga antar tombol item: Jumlah item 2 → Nama item 1 → Tambah item
  await handleCallback(bot, callback('item_field:1:1:amount'));
  await handleCallback(bot, callback('item_field:1:1:amount')); // ditekan lagi → diabaikan
  await handleCallback(bot, callback('item_field:1:0:name'));
  await handleCallback(bot, callback('item_add:1'));
  assert.equal(bot.calls.filter((c) => c.name === 'deleteMessage').length, 4);
  assert.equal(bot.sent().length, 5);
  assert.equal(store.sessions.get(String(USER_ID)).field, 'item_add');
});

test('Gagal mencatat sesi → pertanyaan yang baru dikirim ikut dihapus', async () => {
  seedTx();
  const bot = makeFakeBot();
  store.failNextSession = true;
  const originalError = console.error;
  console.error = () => {};
  try {
    await handleCallback(bot, callback('edit_field:1:total'));
  } finally {
    console.error = originalError;
  }
  assert.equal(bot.sent().length, 1); // pertanyaan sempat terkirim...
  assert.equal(bot.calls.filter((c) => c.name === 'deleteMessage').length, 1); // ...lalu dihapus lagi
  assert.equal(store.sessions.has(String(USER_ID)), false);
  assert.match(bot.calls.at(-1).args[1].text, /Gagal memproses edit/);
});

// ===================================================================
// ===== Sesi edit terbengkalai =====
// ===================================================================

const { isSessionExpired, cleanupExpiredEditSessions } = require('../src/handlers/editPrompt');

const minutesAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();

test('Jawaban untuk pertanyaan yang sudah > 60 menit → tidak dipakai, sesi & pertanyaan dihapus', async () => {
  seedTx({ validation_status: 'ok', total: 5000 });
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:total'));
  const session = store.sessions.get(String(USER_ID));
  session.created_at = minutesAgo(61);

  await handleEditReply(bot, textMsg('halo'));
  assert.equal(store.tx.get(1).total, 5000);
  assert.equal(store.sessions.has(String(USER_ID)), false);
  assert.deepEqual(bot.calls.find((c) => c.name === 'deleteMessage').args, [CHAT_ID, session.prompt_message_id]);
  assert.match(bot.sent().at(-1).args[1], /sudah lewat 60 menit/);

  // Ketikan berikutnya diabaikan seperti biasa (tidak ada balasan lagi)
  const before = bot.calls.length;
  await handleEditReply(bot, textMsg('halo lagi'));
  assert.equal(bot.calls.length, before);
});

test('Sesi 59 menit masih berlaku', async () => {
  seedTx({ validation_status: 'ok', total: 5000 });
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:total'));
  store.sessions.get(String(USER_ID)).created_at = minutesAgo(59);

  await handleEditReply(bot, textMsg('9000'));
  assert.equal(store.tx.get(1).total, 9000);
});

test('Tombol yang sama ditekan setelah sesi kedaluwarsa → pertanyaan baru dikirim', async () => {
  seedTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:total'));
  const oldSession = store.sessions.get(String(USER_ID));
  oldSession.created_at = minutesAgo(61);

  await handleCallback(bot, callback('edit_field:1:total'));
  assert.equal(bot.sent().length, 2);
  assert.deepEqual(bot.calls.find((c) => c.name === 'deleteMessage').args, [CHAT_ID, oldSession.prompt_message_id]);
  assert.equal(isSessionExpired(store.sessions.get(String(USER_ID))), false);
});

test('Batal saat pertanyaan edit masih terbuka → sesi & pertanyaan ikut ditutup', async () => {
  seedTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:store_name'));
  const promptId = store.sessions.get(String(USER_ID)).prompt_message_id;

  await handleCallback(bot, callback('cancel:1'));
  assert.equal(store.tx.get(1).status, 'cancelled');
  assert.equal(store.sessions.has(String(USER_ID)), false);
  assert.deepEqual(bot.calls.find((c) => c.name === 'deleteMessage').args, [CHAT_ID, promptId]);
});

test('Simpan saat pertanyaan edit masih terbuka → tersimpan, sesi & pertanyaan ditutup', async () => {
  seedTx({ validation_status: 'ok', total: 5000 });
  store.sheetWrites = 0;
  const bot = makeFakeBot();
  await handleCallback(bot, callback('edit_field:1:total'));

  await handleCallback(bot, callback('confirm:1'));
  assert.equal(store.sheetWrites, 1);
  assert.equal(store.tx.get(1).status, 'confirmed');
  assert.equal(store.tx.get(1).sheet_row, 10);
  assert.equal(store.sessions.has(String(USER_ID)), false);
  assert.equal(bot.calls.filter((c) => c.name === 'deleteMessage').length, 1);
  assert.match(bot.calls.at(-1).args[1].text, /Tersimpan/);
});

test('Gagal menutup sesi saat Simpan → Simpan tetap sukses (tidak ada peringatan palsu)', async () => {
  seedTx({ validation_status: 'ok', total: 5000 });
  const bot = makeFakeBot();
  store.failNextClose = true;
  const originalError = console.error;
  const logs = [];
  console.error = (line) => logs.push(String(line));
  try {
    await handleCallback(bot, callback('confirm:1'));
  } finally {
    console.error = originalError;
  }
  assert.equal(store.tx.get(1).status, 'confirmed');
  assert.match(bot.calls.at(-1).args[1].text, /Tersimpan/);
  assert.match(logs[0], /close_edit_sessions/);
});

test('Pembersihan berkala: hanya sesi > 60 menit yang dihapus, pertanyaannya ikut dihapus', async () => {
  seedTx();
  store.sessions.set('7', {
    telegram_user_id: '7', transaction_id: 1, field: 'total', prompt_message_id: 70, created_at: minutesAgo(90),
  });
  store.sessions.set('8', {
    telegram_user_id: '8', transaction_id: 1, field: 'total', prompt_message_id: 80, created_at: minutesAgo(10),
  });
  const bot = makeFakeBot();

  const removed = await cleanupExpiredEditSessions(bot);
  assert.equal(removed, 1);
  assert.deepEqual([...store.sessions.keys()], ['8']);
  // Di chat pribadi, id chat = id user
  assert.deepEqual(bot.calls.map((c) => [c.name, ...c.args]), [['deleteMessage', '7', 70]]);
});

test('isSessionExpired: created_at kosong/aneh dianggap belum kedaluwarsa', () => {
  assert.equal(isSessionExpired({ created_at: null }), false);
  assert.equal(isSessionExpired({ created_at: 'bukan tanggal' }), false);
  assert.equal(isSessionExpired(null), false);
  assert.equal(isSessionExpired({ created_at: minutesAgo(61) }), true);
});

test('Hapus item: konfirmasi dulu, lalu ringkasan di pesan yang sama diperbarui', async () => {
  seedItemsTx({ printed_total: 2000 });
  const bot = makeFakeBot();

  await handleCallback(bot, callback('item_del:1:1'));
  const confirm = bot.calls.find((c) => c.name === 'editMessageReplyMarkup').args[0].inline_keyboard;
  assert.deepEqual(flatButtons(confirm), ['item_delok:1:1', 'item_pick:1:1']);
  assert.equal(store.tx.get(1).items.length, 2); // belum terhapus

  await handleCallback(bot, callback('item_delok:1:1'));
  const tx = store.tx.get(1);
  assert.deepEqual(tx.items.map((i) => i.name), ['A']);
  assert.equal(tx.validation_status, 'ok');

  const edited = bot.calls.find((c) => c.name === 'editMessageText');
  assert.equal(edited.args[1].message_id, SUMMARY_MSG_ID);
  assert.doesNotMatch(edited.args[0], /• B/);
  assert.deepEqual(flatButtons(edited.args[1].reply_markup.inline_keyboard), ['item_pick:1:0', 'item_add:1', 'edit:1']);
});

test('Tombol item basi (item sudah tidak ada) → ditolak dengan sopan', async () => {
  seedItemsTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('item_pick:1:5'));
  assert.match(bot.calls[0].args[1].text, /Item tidak ditemukan/);
});

test('Item terhapus saat pertanyaan edit masih terbuka → sesi diakhiri', async () => {
  seedItemsTx();
  const bot = makeFakeBot();
  await handleCallback(bot, callback('item_field:1:1:name'));
  store.tx.get(1).items.pop();

  await handleEditReply(bot, textMsg('Nama baru'));
  assert.match(bot.sent().at(-1).args[1], /Item ini sudah tidak ada/);
  assert.equal(store.sessions.has(String(USER_ID)), false);
});

test('Simpan dengan total kosong → ditolak, tidak menulis ke Sheets', async () => {
  seedTx({ items: [], printed_total: null, computed_total: null, total: null, validation_status: 'total_tidak_terbaca' });
  const bot = makeFakeBot();
  await handleCallback(bot, callback('confirm:1'));
  assert.equal(bot.calls.length, 1);
  assert.match(bot.calls[0].args[1].text, /Total belum ada/);
  assert.equal(store.tx.get(1).status, 'pending');
});
