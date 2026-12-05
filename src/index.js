// ammolite/src/index.js — loop utama.
// Mode:
//   - DRY_RUN=true (default): PaperBroker. Tidak ada transaksi nyata.
//   - DRY_RUN=false: LiveBroker (PumpSwap SDK, RPC ROLLING). Hanya jalan bila
//     SOLANA_RPC_URL / SOLANA_RPC_URLS + BOT_WALLET_PRIVATE_KEY valid; bila
//     tidak -> MENOLAK start dengan pesan jelas.
//   - AMMOLITE_DEMO=1: mode demo (selalu paper) — skenario mock, jam virtual, lalu exit.
// Sinyal stop (SIGINT/SIGTERM): posisi PAPER ditutup (alasan shutdown), state
// ditulis, notifikasi dikirim. Posisi LIVE dibiarkan terbuka + dicatat di state
// (user yang mengelola sendiri) — bot tidak pernah menjual live otomatis saat stop.
import { loadConfig, loadEnvFile, validateLiveConfig, env, ROOT_DIR } from './config.js';
import { resolveRpcUrls } from './rpc.js';
import { DataFeed } from './data.js';
import { evaluateTrigger, evaluateExit, clampSize, positionReturnPct } from './strategy.js';
import { PaperBroker, LiveBroker, LAMPORTS_PER_SOL } from './execution.js';
import { RiskManager } from './risk.js';
import { Logger } from './logger.js';
import { TelegramNotifier } from './notify.js';
import { createMockFeed, DEMO_EXPECTED } from './mock.js';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MODE = () => (globalThis.__AMMOLITE_CFG.DRY_RUN ? 'paper' : 'live');

loadEnvFile();
const cfg = loadConfig();
globalThis.__AMMOLITE_CFG = cfg;

const logger = new Logger(join(ROOT_DIR, 'data'));
const notify = new TelegramNotifier();
const risk = new RiskManager(cfg);
const feed = new DataFeed(cfg);

let broker;
let shuttingDown = false;
const positions = new Map(); // mint -> position
let stats = { wins: 0, losses: 0 };
let lastFeedErrorNotifyAt = 0;

function fmtSol(n) {
  return `${n >= 0 ? '+' : ''}${Number(n).toFixed(4)} SOL`;
}

async function availableSol() {
  if (cfg.DRY_RUN) return broker.solBalance;
  const bal = await broker.getBalance(broker.wallet); // rolling RPC
  return bal / LAMPORTS_PER_SOL - (cfg.execution.min_sol_buffer ?? 0.02);
}

// Buka posisi (paper/live sama jalurnya; beda hanya di broker).
async function openPosition(token, triggerInfo, nowMs, solUsd) {
  const sizeSol = clampSize(cfg.size.default_sol, cfg, await availableSol());
  if (sizeSol < cfg.size.min_sol) {
    logger.event('entry_skip', { mint: token.mint, reason: `saldo-tidak-cukup-untuk-min-${cfg.size.min_sol}-SOL` });
    return null;
  }
  // Total posisi terbuka tidak boleh melebihi modal awal.
  if (!risk.canOpenWithSize(sizeSol)) {
    logger.event('entry_skip', { mint: token.mint, reason: `modal-terbuka-penuh (terbuka ${risk.openCapitalSol.toFixed(2)} + ${sizeSol} > modal ${risk.startCapitalSol} SOL)` });
    return null;
  }
  const priceUsd = token.candles[token.candles.length - 1].c;
  let fill;
  if (cfg.DRY_RUN) {
    fill = broker.buy({ mint: token.mint, symbol: token.symbol, priceUsd, solAmount: sizeSol, solUsd });
  } else {
    fill = await broker.buy({ poolAddress: token.poolAddress, baseMint: token.mint, solAmount: sizeSol, priceUsd });
  }
  const pos = {
    mint: token.mint,
    symbol: token.symbol,
    poolAddress: token.poolAddress,
    entryPriceUsd: fill.fillPriceUsd ?? priceUsd,
    entrySol: sizeSol,
    tokens: fill.tokensReceived ?? 0,
    openedAtMs: nowMs,
    dropPct: triggerInfo.dropPct,
    volumeRatio: triggerInfo.volumeRatio,
    signature: fill.signature || null,
  };
  positions.set(token.mint, pos);
  risk.onOpen(sizeSol);
  logger.trade({ event: 'open', mode: MODE(), ...pos, tokens: pos.tokens });
  logger.event('entry', { mint: token.mint, symbol: token.symbol, sizeSol, dropPct: triggerInfo.dropPct, volumeRatio: triggerInfo.volumeRatio });
  await notify.entry({ symbol: token.symbol, mint: token.mint, mcSol: token.mcSol, sizeSol, dropPct: triggerInfo.dropPct, volumeRatio: triggerInfo.volumeRatio, mode: MODE() });
  console.log(`[entry] ${token.symbol} ${sizeSol} SOL @ $${pos.entryPriceUsd.toFixed(6)} (dip ${triggerInfo.dropPct.toFixed(2)}%, vol ${triggerInfo.volumeRatio.toFixed(2)}x)`);
  return pos;
}

