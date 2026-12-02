const { google } = require('googleapis');

function getAuth() {
  const credentialsJson = Buffer.from(
    process.env.GOOGLE_SERVICE_ACCOUNT_BASE64,
    'base64'
  ).toString('utf-8');

  const credentials = JSON.parse(credentialsJson);

  return new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
}

/**
 * Teks ketikan user ditulis dengan USER_ENTERED, jadi "=..." akan dijalankan sebagai rumus.
 * Awalan ' membuat Sheets menyimpannya sebagai teks biasa (tanda ' tidak tampil di sel).
 */
function asText(value) {
  const s = String(value ?? '');
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}

const DETAIL_SHEET_NAME = process.env.SHEET_NAME || 'Sheet1';
const SUMMARY_SHEET_NAME = process.env.SUMMARY_SHEET_NAME || 'Ringkasan';
const SUMMARY_HEADER = ['ID Transaksi', 'Tanggal', 'Bulan', 'Nama Toko', 'Total', 'Status', 'Catatan Anda'];

/** Status validasi → teks di kolom Status sheet Ringkasan */
const STATUS_LABELS = {
  ok: 'Cocok',
  tidak_bisa_dicek: 'Tidak bisa dicek',
  total_dihitung_bot: 'Total dihitung bot',
  selisih_pakai_struk: 'Selisih: pakai total struk',
  selisih_pakai_hitungan: 'Selisih: pakai hitungan bot',
  diedit_user: 'Total diisi manual',
};

// ===== Format (warna, angka, ukuran) =====

const RUPIAH = { type: 'NUMBER', pattern: '"Rp"#,##0;[Red]-"Rp"#,##0' }; // negatif otomatis merah
const DATE = { type: 'DATE', pattern: 'dd mmm yyyy' };
const HEADER_BG = { red: 0.89, green: 0.92, blue: 0.97 };
const NOTE_COLOR = { red: 0.4, green: 0.4, blue: 0.4 };
const LINE_COLOR = { red: 0.4, green: 0.4, blue: 0.4 };
const [A, B, C, D] = [0, 1, 2, 3]; // indeks kolom

const DETAIL_COLUMN_WIDTHS = [260, 60, 110, 110]; // A: nama item, B: qty, C: harga, D: jumlah
const SUMMARY_COLUMN_WIDTHS = [95, 110, 80, 200, 110, 190, 250];

/** Rentang sel: baris 1-indexed (inklusif), kolom 0-indexed (inklusif) */
function range(sheetId, firstRow, lastRow, firstCol, lastCol) {
  return {
    sheetId,
    startRowIndex: firstRow - 1,
    endRowIndex: lastRow,
    startColumnIndex: firstCol,
    endColumnIndex: lastCol + 1,
  };
}

/** Rentang satu kolom penuh mulai baris tertentu sampai bawah (baris baru otomatis ikut) */
function columnFrom(sheetId, firstRow, col) {
  return { sheetId, startRowIndex: firstRow - 1, startColumnIndex: col, endColumnIndex: col + 1 };
}

function format(rng, userEnteredFormat) {
  const fields = Object.keys(userEnteredFormat)
    .map((k) => `userEnteredFormat.${k}`)
    .join(',');
  return { repeatCell: { range: rng, cell: { userEnteredFormat }, fields } };
}

function columnWidths(sheetId, widths) {
  return widths.map((pixelSize, i) => ({
    updateDimensionProperties: {
      range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 },
      properties: { pixelSize },
      fields: 'pixelSize',
    },
  }));
}

/**
 * Rumus yang menampilkan isi satu sel di sheet detail; sel kosong tetap tampil kosong (bukan 0).
 * Nama sheet diberi kutip ('...') supaya aman walau mengandung spasi.
 */
function cellRef(sheetName, cell) {
  const ref = `'${sheetName.replace(/'/g, "''")}'!${cell}`;
  return `=IF(${ref}="","",${ref})`;
}

// ===== Isi & format blok transaksi di sheet detail =====

