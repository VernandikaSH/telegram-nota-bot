const { updatePendingTransaction } = require('../db/supabaseClient');
const { openEditPrompt } = require('./editPrompt');
const { validateReceipt, rp } = require('../validation/validateReceipt');
const { parseRupiah, parseQtyPrice } = require('../validation/parseInput');
const { formatRupiah, buildSummaryText } = require('./photoHandler');

const PAGE_SIZE = 8;
const MAX_ITEM_NAME = 100;
const CANCEL_HINT = '\n\n(Ketik "batal" untuk membatalkan edit.)';

// ===== A. Tampilan =====

/** Nominal baris yang dipakai hitungan (sama seperti validateReceipt) */
function lineAmount(item) {
  if (typeof item.line_total === 'number') return item.line_total;
  if (typeof item.qty === 'number' && typeof item.price === 'number') return Math.round(item.qty * item.price);
  return null;
}

function shortName(name, max = 22) {
  const s = String(name ?? '').trim() || '(tanpa nama)';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function itemLabel(item, idx) {
  const mark = { item_discount: '↳ ', void: '✖ ' }[item.type] || (item.added_by_user ? '➕ ' : '');
  return `${idx + 1}. ${mark}${shortName(item.name)} · ${formatRupiah(lineAmount(item))}`;
}

function itemsOf(tx) {
  return Array.isArray(tx.items) ? tx.items : [];
}

/** Daftar item per halaman + tombol Tambah & Kembali (ke menu edit) */
function buildItemListKeyboard(tx, page = 0) {
  const items = itemsOf(tx);
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const p = Math.min(Math.max(0, Number(page) || 0), pages - 1);

  const rows = items.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE).map((item, i) => {
    const idx = p * PAGE_SIZE + i;
    return [{ text: itemLabel(item, idx), callback_data: `item_pick:${tx.id}:${idx}` }];
  });

  const nav = [];
  if (p > 0) nav.push({ text: '◀️ Sebelumnya', callback_data: `edit_items:${tx.id}:${p - 1}` });
  if (p < pages - 1) nav.push({ text: 'Berikutnya ▶️', callback_data: `edit_items:${tx.id}:${p + 1}` });
  if (nav.length > 0) rows.push(nav);

  rows.push([{ text: '➕ Tambah item', callback_data: `item_add:${tx.id}` }]);
  rows.push([{ text: '↩️ Kembali', callback_data: `edit:${tx.id}` }]);
  return rows;
}

function buildItemMenuKeyboard(tx, idx) {
  const item = itemsOf(tx)[idx];
  const rows = [
    [
      { text: '✏️ Nama', callback_data: `item_field:${tx.id}:${idx}:name` },
      { text: '✏️ Jumlah', callback_data: `item_field:${tx.id}:${idx}:amount` },
    ],
  ];
  if (item.type === 'item') {
    rows.push([{ text: '✏️ Qty × harga', callback_data: `item_field:${tx.id}:${idx}:qtyprice` }]);
  }
  rows.push([{ text: '🗑️ Hapus item', callback_data: `item_del:${tx.id}:${idx}` }]);
  rows.push([{ text: '↩️ Daftar item', callback_data: `edit_items:${tx.id}:${Math.floor(idx / PAGE_SIZE)}` }]);
  return rows;
}

function buildDeleteConfirmKeyboard(tx, idx) {
  return [
    [
      { text: '🗑️ Ya, hapus', callback_data: `item_delok:${tx.id}:${idx}` },
      { text: '↩️ Tidak', callback_data: `item_pick:${tx.id}:${idx}` },
    ],
  ];
}

/** Pertanyaan bot untuk field item; field = "item_name:3", "item_amount:3", "item_qtyprice:3", "item_add" */
function itemPromptText(tx, field) {
  if (field === 'item_add') {
    return (
      '➕ Kirim item baru dengan format  nama : jumlah\n' +
      'Contoh: Aqua 600ml : 3.500\n' +
      'atau dengan qty: Aqua 600ml : 2 x 3.500' +
      CANCEL_HINT
    );
  }
  const [kind, idxStr] = field.replace(/^item_/, '').split(':');
  const item = itemsOf(tx)[Number(idxStr)];
  const head = `✏️ Item ${Number(idxStr) + 1}: ${item.name}\n`;

  if (kind === 'name') return `${head}Kirim nama yang benar.${CANCEL_HINT}`;
  if (kind === 'qtyprice') {
    const now = item.qty != null && item.price != null ? `${item.qty} × ${formatRupiah(item.price)}` : '-';
    return `${head}Sekarang: ${now}\nKirim qty dan harga satuan, contoh: 2 x 5.500\nJumlah dihitung otomatis.${CANCEL_HINT}`;
  }
  // amount
  const now = `Jumlah sekarang: ${formatRupiah(lineAmount(item))}\n`;
  if (item.type === 'item') {
    return `${head}${now}Kirim jumlah yang benar (nominal paling kanan di struk), contoh: 11.000${CANCEL_HINT}`;
  }
  return `${head}${now}Kirim nominal potongannya, contoh: 800 (otomatis jadi minus).${CANCEL_HINT}`;
}

