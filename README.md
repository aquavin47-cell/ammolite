# ammolite

Replika play wallet `Ah8v8NYkmsrzPEuq6mypoQjzT12GBA7DiFpfdGizXhQT` — **swing pasca-graduasi PumpSwap, buy-the-dip**. Disusun dari analisis on-chain wallet itu (417 signature, 104 buy, 200 trip, 52 mint, 2026-12-05).

Proyek ini **terpisah** dari bot lain. Tidak memakai PumpPortal — play ini PumpSwap.

## Rules (ringkas — detail penuh di `../scripts/data/ah8v_bot_rules.md`)

| Tahap | Aturan |
|---|---|
| **Filter** | Hanya token SUDAH GRADUASI (PumpSwap). Umur sejak graduasi ≥ 24 jam (hard floor). MC entry 1.069–28.659 SOL (fokus 1.402–8.868 SOL). TIDAK ADA filter keamanan holder (dev/Top10/bundler/sniper/insider tidak menyaring). |
| **Pemicu entry** | Penurunan harga 15 menit ≥ ~8% (zona ambang 5–8%) + konfirmasi volume ≥ 2x rata-rata. BUKAN breakout. |
| **Ukuran** | 1–2 SOL per buy (titik manis); hindari lot < 1 SOL; maks 10 SOL. |
| **Exit** | TP **+40%** / SL **−30%** (diputuskan user 2026-12-06; backtest realistis +1,09%/trade, WR 53%). JANGAN pakai SL ketat — SL −5% tampak terbaik di backtest close tapi RUGI di eksekusi realistis (wick-out). Time-stop keras **89 menit** (5.340 detik). |
| **Risk** | Max 3 posisi terbuka bersamaan — **ASUMSI** (wallet hanya terlihat punya 3 posisi terbuka di akhir window), kalibrasi sebelum live. |

**Batas jujur:** aturan dip saja over-fire ~5x (presisi terbaik 20,2%) — dip itu perlu tapi TIDAK cukup; wallet ini pasti punya kondisi tambahan yang belum teridentifikasi. Backtest bersifat in-sample; wallet baru ~32 jam (z lot 1,88 — sugestif, belum 95%).

## Cara menjalankan

```bash
npm install
npm start          # DRY_RUN (paper) — default
npm run demo       # smoke test skenario mock (tanpa network)
npm test           # unit check pemicu + demo
```

Konfigurasi: edit `config.json` (semua parameter di sana). `DRY_RUN` default `true` (paper).

### Mode DRY RUN (saat ini)

- **Modal paper: 1 SOL, tiap entry 0,2 SOL** (keputusan user 2026-12-06 untuk dry run bermodal kecil; `risk.paper_capital_sol=1`, `size.default_sol=0,2`, `size.min_sol=0,2`, `size.max_sol=1`). Total posisi terbuka tidak boleh melebihi modal 1 SOL (dicek di `RiskManager.canOpenWithSize`).
- **Catatan jujur: 0,2 SOL berada di bucket <1 SOL — satu-satunya bucket ukuran yang merugi di data wallet (−3,03%).** Ini BUKAN ukuran wallet aslinya (median 1,71 SOL; titik manis 1–2 SOL, expectancy +8,05%). Ukuran 0,2 SOL dipilih user untuk dry run bermodal kecil, bukan karena optimal. Untuk live, ukuran bisa di-override via `AMMOLITE_SIZE_SOL` di `.env`.

### Mode demo

`AMMOLITE_DEMO=1 node src/index.js` — menjalankan 6 skenario candle sintetis (jam virtual, tanpa network):

| Skenario | Harapan |
|---|---|
| DIPTP | entry lalu exit **take_profit** (recovery +44%) |
| DIPSL | entry lalu exit **stop_loss** (lanjut jatuh −35%) |
| DIPTS | entry lalu exit **time_stop** (datar 89 menit) |
| YOUNG | ditolak filter (umur 12 jam) |
| BIGMC | ditolak filter (MC 50.000 SOL) |
| SMALLDIP | tidak entry (dip cuma −4%) |

## Data (tanpa API key)

- **Screening:** DexScreener (gratis, tanpa key) — pair PumpSwap, umur token, MC.
- **Candle menit:** GeckoTerminal OHLCV (gratis, tanpa key) — pace ~2,2 detik antar request, backoff saat 429.
- Harga SOL: CoinGecko (gratis, tanpa key), fallback bila gagal.

Screening discovery v1 memakai trending pools GeckoTerminal + `watchlist_mints` di config — aproksimasi; watcher graduasi baru yang khusus adalah pekerjaan lanjutan.

## Live trading (PumpSwap SDK)

Live **ADA** di v1 (`src/execution.js` → `LiveBroker`) tapi **BELUM TERUJI** — user wajib memvalidasi sendiri di VPS dengan jumlah kecil sebelum dipakai. Live HANYA jalan bila user pribadi mengubah `DRY_RUN=false` di config DAN mengisi `.env`:

```bash
cp .env.example .env   # lalu isi di VPS — JANGAN commit .env, JANGAN kirim isinya di chat
SOLANA_RPC_URL=...              # wajib untuk live (atau SOLANA_RPC_URLS, lihat bawah)
BOT_WALLET_PRIVATE_KEY=...      # wallet bot DEDIKASI (base58 64-byte atau array JSON)
```