/**
 * Susun baris-baris satu blok transaksi. Setiap baris diberi "jenis" yang menentukan formatnya.
 * @returns {{ rows: any[][], kinds: string[], totalIndex: number, userNoteIndex: number|null }}
 *   totalIndex/userNoteIndex = posisi baris (0 = baris pertama blok), dipakai rumus Ringkasan
 */
function buildDetailRows(transaction) {
  const rows = [];
  const kinds = [];
  const add = (kind, row) => {
    rows.push(row);
    kinds.push(kind);
    return rows.length - 1;
  };

  add('info', ['ID Transaksi', transaction.id]);
  add('info_date', ['Tanggal', transaction.transaction_date || '']);
  add('info', ['Nama Toko', asText(transaction.store_name)]);
  add('blank', []);
  add('header', ['Nama Item', 'Qty', 'Harga Satuan', 'Jumlah']);

  const items = Array.isArray(transaction.items) && transaction.items.length > 0
    ? transaction.items
    : [{ name: '(tidak ada rincian item)', qty: '', price: '' }];

  items.forEach((item) => {
    const qty = item.qty ?? '';
    const price = item.price ?? '';
    // Pakai jumlah baris yang tercetak di struk; data lama (tanpa line_total) dihitung dari qty × harga
    let jumlah = '';
    if (typeof item.line_total === 'number') jumlah = item.line_total;
    else if (typeof item.qty === 'number' && typeof item.price === 'number') jumlah = item.qty * item.price;
    let name = item.type === 'void' ? `${item.name || ''} (batal)` : item.name || '';
    if (item.added_by_user) name += ' (tambahan)';
    // Nama item bisa diketik user (edit/tambah item) → amankan dari rumus
    add('item', [item.type === 'item_discount' ? `   ${name}` : asText(name), qty, price, jumlah]);
  });

  add('blank', []);
  add('amount', ['Subtotal', '', '', transaction.subtotal ?? '']);
  if (Array.isArray(transaction.adjustments)) {
    // Label dari struk (mis. "- Voucher") juga diamankan supaya tidak dianggap rumus
    transaction.adjustments.forEach((a) => add('amount', [asText(a.label), '', '', a.amount ?? '']));
  } else {
    // Data lama sebelum ada kolom adjustments
    add('amount', ['Diskon', '', '', transaction.discount ?? '']);
    add('amount', ['Pajak', '', '', transaction.tax ?? '']);
  }
  const totalIndex = add('total', ['Total', '', '', transaction.total ?? '']);

  // Status lain sudah dijelaskan di validation_notes
  const VALIDATION_LABELS = {
    selisih_pakai_struk: 'Dipakai total struk (pilihan user)',
    selisih_pakai_hitungan: 'Dipakai hitungan bot (pilihan user)',
    diedit_user: 'Total diisi manual (oleh user)',
  };
  const label = VALIDATION_LABELS[transaction.validation_status];
  if (label || transaction.validation_notes) {
    const detail = [label, transaction.validation_notes].filter(Boolean).join(' | ');
    add('note', ['Catatan', detail.replace(/\n/g, ' | ')]);
  }
  let userNoteIndex = null;
  if (transaction.user_note) {
    userNoteIndex = add('note', ['Catatan Anda', asText(transaction.user_note.replace(/\n/g, ' | '))]);
  }

  return { rows, kinds, totalIndex, userNoteIndex };
}

/**
 * Format satu blok transaksi, dikirim sekaligus dalam satu batchUpdate.
 * @param {number} startRow - baris pertama blok (1-indexed)
 * @param {string[]} kinds - jenis tiap baris dari buildDetailRows
 */
