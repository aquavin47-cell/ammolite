// ammolite/src/data.js — feed data: DexScreener (screening) + GeckoTerminal OHLCV
// (candle menit). Keduanya GRATIS, tanpa API key.
// Aturan: pace antar request, backoff eksponensial saat 429/5xx, jangan dihantam.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class RateLimitedFetcher {
  constructor({ paceMs = 2200, maxRetries = 3 } = {}) {
    this.paceMs = paceMs;
    this.maxRetries = maxRetries;
    this.lastAt = 0;
  }

  async fetchJson(url, label = 'fetch') {
    let delay = 1000;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const wait = this.paceMs - (Date.now() - this.lastAt);
      if (wait > 0) await sleep(wait);
      this.lastAt = Date.now();
      let res;
      try {
        res = await fetch(url, {
          headers: { 'User-Agent': 'ammolite/0.1 (paper bot; contact: local)', Accept: 'application/json' },
          signal: AbortSignal.timeout(20000),
        });
      } catch (e) {
        if (attempt === this.maxRetries) throw new Error(`${label}: network gagal (${e.message})`);
        await sleep(delay);
        delay *= 2;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt === this.maxRetries) {
          throw new Error(`${label}: HTTP ${res.status} setelah ${this.maxRetries + 1} percobaan`);
        }
        await sleep(delay);
        delay *= 2;
        continue;
      }
      if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
      return res.json();
    }
    throw new Error(`${label}: gagal (tidak tercapai)`);
  }
}

// Candle menit GeckoTerminal: [timestamp, open, high, low, close, volumeUsd]
export function normalizeCandles(ohlcvList) {
  if (!Array.isArray(ohlcvList)) return [];
  return ohlcvList
    .map((c) => ({
      t: c[0] * 1000,
      o: Number(c[1]),
      h: Number(c[2]),
      l: Number(c[3]),
      c: Number(c[4]),
      v: Number(c[5]),
    }))
    .filter((c) => Number.isFinite(c.c) && c.c > 0)
    .sort((a, b) => a.t - b.t);
}

export class TokenRegistry {
  constructor(maxCandles = 400) {
    this.tokens = new Map(); // mint -> token
    this.maxCandles = maxCandles;
  }

  upsert(info) {
    const prev = this.tokens.get(info.mint) || { candles: [] };
    const t = { ...prev, ...info };
    if (!Array.isArray(t.candles)) t.candles = [];
    this.tokens.set(info.mint, t);
    return t;
  }

  get(mint) {
    return this.tokens.get(mint);
  }

  all() {
    return [...this.tokens.values()];
  }

  pushCandles(mint, candles) {
    const t = this.tokens.get(mint);
    if (!t) return;
    const byT = new Map(t.candles.map((c) => [c.t, c]));
    for (const c of candles) byT.set(c.t, c);
    t.candles = [...byT.values()].sort((a, b) => a.t - b.t).slice(-this.maxCandles);
    t.lastCandleAt = t.candles.length ? t.candles[t.candles.length - 1].t : null;
  }

  prune(maxAgeMs = 24 * 3600 * 1000) {
    const now = Date.now();
    for (const [mint, t] of this.tokens) {
      if (t.lastCandleAt && now - t.lastCandleAt > maxAgeMs) this.tokens.delete(mint);
    }
  }
}

export class DataFeed {
  constructor(cfg, fetcher = new RateLimitedFetcher({ paceMs: cfg.data.request_pace_ms })) {
    this.cfg = cfg;
    this.fetcher = fetcher;
    this.registry = new TokenRegistry(cfg.data.max_candles);
    this.solUsd = cfg.data.sol_usd_fallback;
    this.solUsdAt = 0;
    this.isMock = false;
  }

  async getSolUsd() {
    if (Date.now() - this.solUsdAt < 60_000) return this.solUsd;
    try {
      const j = await this.fetcher.fetchJson(
        `${this.cfg.data.coingecko_base}/simple/price?ids=solana&vs_currencies=usd`,
        'coingecko sol price',
      );
      const p = j?.solana?.usd;
      if (Number.isFinite(p) && p > 0) {
        this.solUsd = p;
        this.solUsdAt = Date.now();
      }
    } catch {
      // fallback ke harga terakhir / default — jangan matikan bot karena harga SOL.
    }
    return this.solUsd;
  }

