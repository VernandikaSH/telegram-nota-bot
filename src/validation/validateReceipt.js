/**
 * Validasi angka struk. Fungsi murni: tidak memanggil Gemini, database, atau Telegram.
 *
 * Prinsip: Gemini hanya MENYALIN angka yang tercetak. Semua hitungan dilakukan di sini,
 * lalu dicocokkan dengan angka yang tercetak di struk.
 *
 * Cek yang dilakukan (masing-masing hanya kalau kedua sisinya terbaca):
 *   ① per baris  : qty × harga satuan ≈ jumlah baris
 *   ② subtotal   : Σ baris item ≈ subtotal tercetak (sebelum atau sesudah diskon item)
 *   ③ total      : Σ baris item + penyesuaian (voucher, pajak, service, pembulatan) ≈ total tercetak
 *   ④ pembayaran : bayar − kembalian ≈ total
 */

// Selisih sampai Rp100 dianggap sisa pembulatan, bukan salah baca
const TOLERANCE = 100;

const near = (a, b) => Math.abs(a - b) <= TOLERANCE;
const sum = (arr) => arr.reduce((s, x) => s + x, 0);

function rp(n) {
  const r = Math.round(n);
  return (r < 0 ? '-' : '') + 'Rp' + Math.abs(r).toLocaleString('id-ID');
}

const isDiscountType = (a) => a.type === 'discount' || a.type === 'voucher';

/**
 * @param {object} r - hasil ekstraksi yang sudah dinormalisasi (lihat extractReceipt.js)
 * @returns {{
 *   status: 'ok'|'selisih'|'total_dihitung_bot'|'tidak_bisa_dicek'|'total_tidak_terbaca',
 *   printed_total: number|null, computed_total: number|null, final_total: number|null,
 *   discount_total: number|null, tax_total: number|null, notes: string[]
 * }}
 */
