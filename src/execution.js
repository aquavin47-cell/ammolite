// ammolite/src/execution.js — PaperBroker (default, DRY_RUN) + LiveBroker (PumpSwap SDK).
//
// LIVE: eksekusi nyata di PumpSwap via SDK resmi @pump-fun/pump-swap-sdk
// (program pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMFXXEA — lihat README).
// - Tanda tangan LOKAL dengan wallet bot dari .env (BOT_WALLET_PRIVATE_KEY).
// - Private key TIDAK PERNAH di-log / ditulis ke file. Yang di-log hanya public key.
// - Proteksi slippage: maxQuote (buy) / minQuote (sell) dihitung SDK dari slippage.
// - Fee PumpSwap 0,25%/side (LP 20 bps + protocol 5 bps) sudah di dalam kalkulasi SDK
//   dan dihitung eksplisit di PaperBroker.
// - LiveBroker HANYA dibuat bila DRY_RUN=false DAN validasi env lolos (lihat index.js).
//   Tanpa RPC/key yang valid, bot MENOLAK start live — tidak ada jalan pintas.
import { BN } from 'bn.js';
import { RollingConnection } from './rpc.js';

export const LAMPORTS_PER_SOL = 1_000_000_000;
export const PUMPSWAP_FEE_BPS_PER_SIDE = 25; // 20 bps LP + 5 bps protocol
export const PUMP_AMM_PROGRAM_ID = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- PaperBroker
export class PaperBroker {
  constructor({ capitalSol = 100, feeBpsPerSide = PUMPSWAP_FEE_BPS_PER_SIDE, slippagePct = 0.5 } = {}) {
    this.capitalSol = capitalSol;
    this.solBalance = capitalSol;
    this.positions = new Map(); // mint -> { tokens }
    this.feeBpsPerSide = feeBpsPerSide;
    this.slippagePct = slippagePct;
  }

  get feeRate() {
    return this.feeBpsPerSide / 10_000;
  }

  // Beli paper: harga efektif memburuk sebesar slippage, lalu potong fee.
  buy({ mint, symbol, priceUsd, solAmount, solUsd }) {
    if (solAmount > this.solBalance) {
      throw new Error(`paper: saldo tidak cukup (${this.solBalance.toFixed(4)} SOL < ${solAmount} SOL)`);
    }
    const effPrice = priceUsd * (1 + this.slippagePct / 100);
    const usdIn = solAmount * solUsd;
    const feeSol = solAmount * this.feeRate;
    const tokens = (usdIn * (1 - this.feeRate)) / effPrice;
    this.solBalance -= solAmount;
    const prev = this.positions.get(mint)?.tokens || 0;
    this.positions.set(mint, { tokens: prev + tokens, symbol });
    return { kind: 'paper', mint, symbol, fillPriceUsd: effPrice, tokensReceived: tokens, solSpent: solAmount, feeSol };
  }

  // Jual paper seluruh token posisi: harga efektif membaik-buruk sebesar slippage, potong fee.
  sell({ mint, symbol, priceUsd, tokens, solUsd }) {
    const effPrice = priceUsd * (1 - this.slippagePct / 100);
    const usdOut = tokens * effPrice;
    const solOut = (usdOut / solUsd) * (1 - this.feeRate);
    const feeSol = (usdOut / solUsd) * this.feeRate;
    this.solBalance += solOut;
    this.positions.delete(mint);
    return { kind: 'paper', mint, symbol, fillPriceUsd: effPrice, tokensSold: tokens, solReceived: solOut, feeSol };
  }

  tokenBalance(mint) {
    return this.positions.get(mint)?.tokens || 0;
  }
}

// ------------------------------------------------------------ LiveBroker util
// Muat Keypair dari .env. Format: base58 (64 byte) ATAU array JSON ala id.json.
// Mengembalikan { keypair } atau melempar Error dengan pesan jelas (tanpa isi key).
export async function loadWalletKeypair(raw) {
  const { Keypair } = await import('@solana/web3.js');
  const bs58 = (await import('bs58')).default;
  if (!raw || !String(raw).trim()) {
    throw new Error('BOT_WALLET_PRIVATE_KEY kosong — isi di .env (wallet bot dedikasi).');
  }
  const s = String(raw).trim();
  let secret;
  try {
    if (s.startsWith('[')) {
      const arr = JSON.parse(s);
      secret = Uint8Array.from(arr);
    } else {
      secret = bs58.decode(s);
    }
  } catch {
    throw new Error('BOT_WALLET_PRIVATE_KEY tidak bisa diparse (harus base58 64-byte atau array JSON).');
  }
  if (secret.length !== 64) {
    throw new Error(`BOT_WALLET_PRIVATE_KEY panjang salah (${secret.length} byte, harus 64).`);
  }
  return Keypair.fromSecretKey(secret);
}