// Tutup posisi dengan alasan TP/SL/time-stop/shutdown.
async function closePosition(pos, reason, exitPriceUsd, nowMs, solUsd) {
  let fill;
  if (cfg.DRY_RUN) {
    fill = broker.sell({ mint: pos.mint, symbol: pos.symbol, priceUsd: exitPriceUsd, tokens: pos.tokens, solUsd });
  } else {
    fill = await broker.sell({ poolAddress: pos.poolAddress, baseMint: pos.mint });
  }
  const solOut = fill.solReceived ?? 0;
  const pnlSol = solOut - pos.entrySol;
  const pnlPct = positionReturnPct(pos.entryPriceUsd, exitPriceUsd) ?? (pnlSol / pos.entrySol) * 100;
  positions.delete(pos.mint);
  risk.onClose(pnlSol, pos.entrySol);
  if (pnlSol >= 0) stats.wins += 1;
  else stats.losses += 1;
  const rec = {
    event: 'close',
    mode: MODE(),
    mint: pos.mint,
    symbol: pos.symbol,
    reason,
    entryPriceUsd: pos.entryPriceUsd,
    exitPriceUsd,
    entrySol: pos.entrySol,
    solOut,
    pnlSol,
    pnlPct,
    holdMs: nowMs - pos.openedAtMs,
    signature: fill.signature || null,
  };
  logger.trade(rec);
  logger.event('exit', { mint: pos.mint, symbol: pos.symbol, reason, pnlSol });
  await notify.exit({ symbol: pos.symbol, mint: pos.mint, reason, pnlSol, pnlPct, capitalSol: risk.capitalSol, mode: MODE() });
  console.log(`[exit] ${pos.symbol} ${reason} PnL ${fmtSol(pnlSol)} (${pnlPct.toFixed(2)}%)`);
  return rec;
}

// Satu tick untuk satu token: evaluasi exit (bila ada posisi) lalu entry (bila tidak).
async function tickToken(token, nowMs, solUsd) {
  const pos = positions.get(token.mint);
  const last = token.candles[token.candles.length - 1];
  if (!last) return;
  if (pos) {
    const ex = evaluateExit(pos, last, nowMs, cfg);
    if (ex) await closePosition(pos, ex.reason, ex.price, nowMs, solUsd);
    return;
  }
  if (!risk.canOpen() || risk.dailyLossBreached()) return;
  const trig = evaluateTrigger(token, cfg);
  if (trig.enter) await openPosition(token, trig, nowMs, solUsd);
}

function saveState() {
  logger.saveState({
    mode: MODE(),
    dryRun: cfg.DRY_RUN,
    positions: [...positions.values()].map((p) => ({ ...p })),
    risk: risk.snapshot(),
    stats,
  });
}

async function maybeDailySummary() {
  const hour = new Date().getHours();
  if (hour < (cfg.notify.daily_summary_hour_local ?? 21)) return;
  const key = RiskManager.dayKey(new Date());
  if (cfg.notify.on_daily_summary) {
    await notify.dailySummary({ dayKey: key, trades: risk.tradesToday, wins: stats.wins, losses: stats.losses, pnlSol: risk.pnlTodaySol, capitalSol: risk.capitalSol, mode: MODE() });
  }
}