function buildDetailFormatRequests(sheetId, startRow, kinds) {
  const reqs = [];
  kinds.forEach((kind, i) => {
    const row = startRow + i;
    if (kind === 'info' || kind === 'info_date') {
      reqs.push(format(range(sheetId, row, row, A, A), { textFormat: { bold: true } }));
      reqs.push(
        format(
          range(sheetId, row, row, B, B),
          kind === 'info_date' ? { horizontalAlignment: 'LEFT', numberFormat: DATE } : { horizontalAlignment: 'LEFT' }
        )
      );
    } else if (kind === 'header') {
      reqs.push(format(range(sheetId, row, row, A, D), { textFormat: { bold: true }, backgroundColor: HEADER_BG }));
    } else if (kind === 'item') {
      reqs.push(format(range(sheetId, row, row, C, D), { numberFormat: RUPIAH }));
    } else if (kind === 'amount') {
      reqs.push(format(range(sheetId, row, row, D, D), { numberFormat: RUPIAH }));
    } else if (kind === 'total') {
      reqs.push(format(range(sheetId, row, row, A, D), { textFormat: { bold: true }, numberFormat: RUPIAH }));
      reqs.push({ updateBorders: { range: range(sheetId, row, row, A, D), top: { style: 'SOLID', color: LINE_COLOR } } });
    } else if (kind === 'note') {
      reqs.push(format(range(sheetId, row, row, A, A), { textFormat: { bold: true }, verticalAlignment: 'TOP' }));
      // Catatan panjang: gabung kolom B–D dan bungkus teksnya, supaya tidak meluber ke kanan
      reqs.push({ mergeCells: { range: range(sheetId, row, row, B, D), mergeType: 'MERGE_ALL' } });
      reqs.push(
        format(range(sheetId, row, row, B, D), {
          wrapStrategy: 'WRAP',
          verticalAlignment: 'TOP',
          textFormat: { italic: true, foregroundColor: NOTE_COLOR },
        })
      );
    }
  });

  // Garis pemisah di bawah blok
  const lastRow = startRow + kinds.length - 1;
  reqs.push({
    updateBorders: { range: range(sheetId, lastRow, lastRow, A, D), bottom: { style: 'SOLID_MEDIUM', color: LINE_COLOR } },
  });
  return reqs;
}

// ===== Sheet Ringkasan =====

/** Header, baris beku, filter, format kolom, dan lebar kolom untuk Ringkasan yang masih kosong */
function buildSummarySetupRequests(sheetId) {
  const lastCol = SUMMARY_HEADER.length - 1;
  return [
    format(range(sheetId, 1, 1, A, lastCol), { textFormat: { bold: true }, backgroundColor: HEADER_BG }),
    {
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: 'gridProperties.frozenRowCount',
      },
    },
    // Tanpa endRowIndex: filter mencakup baris-baris baru di bawahnya
    { setBasicFilter: { filter: { range: { sheetId, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: lastCol + 1 } } } },
    format(columnFrom(sheetId, 2, 1), { numberFormat: DATE }), // B: Tanggal
    format(columnFrom(sheetId, 2, 4), { numberFormat: RUPIAH }), // E: Total
    ...columnWidths(sheetId, SUMMARY_COLUMN_WIDTHS),
  ];
}

/**
 * Isi satu baris Ringkasan. Tanggal, toko, total, dan catatan berupa RUMUS yang merujuk ke blok
 * detail, jadi kalau blok detail diedit manual, Ringkasan ikut berubah.
 * @param {object} detail - { detailSheetId, sheetName, startRow, totalRow, userNoteRow }
 * @param {number} targetRow - baris Ringkasan yang diisi (untuk rumus kolom Bulan)
 */
function buildSummaryRowValues(transaction, detail, targetRow) {
  const { detailSheetId, sheetName, startRow, totalRow, userNoteRow } = detail;
  return [
    `=HYPERLINK("#gid=${detailSheetId}&range=A${startRow}", ${transaction.id})`,
    cellRef(sheetName, `B${startRow + 1}`), // baris "Tanggal"
    `=IF(B${targetRow}="","",TEXT(B${targetRow},"yyyy-mm"))`,
    cellRef(sheetName, `B${startRow + 2}`), // baris "Nama Toko"
    cellRef(sheetName, `D${totalRow}`), // baris "Total"
    STATUS_LABELS[transaction.validation_status] || transaction.validation_status || '',
    userNoteRow ? cellRef(sheetName, `B${userNoteRow}`) : '',
  ];
}