// ---------------------------------------------------------------- LiveBroker
// Dibuat HANYA di mode live setelah validasi. Semua transaksi ditandatangani lokal.
// RPC-nya ROLLING (lihat src/rpc.js): bila satu endpoint mati/rate-limit, bot
// pindah otomatis ke URL berikut (round-robin) dan mencoba ulang — tiap URL
// dicoba sekali sebelum menyerah.
export class LiveBroker {
  constructor({ rpc, keypair, slippagePct = 2, sendTimeoutMs = 60000 }) {
    this.rpc = rpc; // RollingConnection
    this.keypair = keypair;
    this.wallet = keypair.publicKey;
    this.slippagePct = slippagePct;
    this.sendTimeoutMs = sendTimeoutMs;
    this._sdk = null; // OnlinePumpAmmSdk (lazy)
    this._amm = null; // PUMP_AMM_SDK (lazy)
    // Bila RPC berotasi, SDK harus dibangun ulang dengan koneksi baru.
    const prevOnRotate = rpc.onRotate;
    rpc.onRotate = async (...a) => {
      this._sdk = null;
      this._amm = null;
      if (prevOnRotate) await prevOnRotate(...a);
    };
  }

  // Koneksi aktif saat ini (berpindah bila rolling berotasi).
  get connection() {
    return this.rpc.getConnection();
  }

  static async create({ rpcUrls, privateKeyRaw, slippagePct, sendTimeoutMs }) {
    if (!rpcUrls?.length) throw new Error('SOLANA_RPC_URL(S) tidak diset — live butuh RPC Solana.');
    const keypair = await loadWalletKeypair(privateKeyRaw);
    const rpc = new RollingConnection({ urls: rpcUrls });
    // Uji koneksi RPC sebelum apa pun: coba tiap URL sekali, rotasi saat gagal.
    await rpc.tryEach((c) => c.getSlot(), 'uji koneksi RPC');
    return new LiveBroker({ rpc, keypair, slippagePct, sendTimeoutMs });
  }

  // Baca saldo SOL dengan rolling (coba tiap URL sekali).
  async getBalance(pubkey) {
    return this.rpc.tryEach((c) => c.getBalance(pubkey), 'baca saldo');
  }

  async _loadSdk() {
    if (!this._sdk) {
      const mod = await import('@pump-fun/pump-swap-sdk');
      this._sdk = new mod.OnlinePumpAmmSdk(this.connection);
      this._amm = mod.PUMP_AMM_SDK;
    }
    return { sdk: this._sdk, amm: this._amm };
  }

  // Satu percobaan kirim. Error yang dilempar SETELAH signature didapat ditandai
  // _afterSignature (transaksi mungkin sudah terkirim — jangan kirim ulang).
  async _sendOnce(instructions, label) {
    const { ComputeBudgetProgram, TransactionMessage, VersionedTransaction } = await import('@solana/web3.js');
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash('confirmed');
    const msg = new TransactionMessage({
      payerKey: this.wallet,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...instructions],
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([this.keypair]);
    const signature = await Promise.race([
      this.connection.sendTransaction(tx, { skipPreflight: false }),
      sleep(this.sendTimeoutMs).then(() => {
        throw new Error(`${label}: timeout kirim transaksi (${this.sendTimeoutMs}ms)`);
      }),
    ]);
    try {
      const conf = await this.connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        'confirmed',
      );
      if (conf.value.err) throw new Error(`${label}: transaksi gagal dikonfirmasi (${JSON.stringify(conf.value.err)})`);
    } catch (e) {
      e._afterSignature = true;
      throw e;
    }
    return signature;
  }

