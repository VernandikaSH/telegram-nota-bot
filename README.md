# Telegram Nota Bot

Bot Telegram pencatat struk belanja otomatis. Cukup kirim foto struk, bot membacanya dengan AI (Google Gemini), menampilkan ringkasan untuk dikonfirmasi, lalu menyimpannya ke database Supabase dan Google Sheets.

Tujuannya sederhana: tidak perlu lagi mencatat pengeluaran secara manual. Semua terjadi dalam satu percakapan Telegram, dan hasilnya langsung bisa dibuka sebagai spreadsheet.

![Kirim Foto ke Telegram](docs/docs1.png)
![Hasil Scan di Google Sheets](docs/docs2.png)
![Rekapan Seluruh Nota](docs/docs3.png)

## Cara Kerja

```
User kirim foto struk ke bot
        ↓
Bot ambil foto resolusi tertinggi → kirim ke Gemini (gemini-2.5-flash, structured output)
        ↓
Gemini menyalin isi struk ke JSON sesuai skema: toko, tanggal, item, subtotal, penyesuaian, total, bayar, kembali
        ↓
Bot menghitung ulang total dari rincian item dan mencocokkannya dengan total yang tercetak
        ↓
Transaksi disimpan ke Supabase dengan status "pending"
        ↓
Bot membalas ringkasan + tombol [✅ Simpan] [❌ Batal] [✏️ Edit]
        ↓
Edit   → koreksi toko, tanggal, total, catatan, atau item lewat chat (boleh berkali-kali)
Simpan → ditulis ke Google Sheets, status jadi "confirmed"
Batal  → status jadi "cancelled" (tidak ditulis ke Sheets)
```

## Fitur

- **Ekstraksi struk dengan structured output.** Gemini dipaksa menjawab JSON sesuai skema (`responseSchema`): nama field pasti sama, nominal pasti angka, dan jenis baris pasti salah satu nilai yang dikenal. Prompt hanya berisi aturan *membaca* struk, dan model dilarang menghitung atau mengarang angka (yang tidak tercetak diisi `null`). Hasilnya tetap dinormalisasi supaya format angka yang aneh tidak membuat crash.
- **Validasi total.** Bot menjumlahkan sendiri baris item dan penyesuaian (voucher, diskon, pajak, service, pembulatan), lalu mencocokkannya dengan total yang tercetak (toleransi Rp100). Kalau tidak cocok, user memilih: pakai total struk, pakai hitungan bot, atau isi sendiri. Kalau total tidak terlihat di foto (struk terpotong), dipakai hitungan bot.
- **Konfirmasi sebelum simpan.** Hasil ekstraksi ditampilkan dulu di chat, jadi data yang salah baca tidak langsung masuk ke spreadsheet.
- **Edit langsung di Telegram** selama transaksi belum disimpan:
  - Nama toko, tanggal, total, dan catatan bebas untuk nota tersebut.
  - Item: ubah nama, jumlah, atau qty × harga; tambah item yang terlewat; hapus item (dengan konfirmasi). Setiap perubahan item membuat validasi total dijalankan ulang. Item tambahan ditandai *(tambahan)*.
  - Hanya ada satu pertanyaan edit aktif di chat: tombol yang ditekan berulang tidak mengirim pertanyaan baru, dan pindah field menghapus pertanyaan sebelumnya. Pertanyaan yang tidak dijawab kedaluwarsa setelah 60 menit dan dibersihkan otomatis.