function validateReceipt(r) {
  const notes = [];
  const items = Array.isArray(r.items) ? r.items : [];
  const adjustments = Array.isArray(r.adjustments) ? r.adjustments : [];

  // ① Cek per baris, sekaligus kumpulkan nominal tiap baris
  const lines = [];
  items.forEach((it) => {
    const type = it.type || 'item';
    const hasCalc = typeof it.qty === 'number' && typeof it.price === 'number';
    let amount = typeof it.line_total === 'number' ? it.line_total : null;

    if (type === 'item' && hasCalc) {
      const calc = Math.round(it.qty * it.price);
      if (amount === null) {
        amount = calc;
      } else if (!near(calc, amount)) {
        notes.push(
          `Baris "${it.name}": ${it.qty} × ${rp(it.price)} = ${rp(calc)}, tapi tercetak ${rp(amount)}`
        );
      }
    }

    if (amount === null) {
      notes.push(`Baris "${it.name}" tidak ada nominalnya, tidak ikut dihitung`);
      return;
    }
    lines.push({ type, amount });
  });

  const G = sum(lines.filter((l) => l.type === 'item').map((l) => l.amount));
  const D = sum(lines.filter((l) => l.type === 'item_discount').map((l) => l.amount)); // negatif
  const V = sum(lines.filter((l) => l.type === 'void').map((l) => l.amount)); // negatif
  const hasLines = lines.length > 0;
  const sNet = G + V + D; // sesudah diskon item
  const sGross = G + V; // sebelum diskon item

  // ② Cek subtotal (boleh cocok dengan sebelum ATAU sesudah diskon item)
  if (hasLines && r.subtotal !== null && r.subtotal !== undefined) {
    const okNet = near(r.subtotal, sNet);
    const okGross = D !== 0 && near(r.subtotal, sGross);
    if (!okNet && !okGross) {
      notes.push(
        `Subtotal tercetak ${rp(r.subtotal)}, tapi jumlah baris item ${rp(sNet)}` +
          (D !== 0 ? ` (${rp(sGross)} sebelum diskon item)` : '')
      );
    }
  }

  // Dasar hitungan: dari baris item kalau ada, kalau tidak dari subtotal tercetak
  let base = null;
  if (hasLines) base = sNet;
  else if (typeof r.subtotal === 'number') base = r.subtotal;

  // ③ Susun tafsiran yang mungkin (dibatasi, supaya tidak "kebetulan cocok")
  // Baris diskon di bawah yang nilainya sama dengan Σ diskon item = ringkasan, jangan dikurangkan dua kali
  const summaryIdx =
    D !== 0 ? adjustments.findIndex((a) => isDiscountType(a) && near(a.amount, D)) : -1;
  const taxIdx = adjustments.map((a, i) => (a.type === 'tax' ? i : -1)).filter((i) => i >= 0);

  const candidates = [];
  if (base !== null) {
    const totalWithout = (excluded) =>
      base + sum(adjustments.filter((_, i) => !excluded.has(i)).map((a) => a.amount));

    const summarySet = summaryIdx >= 0 ? new Set([summaryIdx]) : new Set();
    candidates.push({
      total: totalWithout(summarySet),
      excluded: summarySet,
      desc:
        summaryIdx >= 0
          ? `"${adjustments[summaryIdx].label}" dianggap ringkasan diskon item (tidak dikurangkan lagi)`
          : null,
    });
    if (summaryIdx >= 0) {
      candidates.push({
        total: totalWithout(new Set()),
        excluded: new Set(),
        desc: `"${adjustments[summaryIdx].label}" dihitung sebagai potongan tambahan`,
      });
    }
    if (taxIdx.length > 0) {
      const withTax = new Set([...summarySet, ...taxIdx]);
      candidates.push({
        total: totalWithout(withTax),
        excluded: withTax,
        desc: 'pajak dianggap sudah termasuk dalam harga',
      });
    }
  }

  const printed = typeof r.total === 'number' ? r.total : null;
  const computed = candidates.length > 0 ? candidates[0].total : null;

  let status;
  let finalTotal;
  let chosen = candidates[0] || null;

  if (printed !== null && computed !== null) {
    const match = candidates.find((c) => near(c.total, printed));
    if (match) {
      status = 'ok';
      finalTotal = printed;
      chosen = match;
      if (match.desc) notes.push(`Tafsiran: ${match.desc}`);
      if (printed !== match.total) {
        notes.push(`Selisih kecil ${rp(printed - match.total)} dianggap pembulatan`);
      }
    } else {
      status = 'selisih';
      finalTotal = null; // ditentukan user lewat tombol
      notes.push(
        `Total struk ${rp(printed)}, hitungan bot ${rp(computed)} (selisih ${rp(Math.abs(printed - computed))})`
      );
    }
  } else if (printed !== null) {
    status = 'tidak_bisa_dicek';
    finalTotal = printed;
    notes.push('Rincian item tidak terbaca, total struk tidak bisa dicek');
  } else if (computed !== null) {
    status = 'total_dihitung_bot';
    finalTotal = computed;
    notes.push('Total tidak terlihat di foto, dipakai hasil hitungan bot');
  } else {
    status = 'total_tidak_terbaca';
    finalTotal = null;
  }

  // ④ Cek pembayaran
  const paid = typeof r.paid === 'number' ? r.paid : null;
  const change = typeof r.change === 'number' ? r.change : null;
  if (paid !== null && change !== null) {
    const p = paid - change;
    if (status === 'selisih') {
      if (near(p, printed)) notes.push(`Bayar − kembalian (${rp(p)}) cocok dengan total struk`);
      else if (near(p, computed)) notes.push(`Bayar − kembalian (${rp(p)}) cocok dengan hitungan bot`);
    } else if (finalTotal !== null && !near(p, finalTotal)) {
      notes.push(`Bayar ${rp(paid)} − kembalian ${rp(change)} = ${rp(p)}, tidak sama dengan total ${rp(finalTotal)}`);
    }
  }

  // Ringkasan untuk kolom lama discount & tax (tetap diisi supaya data lama dan Sheets kompatibel)
  const excluded = chosen ? chosen.excluded : new Set();
  const discountAdj = sum(
    adjustments.filter((a, i) => isDiscountType(a) && a.amount < 0 && !(i === summaryIdx && excluded.has(i))).map((a) => a.amount)
  );
  const discountTotal = -(D + discountAdj);
  const taxTotal = sum(adjustments.filter((a) => a.type === 'tax' || a.type === 'service').map((a) => a.amount));

  return {
    status,
    printed_total: printed,
    computed_total: computed,
    final_total: finalTotal,
    discount_total: discountTotal > 0 ? discountTotal : null,
    tax_total: taxTotal !== 0 ? taxTotal : null,
    notes,
  };
}

module.exports = { validateReceipt, rp, TOLERANCE };
