// ammolite/test/trigger.test.js — unit check matematika pemicu + exit + config.
// Dijalankan: npm test  (node test/trigger.test.js). Tanpa framework, tanpa network.
import assert from 'node:assert/strict';
import { dropPct, volumeRatio, evaluateTrigger, evaluateExit, clampSize, positionReturnPct } from '../src/strategy.js';
import { loadConfig, validateLiveConfig } from '../src/config.js';
import { RiskManager } from '../src/risk.js';

const MIN = 60_000;
const T0 = Date.now() - 200 * MIN;

// Candle sintetis: close linear dari->ke, volume per menit tetap.
function candles(n, from, to, vol) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = from + ((to - from) * (i + 1)) / n;
    out.push({ t: T0 + i * MIN, o: c, h: c * 1.001, l: c * 0.999, c, v: vol });
  }
  return out;
}

let n = 0;
function check(name, fn) {
  n += 1;
  fn();
  console.log(`  ok ${n}. ${name}`);
}

// --- dropPct ---
check('drop 15m: 100 -> 90 = -10%', () => {
  const c = [...candles(60, 100, 100, 10), ...candles(15, 100, 90, 10)];
  assert.equal(dropPct(c, 15).toFixed(2), '-10.00');
});
check('drop 15m: candle kurang -> null', () => {
  assert.equal(dropPct(candles(10, 100, 90, 10), 15), null);
});
check('drop 15m: naik +5% -> +5', () => {
  const c = [...candles(60, 100, 100, 10), ...candles(15, 100, 105, 10)];
  assert.equal(dropPct(c, 15).toFixed(2), '5.00');
});

// --- volumeRatio ---
check('volume ratio: baseline 10/mnt, recent 25/mnt = 2.5x', () => {
  const c = [...candles(60, 100, 100, 10), ...candles(15, 100, 90, 25)];
  assert.equal(volumeRatio(c, 15, 60).toFixed(2), '2.50');
});
check('volume ratio: recent 15/mnt vs baseline 10/mnt = 1.5x', () => {
  const c = [...candles(60, 100, 100, 10), ...candles(15, 100, 90, 15)];
  assert.equal(volumeRatio(c, 15, 60).toFixed(2), '1.50');
});
check('volume ratio: candle kurang -> null', () => {
  assert.equal(volumeRatio(candles(10, 100, 90, 10), 15, 60), null);
});

// --- evaluateTrigger ---
const cfg = loadConfig();
check('trigger: dip -10% + vol 2.5x -> ENTER', () => {
  const token = { candles: [...candles(60, 100, 100, 10), ...candles(15, 100, 90, 25)] };
  const r = evaluateTrigger(token, cfg);
  assert.equal(r.enter, true);
  assert.equal(r.dropPct.toFixed(2), '-10.00');
  assert.equal(r.volumeRatio.toFixed(2), '2.50');
});
check('trigger: dip -4% -> TIDAK enter', () => {
  const token = { candles: [...candles(60, 100, 100, 10), ...candles(15, 100, 96, 25)] };
  assert.equal(evaluateTrigger(token, cfg).enter, false);
});
check('trigger: dip tepat -8% (batas) -> ENTER', () => {
  const token = { candles: [...candles(60, 100, 100, 10), ...candles(15, 100, 92, 25)] };
  assert.equal(evaluateTrigger(token, cfg).enter, true);
});
check('trigger: dip -10% tapi vol 1.5x -> TIDAK enter (butuh konfirmasi volume)', () => {
  const token = { candles: [...candles(60, 100, 100, 10), ...candles(15, 100, 90, 15)] };
  assert.equal(evaluateTrigger(token, cfg).enter, false);
});

// --- evaluateExit ---
// NOTE: posisi asli menyimpan entryPriceUsd (bukan entryPrice) — test memakai
// nama field yang sama dengan produksi supaya mismatch field ketahuan.
const pos = { entryPriceUsd: 100, openedAtMs: T0 };
check('exit: high >= +40% -> take_profit', () => {
  const r = evaluateExit(pos, { h: 140.5, l: 99, c: 140 }, T0 + 10 * MIN, cfg);
  assert.equal(r?.reason, 'take_profit');
});
check('exit: low <= -30% -> stop_loss', () => {
  const r = evaluateExit(pos, { h: 101, l: 69.5, c: 70 }, T0 + 10 * MIN, cfg);
  assert.equal(r?.reason, 'stop_loss');
});
check('exit: umur >= 89 mnt tanpa TP/SL -> time_stop', () => {
  const r = evaluateExit(pos, { h: 105, l: 95, c: 100 }, T0 + 89 * MIN, cfg);
  assert.equal(r?.reason, 'time_stop');
});
check('exit: datar di menit ke-10 -> null', () => {
  assert.equal(evaluateExit(pos, { h: 105, l: 95, c: 100 }, T0 + 10 * MIN, cfg), null);
});
check('exit: TP didahulukan bila high & low kena dua-duanya', () => {
  const r = evaluateExit(pos, { h: 145, l: 60, c: 100 }, T0 + 10 * MIN, cfg);
  assert.equal(r?.reason, 'take_profit');
});

