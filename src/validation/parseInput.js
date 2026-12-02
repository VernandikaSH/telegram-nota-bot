/**
 * Membaca ketikan user di Telegram (nominal, tanggal, qty × harga). Fungsi murni.
 */

/**
 * "75400", "75.400", "Rp 75.400", "75,400" → 75400. Format sen ("75.400,50") ditolak → null.
 * @param {object} [opts]
 * @param {boolean} [opts.allowZero] - terima 0 (mis. barang gratis)
 * @param {boolean} [opts.allowNegative] - terima tanda minus di depan ("-800")
 * @returns {number|null}
 */
function parseRupiah(text, { allowZero = false, allowNegative = false } = {}) {
  let s = String(text ?? '').replace(/\s/g, '');
  const negative = s.startsWith('-');
  if (negative) {
    if (!allowNegative) return null;
    s = s.slice(1);
  }
  s = s.replace(/^rp\.?/i, '');
  if (!/^\d[\d.,]*$/.test(s)) return null;
  if (/[.,]\d{1,2}$/.test(s)) return null; // ",50" / ".5" di akhir = sen, bukan ribuan
  const n = Number(s.replace(/[.,]/g, ''));
  if (!Number.isSafeInteger(n)) return null;
  if (n === 0 && !allowZero) return null;
  return negative ? -n : n;
}

/** "01/12/2026", "1-12-26", "01.12.2026", "2026-12-01" → "2026-12-01". Tanggal mustahil → null */
function parseDate(text) {
  const s = String(text ?? '').trim();
  let y;
  let m;
  let d;
  let match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) {
    [, y, m, d] = match;
  } else {
    match = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
    if (!match) return null;
    [, d, m, y] = match;
    if (y.length === 2) y = `20${y}`;
  }
  [y, m, d] = [Number(y), Number(m), Number(d)];
  // Date otomatis "menggeser" tanggal mustahil (31/02 → 03/03), jadi dicek ulang
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * "2 x 5.500", "2x5500", "2 @ 5.500", "0,512 x 25.000" → { qty, price, line_total }.
 * Koma/titik pada qty dibaca sebagai desimal (barang timbangan).
 */
function parseQtyPrice(text) {
  const match = String(text ?? '').trim().match(/^(\d+(?:[.,]\d+)?)\s*[x×@*]\s*(.+)$/i);
  if (!match) return null;
  const qty = Number(match[1].replace(',', '.'));
  const price = parseRupiah(match[2], { allowZero: true });
  if (!(qty > 0) || price === null) return null;
  return { qty, price, line_total: Math.round(qty * price) };
}

module.exports = { parseRupiah, parseDate, parseQtyPrice };
