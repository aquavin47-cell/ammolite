// ammolite/test/rpc.test.js — unit check resolveRpcUrls + rotasi RollingConnection.
// Dijalankan: npm test (node test/rpc.test.js). Tanpa framework; endpoint mati
// lokal (127.0.0.1) + satu server JSON-RPC lokal untuk kasus sukses. Tanpa internet.
import assert from 'node:assert/strict';
import http from 'node:http';
import { resolveRpcUrls, RollingConnection, DEFAULT_RPC_URLS } from '../src/rpc.js';
import { LiveBroker } from '../src/execution.js';

let n = 0;
function check(name, fn) {
  n += 1;
  fn();
  console.log(`  ok ${n}. ${name}`);
}
async function checkAsync(name, fn) {
  n += 1;
  await fn();
  console.log(`  ok ${n}. ${name}`);
}

// Jalankan fn dengan env sementara, lalu kembalikan seperti semula.
// (nilai undefined = hapus variabel selama test.)
function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const DEAD1 = 'http://127.0.0.1:9';
const DEAD2 = 'http://127.0.0.1:10';
const noopSleep = () => Promise.resolve();

// --- resolveRpcUrls ---
check('resolve: SOLANA_RPC_URLS (plural) menang sebagai daftar', () => {
  const urls = withEnv(
    { SOLANA_RPC_URLS: 'https://a.example, https://b.example', SOLANA_RPC_URL: 'https://single.example' },
    () => resolveRpcUrls({ cfg: { rpc: { urls: ['https://c.example'] } } }),
  );
  assert.deepEqual(urls, ['https://a.example', 'https://b.example']);
});
check('resolve: SOLANA_RPC_URL tunggal PERTAMA, lalu default di belakangnya', () => {
  const urls = withEnv(
    { SOLANA_RPC_URLS: undefined, SOLANA_RPC_URL: 'https://single.example' },
    () => resolveRpcUrls({}),
  );
  assert.deepEqual(urls, ['https://single.example', ...DEFAULT_RPC_URLS]);
});
check('resolve: tanpa env -> pakai config rpc.urls', () => {
  const urls = withEnv(
    { SOLANA_RPC_URLS: undefined, SOLANA_RPC_URL: undefined },
    () => resolveRpcUrls({ cfg: { rpc: { urls: ['https://c.example', 'https://d.example'] } } }),
  );
  assert.deepEqual(urls, ['https://c.example', 'https://d.example']);
});
check('resolve: dedupe + buang string kosong', () => {
  const urls = withEnv(
    { SOLANA_RPC_URLS: 'https://a.example, ,https://a.example,https://b.example', SOLANA_RPC_URL: undefined },
    () => resolveRpcUrls({}),
  );
  assert.deepEqual(urls, ['https://a.example', 'https://b.example']);
});
check('resolve: tidak ada apa-apa -> default', () => {
  const urls = withEnv(
    { SOLANA_RPC_URLS: undefined, SOLANA_RPC_URL: undefined },
    () => resolveRpcUrls({}),
  );
  assert.deepEqual(urls, DEFAULT_RPC_URLS);
});
check('resolve: single duplikat default -> dedupe', () => {
  const urls = withEnv(
    { SOLANA_RPC_URLS: undefined, SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com' },
    () => resolveRpcUrls({}),
  );
  assert.deepEqual(urls, DEFAULT_RPC_URLS);
});

// --- RollingConnection ---
check('getConnection: instance sama sebelum rotasi', () => {
  const rpc = new RollingConnection({ urls: [DEAD1, DEAD2], sleepFn: noopSleep });
  assert.equal(rpc.getConnection(), rpc.getConnection());
  assert.equal(rpc.currentUrl, DEAD1);
});

await checkAsync('rotate: backoff naik 1s->2s->4s->8s->16s, maks 30s', async () => {
  const slept = [];
  const rpc = new RollingConnection({
    urls: [DEAD1, DEAD2, 'http://127.0.0.1:11'],
    sleepFn: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  });
  for (let i = 0; i < 6; i++) await rpc.rotate(`uji${i + 1}`);
  assert.deepEqual(slept, [1000, 2000, 4000, 8000, 16000, 30000]);
  assert.equal(rpc.rotations, 6);
});

await checkAsync('rotasi: dua endpoint mati -> tiap URL dicoba sekali, error sebut keduanya', async () => {
  const rpc = new RollingConnection({ urls: [DEAD1, DEAD2], sleepFn: noopSleep });
  let err = null;
  try {
    await rpc.tryEach((c) => c.getSlot(), 'uji');
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'harusnya melempar');
  assert.ok(
    err.message.includes(DEAD1) && err.message.includes(DEAD2),
    `pesan harus sebut kedua URL: ${err.message}`,
  );
  assert.equal(rpc.rotations, 1, 'rotasi tepat sekali (2 URL)');
  assert.equal(rpc.currentUrl, DEAD2, 'URL aktif berakhir di URL kedua');
});

await checkAsync('rotasi: satu URL saja -> dicoba sekali, tanpa rotasi', async () => {
  const rpc = new RollingConnection({ urls: [DEAD1], sleepFn: noopSleep });
  let err = null;
  try {
    await rpc.tryEach((c) => c.getSlot(), 'uji');
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'harusnya melempar');
  assert.equal(rpc.rotations, 0);
});

// Server JSON-RPC lokal: menjawab getSlot dengan angka tetap.
function startSlotServer(slot) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let id = 1;
      try {
        id = JSON.parse(body).id ?? 1;
      } catch {
        // abaikan
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', result: slot, id }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

await checkAsync('rotasi: endpoint mati -> pindah ke yang hidup, sukses + backoff reset', async () => {
  const { server, url } = await startSlotServer(424242);
  try {
    const rpc = new RollingConnection({ urls: [DEAD1, url], sleepFn: noopSleep });
    const slot = await rpc.tryEach((c) => c.getSlot(), 'uji');
    assert.equal(slot, 424242);
    assert.equal(rpc.rotations, 1);
    assert.equal(rpc.currentUrl, url);
    assert.equal(rpc._backoffMs, rpc.backoffBaseMs, 'backoff reset setelah sukses');
  } finally {
    server.close();
  }
});

await checkAsync('LiveBroker.create: semua RPC mati -> ditolak, error sebut semua URL', async () => {
  const { Keypair } = await import('@solana/web3.js');
  const bs58 = (await import('bs58')).default;
  const kp = Keypair.generate(); // keypair fresh, langsung dibuang — tidak ada dana
  const keyRaw = bs58.encode(Buffer.from(kp.secretKey));
  let err = null;
  try {
    await LiveBroker.create({ rpcUrls: [DEAD1, DEAD2], privateKeyRaw: keyRaw, sendTimeoutMs: 5000 });
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'harusnya melempar');
  assert.ok(
    err.message.includes(DEAD1) && err.message.includes(DEAD2),
    `pesan harus sebut kedua URL: ${err.message}`,
  );
});

console.log(`\nRPC TEST: ${n} check lolos.`);
