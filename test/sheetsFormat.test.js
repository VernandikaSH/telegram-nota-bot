const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildDetailRows,
  buildDetailFormatRequests,
  buildSummarySetupRequests,
  buildSummaryRowValues,
} = require('../src/sheets/appendToSheet');

const SHEET_ID = 111;

const tx = (overrides = {}) => ({
  id: 7,
  transaction_date: '2026-12-01',
  store_name: 'ALFAMART',
  items: [
    { type: 'item', name: 'CHITATO', qty: 1, price: 12900, line_total: 12900 },
    { type: 'item_discount', name: 'Disc.', qty: null, price: null, line_total: -800 },
    { type: 'item', name: 'Aqua', qty: 1, price: 3500, line_total: 3500, added_by_user: true },
  ],
  subtotal: 15600,
  adjustments: [{ label: '- Voucher', type: 'voucher', amount: -1000 }],
  total: 14600,
  validation_status: 'diedit_user',
  validation_notes: 'Termasuk 1 item tambahan dari user',
  user_note: 'belanja kantor',
  ...overrides,
});

// Ambil request format (repeatCell) untuk satu baris & kolom tertentu
const formatsAt = (reqs, row, col) =>
  reqs
    .filter((r) => r.repeatCell)
    .map((r) => r.repeatCell)
    .filter(
      (c) =>
        c.range.startRowIndex === row - 1 &&
        c.range.startColumnIndex <= col &&
        col < c.range.endColumnIndex
    )
    .map((c) => c.cell.userEnteredFormat);

// ===== Isi blok detail =====

test('buildDetailRows: jenis baris berurutan, posisi Total & Catatan Anda tercatat', () => {
  const { rows, kinds, totalIndex, userNoteIndex } = buildDetailRows(tx());
  assert.deepEqual(kinds, [
    'info', 'info_date', 'info', 'blank', 'header',
    'item', 'item', 'item',
    'blank', 'amount', 'amount', 'total',
    'note', 'note',
  ]);
  assert.deepEqual(rows[totalIndex], ['Total', '', '', 14600]);
  assert.deepEqual(rows[userNoteIndex], ['Catatan Anda', 'belanja kantor']);
  assert.equal(rows[6][0], '   Disc.'); // diskon item menjorok
  assert.equal(rows[7][0], 'Aqua (tambahan)');
  // Label "- Voucher" akan dianggap rumus (#ERROR!) tanpa awalan petik
  assert.equal(rows[10][0], "'- Voucher");
  assert.match(rows[12][1], /^Total diisi manual \(oleh user\) \| Termasuk 1 item/);
});

test('buildDetailRows: tanpa catatan → tidak ada baris note, userNoteIndex null', () => {
  const { kinds, userNoteIndex } = buildDetailRows(
    tx({ validation_status: 'ok', validation_notes: null, user_note: null })
  );
  assert.equal(kinds.includes('note'), false);
  assert.equal(userNoteIndex, null);
});

// ===== Format blok detail =====

