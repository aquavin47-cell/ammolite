// ammolite/src/notify.js — notifikasi Telegram via Bot API (fetch).
// Kredensial HANYA dari .env: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID.
// Bila tidak diset -> fallback ke console, JANGAN crash.
// Token TIDAK PERNAH di-log. Yang dikirim: ENTRY, EXIT, ERROR KRITIS, ringkasan harian.
// Tanpa spam per-tick.
export class TelegramNotifier {
  constructor({ token = process.env.TELEGRAM_BOT_TOKEN || '', chatId = process.env.TELEGRAM_CHAT_ID || '' } = {}) {
    this.token = String(token).trim();
    this.chatId = String(chatId).trim();
    this.enabled = Boolean(this.token && this.chatId);
    this._lastDailyKey = null;
  }

  async send(text) {
    const line = `[notify] ${text}`;
    if (!this.enabled) {
      console.log(line);
      return { ok: false, reason: 'telegram-tidak-dikonfigurasi (console saja)' };
    }
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || j?.ok === false) {
        console.log(`${line} (telegram gagal: ${j?.description || `HTTP ${res.status}`})`);
        return { ok: false, reason: j?.description || `HTTP ${res.status}` };
      }
      return { ok: true };
    } catch (e) {
      console.log(`${line} (telegram error: ${e.message})`);
      return { ok: false, reason: e.message };
    }
  }

  entry({ symbol, mint, mcSol, sizeSol, dropPct, volumeRatio, mode }) {
    return this.send(
      `🟢 ENTRY [${mode}] ${symbol}\n` +
        `mint: ${mint}\n` +
        `MC: ${mcSol.toFixed(0)} SOL | size: ${sizeSol} SOL\n` +
        `dip 15m: ${dropPct.toFixed(2)}% | vol: ${volumeRatio.toFixed(2)}x`,
    );
  }

  exit({ symbol, mint, reason, pnlSol, pnlPct, capitalSol, mode }) {
    const label = { take_profit: 'TP +40%', stop_loss: 'SL -30%', time_stop: 'TIME-STOP 89m', shutdown: 'SHUTDOWN' }[reason] || reason;
    return this.send(
      `🔴 EXIT [${mode}] ${symbol} — ${label}\n` +
        `mint: ${mint}\n` +
        `PnL trade: ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(4)} SOL (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)\n` +
        `Modal berjalan: ${capitalSol.toFixed(4)} SOL`,
    );
  }

  error(message) {
    return this.send(`⚠️ ERROR KRITIS [ammolite]\n${message}`);
  }

  // Ringkasan harian — dipanggil sekali sehari oleh index.js (dicek via dayKey).
  dailySummary({ dayKey, trades, wins, losses, pnlSol, capitalSol, mode }) {
    if (this._lastDailyKey === dayKey) return Promise.resolve({ ok: false, reason: 'sudah-dikirim-hari-ini' });
    this._lastDailyKey = dayKey;
    return this.send(
      `📊 Ringkasan harian [${mode}] ${dayKey}\n` +
        `Trade: ${trades} (menang ${wins} / kalah ${losses})\n` +
        `PnL hari ini: ${pnlSol >= 0 ? '+' : ''}${pnlSol.toFixed(4)} SOL\n` +
        `Modal: ${capitalSol.toFixed(4)} SOL`,
    );
  }
}