// ------------------------------------------------------------- LIVE LOOP
async function runLive() {
  console.log(`[ammolite] mode=${MODE()} dry_run=${cfg.DRY_RUN} tp=+${cfg.exit.tp_pct}% sl=${cfg.exit.sl_pct}% time-stop=${cfg.exit.time_stop_s}s max_pos=${cfg.risk.max_open_positions} (ASUMSI)`);
  if (!cfg.DRY_RUN) {
    console.log(`[ammolite] LIVE wallet: ${broker.walletAddress}`);
    console.log('[ammolite] PERINGATAN: live BELUM teruji — validasi dulu dengan jumlah kecil.');
  }
  let lastScreenAt = 0;
  const screenEveryMs = cfg.data.screen_interval_min * 60_000;
  const pollMs = cfg.data.poll_interval_s * 1000;

  while (!shuttingDown) {
    try {
      risk.rollDay();
      const now = Date.now();
      if (now - lastScreenAt >= screenEveryMs) {
        lastScreenAt = now;
        const { candidates, screened, rejected } = await feed.screenCandidates();
        logger.event('screen', { screened, candidates: candidates.map((c) => c.symbol), rejected: rejected.length });
        console.log(`[screen] ${screened} token dicek, ${candidates.length} lolos filter (${candidates.map((c) => c.symbol).join(', ') || '-'})`);
      }
      const solUsd = await feed.getSolUsd();
      for (const token of feed.registry.all()) {
        if (shuttingDown) break;
        try {
          await feed.refreshCandles(token.mint);
        } catch (e) {
          logger.event('feed_error', { mint: token.mint, error: e.message });
          if (Date.now() - lastFeedErrorNotifyAt > 10 * 60_000) {
            lastFeedErrorNotifyAt = Date.now();
            await notify.error(`Feed gagal untuk ${token.symbol}: ${e.message}`);
          }
          continue;
        }
        await tickToken(token, Date.now(), solUsd);
      }
      feed.registry.prune();
      saveState();
      await maybeDailySummary();
    } catch (e) {
      logger.event('loop_error', { error: e.message });
      console.error(`[loop] error: ${e.message}`);
    }
    await sleep(pollMs);
  }
}