  // DexScreener: info pair untuk satu mint. Kembalikan pair PumpSwap (atau null).
  async getPumpSwapPair(mint) {
    const j = await this.fetcher.fetchJson(
      `${this.cfg.data.dexscreener_base}/latest/dex/tokens/${mint}`,
      `dexscreener ${mint.slice(0, 8)}`,
    );
    const pairs = Array.isArray(j?.pairs) ? j.pairs : [];
    return pairs.find((p) => p?.dexId === 'pumpswap' && p?.pairAddress) || null;
  }

  // GeckoTerminal: candle menit untuk satu pool.
  async getMinuteCandles(poolAddress, limit = 300) {
    const url =
      `${this.cfg.data.geckoterminal_base}/networks/solana/pools/${poolAddress}` +
      `/ohlcv/minute?aggregate=1&limit=${limit}&currency=usd`;
    const j = await this.fetcher.fetchJson(url, `geckoterminal ohlcv ${poolAddress.slice(0, 8)}`);
    return normalizeCandles(j?.data?.attributes?.ohlcv_list);
  }

  // GeckoTerminal: pool trending Solana (kandidat discovery v1).
  async getTrendingPools() {
    const j = await this.fetcher.fetchJson(
      `${this.cfg.data.geckoterminal_base}/networks/solana/trending_pools`,
      'geckoterminal trending',
    );
    return Array.isArray(j?.data) ? j.data : [];
  }

  // Screening: dari trending pools + watchlist config -> token yang lolos filter.
  // Mengembalikan { candidates, screened, rejected } dengan alasan tiap penolakan.
  async screenCandidates() {
    const solUsd = await this.getSolUsd();
    const seen = new Set();
    const mints = [];
    for (const m of this.cfg.data.watchlist_mints || []) {
      if (!seen.has(m)) {
        seen.add(m);
        mints.push(m);
      }
    }
    try {
      const trending = await this.getTrendingPools();
      for (const p of trending) {
        const base = p?.relationships?.base_token?.data?.id;
        const mint = base ? String(base).replace(/^solana_/, '') : null;
        if (mint && !seen.has(mint)) {
          seen.add(mint);
          mints.push(mint);
        }
      }
    } catch (e) {
      // Discovery gagal -> lanjut dengan watchlist saja; dicatat pemanggil via events.
      this.lastScreenError = e.message;
    }

    const candidates = [];
    const rejected = [];
    for (const mint of mints) {
      try {
        const pair = await this.getPumpSwapPair(mint);
        if (!pair) {
          rejected.push({ mint, reason: 'bukan_pumpswap' });
          continue;
        }
        const mcUsd = Number(pair.marketCap ?? pair.fdv ?? 0);
        const mcSol = solUsd > 0 ? mcUsd / solUsd : 0;
        const ageS = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 1000 : 0;
        const info = {
          mint,
          symbol: pair.baseToken?.symbol || mint.slice(0, 6),
          poolAddress: pair.pairAddress,
          mcUsd,
          mcSol,
          ageHours: ageS / 3600,
          pairCreatedAt: pair.pairCreatedAt || null,
          priceUsd: Number(pair.priceUsd || 0),
          liquidityUsd: Number(pair.liquidity?.usd || 0),
        };
        const { pass, reasons } = this.checkFilter(info);
        if (pass) {
          this.registry.upsert(info);
          candidates.push(info);
        } else {
          rejected.push({ mint, reason: reasons.join(',') });
        }
      } catch (e) {
        rejected.push({ mint, reason: `error:${e.message}` });
      }
    }
    return { candidates, screened: mints.length, rejected };
  }

  // Filter A dari rules (tanpa keamanan holder — sengaja tidak dipakai).
  checkFilter(info) {
    const f = this.cfg.filter;
    const reasons = [];
    if (info.ageHours < f.min_age_hours) reasons.push('umur<24j');
    if (!(info.mcSol >= f.mc_min_sol && info.mcSol <= f.mc_max_sol)) reasons.push('mc-di-luar-band');
    return { pass: reasons.length === 0, reasons };
  }

  // Refresh candle menit untuk satu token di registry.
  async refreshCandles(mint) {
    const t = this.registry.get(mint);
    if (!t?.poolAddress) return [];
    const candles = await this.getMinuteCandles(t.poolAddress, 300);
    this.registry.pushCandles(mint, candles);
    return candles;
  }
}
