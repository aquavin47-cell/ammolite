// ammolite/src/strategy.js — fungsi MURNI (mudah diuji): filter, pemicu dip,
// keputusan exit. Tidak ada I/O, tidak ada network, tidak ada trading di sini.
export function lastClosedCandles(candles, n) {
  if (!Array.isArray(candles) || candles.length < n) return null;
  return candles.slice(-n);
}

// Penurunan harga % selama windowMin menit terakhir (close vs close window lalu).
// candles: array candle menit terurut (t naik). Butuh windowMin+1 candle.
export function dropPct(candles, windowMin = 15) {
  const w = lastClosedCandles(candles, windowMin + 1);
  if (!w) return null;
  const ref = w[0].c;
  const now = w[w.length - 1].c;
  if (!(ref > 0) || !(now > 0)) return null;
  return ((now - ref) / ref) * 100;
}

// Rasio volume: total volume windowMin terakhir / rata-rata volume per windowMin
// selama avgWindowMin sebelumnya. >= 2 berarti volume ~2x rata-rata.
export function volumeRatio(candles, windowMin = 15, avgWindowMin = 60) {
  const need = windowMin + avgWindowMin;
  if (!Array.isArray(candles) || candles.length < windowMin + 1) return null;
  const recent = candles.slice(-windowMin);
  const recentVol = recent.reduce((s, c) => s + (c.v || 0), 0);
  const baselineCandles = candles.slice(-need, -windowMin);
  if (baselineCandles.length === 0) return null;
  const baseVolPerMin =
    baselineCandles.reduce((s, c) => s + (c.v || 0), 0) / baselineCandles.length;
  const baseVolWindow = baseVolPerMin * windowMin;
  if (!(baseVolWindow > 0)) return null;
  return recentVol / baseVolWindow;
}

// Evaluasi pemicu entry untuk satu token. Kembalikan { enter, dropPct, volumeRatio, reasons }.
export function evaluateTrigger(token, cfg) {
  const t = cfg.trigger;
  const drop = dropPct(token.candles, t.drop_window_min);
  const vol = volumeRatio(token.candles, t.drop_window_min, t.volume_avg_window_min);
  const reasons = [];
  if (drop === null) reasons.push('candle-kurang');
  else if (drop > -t.drop_pct + 1e-9) reasons.push(`drop-${drop.toFixed(2)}%-kurang-dari-${t.drop_pct}%`);
  if (t.require_volume_confirm) {
    if (vol === null) reasons.push('volume-tak-diketahui');
    else if (vol < t.volume_ratio_min - 1e-9) reasons.push(`vol-ratio-${vol.toFixed(2)}x-kurang-dari-${t.volume_ratio_min}x`);
  }
  return { enter: reasons.length === 0, dropPct: drop, volumeRatio: vol, reasons };
}

// Return % posisi dari harga entry ke harga saat ini.
export function positionReturnPct(entryPrice, price) {
  if (!(entryPrice > 0) || !(price > 0)) return null;
  return ((price - entryPrice) / entryPrice) * 100;
}

// Keputusan exit untuk satu posisi terbuka pada satu candle baru (pakai high/low
// candle = eksekusi realistis, bukan close — lihat peringatan SL ketat di rules).
// position: { entryPrice, openedAtMs }. nowMs: waktu candle terakhir (ms).
// Kembalikan { reason: 'take_profit' | 'stop_loss' | 'time_stop', price } atau null.
export function evaluateExit(position, candle, nowMs, cfg) {
  const e = cfg.exit;
  // Posisi menyimpan entryPriceUsd; terima juga entryPrice (dipakai test lama).
  const entry = position.entryPriceUsd ?? position.entryPrice;
  if (!(entry > 0)) return null;
  const tpPrice = entry * (1 + e.tp_pct / 100);
  const slPrice = entry * (1 + e.sl_pct / 100);
  if (candle.h >= tpPrice) return { reason: 'take_profit', price: tpPrice };
  if (candle.l <= slPrice) return { reason: 'stop_loss', price: slPrice };
  if (nowMs - position.openedAtMs >= e.time_stop_s * 1000) {
    return { reason: 'time_stop', price: candle.c };
  }
  return null;
}

// Ukuran posisi: default config, dijepit ke [min, max] dan ke saldo paper yang ada.
export function clampSize(sol, cfg, availableSol) {
  const s = cfg.size;
  let n = Number(sol);
  if (!Number.isFinite(n) || n <= 0) n = s.default_sol;
  n = Math.max(s.min_sol, Math.min(s.max_sol, n));
  if (Number.isFinite(availableSol)) n = Math.min(n, availableSol);
  return n;
}