- Eksekusi via SDK resmi `@pump-fun/pump-swap-sdk` (program `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`): instruksi buy/sell dibangun SDK, ditandatangani **lokal** dengan wallet bot, dikirim via RPC.

### Rolling RPC

Live memakai **daftar RPC yang berotasi otomatis** (`src/rpc.js` → `RollingConnection`):

- Urutan precedence: `SOLANA_RPC_URLS` (env, comma-separated) menang sebagai daftar → `SOLANA_RPC_URL` tunggal dicoba **pertama**, lalu default di belakangnya → `config rpc.urls` → default `["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]`.
- Saat pengiriman transaksi / baca state gagal (timeout, 429, koneksi putus): rotasi **sekali** ke URL berikut (round-robin) dan coba ulang; tiap URL dicoba sekali sebelum menyerah; bila semua gagal, error menyebut semua URL yang dicoba. Backoff antar rotasi 1 dtk → 2 dtk → 4 dtk (maks 30 dtk), reset saat sukses. Setiap rotasi di-log (`[rpc] pindah: <prev> -> <next> (alasan: ...)`).
- Pengaman: bila gagal **setelah** signature didapat (konfirmasi), transaksi **tidak** dikirim ulang — lempar error langsung (tx mungkin sudah terkirim). Caveat: timeout kirim itu ambigu (tx bisa saja sudah diterima RPC pertama) — retry setelah timeout secara teori bisa double-send; cek saldo/posisi setelah error semacam itu.
- Proteksi slippage: `live_slippage_pct` (default 2%) → maxQuote (buy) / minQuote (sell) dihitung SDK.
- Fee PumpSwap 0,25%/side (LP 20 bps + protocol 5 bps) diperhitungkan.
- **Validasi start:** bila RPC URL atau wallet key tidak ada / tidak valid → bot **MENOLAK start live** dengan pesan jelas (exit code 2), bukan crash.
- Private key **TIDAK PERNAH** di-log atau ditulis ke file log. Yang tampil hanya public key wallet.
- Saat stop (Ctrl+C): posisi **paper** ditutup otomatis; posisi **live dibiarkan terbuka** dan tercatat di `data/state.json` — user yang mengelola sendiri.

## Notifikasi Telegram

Opsional. Bila `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` tidak diset, notifikasi fallback ke console (bot tetap jalan, tidak crash). Yang dinotifikasi: **ENTRY** (simbol, MC, ukuran, dip%), **EXIT** (alasan TP/SL/time-stop + PnL trade + modal berjalan), **ERROR KRITIS** (feed mati, transaksi live gagal), **ringkasan PnL harian** (sekali sehari, jam 21). Tanpa spam per-tick.

Setup (dilakukan user sendiri):

1. Buka **@BotFather** di Telegram → `/newbot` → salin token.
2. Kirim satu pesan apa saja ke bot baru itu.
3. Buka `https://api.telegram.org/bot<TOKEN>/getUpdates` → baca `chat.id`.
4. Isi `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` di `.env` **di VPS** (atau via Secure Vault). Token **JANGAN** pernah ditulis di chat atau di file repo.

## File

```
ammolite/
├── package.json          # start: node src/index.js; demo; test
├── config.json           # SEMUA parameter rules (DRY_RUN default true)
├── .env.example          # template .env (RPC, wallet key, Telegram)
├── README.md
├── src/
│   ├── config.js         # load config + env + validasi live
│   ├── rpc.js            # resolveRpcUrls + RollingConnection (rotasi RPC live)
│   ├── data.js           # DexScreener + GeckoTerminal + registry (pace + backoff)
│   ├── strategy.js       # fungsi murni: filter, pemicu dip, exit TP/SL/time-stop
│   ├── execution.js      # PaperBroker + LiveBroker (PumpSwap SDK, rolling RPC)
│   ├── risk.js           # max posisi, modal paper, PnL harian, batas modal terbuka
│   ├── logger.js         # JSONL trades/events + state.json
│   ├── notify.js         # Telegram (fallback console bila tak dikonfigurasi)
│   ├── mock.js           # candle sintetis untuk demo
│   └── index.js          # loop utama + graceful shutdown + mode demo
└── test/
    ├── trigger.test.js   # unit check pemicu/exit/config/live-guard/risk
    └── rpc.test.js       # unit check resolveRpcUrls + rotasi RPC (endpoint mati)
```

Log & data: `data/trades.jsonl`, `data/events.jsonl`, `data/state.json` (di-ignore git).

## Yang BELUM diimplementasikan / butuh validasi user

- **Live BELUM teruji** — kode live ada dan terstruktur benar, tapi belum pernah mengeksekusi transaksi nyata. Validasi di VPS dengan jumlah kecil dulu.
- Kondisi tambahan entry (penyebab over-fire ~5x) belum teridentifikasi.
- Pemicu tiap tranche exit wallet (waktu? harga?) tidak teramati — v1 memakai single-exit TP/SL + time-stop.
- Watcher graduasi baru yang khusus (screening masih via trending pools + watchlist).
- Max posisi bersamaan = 3 adalah asumsi — kalibrasi sebelum live.