- **Status transaksi.** Setiap transaksi punya status `pending` → `confirmed` / `cancelled` di Supabase. Setelah disimpan, **data final ada di Google Sheets**. Koreksi transaksi yang sudah tersimpan dilakukan langsung di Sheets (lihat [Keterbatasan](#keterbatasan--rencana-pengembangan)).
- **Pencegahan simpan ganda.** Tombol yang ditekan dua kali tidak menulis data dua kali, karena hanya transaksi berstatus `pending` yang bisa diproses. Transaksi tanpa total juga tidak bisa disimpan.
- **Penanganan error yang jelas.** Kalau foto tidak terbaca atau bukan struk, bot meminta foto ulang. Kalau batas pemakaian AI tercapai (HTTP 429), bot memberi tahu untuk mencoba lagi 1–2 menit kemudian.
- **Google Sheets dengan dua tab:**
  - **Detail** (default `Sheet1`): satu blok per transaksi berisi info toko, rincian item (qty, harga satuan, jumlah), subtotal, penyesuaian, total, dan catatan. Nominal berformat Rupiah (negatif berwarna merah), header dan total ditebalkan, catatan panjang dibungkus, dan ada garis pemisah antar blok.
  - **Ringkasan**: satu baris per transaksi (ID, Tanggal, Bulan, Nama Toko, Total, Status, Catatan Anda) dengan header yang dibekukan dan filter. Kolom ID berupa hyperlink ke blok detailnya. Tanggal, toko, total, dan catatan berupa rumus yang merujuk ke blok detail, jadi koreksi cukup dilakukan di blok detail.
  - Tab, header, dan format dibuat otomatis kalau tab belum ada atau masih kosong.
  - Teks dari struk atau ketikan user yang diawali `=` `+` `-` `@` disimpan sebagai teks biasa, bukan dijalankan sebagai rumus.
- **Dua mode jalan.** Polling untuk development lokal (tanpa domain publik) dan webhook untuk production, dipilih otomatis dari ada/tidaknya `WEBHOOK_URL`.

## Tech Stack

| Layer | Teknologi |
|---|---|
| Runtime | Node.js 22 |
| Server | Express (endpoint webhook + health check) |
| Bot | Telegram Bot API (`node-telegram-bot-api`) |
| AI | Google Gemini `gemini-2.5-flash` (`@google/generative-ai`) |
| Database | Supabase (PostgreSQL) |
| Spreadsheet | Google Sheets API (`googleapis`, service account) |
| Deploy | Docker di Render |

## Struktur Project

```
telegram-nota-bot/
├── src/
│   ├── index.js                    → entry point: Express, mode webhook/polling, routing pesan,
│   │                                 pembersihan sesi edit berkala
│   ├── ai/extractReceipt.js        → prompt + skema structured output Gemini, normalisasi hasil
│   ├── validation/
│   │   ├── validateReceipt.js      → hitung ulang & cocokkan total (fungsi murni)
│   │   └── parseInput.js           → baca ketikan user: nominal, tanggal, qty × harga
│   ├── db/supabaseClient.js        → transaksi (pending/confirmed/cancelled) dan sesi edit
│   ├── sheets/appendToSheet.js     → tulis + format blok detail dan baris Ringkasan
│   └── handlers/
│       ├── photoHandler.js         → foto struk diterima: Gemini → validasi → ringkasan
│       ├── callbackHandler.js      → tombol Simpan / Batal / Edit
│       ├── editHandler.js          → menu edit & jawaban teks user (toko, tanggal, total, catatan)
│       ├── itemEditHandler.js      → edit item: daftar, ubah, tambah, hapus, validasi ulang
│       └── editPrompt.js           → pertanyaan edit: anti-spam, kedaluwarsa, pembersihan
├── test/                           → npm test (tanpa koneksi ke Gemini, Supabase, Telegram, Google)
├── .github/workflows/              → ping Supabase berkala supaya project free tier tidak di-pause
├── Dockerfile
├── package.json
├── .env.example
└── .gitignore
```

## Environment Variables

| Variabel | Wajib | Keterangan |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Ya | Token bot dari @BotFather |
| `GEMINI_API_KEY` | Ya | API key dari Google AI Studio |
| `SUPABASE_URL` | Ya | Supabase → Project Settings → API |
| `SUPABASE_KEY` | Ya | Service role key (hanya dipakai di server, jangan pernah dibagikan) |
| `GOOGLE_SERVICE_ACCOUNT_BASE64` | Ya | Seluruh isi file JSON service account Google, di-encode base64 |
| `SPREADSHEET_ID` | Ya | ID dari URL Google Sheets tujuan |
| `WEBHOOK_URL` | Production | URL publik service, tanpa garis miring di akhir. Kosongkan saat lokal agar bot memakai polling |
| `SHEET_NAME` | Tidak | Nama tab detail (default `Sheet1`) |
| `SUMMARY_SHEET_NAME` | Tidak | Nama tab ringkasan (default `Ringkasan`) |
| `PORT` | Tidak | Port server (default `8080`) |

Cara membuat `GOOGLE_SERVICE_ACCOUNT_BASE64` dari file JSON service account:

```bash
# macOS / Linux
base64 -w 0 service-account.json      # di macOS: base64 -i service-account.json
```

```powershell
# Windows PowerShell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("service-account.json"))
```

## Setup

### 1. Supabase

Buat tabel `transactions` dengan kolom berikut (sesuaikan dengan schema yang dipakai):

| Kolom | Tipe |
|---|---|
| `id` | bigint, primary key, auto increment |
| `telegram_user_id` | text |
| `store_name` | text |
| `transaction_date` | date |
| `items` | jsonb (baris struk: `type` item / item_discount / void, `name`, `qty`, `price`, `line_total`; `added_by_user: true` untuk item yang ditambahkan lewat edit) |
| `subtotal`, `discount`, `tax`, `total` | numeric (`total` = total final yang dipakai) |
| `adjustments` | jsonb, default `[]` (voucher, diskon, pajak, service, pembulatan di antara subtotal dan total) |
| `printed_total` | numeric (total yang tercetak di struk, null kalau tidak terbaca) |
| `computed_total` | numeric (total hasil hitungan bot) |
| `validation_status` | text (`ok` / `selisih` / `selisih_pakai_struk` / `selisih_pakai_hitungan` / `total_dihitung_bot` / `tidak_bisa_dicek` / `diedit_user`) |
| `validation_notes` | text |
| `user_note` | text (catatan dari user lewat tombol Edit) |
| `sheet_row` | integer (baris awal blok di sheet detail, diisi saat Simpan; persiapan sinkron Sheets ↔ Supabase) |
| `status` | text (`pending` / `confirmed` / `cancelled`) |
| `created_at` | timestamptz, default `now()` |

Buat juga tabel `edit_sessions` untuk mencatat "user sedang mengedit field apa di transaksi mana":

```sql
create table if not exists edit_sessions (
  telegram_user_id   text primary key,
  transaction_id     bigint not null references transactions(id) on delete cascade,
  field              text   not null,
  summary_message_id bigint,
  prompt_message_id  bigint,
  created_at         timestamptz not null default now()
);
alter table edit_sessions enable row level security;
```

Aktifkan **Row Level Security** di kedua tabel. Bot memakai key `service_role` yang selalu melewati RLS, jadi tidak perlu policy tambahan, sementara akses lewat key `anon` yang bersifat publik tertutup.

### 2. Google Sheets

1. Buat service account di Google Cloud dan aktifkan Google Sheets API.
2. Download file JSON kredensialnya, lalu ubah ke base64 (lihat di atas).
3. **Share spreadsheet tujuan ke email service account** (`client_email` di file JSON) dengan akses Editor. Tanpa ini, penyimpanan akan gagal dengan *permission denied*.

### 3. Jalankan lokal (mode polling)

```bash
npm install
cp .env.example .env     # isi semua variabel, kosongkan WEBHOOK_URL
npm start
```

Buka Telegram → chat bot → `/start` → kirim foto struk. Mode polling tidak butuh domain publik.

Tes otomatis: `npm test`. Gemini, Supabase, Telegram, dan Google Sheets dipalsukan di dalam test, jadi tidak butuh `.env` dan tidak memakai kuota.

Alternatif dengan Docker:

```bash
docker build -t nota-bot .
docker run --env-file .env -p 8080:8080 nota-bot
```

## Deploy ke Render (Docker)

1. Push repo ke GitHub (pastikan `.env` tidak ikut ter-commit).
2. Render → **New → Web Service** → hubungkan repo → pilih runtime **Docker**. Render otomatis memakai `Dockerfile` di root repo.
3. Masukkan semua environment variable di tab **Environment**.
4. Setelah deploy pertama berhasil, isi `WEBHOOK_URL` dengan URL service, misalnya `https://telegram-nota-bot.onrender.com`, lalu deploy ulang. Bot otomatis mendaftarkan webhook ke Telegram saat start.
5. Cek log: harus muncul `Bot berjalan dalam mode WEBHOOK` dan `✅ Webhook berhasil didaftarkan`.

**Deploy update:** push ke branch yang dipantau Render, dan Render otomatis build ulang. Kalau Auto-Deploy dimatikan (**Settings → Build & Deploy**), pakai **Manual Deploy → Deploy latest commit**. Kalau update butuh kolom atau tabel baru, jalankan SQL-nya di Supabase **sebelum** deploy.

Matikan bot lokal (mode polling) selama versi production berjalan. Keduanya memakai token yang sama dan tidak bisa menerima pesan bersamaan.

Endpoint `GET /` dipakai sebagai health check.

## Catatan & Troubleshooting

- **Kualitas foto menentukan hasil.** Struk buram, miring, atau terpotong membuat angka salah baca atau tidak terbaca. Validasi total akan menandainya, dan user bisa memperbaikinya lewat ✏️ Edit atau mengirim foto ulang.
- **Cold start Render free tier.** Service tidur setelah idle, jadi pesan pertama butuh beberapa detik untuk dibalas.
- **Bot diam total.** Biasanya token salah atau webhook lama masih terdaftar. Coba jalankan mode polling dulu (kosongkan `WEBHOOK_URL`) untuk mengisolasi masalah.
- **`409 Conflict: can't use getUpdates method while webhook is active` saat jalan lokal.** Webhook production masih aktif untuk token yang sama. Pakai token bot terpisah untuk development, atau hapus webhook sementara lewat `https://api.telegram.org/bot<TOKEN>/deleteWebhook` (webhook terpasang lagi otomatis saat service Render restart).
- **Error `relation "transactions" does not exist`.** Tabel belum dibuat di Supabase.
- **Error `column ... does not exist` atau tombol Edit/Simpan gagal setelah update.** Kolom atau tabel baru belum dibuat. Cocokkan schema dengan bagian [Setup Supabase](#1-supabase).
- **Mengosongkan Google Sheets dan mulai dari nol.** Hapus **kedua tab** (detail dan Ringkasan) lewat klik kanan pada tab → Hapus. Jangan hanya menghapus isinya: format lama akan tertinggal, dan rumus Ringkasan merujuk ke nomor baris di tab detail. Bot membuat ulang kedua tab saat transaksi berikutnya disimpan. Data di Supabase tidak perlu dihapus, tapi sebaiknya kosongkan `sheet_row` dan batalkan transaksi `pending` lama:
  ```sql
  update transactions set sheet_row = null where sheet_row is not null;
  update transactions set status = 'cancelled' where status = 'pending';
  ```

## Keterbatasan & Rencana Pengembangan

- **Koreksi setelah disimpan dilakukan di Google Sheets dan tidak tersinkron ke Supabase.** Setelah Simpan, Sheets adalah data final. Supabase menyimpan hasil scan dan riwayat status, dan tidak ada fitur yang membaca ulang transaksi `confirmed` dari Supabase, jadi perbedaan keduanya tidak berpengaruh. Kalau nanti butuh laporan dari Supabase, sinkron perlu dibuat dulu (misalnya Google Apps Script `onEdit`). Kolom `sheet_row` sudah disiapkan untuk menemukan blok tiap transaksi.
- **Penyesuaian di bagian bawah struk belum bisa diedit.** Voucher, diskon total, pajak, service, dan pembulatan mengikuti hasil scan. Kalau salah, koreksi lewat edit Total.
- **Transaksi `pending` yang tidak pernah dikonfirmasi tidak dibersihkan.** Sesi edit yang terbengkalai sudah dibersihkan otomatis, tapi transaksinya sendiri tetap `pending`. Perlu job berkala untuk membatalkan transaksi pending yang sudah lama.
- **Kategorisasi & rekap.** Tab Ringkasan sudah punya kolom Bulan dan filter. Belum ada rekap otomatis per bulan atau per toko, klasifikasi kategori (makanan, transport, belanja), atau command `/rekap` di Telegram.
- **Multi-user.** Saat ini satu spreadsheet untuk semua pengguna. Bisa dikembangkan agar setiap `telegram_user_id` punya spreadsheet sendiri.