// ------------------------------------------------------------- DEMO / SMOKE TEST
async function runDemo() {
  console.log('[ammolite] MODE DEMO (paper, candle sintetis, jam virtual)');
  // Hitung baris log yang sudah ada, supaya ringkasan hanya menghitung trade
  // dari sesi demo ini (trades.jsonl terakumulasi antar run).
  const { readFileSync, existsSync } = await import('node:fs');
  const prevLines = existsSync(logger.tradesPath)
    ? readFileSync(logger.tradesPath, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  const { tokens, solUsd, maxLen } = createMockFeed();
  const outcomes = {};
  const rejected = {};
  for (const t of tokens) {
    feed.registry.upsert({ ...t, candles: [] });
    const f = feed.checkFilter(t);
    if (!f.pass) rejected[t.symbol] = f.reasons.join(',');
  }
  for (let i = 0; i < maxLen; i++) {
    const nowMs = tokens[0].candles[0].t + i * 60_000;
    for (const t of tokens) {
      if (i >= t.candles.length) continue;
      const reg = feed.registry.get(t.mint);
      feed.registry.pushCandles(t.mint, [t.candles[i]]);
      if (rejected[t.symbol]) continue; // ditolak filter -> tidak dipantau
      await tickToken(reg, nowMs, solUsd);
    }
    await sleep(10);
  }
  // Tutup posisi yang masih terbuka di akhir demo (dicatat sebagai time-stop bila lewat).
  for (const pos of [...positions.values()]) {
    const reg = feed.registry.get(pos.mint);
    const last = reg.candles[reg.candles.length - 1];
    await closePosition(pos, 'time_stop', last.c, last.t, solUsd);
  }
  // Kumpulkan hasil dari trades.jsonl sesi ini saja (bukan akumulasi run lama).
  const allLines = readFileSync(logger.tradesPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const lines = allLines.slice(prevLines);
  const closes = {};
  for (const l of lines) if (l.event === 'close') closes[l.symbol] = l.reason;
  const opens = new Set(lines.filter((l) => l.event === 'open').map((l) => l.symbol));
  for (const sym of Object.keys(DEMO_EXPECTED)) {
    if (DEMO_EXPECTED[sym] === 'rejected') outcomes[sym] = rejected[sym] ? 'rejected' : 'FAIL-bukan-rejected';
    else if (DEMO_EXPECTED[sym] === 'no_entry') outcomes[sym] = opens.has(sym) ? 'FAIL-entry-tak-diharapkan' : 'no_entry';
    else outcomes[sym] = closes[sym] || 'FAIL-tidak-ada-exit';
  }
  console.log('\n=== HASIL SMOKE TEST DEMO ===');
  let allPass = true;
  for (const [sym, expected] of Object.entries(DEMO_EXPECTED)) {
    const got = outcomes[sym];
    const pass = got === expected;
    if (!pass) allPass = false;
    console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${sym.padEnd(9)} harapan=${expected.padEnd(12)} hasil=${got}`);
  }
  const pnl = lines.filter((l) => l.event === 'close').reduce((s, l) => s + (l.pnlSol || 0), 0);
  console.log(`  trade tertutup: ${lines.filter((l) => l.event === 'close').length}, PnL demo: ${fmtSol(pnl)}, modal paper: ${risk.capitalSol.toFixed(4)} SOL`);
  console.log(allPass ? '=== SEMUA SKENARIO LOLOS ===' : '=== ADA SKENARIO GAGAL ===');
  saveState();
  process.exit(allPass ? 0 : 1);
}

// ------------------------------------------------------------- STARTUP
async function main() {
  if (process.env.AMMOLITE_DEMO === '1') {
    broker = new PaperBroker({ capitalSol: cfg.risk.paper_capital_sol, slippagePct: cfg.execution.slippage_pct });
    await runDemo();
    return;
  }

  if (cfg.DRY_RUN === false) {
    const v = validateLiveConfig(cfg);
    if (!v.ok) {
      console.error('[ammolite] LIVE DITOLAK start:');
      for (const e of v.errors) console.error(`  - ${e}`);
      console.error('[ammolite] Isi .env dulu (SOLANA_RPC_URL atau SOLANA_RPC_URLS + BOT_WALLET_PRIVATE_KEY), atau kembalikan DRY_RUN=true untuk paper.');
      process.exit(2);
    }
    const rpcUrls = resolveRpcUrls({ cfg });
    console.log(`[ammolite] RPC rolling: ${rpcUrls.length} endpoint (${rpcUrls.join(', ')})`);
    try {
      broker = await LiveBroker.create({
        rpcUrls,
        privateKeyRaw: env('BOT_WALLET_PRIVATE_KEY'),
        slippagePct: cfg.execution.live_slippage_pct,
        sendTimeoutMs: cfg.execution.send_timeout_ms,
      });
    } catch (e) {
      console.error(`[ammolite] LIVE DITOLAK start: ${e.message}`);
      process.exit(2);
    }
  } else {
    broker = new PaperBroker({ capitalSol: cfg.risk.paper_capital_sol, slippagePct: cfg.execution.slippage_pct });
  }

  const onStop = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[ammolite] ${sig} — shutdown...`);
    if (cfg.DRY_RUN) {
      for (const pos of [...positions.values()]) {
        const reg = feed.registry.get(pos.mint);
        const last = reg?.candles?.[reg.candles.length - 1];
        try {
          await closePosition(pos, 'shutdown', last ? last.c : pos.entryPriceUsd, Date.now(), await feed.getSolUsd());
        } catch (e) {
          console.error(`[shutdown] gagal tutup ${pos.symbol}: ${e.message}`);
        }
      }
    } else {
      console.log(`[ammolite] posisi LIVE dibiarkan terbuka (${positions.size}) — tercatat di state.json, kelola manual.`);
      await notify.send(`ammolite berhenti. Posisi live terbuka: ${positions.size} (tidak dijual otomatis).`);
    }
    saveState();
    console.log('[ammolite] berhenti.');
    process.exit(0);
  };
  process.on('SIGINT', () => onStop('SIGINT'));
  process.on('SIGTERM', () => onStop('SIGTERM'));

  await runLive();
}

main().catch((e) => {
  console.error(`[ammolite] fatal: ${e.message}`);
  process.exit(1);
});
