const { GoogleGenerativeAI } = require('@google/generative-ai');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const EXTRACTION_PROMPT = `
Kamu adalah asisten yang MENYALIN isi foto struk/nota belanja Indonesia.
Tugasmu hanya menyalin angka yang tercetak. JANGAN menghitung, menjumlahkan, atau menebak angka.
Keluarkan HANYA JSON valid (tanpa markdown, tanpa penjelasan tambahan) dengan struktur persis seperti ini:

{
  "store_name": "string atau null",
  "transaction_date": "YYYY-MM-DD atau null",
  "items": [
    { "type": "item", "name": "string", "qty": number atau null, "price": number atau null, "line_total": number atau null }
  ],
  "subtotal": number atau null,
  "adjustments": [
    { "label": "string", "type": "discount", "amount": number }
  ],
  "total": number atau null,
  "paid": number atau null,
  "change": number atau null
}

Aturan angka:
- Semua nominal ditulis sebagai bilangan bulat rupiah. Koma atau titik pada nominal adalah PEMISAH RIBUAN:
  "13,500", "13.500", dan "13500" semuanya ditulis 13500. "130,650" ditulis 130650.
- Angka di dalam kurung atau bertanda minus adalah negatif: "(3,600)" ditulis -3600, "-800" ditulis -800.
- Angka yang tidak tercetak atau tidak terbaca ditulis null. Jangan dikarang dan jangan dihitung sendiri.

Aturan "items" (bagian daftar belanja, salin baris demi baris sesuai urutan di struk):
- type "item": barang biasa. "price" = harga satuan yang tercetak (null jika tidak ada),
  "line_total" = nominal di kolom paling kanan baris itu.
- Jika qty dan harga satuan tercetak di baris BAWAH nama barang (contoh "3 @ 3,190"), gabungkan ke barang di atasnya
  (qty 3, price 3190). Jangan dijadikan baris baru.
- Barang timbangan tanpa qty tercetak: qty null, price null, line_total diisi.
- type "item_discount": baris potongan yang tercetak di bawah sebuah barang (contoh "Disc. -800", "HEMAT -500").
  line_total negatif.
- type "void": baris CANCEL/VOID/BATAL. line_total negatif.

Aturan bagian bawah struk:
- "subtotal": nominal pada baris sebelum total, seperti "Subtotal", "HARGA JUAL", atau "Total Item".
  Abaikan angka jumlah barang (contoh "Total Item 7" atau "15 ITEMS"), ambil nominal rupiahnya. null jika tidak ada.
- "adjustments": HANYA baris yang letaknya di ANTARA subtotal dan TOTAL, contohnya voucher, diskon, "Total Disc.",
  service charge, pajak/PB1/PPN yang ditambahkan, dan pembulatan.
  "type" salah satu dari: "discount", "voucher", "tax", "service", "rounding", "other".
  "amount" negatif untuk potongan, positif untuk tambahan. "label" ditulis sesuai tulisan di struk.
- JANGAN masukkan ke "adjustments" baris yang letaknya SETELAH TOTAL: tunai/bayar, kembalian, "ANDA HEMAT",
  informasi DPP/PPN, voucher untuk belanja berikutnya, atau poin member.
- "total": nominal pada baris TOTAL / Total Belanja / Grand Total. Jika tidak terlihat (misalnya foto terpotong),
  tulis null. JANGAN dihitung sendiri.
- "paid": nominal TUNAI/Bayar/Payment/Debit. "change": nominal KEMBALI/Kembalian. null jika tidak ada.
- Jika tanggal tidak terlihat di struk, tulis null.
- Jangan tambahkan field lain di luar struktur di atas.
`;

const ITEM_TYPES = ['item', 'item_discount', 'void'];
const ADJUSTMENT_TYPES = ['discount', 'voucher', 'tax', 'service', 'rounding', 'other'];

/**
 * Ubah nominal jadi bilangan bulat rupiah. Menerima angka, atau teks seperti "13,500", "(3,600)", "-800".
 */
function toAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return null;
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s);
  return negative ? -Number(digits) : Number(digits);
}

/** Qty boleh desimal (barang timbangan), contoh "0,512" → 0.512 */
function toQty(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const n = parseFloat(v.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalisasi JSON dari Gemini supaya field yang hilang atau salah format tidak bikin crash di tempat lain.
 */
function normalizeExtraction(parsed) {
  const items = (Array.isArray(parsed.items) ? parsed.items : []).map((it) => {
    const type = ITEM_TYPES.includes(it.type) ? it.type : 'item';
    let lineTotal = toAmount(it.line_total);
    // Diskon dan pembatalan selalu negatif, walau Gemini lupa memberi tanda minus
    if (type !== 'item' && lineTotal !== null && lineTotal > 0) lineTotal = -lineTotal;
    const defaultName = { item: '(tanpa nama)', item_discount: 'Diskon', void: 'Batal' }[type];
    return {
      type,
      name: String(it.name ?? '').trim() || defaultName,
      qty: toQty(it.qty),
      price: toAmount(it.price),
      line_total: lineTotal,
    };
  });

  const adjustments = (Array.isArray(parsed.adjustments) ? parsed.adjustments : [])
    .map((a) => {
      const type = ADJUSTMENT_TYPES.includes(a.type) ? a.type : 'other';
      let amount = toAmount(a.amount);
      if (amount === null) return null;
      if ((type === 'discount' || type === 'voucher') && amount > 0) amount = -amount;
      if ((type === 'tax' || type === 'service') && amount < 0) amount = -amount;
      return { label: String(a.label ?? '').trim() || type, type, amount };
    })
    .filter(Boolean);

  return {
    store_name: parsed.store_name ?? null,
    transaction_date: parsed.transaction_date ?? null,
    items,
    subtotal: toAmount(parsed.subtotal),
    adjustments,
    total: toAmount(parsed.total),
    paid: toAmount(parsed.paid),
    change: toAmount(parsed.change),
  };
}

/**
 * Kirim gambar struk ke Gemini dan kembalikan hasil ekstraksi terstruktur.
 * @param {Buffer} imageBuffer - buffer gambar struk (jpg/png)
 * @param {string} mimeType - contoh: "image/jpeg"
 * @returns {Promise<object>} data terstruktur hasil ekstraksi
 */
async function extractReceipt(imageBuffer, mimeType = 'image/jpeg') {
  const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

  const result = await model.generateContent([
    { text: EXTRACTION_PROMPT },
    {
      inlineData: {
        data: imageBuffer.toString('base64'),
        mimeType,
      },
    },
  ]);

  let rawText;
  try {
    rawText = result.response.text().trim();
  } catch (err) {
    // Misal respons diblokir Gemini (safety) atau kosong → anggap foto tidak terbaca
    err.code = 'GEMINI_UNREADABLE';
    throw err;
  }

  // Gemini kadang membungkus JSON dengan ```json ... ``` walau sudah diminta tidak.
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const parseErr = new Error(
      `Gagal parse hasil Gemini sebagai JSON. Raw output: ${rawText.slice(0, 500)}`
    );
    parseErr.code = 'GEMINI_UNREADABLE';
    throw parseErr;
  }

  const normalized = normalizeExtraction(parsed || {});

  // Tidak ada satu pun nominal yang terbaca → kemungkinan bukan foto struk, jangan disimpan
  const hasItemAmount = normalized.items.some(
    (it) => it.line_total !== null || (it.qty !== null && it.price !== null)
  );
  if (!hasItemAmount && normalized.subtotal === null && normalized.total === null) {
    const emptyErr = new Error('Hasil Gemini kosong (kemungkinan bukan foto struk)');
    emptyErr.code = 'GEMINI_UNREADABLE';
    throw emptyErr;
  }

  return normalized;
}

module.exports = { extractReceipt, normalizeExtraction };
