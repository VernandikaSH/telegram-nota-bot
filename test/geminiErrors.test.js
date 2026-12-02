const test = require('node:test');
const assert = require('node:assert/strict');

// Nilai palsu supaya modul bisa di-require tanpa .env (tidak ada koneksi sungguhan yang dibuat)
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || 'test';

const { GoogleGenerativeAI, GoogleGenerativeAIFetchError } = require('@google/generative-ai');
const { RESPONSE_SCHEMA } = require('../src/ai/extractReceipt');
const { handlePhoto } = require('../src/handlers/photoHandler');

// ===== Gemini palsu =====
// extractReceipt memanggil genAI.getGenerativeModel(); method itu diganti lewat prototype
// sehingga setiap test bisa menentukan sendiri apa yang "dijawab" Gemini.
let fakeGenerateContent;
let lastModelParams;
GoogleGenerativeAI.prototype.getGenerativeModel = function (params) {
  lastModelParams = params;
  return { generateContent: (...args) => fakeGenerateContent(...args) };
};

const geminiAnswers = (text) => async () => ({ response: { text: () => text } });

// ===== Telegram & download foto palsu =====
const originalFetch = global.fetch;
test.before(() => {
  global.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
});
test.after(() => {
  global.fetch = originalFetch;
});

function makeFakeBot() {
  const sent = [];
  return {
    sent,
    sendMessage: async (chatId, text) => {
      sent.push(text);
      return { message_id: sent.length };
    },
    deleteMessage: async () => true,
    getFileLink: async () => 'https://example.test/foto.jpg',
  };
}

const photoMsg = { chat: { id: 1 }, from: { id: 2 }, photo: [{ file_id: 'abc' }] };

/** Jalankan handlePhoto, kembalikan pesan terakhir ke user + log error yang tercetak */
async function runHandlePhoto() {
  const bot = makeFakeBot();
  const logs = [];
  const originalError = console.error;
  console.error = (line) => logs.push(String(line));
  try {
    await handlePhoto(bot, photoMsg);
  } finally {
    console.error = originalError;
  }
  return { reply: bot.sent[bot.sent.length - 1], logs };
}

// ===== Skenario =====

test('Gemini 429 (kuota habis) → pesan "limit AI tercapai"', async () => {
  fakeGenerateContent = async () => {
    throw new GoogleGenerativeAIFetchError(
      '[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/...: [429 Too Many Requests] Resource has been exhausted',
      429,
      'Too Many Requests'
    );
  };
  const { reply, logs } = await runHandlePhoto();
  assert.match(reply, /limit AI tercapai/);
  assert.match(logs[0], /stage=ai type=AI_RATE_LIMIT code=429/);
});

test('JSON terpotong (struk sangat panjang) → pesan "struk tidak terbaca"', async () => {
  fakeGenerateContent = geminiAnswers(
    '{"store_name":"INDOMARET","transaction_date":"2026-12-01","items":[{"type":"item","name":"POP MIE AY'
  );
  const { reply, logs } = await runHandlePhoto();
  assert.match(reply, /struk ini tidak terbaca/);
  assert.match(logs[0], /type=UNREADABLE code=GEMINI_UNREADABLE/);
  assert.match(logs[0], /Gagal parse hasil Gemini sebagai JSON/);
});

test('Respons diblokir Gemini (text() melempar error) → pesan "struk tidak terbaca"', async () => {
  fakeGenerateContent = async () => ({
    response: {
      text: () => {
        throw new Error('Candidate was blocked due to SAFETY');
      },
    },
  });
  const { reply, logs } = await runHandlePhoto();
  assert.match(reply, /struk ini tidak terbaca/);
  assert.match(logs[0], /type=UNREADABLE code=GEMINI_UNREADABLE/);
});

test('extractReceipt mengirim RESPONSE_SCHEMA ke Gemini', async () => {
  fakeGenerateContent = geminiAnswers('{"items":[]}');
  await runHandlePhoto();
  assert.equal(lastModelParams.generationConfig.responseMimeType, 'application/json');
  assert.equal(lastModelParams.generationConfig.responseSchema, RESPONSE_SCHEMA);
});