/**
 * Ambil sheetId (gid) sebuah tab; kalau belum ada, tab dibuat dulu.
 */
async function ensureSheetExists(sheets, spreadsheetId, sheetName) {
  const res = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const found = (res.data.sheets || []).find((s) => s.properties.title === sheetName);
  if (found) return found.properties.sheetId;

  const addRes = await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: [{ addSheet: { properties: { title: sheetName } } }] },
  });
  return addRes.data.replies[0].addSheet.properties.sheetId;
}

/**
 * Hitung jumlah baris yang sudah terpakai di sebuah sheet, dengan memindai range lebar (A:Z)
 * supaya kebal terhadap sisa data "nyasar" di kolom kanan dari percobaan-percobaan sebelumnya.
 */
async function getUsedRowCount(sheets, spreadsheetId, sheetName) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${sheetName}!A:Z`,
  });
  return res.data.values ? res.data.values.length : 0;
}

/**
 * Tambahkan satu baris ke sheet "Ringkasan". Kalau Ringkasan masih kosong (baru dibuat atau
 * isinya dihapus), header dan formatnya ditulis dulu.
 */
async function appendSummaryRow(sheets, spreadsheetId, transaction, detail) {
  const summarySheetId = await ensureSheetExists(sheets, spreadsheetId, SUMMARY_SHEET_NAME);
  const usedRowCount = await getUsedRowCount(sheets, spreadsheetId, SUMMARY_SHEET_NAME);
  const lastColLetter = String.fromCharCode(64 + SUMMARY_HEADER.length);

  if (usedRowCount === 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${SUMMARY_SHEET_NAME}!A1:${lastColLetter}1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [SUMMARY_HEADER] },
    });
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: buildSummarySetupRequests(summarySheetId) },
    });
  }

  const targetRow = usedRowCount === 0 ? 2 : usedRowCount + 1; // baris 1 selalu header
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${SUMMARY_SHEET_NAME}!A${targetRow}:${lastColLetter}${targetRow}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [buildSummaryRowValues(transaction, detail, targetRow)] },
  });
}

/**
 * Tambahkan satu blok transaksi (info transaksi + rincian item + ringkasan) ke sheet detail,
 * rapikan formatnya, lalu tambahkan juga satu baris ke sheet "Ringkasan".
 *
 * @param {object} transaction - row dari Supabase
 * @returns {Promise<{startRow: number}>} baris pertama blok di sheet detail
 */
async function appendToSheet(transaction) {
  const auth = getAuth();
  const sheets = google.sheets({ version: 'v4', auth });

  const spreadsheetId = process.env.SPREADSHEET_ID;
  const sheetName = DETAIL_SHEET_NAME;

  const detailSheetId = await ensureSheetExists(sheets, spreadsheetId, sheetName);
  const usedRowCount = await getUsedRowCount(sheets, spreadsheetId, sheetName);
  const startRow = usedRowCount === 0 ? 1 : usedRowCount + 2; // +1 pindah baris, +1 lagi baris kosong pemisah

  const { rows, kinds, totalIndex, userNoteIndex } = buildDetailRows(transaction);
  const endRow = startRow + rows.length - 1;

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${sheetName}!A${startRow}:D${endRow}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: rows },
  });

  const formatRequests = buildDetailFormatRequests(detailSheetId, startRow, kinds);
  // Sheet detail masih kosong (baru dibuat atau isinya dihapus) → atur lebar kolom sekalian
  if (usedRowCount === 0) formatRequests.unshift(...columnWidths(detailSheetId, DETAIL_COLUMN_WIDTHS));
  await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests: formatRequests } });

  await appendSummaryRow(sheets, spreadsheetId, transaction, {
    detailSheetId,
    sheetName,
    startRow,
    totalRow: startRow + totalIndex,
    userNoteRow: userNoteIndex === null ? null : startRow + userNoteIndex,
  });

  return { startRow };
}

module.exports = {
  appendToSheet,
  asText,
  cellRef,
  buildDetailRows,
  buildDetailFormatRequests,
  buildSummarySetupRequests,
  buildSummaryRowValues,
};
