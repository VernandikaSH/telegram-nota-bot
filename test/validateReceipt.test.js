const test = require('node:test');
const assert = require('node:assert/strict');

const { validateReceipt } = require('../src/validation/validateReceipt');

process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test';
const { normalizeExtraction, RESPONSE_SCHEMA } = require('../src/ai/extractReceipt');

const item = (name, qty, price, line_total) => ({ type: 'item', name, qty, price, line_total });
const base = { subtotal: null, adjustments: [], total: null, paid: null, change: null };

// ===== Struk contoh asli (angka disalin manual dari foto) =====

test('BreadTalk: struk sederhana, total cocok', () => {
  const r = validateReceipt({
    ...base,
    items: [
      item('Bread Butter Pudding', 1, null, 11500),
      item('Cream Bruille', 1, null, 14000),
      item('Choco Croissant', 1, null, 10500),
      item('Bank Of Chocolat', 1, null, 7500),
    ],
    subtotal: 43500,
    total: 43500,
    paid: 43500,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.final_total, 43500);
  assert.deepEqual(r.notes, []);
});

test('Indomaret Tlogomas: voucher dikurangkan, ANDA HEMAT & PPN info tidak ikut', () => {
  const r = validateReceipt({
    ...base,
    items: [
      item('POP MIE AYAM 75G', 1, 4900, 4900),
      item('POP MIE PD.DWR AYM75', 1, 5400, 5400),
      item('NESTLE PURE LIFE 600', 2, 3600, 7200),
      item('LE MINERALE 600ML', 2, 3500, 7000),
      item('ULTRA KCNG HIJAU 250', 1, 4900, 4900),
      item('NUTRIJEL PWD.STRW.15', 2, 6600, 13200),
      item('KNZLER SNGLES KJU 65', 1, 8700, 8700),
      item('KNZLER SNGLES HOT 65', 1, 8700, 8700),
      item('KANZLR BAKSO ORI 48G', 2, 8700, 17400),
    ],
    subtotal: 77400,
    adjustments: [{ label: 'VC NUTRIJEL KONNYAKU/FORISA NU', type: 'voucher', amount: -2000 }],
    total: 75400,
    paid: 100500,
    change: 25100,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.final_total, 75400);
  assert.equal(r.discount_total, 2000);
  assert.deepEqual(r.notes, []);
});

test('Alfamart: Disc. di bawah item + Total Disc. ringkasan → hanya dikurangkan sekali', () => {
  const r = validateReceipt({
    ...base,
    items: [
      item('CHITATO SP P656', 1, 12900, 12900),
      item('ICHITAN MT300ML', 1, 9200, 9200),
      item('KOPKEN LTE220ML', 1, 7300, 7300),
      { type: 'item_discount', name: 'Disc.', qty: null, price: null, line_total: -800 },
      item('WLS F CKT65ML', 1, 6900, 6900),
      item('ULTRA M FC125ML', 2, 4500, 9000),
      item('WLS F UNL65ML', 1, 6900, 6900),
      item('KP BRANDING (L)', 1, 500, 500),
    ],
    subtotal: 52700, // "Total Item" = sebelum diskon item
    adjustments: [{ label: 'Total Disc.', type: 'discount', amount: -800 }],
    total: 51900,
    paid: 55000,
    change: 3100,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.final_total, 51900);
  assert.equal(r.discount_total, 800);
  assert.match(r.notes.join('\n'), /ringkasan diskon item/);
});

test('Alfamart: Gemini tidak menangkap baris Disc. di bawah item → tetap cocok', () => {
  const r = validateReceipt({
    ...base,
    items: [item('A', 1, 52700, 52700)],
    subtotal: 52700,
    adjustments: [{ label: 'Total Disc.', type: 'discount', amount: -800 }],
    total: 51900,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.discount_total, 800);
});

test('Indomaret Jangkang: ada CANCEL, foto terpotong (total tidak terlihat) → pakai hitungan bot', () => {
  const r = validateReceipt({
    ...base,
    items: [
      item('ABC ORANGE 525ML', 1, 13500, 13500),
      item('I/F BISC.WNDRLND 300', 1, 20900, 20900),
      item('LEXUS SANDW COKL 190', 1, 26800, 26800),
      item('LUWAK WHT ORGL 20X20', 1, 25400, 25400),
      item('OREO CHO & VAN 2X137', 1, 19800, 19800),
      item('TONG TJI JASM T/A.25', 1, 9300, 9300),
      item('KOPIKO 78C 240ML', 2, 5500, 11000),
      item('FRSTEA TEH MADU 350', 1, 3950, 3950),
      item('SOVIA M/GORENG 2L', 1, 26950, 26950),
      { type: 'void', name: 'CANCEL', qty: 1, price: 26950, line_total: -26950 },
    ],
    subtotal: 130650,
    adjustments: [
      { label: 'VOUCHER ABC SQUASH ORANGE', type: 'voucher', amount: -3600 },
      { label: 'VOUCHER INDOFOOD WONDERLAND', type: 'voucher', amount: -10000 },
      { label: 'VOUCHER TONG TJI TEA INDONESIA', type: 'voucher', amount: -500 },
    ],
    total: null,
  });
  assert.equal(r.status, 'total_dihitung_bot');
  assert.equal(r.final_total, 116550);
  assert.deepEqual(r.notes, ['Total tidak terlihat di foto, dipakai hasil hitungan bot']);
});

test('Supermarket WB: qty di baris bawah, barang timbangan tanpa qty', () => {
  const r = validateReceipt({
    ...base,
    items: [
      item('TSSUNFLOWERBTL946ML', null, null, 103390),
      item('GREENFIELDS', null, null, 46990),
      item('CIMORY STRAWBERY 750', null, null, 26800),
      item('PRENAGEN MOM STR 180', null, null, 46890),
      item('INDOMIE KALDU AYAM75', 3, 3190, 9570),
      item('BIOKUL GRK PL 473G', null, null, 89390),
      item('LEMON IMPORT KG', null, null, 7510),
      item('TABASCO RED PEPPER S', null, null, 72190),
      item('STRAWBERY SUPER SWEE', null, null, 74900),
      item('UBI MADU MOZZARELLA', null, null, 17000),
      item('HPM FACIAL TISSUE TR', 2, 4290, 8580),
      item('KANTONG PLASTIK BERB', null, null, 300),
    ],
    total: 503510,
    paid: 503510,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.final_total, 503510);
  assert.deepEqual(r.notes, []);
});

// ===== Kasus rusak / tidak biasa =====

test('Contoh kasar: 2rb + 5rb tapi total terbaca 6rb → selisih, user memilih', () => {
  const r = validateReceipt({
    ...base,
    items: [item('A', 1, 2000, 2000), item('B', 1, 5000, 5000)],
    total: 6000,
  });
  assert.equal(r.status, 'selisih');
  assert.equal(r.printed_total, 6000);
  assert.equal(r.computed_total, 7000);
  assert.equal(r.final_total, null);
  assert.match(r.notes[0], /selisih Rp1\.000/);
});

test('Selisih + pembayaran membantu user memilih', () => {
  const r = validateReceipt({
    ...base,
    items: [item('A', 1, 2000, 2000), item('B', 1, 5000, 5000)],
    total: 6000,
    paid: 10000,
    change: 3000,
  });
  assert.equal(r.status, 'selisih');
  assert.match(r.notes.join('\n'), /cocok dengan hitungan bot/);
});

test('Total salah format ("130,650" terbaca 130.65) → selisih', () => {
  const r = validateReceipt({
    ...base,
    items: [item('A', 1, 100000, 100000), item('B', 1, 30650, 30650)],
    total: 131, // 130.65 setelah dibulatkan
  });
  assert.equal(r.status, 'selisih');
  assert.equal(r.computed_total, 130650);
});

test('Harga satuan salah baca → catatan per baris, total tetap cocok', () => {
  const r = validateReceipt({
    ...base,
    items: [item('KOPIKO', 2, 5800, 11000), item('TEH', 1, 3950, 3950)],
    total: 14950,
  });
  assert.equal(r.status, 'ok');
  assert.match(r.notes[0], /KOPIKO.*2 × Rp5\.800 = Rp11\.600, tapi tercetak Rp11\.000/);
});

test('Subtotal salah baca, total cocok → status ok dengan catatan subtotal', () => {
  const r = validateReceipt({
    ...base,
    items: [item('A', 1, 13500, 13500), item('B', 1, 20900, 20900)],
    subtotal: 34,
    total: 34400,
  });
  assert.equal(r.status, 'ok');
  assert.match(r.notes[0], /Subtotal tercetak Rp34, tapi jumlah baris item Rp34\.400/);
});

test('Restoran: service + PB1 + pembulatan', () => {
  const r = validateReceipt({
    ...base,
    items: [item('Nasi Goreng', 2, 35000, 70000), item('Es Teh', 2, 15000, 30000)],
    subtotal: 100000,
    adjustments: [
      { label: 'Service 5%', type: 'service', amount: 5000 },
      { label: 'PB1 10%', type: 'tax', amount: 10500 },
      { label: 'Pembulatan', type: 'rounding', amount: -500 },
    ],
    total: 115000,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.tax_total, 15500);
  assert.deepEqual(r.notes, []);
});

test('PPN tercetak sebelum total tapi sudah termasuk harga', () => {
  const r = validateReceipt({
    ...base,
    items: [item('A', 1, 100000, 100000)],
    adjustments: [{ label: 'PPN 11%', type: 'tax', amount: 9910 }],
    total: 100000,
  });
  assert.equal(r.status, 'ok');
  assert.match(r.notes.join('\n'), /pajak dianggap sudah termasuk/);
});

test('Pembulatan tidak tercetak (selisih Rp50) → masih dianggap cocok', () => {
  const r = validateReceipt({ ...base, items: [item('A', 1, 43450, 43450)], total: 43500 });
  assert.equal(r.status, 'ok');
  assert.equal(r.final_total, 43500);
  assert.match(r.notes[0], /Selisih kecil Rp50 dianggap pembulatan/);
});

test('Selisih Rp101 sudah di luar toleransi', () => {
  const r = validateReceipt({ ...base, items: [item('A', 1, 43399, 43399)], total: 43500 });
  assert.equal(r.status, 'selisih');
});

test('Diskon item + voucher tambahan dengan nominal sama → voucher tetap dikurangkan', () => {
  const r = validateReceipt({
    ...base,
    items: [item('A', 1, 10000, 10000), { type: 'item_discount', name: 'Disc', qty: null, price: null, line_total: -800 }],
    subtotal: 9200,
    adjustments: [{ label: 'VOUCHER', type: 'voucher', amount: -800 }],
    total: 8400,
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.discount_total, 1600);
  assert.match(r.notes.join('\n'), /potongan tambahan/);
});

test('Hanya total yang terbaca → tidak bisa dicek, pakai total struk', () => {
  const r = validateReceipt({ ...base, items: [], total: 25000 });
  assert.equal(r.status, 'tidak_bisa_dicek');
  assert.equal(r.final_total, 25000);
});

test('Tidak ada nominal sama sekali → total_tidak_terbaca', () => {
  const r = validateReceipt({ ...base, items: [item('A', null, null, null)] });
  assert.equal(r.status, 'total_tidak_terbaca');
  assert.equal(r.final_total, null);
});

// ===== Normalisasi output Gemini =====

test('normalizeExtraction: format angka teks, tanda negatif, dan tipe', () => {
  const n = normalizeExtraction({
    store_name: 'Toko',
    items: [
      { type: 'item', name: 'A', qty: '2', price: '5,500', line_total: '11,000' },
      { type: 'item_discount', name: 'Disc.', line_total: 800 },
      { type: 'void', name: 'CANCEL', line_total: '(26,950)' },
      { type: 'aneh', name: '', qty: '0,512', price: null, line_total: 12800 },
    ],
    subtotal: '130.650',
    adjustments: [
      { label: 'VOUCHER', type: 'voucher', amount: '3,600' },
      { label: 'PB1', type: 'tax', amount: -1000 },
      { label: 'x', type: 'tidak dikenal', amount: null },
    ],
    total: 75400.4,
  });
  assert.deepEqual(n.items[0], { type: 'item', name: 'A', qty: 2, price: 5500, line_total: 11000 });
  assert.equal(n.items[1].line_total, -800);
  assert.equal(n.items[2].line_total, -26950);
  assert.equal(n.items[3].type, 'item');
  assert.equal(n.items[3].name, '(tanpa nama)');
  assert.equal(n.items[3].qty, 0.512);
  assert.equal(n.subtotal, 130650);
  assert.deepEqual(n.adjustments, [
    { label: 'VOUCHER', type: 'voucher', amount: -3600 },
    { label: 'PB1', type: 'tax', amount: 1000 },
  ]);
  assert.equal(n.total, 75400);
  assert.equal(n.paid, null);
});

test('normalizeExtraction: barang tanpa qty tercetak dianggap 1, harga satuan = jumlah', () => {
  // Meniru jawaban Gemini untuk struk supermarket yang hanya mencetak qty kalau > 1
  const n = normalizeExtraction({
    items: [
      { type: 'item', name: 'GREENFIELDS', qty: null, price: null, line_total: 46990 },
      { type: 'item', name: 'INDOMIE KALDU AYAM75', qty: 3, price: 3190, line_total: 9570 },
      { type: 'item', name: 'APEL FUJI', qty: 0.512, price: null, line_total: 25000 },
      { type: 'item', name: 'TEH', qty: null, price: 4000, line_total: 4000 },
      { type: 'item', name: 'KOPI', qty: null, price: 5000, line_total: 10000 },
      { type: 'item', name: 'KERTAS', qty: null, price: null, line_total: null },
      { type: 'item_discount', name: 'Disc.', qty: null, price: null, line_total: -800 },
    ],
    total: 94760,
  });
  const qtyPrice = n.items.map((it) => [it.name, it.qty, it.price]);
  assert.deepEqual(qtyPrice, [
    ['GREENFIELDS', 1, 46990],
    ['INDOMIE KALDU AYAM75', 3, 3190],
    ['APEL FUJI', 0.512, null], // berat tercetak → tidak diubah
    ['TEH', 1, 4000], // harga satuan = jumlah → jelas 1
    ['KOPI', null, 5000], // harga ≠ jumlah → qty bukan 1, tidak ditebak
    ['KERTAS', null, null], // tidak ada nominal → tidak diisi
    ['Disc.', null, null], // baris diskon tidak diubah
  ]);

  // Aturan ini tidak memunculkan catatan "baris tidak cocok" di validasi
  const r = validateReceipt(n);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.notes.filter((note) => note.startsWith('Baris "GREENFIELDS"') || note.startsWith('Baris "TEH"')), []);
});

// ===== Skema structured output Gemini =====

test('RESPONSE_SCHEMA sinkron dengan field yang dibaca normalizeExtraction', () => {
  const sortKeys = (o) => Object.keys(o).sort();
  const n = normalizeExtraction({
    items: [{ type: 'item', name: 'A', qty: 1, price: 1, line_total: 1 }],
    adjustments: [{ label: 'V', type: 'voucher', amount: -1 }],
  });

  const check = (schema, sample) => {
    const props = sortKeys(schema.properties);
    assert.deepEqual(props, sortKeys(sample), 'field skema ≠ field hasil normalisasi');
    assert.deepEqual([...schema.required].sort(), props, 'semua field harus required');
    assert.deepEqual([...schema.propertyOrdering].sort(), props, 'propertyOrdering harus memuat semua field');
  };
  check(RESPONSE_SCHEMA, n);
  check(RESPONSE_SCHEMA.properties.items.items, n.items[0]);
  check(RESPONSE_SCHEMA.properties.adjustments.items, n.adjustments[0]);
});