  // Kirim dengan rolling: bila gagal SEBELUM signature didapat (blockhash / kirim /
  // timeout), rotasi sekali ke RPC berikut dan coba ulang. Tiap URL dicoba sekali.
  // Bila gagal SETELAH signature (konfirmasi), JANGAN kirim ulang — lempar langsung.
  // Caveat: timeout kirim ambigu (tx bisa saja sudah diterima RPC pertama) — retry
  // di sini bisa berisiko double-send; cek saldo/posisi setelah error semacam itu.
  async _sendInstructions(instructions, label) {
    const attempts = this.rpc.urls.length;
    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
      try {
        const sig = await this._sendOnce(instructions, label);
        this.rpc.resetBackoff();
        return sig;
      } catch (e) {
        lastErr = e;
        if (e._afterSignature) throw e;
        if (i < attempts - 1) await this.rpc.rotate(e.message);
      }
    }
    throw new Error(`${label}: semua RPC gagal (${this.rpc.urls.join(', ')}): ${lastErr?.message || 'tidak diketahui'}`);
  }

  async _tokenBalance(pubkey) {
    try {
      const bal = await this.connection.getTokenAccountBalance(pubkey);
      return BigInt(bal.value.amount);
    } catch {
      return 0n;
    }
  }

  // Beli dengan SOL eksak. Kembalikan { signature, tokensReceived, solSpent, fillPriceUsd }.
  async buy({ poolAddress, baseMint, solAmount, priceUsd }) {
    const { PublicKey } = await import('@solana/web3.js');
    const pool = new PublicKey(poolAddress);
    const lamports = BigInt(Math.round(solAmount * LAMPORTS_PER_SOL));
    // Fase baca (aman diulang): saldo + state pool + saldo token sebelum.
    // Bila RPC gagal, tryEach merotasi ke URL berikut dan mengulang baca.
    const pre = await this.rpc.tryEach(async () => {
      const { sdk, amm } = await this._loadSdk();
      const solBal = await this.connection.getBalance(this.wallet);
      const state = await sdk.swapSolanaState(pool, this.wallet);
      const before = await this._tokenBalance(state.userBaseTokenAccount);
      return { sdk, amm, solBal, state, before };
    }, 'live buy (baca state)');
    const need = lamports + BigInt(Math.round(0.02 * LAMPORTS_PER_SOL)); // buffer rent + fee
    if (BigInt(pre.solBal) < need) {
      throw new Error(
        `live buy: saldo wallet tidak cukup (${(pre.solBal / LAMPORTS_PER_SOL).toFixed(4)} SOL, butuh >= ${(Number(need) / LAMPORTS_PER_SOL).toFixed(4)} SOL incl. buffer)`,
      );
    }
    const ixs = await pre.amm.buyQuoteInput(pre.state, new BN(lamports.toString()), this.slippagePct);
    const signature = await this._sendInstructions(ixs, 'live buy');
    const after = await this._tokenBalance(pre.state.userBaseTokenAccount);
    const tokensReceivedRaw = after - pre.before;
    const tokensReceived = Number(tokensReceivedRaw) / 10 ** pre.state.baseMintAccount.decimals;
    return {
      kind: 'live',
      signature,
      poolAddress,
      baseMint,
      tokensReceived,
      solSpent: solAmount,
      feeSol: solAmount * (PUMPSWAP_FEE_BPS_PER_SIDE / 10_000),
      fillPriceUsd: tokensReceived > 0 ? (solAmount * (await this._solUsdHint(priceUsd))) / tokensReceived : priceUsd,
    };
  }

  // Jual SELURUH saldo token posisi. Kembalikan { signature, solReceived, tokensSold }.
  async sell({ poolAddress, baseMint }) {
    const { PublicKey } = await import('@solana/web3.js');
    const pool = new PublicKey(poolAddress);
    // Fase baca (aman diulang) dengan rolling, seperti buy.
    const pre = await this.rpc.tryEach(async () => {
      const { sdk, amm } = await this._loadSdk();
      const state = await sdk.swapSolanaState(pool, this.wallet);
      const baseRaw = await this._tokenBalance(state.userBaseTokenAccount);
      const solBefore = await this.connection.getBalance(this.wallet);
      return { sdk, amm, state, baseRaw, solBefore };
    }, 'live sell (baca state)');
    if (pre.baseRaw <= 0n) throw new Error('live sell: saldo token posisi 0 (sudah terjual / tidak ada).');
    const ixs = await pre.amm.sellBaseInput(pre.state, new BN(pre.baseRaw.toString()), this.slippagePct);
    const signature = await this._sendInstructions(ixs, 'live sell');
    const solAfter = await this.getBalance(this.wallet);
    let txFeeSol = 0;
    try {
      const tx = await this.connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (tx?.meta?.fee) txFeeSol = tx.meta.fee / LAMPORTS_PER_SOL;
    } catch {
      // fee tidak terbaca — pakai 0, selisihnya kecil.
    }
    const tokensSold = Number(pre.baseRaw) / 10 ** pre.state.baseMintAccount.decimals;
    return {
      kind: 'live',
      signature,
      poolAddress,
      baseMint,
      tokensSold,
      solReceived: (solAfter - pre.solBefore) / LAMPORTS_PER_SOL + txFeeSol,
      feeSol: txFeeSol,
    };
  }

  // Harga SOL/USD saat ini — dipakai hanya untuk pelaporan fill (bukan untuk keputusan).
  async _solUsdHint(fallback) {
    try {
      const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', { signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      if (Number.isFinite(j?.solana?.usd)) return j.solana.usd;
    } catch {
      // abaikan
    }
    return fallback || 65;
  }

  get walletAddress() {
    return this.wallet.toBase58();
  }
}
