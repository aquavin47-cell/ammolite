// ammolite/src/mock.js — feed sintetis untuk mode DEMO / smoke test.
// Skenario (harga dalam USD, 1 candle = 1 menit, waktu virtual):
//   DIPTP     : lolos filter -> dip -10% + vol 2.5x -> ENTRY -> recovery +44% -> TP +40%
//   DIPSL     : lolos filter -> dip -9% + vol 2.2x -> ENTRY -> lanjut jatuh -35% -> SL -30%
//   DIPTS     : lolos filter -> dip -8% + vol 2.1x -> ENTRY -> datar -> TIME-STOP 89 mnt
//   YOUNG     : umur 12 jam -> DITOLAK filter (min 24 jam)
//   BIGMC     : MC 50.000 SOL -> DITOLAK filter (maks 28.659 SOL)
//   SMALLDIP  : dip cuma -4% -> TIDAK ENTRY
// Tidak ada network, tidak ada uang — murni simulasi candle.
const MIN = 60_000;
const BASE_T = Date.now() - 400 * MIN; // mulai 400 menit lalu (waktu virtual)

function fakeId(prefix) {
  return (prefix + '1'.repeat(44)).slice(0, 44);
}

// segments: [{ minutes, from, to, vol }] — close bergerak linear dari->ke.
export function buildCandles(segments) {
  const candles = [];
  let t = BASE_T;
  let prevClose = segments[0].from;
  for (const seg of segments) {
    for (let i = 0; i < seg.minutes; i++) {
      const frac = (i + 1) / seg.minutes;
      const close = seg.from + (seg.to - seg.from) * frac;
      const open = prevClose;
      candles.push({
        t,
        o: open,
        h: Math.max(open, close) * 1.001,
        l: Math.min(open, close) * 0.999,
        c: close,
        v: seg.vol,
      });
      prevClose = close;
      t += MIN;
    }
  }
  return candles;
}

export const DEMO_EXPECTED = {
  DIPTP: 'take_profit',
  DIPSL: 'stop_loss',
  DIPTS: 'time_stop',
  YOUNG: 'rejected',
  BIGMC: 'rejected',
  SMALLDIP: 'no_entry',
};

export function createMockFeed() {
  const tokens = [
    {
      mint: fakeId('DIPTP'),
      symbol: 'DIPTP',
      poolAddress: fakeId('POOLTP'),
      mcSol: 2000,
      ageHours: 720, // 30 hari
      priceUsd: 1.0,
      candles: buildCandles([
        { minutes: 60, from: 1.0, to: 1.0, vol: 10 },
        { minutes: 15, from: 1.0, to: 0.9, vol: 25 },
        { minutes: 25, from: 0.9, to: 1.3, vol: 12 },
        { minutes: 80, from: 1.3, to: 1.3, vol: 10 },
      ]),
    },
    {
      mint: fakeId('DIPSL'),
      symbol: 'DIPSL',
      poolAddress: fakeId('POOLSL'),
      mcSol: 3000,
      ageHours: 1080, // 45 hari
      priceUsd: 2.0,
      candles: buildCandles([
        { minutes: 60, from: 2.0, to: 2.0, vol: 10 },
        { minutes: 15, from: 2.0, to: 1.82, vol: 22 },
        { minutes: 20, from: 1.82, to: 1.18, vol: 18 },
        { minutes: 80, from: 1.18, to: 1.18, vol: 10 },
      ]),
    },
    {
      mint: fakeId('DIPTS'),
      symbol: 'DIPTS',
      poolAddress: fakeId('POOLTS'),
      mcSol: 1500,
      ageHours: 240, // 10 hari
      priceUsd: 0.5,
      candles: buildCandles([
        { minutes: 60, from: 0.5, to: 0.5, vol: 10 },
        { minutes: 15, from: 0.5, to: 0.4575, vol: 21 }, // dip -8.5% (margin dari ambang -8%)
        { minutes: 100, from: 0.4575, to: 0.4575, vol: 10 },
      ]),
    },
    {
      mint: fakeId('YOUNG'),
      symbol: 'YOUNG',
      poolAddress: fakeId('POOLYG'),
      mcSol: 2000,
      ageHours: 12, // < 24 jam -> ditolak
      priceUsd: 1.0,
      candles: buildCandles([
        { minutes: 60, from: 1.0, to: 1.0, vol: 10 },
        { minutes: 15, from: 1.0, to: 0.9, vol: 25 },
        { minutes: 25, from: 0.9, to: 1.3, vol: 12 },
      ]),
    },
    {
      mint: fakeId('BIGMC'),
      symbol: 'BIGMC',
      poolAddress: fakeId('POOLBG'),
      mcSol: 50000, // > 28.659 -> ditolak
      ageHours: 960,
      priceUsd: 5.0,
      candles: buildCandles([
        { minutes: 60, from: 5.0, to: 5.0, vol: 10 },
        { minutes: 15, from: 5.0, to: 4.5, vol: 25 },
        { minutes: 25, from: 4.5, to: 6.5, vol: 12 },
      ]),
    },
    {
      mint: fakeId('SMALLDIP'),
      symbol: 'SMALLDIP',
      poolAddress: fakeId('POOLSD'),
      mcSol: 2500,
      ageHours: 480, // 20 hari
      priceUsd: 1.0,
      candles: buildCandles([
        { minutes: 60, from: 1.0, to: 1.0, vol: 10 },
        { minutes: 15, from: 1.0, to: 0.96, vol: 25 }, // dip -4% saja
        { minutes: 100, from: 0.96, to: 0.96, vol: 10 },
      ]),
    },
  ];
  return { tokens, solUsd: 65, maxLen: Math.max(...tokens.map((t) => t.candles.length)) };
}
