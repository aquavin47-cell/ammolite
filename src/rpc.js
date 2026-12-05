// ammolite/src/rpc.js — resolusi daftar RPC + RollingConnection.
//
// Pola: daftar URL, rotasi sekali per kegagalan (round-robin), backoff kecil
// (1 dtk -> 2 dtk -> 4 dtk, maks 30 dtk), reset saat sukses. Mirip pola rolling
// feed on-chain, tapi ini jalur EKSEKUSI trade (live) — jadi backoff-nya cepat,
// bukan bermenit-menit. Data feed (GeckoTerminal/DexScreener REST) TIDAK pakai
// modul ini; hanya LiveBroker yang memakai RPC.
import { Connection } from '@solana/web3.js';

export const DEFAULT_RPC_URLS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
];

// Urutan precedence (yang pertama cocok menang):
//   1. env SOLANA_RPC_URLS (comma-separated) -> dipakai apa adanya sebagai daftar.
//   2. env SOLANA_RPC_URL tunggal -> dicoba PERTAMA, lalu default mengisi di belakangnya.
//   3. config rpc.urls.
//   4. Default (dua endpoint publik di atas).
// Selalu dedupe + buang string kosong.
export function resolveRpcUrls({ env = process.env, cfg = null } = {}) {
  const split = (s) =>
    String(s)
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  const dedupe = (arr) => [...new Set(arr)];

  const plural = env.SOLANA_RPC_URLS ? split(env.SOLANA_RPC_URLS) : [];
  if (plural.length) return dedupe(plural);

  const single = env.SOLANA_RPC_URL ? String(env.SOLANA_RPC_URL).trim() : '';
  if (single) return dedupe([single, ...DEFAULT_RPC_URLS]);

  const cfgUrls = Array.isArray(cfg?.rpc?.urls)
    ? cfg.rpc.urls.map((u) => String(u).trim()).filter(Boolean)
    : [];
  if (cfgUrls.length) return dedupe(cfgUrls);

  return [...DEFAULT_RPC_URLS];
}

// Koneksi RPC yang bisa berpindah endpoint saat yang aktif gagal.
// - getConnection(): Connection aktif (dibuat lazy).
// - rotate(alasan): tidur backoff, pindah ke URL berikut (round-robin), log jelas.
// - tryEach(fn, label): jalankan fn(conn) di tiap URL sekali (mulai dari yang
//   aktif); sukses -> reset backoff + kembalikan hasil; semua gagal -> lempar
//   error yang menyebut semua URL yang sudah dicoba.
export class RollingConnection {
  constructor({
    urls,
    commitment = 'confirmed',
    onRotate = null,
    backoffBaseMs = 1000,
    backoffMaxMs = 30000,
    sleepFn = null,
  } = {}) {
    const list = [...new Set((urls || []).map((u) => String(u).trim()).filter(Boolean))];
    if (!list.length) throw new Error('RollingConnection: daftar RPC kosong.');
    this.urls = list;
    this.commitment = commitment;
    this.onRotate = onRotate;
    this.backoffBaseMs = backoffBaseMs;
    this.backoffMaxMs = backoffMaxMs;
    this._sleep = sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.idx = 0;
    this._conn = null;
    this._backoffMs = backoffBaseMs;
    this.rotations = 0;
  }

  get currentUrl() {
    return this.urls[this.idx];
  }

  getConnection() {
    if (!this._conn) this._conn = new Connection(this.currentUrl, this.commitment);
    return this._conn;
  }

  resetBackoff() {
    this._backoffMs = this.backoffBaseMs;
  }

  async rotate(reason) {
    const prev = this.currentUrl;
    await this._sleep(this._backoffMs);
    this._backoffMs = Math.min(this._backoffMs * 2, this.backoffMaxMs);
    this.idx = (this.idx + 1) % this.urls.length;
    this._conn = null;
    this.rotations += 1;
    console.log(`[rpc] pindah: ${prev} -> ${this.currentUrl} (alasan: ${reason})`);
    if (this.onRotate) await this.onRotate(prev, this.currentUrl, reason);
  }

  async tryEach(fn, label) {
    const tried = [];
    let lastErr = null;
    for (let i = 0; i < this.urls.length; i++) {
      const url = this.currentUrl;
      tried.push(url);
      try {
        const out = await fn(this.getConnection());
        this.resetBackoff();
        return out;
      } catch (e) {
        lastErr = e;
        if (i < this.urls.length - 1) await this.rotate(e.message);
      }
    }
    throw new Error(`${label}: semua RPC gagal (${tried.join(', ')}): ${lastErr?.message || 'tidak diketahui'}`);
  }
}
