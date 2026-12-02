require('dotenv').config();

const express = require('express');
const TelegramBot = require('node-telegram-bot-api');

const { handlePhoto } = require('./handlers/photoHandler');
const { handleCallback } = require('./handlers/callbackHandler');
const { handleEditReply } = require('./handlers/editHandler');
const { cleanupExpiredEditSessions } = require('./handlers/editPrompt');
const { isAllowed, ALLOWED } = require('./auth/whitelist');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL; // kosongkan untuk mode polling (lokal)
const PORT = process.env.PORT || 8080;

if (!TOKEN) {
  console.error('TELEGRAM_BOT_TOKEN belum diset di .env');
  process.exit(1);
}

if (ALLOWED.size === 0) {
  console.warn('⚠️  ALLOWED_USER_IDS kosong — semua user akan ditolak. Kirim /start ke bot untuk melihat ID kamu.');
} else {
  console.log(`🔒 Whitelist aktif: ${ALLOWED.size} user diizinkan`);
}

const app = express();
app.use(express.json());

let bot;

if (WEBHOOK_URL) {
  bot = new TelegramBot(TOKEN, { webHook: { autoOpen: false } });
  const webhookPath = `/bot${TOKEN}`;

  bot.setWebHook(`${WEBHOOK_URL}${webhookPath}`)
    .then(() => console.log('✅ Webhook berhasil didaftarkan'))
    .catch((err) => console.error('❌ Gagal daftar webhook:', err.message));

  app.post(webhookPath, (req, res) => {
    bot.processUpdate(req.body);
    res.sendStatus(200);
  });

  console.log('Bot berjalan dalam mode WEBHOOK');
} else {
  // ==== MODE POLLING (development lokal, tidak butuh URL publik) ====
  bot = new TelegramBot(TOKEN, { polling: true });
  console.log('Bot berjalan dalam mode POLLING (lokal)');
}

// Health check endpoint — berguna supaya Render free tier tidak mengira service mati
app.get('/', (req, res) => {
  res.send('Telegram Nota Bot is running ✅');
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

// ==== Routing pesan Telegram ====

// Balasan untuk user yang tidak ada di whitelist (menyertakan ID-nya supaya mudah didaftarkan)
function rejectUser(msg) {
  console.log(`⛔ Akses ditolak: user ${msg.from?.id} (@${msg.from?.username || '-'})`);
  return bot.sendMessage(
    msg.chat.id,
    `⛔ Bot ini privat. ID Telegram kamu: ${msg.from?.id}`
  ).catch((err) => console.error('Gagal kirim pesan tolak:', err.message));
}

bot.on('photo', (msg) => {
  if (!isAllowed(msg.from?.id)) return rejectUser(msg);
  handlePhoto(bot, msg);
});

bot.on('callback_query', (callbackQuery) => {
  if (!isAllowed(callbackQuery.from?.id)) {
    return bot.answerCallbackQuery(callbackQuery.id, { text: '⛔ Kamu tidak diizinkan memakai bot ini.' })
      .catch((err) => console.error('Gagal jawab callback:', err.message));
  }
  handleCallback(bot, callbackQuery);
});

// Teks biasa = jawaban untuk sesi edit (kalau ada). Perintah "/..." ditangani handler lain.
// User di luar whitelist diabaikan diam-diam supaya tidak spam balasan.
bot.on('text', (msg) => {
  if (msg.text.startsWith('/')) return;
  if (!isAllowed(msg.from?.id)) return;
  handleEditReply(bot, msg);
});

bot.onText(/\/start/, (msg) => {
  if (!isAllowed(msg.from?.id)) return rejectUser(msg);
  bot.sendMessage(
    msg.chat.id,
    '👋 Halo! Kirim foto struk/nota belanja ke sini, nanti saya bacakan ringkasannya dan bisa langsung kamu simpan ke Google Sheets.'
  );
});

bot.on('polling_error', (err) => {
  console.error('Polling error:', err.message);
});

bot.on('webhook_error', (err) => {
  console.error('Webhook error:', err.message);
});

// ==== Bersihkan pertanyaan edit yang tidak dijawab (> 60 menit) ====
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

async function runEditSessionCleanup() {
  try {
    const removed = await cleanupExpiredEditSessions(bot);
    if (removed > 0) console.log(`🧹 ${removed} sesi edit kedaluwarsa dibersihkan`);
  } catch (err) {
    console.error('Gagal membersihkan sesi edit:', err.message);
  }
}

runEditSessionCleanup();
setInterval(runEditSessionCleanup, CLEANUP_INTERVAL_MS);

// Amankan server dari crash jika ada error jaringan tak terduga dari API Telegram
process.on('uncaughtException', (err) => {
  console.error('Terjadi Uncaught Exception:', err.message);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection di:', promise, 'alasan:', reason);
});