// ===== B. Logika =====

/**
 * Ubah satu item sesuai ketikan user.
 * @param {'name'|'amount'|'qtyprice'} kind
 * @returns {{ok: true, item: object} | {ok: false, error: string}}
 */
function parseItemEdit(kind, rawText, item) {
  const text = String(rawText ?? '').trim();

  if (kind === 'name') {
    if (!text) return { ok: false, error: 'Nama item tidak boleh kosong.' };
    if (text.length > MAX_ITEM_NAME) return { ok: false, error: `Nama item maksimal ${MAX_ITEM_NAME} karakter.` };
    return { ok: true, item: { ...item, name: text } };
  }

  if (kind === 'amount') {
    if (item.type === 'item') {
      const amount = parseRupiah(text, { allowZero: true });
      if (amount === null) return { ok: false, error: 'Jumlah harus angka rupiah tanpa sen, contoh: 11.000.' };
      return { ok: true, item: { ...item, line_total: amount } };
    }
    // Diskon & batal: user boleh menulis "800" atau "-800", disimpan selalu negatif
    const amount = parseRupiah(text, { allowNegative: true });
    if (amount === null) return { ok: false, error: 'Nominal harus angka rupiah, contoh: 800.' };
    return { ok: true, item: { ...item, line_total: -Math.abs(amount) } };
  }

  if (kind === 'qtyprice' && item.type === 'item') {
    const qp = parseQtyPrice(text);
    if (!qp) return { ok: false, error: 'Format: qty x harga satuan, contoh: 2 x 5.500.' };
    return { ok: true, item: { ...item, ...qp } };
  }

  return { ok: false, error: 'Bagian item ini tidak bisa diedit.' };
}

/** "Aqua 600ml : 3.500" atau "Aqua 600ml : 2 x 3.500" → item baru */
function parseNewItem(rawText) {
  const text = String(rawText ?? '').trim();
  const formatError = { ok: false, error: 'Format: nama : jumlah, contoh: Aqua 600ml : 3.500.' };
  const sep = text.lastIndexOf(':');
  if (sep <= 0) return formatError;

  const name = text.slice(0, sep).trim();
  const value = text.slice(sep + 1).trim();
  if (!name) return formatError;
  if (name.length > MAX_ITEM_NAME) return { ok: false, error: `Nama item maksimal ${MAX_ITEM_NAME} karakter.` };

  // added_by_user: penanda item yang tidak ada di hasil scan (ikut tersimpan di kolom items)
  const qp = parseQtyPrice(value);
  if (qp) return { ok: true, item: { type: 'item', name, ...qp, added_by_user: true } };

  const amount = parseRupiah(value, { allowZero: true });
  if (amount === null) return formatError;
  return {
    ok: true,
    item: { type: 'item', name, qty: 1, price: amount, line_total: amount, added_by_user: true },
  };
}

/**
 * Hitung ulang validasi setelah item berubah. Total struk yang tercetak tetap jadi pembanding.
 * Kalau user sudah mengisi total sendiri (diedit_user), total & status tidak ditimpa.
 * @returns {object} kolom Supabase yang perlu diubah
 */
function revalidate(tx, items) {
  const v = validateReceipt({
    items,
    subtotal: tx.subtotal,
    adjustments: Array.isArray(tx.adjustments) ? tx.adjustments : [],
    total: tx.printed_total,
    paid: null,
    change: null,
  });

  const fields = {
    items,
    discount: v.discount_total,
    tax: v.tax_total,
    computed_total: v.computed_total,
  };
  const notes = [...v.notes];
  const addedCount = items.filter((it) => it.added_by_user).length;
  if (addedCount > 0) notes.push(`Termasuk ${addedCount} item tambahan dari user (tidak ada di hasil scan)`);
  if (tx.validation_status === 'diedit_user') {
    if (v.computed_total !== null) notes.push(`Hitungan bot dari item sekarang ${rp(v.computed_total)}`);
  } else {
    fields.total = v.final_total;
    fields.validation_status = v.status;
  }
  fields.validation_notes = notes.length > 0 ? notes.join('\n') : null;
  return fields;
}