test('buildDetailFormatRequests: Rupiah, header, total, catatan, garis pemisah', () => {
  const START = 20;
  const { kinds } = buildDetailRows(tx());
  const reqs = buildDetailFormatRequests(SHEET_ID, START, kinds);
  const rowOf = (i) => START + i;

  // Label info tebal, tanggal berformat tanggal
  assert.deepEqual(formatsAt(reqs, rowOf(0), 0), [{ textFormat: { bold: true } }]);
  assert.equal(formatsAt(reqs, rowOf(1), 1)[0].numberFormat.type, 'DATE');

  // Header tabel item tebal + berlatar
  const header = formatsAt(reqs, rowOf(4), 0)[0];
  assert.equal(header.textFormat.bold, true);
  assert.ok(header.backgroundColor);

  // Item: harga (C) & jumlah (D) Rupiah, nama (A) tidak diformat angka
  assert.match(formatsAt(reqs, rowOf(5), 2)[0].numberFormat.pattern, /"Rp"#,##0;\[Red\]-"Rp"#,##0/);
  assert.equal(formatsAt(reqs, rowOf(5), 3).length, 1);
  assert.equal(formatsAt(reqs, rowOf(5), 0).length, 0);

  // Total: tebal + garis atas
  const totalRow = rowOf(11);
  assert.equal(formatsAt(reqs, totalRow, 3)[0].textFormat.bold, true);
  const totalBorder = reqs.find((r) => r.updateBorders && r.updateBorders.top);
  assert.equal(totalBorder.updateBorders.range.startRowIndex, totalRow - 1);

  // Catatan: B–D digabung & dibungkus
  const merges = reqs.filter((r) => r.mergeCells).map((r) => r.mergeCells.range);
  assert.deepEqual(
    merges.map((m) => [m.startRowIndex + 1, m.startColumnIndex, m.endColumnIndex]),
    [[rowOf(12), 1, 4], [rowOf(13), 1, 4]]
  );
  assert.equal(formatsAt(reqs, rowOf(12), 1)[0].wrapStrategy, 'WRAP');

  // Garis pemisah di baris terakhir blok
  const bottom = reqs.find((r) => r.updateBorders && r.updateBorders.bottom);
  assert.equal(bottom.updateBorders.range.startRowIndex, START + kinds.length - 2);
  assert.equal(bottom.updateBorders.range.endRowIndex, START + kinds.length - 1);
});

// ===== Sheet Ringkasan =====

test('buildSummaryRowValues: 7 kolom, rumus merujuk ke blok detail', () => {
  const values = buildSummaryRowValues(
    tx(),
    { detailSheetId: SHEET_ID, sheetName: 'Sheet1', startRow: 20, totalRow: 31, userNoteRow: 33 },
    5
  );
  assert.deepEqual(values, [
    '=HYPERLINK("#gid=111&range=A20", 7)',
    `=IF('Sheet1'!B21="","",'Sheet1'!B21)`,
    '=IF(B5="","",TEXT(B5,"yyyy-mm"))',
    `=IF('Sheet1'!B22="","",'Sheet1'!B22)`,
    `=IF('Sheet1'!D31="","",'Sheet1'!D31)`,
    'Total diisi manual',
    `=IF('Sheet1'!B33="","",'Sheet1'!B33)`,
  ]);
});

test('buildSummaryRowValues: tanpa catatan user → kolom Catatan Anda kosong', () => {
  const values = buildSummaryRowValues(
    tx({ validation_status: 'selisih_pakai_struk', user_note: null }),
    { detailSheetId: SHEET_ID, sheetName: 'Sheet1', startRow: 1, totalRow: 12, userNoteRow: null },
    2
  );
  assert.equal(values[5], 'Selisih: pakai total struk');
  assert.equal(values[6], '');
});

test('buildSummarySetupRequests: header dibekukan, filter A–G, format tanggal & Rupiah', () => {
  const reqs = buildSummarySetupRequests(SHEET_ID);

  const frozen = reqs.find((r) => r.updateSheetProperties).updateSheetProperties;
  assert.equal(frozen.properties.gridProperties.frozenRowCount, 1);

  const filterRange = reqs.find((r) => r.setBasicFilter).setBasicFilter.filter.range;
  assert.deepEqual(filterRange, { sheetId: SHEET_ID, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: 7 });

  const columnFormats = reqs
    .filter((r) => r.repeatCell && r.repeatCell.range.startRowIndex === 1)
    .map((r) => [r.repeatCell.range.startColumnIndex, r.repeatCell.cell.userEnteredFormat.numberFormat.type]);
  assert.deepEqual(columnFormats, [[1, 'DATE'], [4, 'NUMBER']]);

  assert.equal(reqs.filter((r) => r.updateDimensionProperties).length, 7);
});
