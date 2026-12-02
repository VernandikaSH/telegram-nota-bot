// Daftar user Telegram yang boleh memakai bot, diambil dari env var
// ALLOWED_USER_IDS (dipisah koma), contoh: ALLOWED_USER_IDS=123456789,987654321
// Kalau kosong, SEMUA orang ditolak (fail-closed).
const ALLOWED = new Set(
  (process.env.ALLOWED_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

function isAllowed(userId) {
  return ALLOWED.has(String(userId));
}

module.exports = { isAllowed, ALLOWED };