function isItemField(field) {
  return String(field).startsWith('item_');
}

/**
 * Terapkan balasan teks user untuk sesi edit item.
 * @returns {{ok: true, fields: object} | {ok: false, error: string, endSession?: boolean}}
 */
function applyItemEdit(tx, field, text) {
  const items = itemsOf(tx);

  if (field === 'item_add') {
    const parsed = parseNewItem(text);
    if (!parsed.ok) return parsed;
    return { ok: true, fields: revalidate(tx, [...items, parsed.item]) };
  }

  const [kind, idxStr] = field.replace(/^item_/, '').split(':');
  const idx = Number(idxStr);
  if (!Number.isInteger(idx) || !items[idx]) {
    return { ok: false, error: 'Item ini sudah tidak ada. Buka ulang daftar item lewat tombol Edit.', endSession: true };
  }
  const parsed = parseItemEdit(kind, text, items[idx]);
  if (!parsed.ok) return parsed;
  const newItems = items.map((it, i) => (i === idx ? parsed.item : it));
  return { ok: true, fields: revalidate(tx, newItems) };
}

// ===== C. Tombol =====

const ITEM_KINDS = ['name', 'amount', 'qtyprice'];

/**
 * Tangani tombol edit item. Dipanggil callbackHandler setelah memastikan transaksi masih pending.
 * @param {string[]} args - bagian callback_data setelah id, mis. ["3", "amount"]
 */
async function handleItemCallback(bot, callbackQuery, tx, action, args) {
  const chatId = callbackQuery.message.chat.id;
  const messageId = callbackQuery.message.message_id;
  const target = { chat_id: chatId, message_id: messageId };
  const answer = (text) => bot.answerCallbackQuery(callbackQuery.id, text ? { text } : undefined);

  if (action === 'edit_items') {
    await bot.editMessageReplyMarkup({ inline_keyboard: buildItemListKeyboard(tx, args[0]) }, target);
    await answer();
    return;
  }

  if (action === 'item_add') {
    await openEditPrompt(bot, callbackQuery, tx.id, 'item_add', itemPromptText(tx, 'item_add'));
    return;
  }

  // Aksi lain butuh item yang masih ada (tombol bisa basi kalau daftar item sudah berubah)
  const idx = Number(args[0]);
  const item = itemsOf(tx)[idx];
  if (!Number.isInteger(idx) || !item) {
    await answer('Item tidak ditemukan. Buka ulang daftar item.');
    return;
  }

  if (action === 'item_pick') {
    await bot.editMessageReplyMarkup({ inline_keyboard: buildItemMenuKeyboard(tx, idx) }, target);
    await answer(`Item ${idx + 1}: ${shortName(item.name, 150)}`);
  } else if (action === 'item_field') {
    const kind = args[1];
    if (!ITEM_KINDS.includes(kind) || (kind === 'qtyprice' && item.type !== 'item')) {
      await answer('Bagian item ini tidak bisa diedit.');
      return;
    }
    const field = `item_${kind}:${idx}`;
    await openEditPrompt(bot, callbackQuery, tx.id, field, itemPromptText(tx, field));
  } else if (action === 'item_del') {
    await bot.editMessageReplyMarkup({ inline_keyboard: buildDeleteConfirmKeyboard(tx, idx) }, target);
    await answer(`Hapus "${shortName(item.name, 150)}"?`);
  } else if (action === 'item_delok') {
    const newItems = itemsOf(tx).filter((_, i) => i !== idx);
    const updated = await updatePendingTransaction(tx.id, revalidate(tx, newItems));
    if (!updated) {
      await answer('Transaksi ini sudah diproses sebelumnya.');
      return;
    }
    // Ringkasan di pesan yang sama langsung diperbarui, daftar item tetap terbuka
    await bot.editMessageText(buildSummaryText(updated), {
      ...target,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: buildItemListKeyboard(updated, Math.floor(idx / PAGE_SIZE)) },
    });
    await answer('Item dihapus');
  }
}

module.exports = {
  PAGE_SIZE,
  buildItemListKeyboard,
  buildItemMenuKeyboard,
  itemPromptText,
  parseItemEdit,
  parseNewItem,
  revalidate,
  isItemField,
  applyItemEdit,
  handleItemCallback,
};