// --- clampSize + return ---
// Ekspektasi diturunkan dari config (bukan hardcode) supaya tidak rapuh bila
// ukuran default/min/max berubah. Config saat ini: default 0,2 / min 0,2 / maks 1.
check('clampSize: default config, dijepit [min,max], hormati saldo', () => {
  const s = cfg.size;
  assert.equal(clampSize(s.default_sol, cfg, 100), s.default_sol);
  assert.equal(clampSize(0.01, cfg, 100), s.min_sol);
  assert.equal(clampSize(50, cfg, 100), s.max_sol);
  assert.equal(clampSize(s.default_sol, cfg, 0.1), 0.1); // saldo < min -> dijepit ke saldo
});
check('positionReturnPct: 100 -> 140 = +40%', () => {
  assert.equal(positionReturnPct(100, 140), 40);
});

// --- RiskManager: batas modal terbuka ---
check('risk: modal terbuka tidak boleh melebihi modal awal', () => {
  const cfgBig = { ...cfg, risk: { ...cfg.risk, max_open_positions: 10 } };
  const r = new RiskManager(cfgBig); // modal awal = paper_capital_sol (1 SOL)
  assert.equal(r.startCapitalSol, cfg.risk.paper_capital_sol);
  assert.equal(r.canOpenWithSize(0.2), true);
  for (let i = 0; i < 5; i++) r.onOpen(0.2);
  assert.equal(r.openCapitalSol.toFixed(2), '1.00');
  assert.equal(r.canOpenWithSize(0.2), false); // 1,2 > modal 1
  r.onClose(0, 0.2);
  assert.equal(r.openCapitalSol.toFixed(2), '0.80');
  assert.equal(r.snapshot().openCapitalSol.toFixed(2), '0.80');
  assert.equal(r.canOpenWithSize(0.2), true); // 1,0 <= 1
});

// --- config & live guard ---
check('config: DRY_RUN default true', () => {
  assert.equal(loadConfig().DRY_RUN, true);
});
check('config: modal paper 1 SOL, ukuran default 0,2 / min 0,2 / maks 1', () => {
  const c = loadConfig();
  assert.equal(c.risk.paper_capital_sol, 1);
  assert.equal(c.size.default_sol, 0.2);
  assert.equal(c.size.min_sol, 0.2);
  assert.equal(c.size.max_sol, 1);
});
check('config: TP +40 / SL -30 / time-stop 5340s', () => {
  const c = loadConfig();
  assert.equal(c.exit.tp_pct, 40);
  assert.equal(c.exit.sl_pct, -30);
  assert.equal(c.exit.time_stop_s, 5340);
});
check('live guard: DRY_RUN=false tanpa RPC/key -> ditolak (ok=false)', () => {
  const savedRpc = process.env.SOLANA_RPC_URL;
  const savedRpcs = process.env.SOLANA_RPC_URLS;
  const savedKey = process.env.BOT_WALLET_PRIVATE_KEY;
  delete process.env.SOLANA_RPC_URL;
  delete process.env.SOLANA_RPC_URLS;
  delete process.env.BOT_WALLET_PRIVATE_KEY;
  const v = validateLiveConfig({ ...cfg, DRY_RUN: false });
  assert.equal(v.ok, false);
  assert.ok(v.errors.length >= 2);
  if (savedRpc !== undefined) process.env.SOLANA_RPC_URL = savedRpc;
  if (savedRpcs !== undefined) process.env.SOLANA_RPC_URLS = savedRpcs;
  if (savedKey !== undefined) process.env.BOT_WALLET_PRIVATE_KEY = savedKey;
});
check('live guard: DRY_RUN=false + SOLANA_RPC_URLS saja + key -> lolos', () => {
  const savedRpc = process.env.SOLANA_RPC_URL;
  const savedRpcs = process.env.SOLANA_RPC_URLS;
  const savedKey = process.env.BOT_WALLET_PRIVATE_KEY;
  delete process.env.SOLANA_RPC_URL;
  process.env.SOLANA_RPC_URLS = 'https://a.example,https://b.example';
  process.env.BOT_WALLET_PRIVATE_KEY = 'x'.repeat(88); // hanya dicek keberadaannya
  const v = validateLiveConfig({ ...cfg, DRY_RUN: false });
  assert.equal(v.ok, true);
  if (savedRpc !== undefined) process.env.SOLANA_RPC_URL = savedRpc;
  if (savedRpcs !== undefined) process.env.SOLANA_RPC_URLS = savedRpcs;
  else delete process.env.SOLANA_RPC_URLS;
  if (savedKey !== undefined) process.env.BOT_WALLET_PRIVATE_KEY = savedKey;
  else delete process.env.BOT_WALLET_PRIVATE_KEY;
});
check('live guard: DRY_RUN=true -> lolos tanpa key', () => {
  assert.equal(validateLiveConfig({ ...cfg, DRY_RUN: true }).ok, true);
});

console.log(`\nTRIGGER TEST: ${n} check lolos.`);
