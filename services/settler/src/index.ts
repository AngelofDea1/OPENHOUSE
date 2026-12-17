/**
 * OpenHouse settler v2. Stateless: everything it needs lives on chain or is derived from the master secret.
 * It cannot move player funds. It can only commit seeds and settle bets, and the program re-checks every result.
 */
import express from 'express';
import cors from 'cors';
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import { createFallbackFetch, sendAndConfirm, Lru } from './rpc';
import {
  OpenHouse, decodeConfig, decodePlayer, decodeCommitment, parseSettled,
  gameKind, isMultistepGame, resolveFromDraws, u32s, winPayout, explainError, hex, fromHex,
  replay, PLAYER_SIZE,
} from '../../../packages/core/src/index';

const env = (k: string, d?: string) => process.env[k] ?? d;
const RPC = env('SOLANA_RPC_URL', 'https://api.devnet.solana.com')!;
const PROGRAM = env('PROGRAM_ID')!;
const CLUSTER = env('CLUSTER', 'devnet')!;
const GENESIS: Record<string, string> = {
  'devnet': 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  'testnet': '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
};
const ORIGINS = (env('ALLOWED_ORIGINS', '') || '').split(',').map((s) => s.trim()).filter(Boolean);

function loadSecrets() {
  const sk = env('SETTLER_SECRET_KEY'), master = env('SEED_MASTER_SECRET');
  if (!PROGRAM || !sk || !master || master.length < 32) return null;
  if (!GENESIS[CLUSTER]) return null;
  // Real money needs an explicit second switch, so a copied devnet env can never start signing on mainnet by accident.
  if (CLUSTER === 'mainnet-beta' && env('MAINNET_CONFIRM') !== 'yes-real-money') return null;
  try { return { kp: Keypair.fromSecretKey(Uint8Array.from(JSON.parse(sk))), master: Buffer.from(master) }; } catch { return null; }
}
const secrets = loadSecrets();

/**
 * Backup RPC for when the main one runs out of its plan's credits or rate limits us (HTTP 429).
 * On devnet it defaults to the public devnet RPC. On mainnet there is no default: set SOLANA_RPC_FALLBACK_URL yourself.
 * The switch happens inside fetch, so every call is covered, and the backup must be on the same cluster before it is used.
 * web3.js's own 429 retry loop (up to ~8 s of waiting) is turned off so the switch is immediate.
 */
const FALLBACK_RPC = (env('SOLANA_RPC_FALLBACK_URL', CLUSTER === 'devnet' ? 'https://api.devnet.solana.com' : '') || '').trim();
const rpc = createFallbackFetch({ primary: RPC, fallback: FALLBACK_RPC, expectedGenesis: GENESIS[CLUSTER] ?? '' });
const conn = new Connection(RPC, { commitment: 'confirmed', fetch: rpc.fetch as any, disableRetryOnRateLimit: true });
const sendAndConfirmTransaction = (c: Connection, tx: Transaction, signers: Keypair[], _o?: unknown) => sendAndConfirm(c, tx, signers);
/** Logs of transactions already read. Settled transactions never change. */
const txLogs = new Lru<{ logMessages: string[]; blockTime: number | null; err: any }>(2000);
async function getTxCached(sig: string) {
  const hit = txLogs.get(sig);
  if (hit) return hit;
  const t = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  if (!t) return null;
  const v = { logMessages: t.meta?.logMessages ?? [], blockTime: t.blockTime ?? null, err: t.meta?.err ?? null };
  txLogs.set(sig, v);
  return v;
}
const cache = (res: express.Response, seconds: number, swr = seconds * 5) =>
  res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${swr}`);
const oh = new OpenHouse(PROGRAM?.trim() || undefined);

/** per bet seed, never stored. Losing the master secret means losing the ability to settle, so back it up. */
const seedFor = (index: bigint) => {
  const b = Buffer.alloc(8); b.writeBigUInt64LE(index);
  return new Uint8Array(createHmac('sha256', secrets!.master).update('openhouse-seed').update(b).digest());
};

/** Retry getTransaction up to 10 times with 600ms backoff until BetSettled event is found. */
export async function fetchSettledEvent(
  sig: string,
  getTx: (s: string) => Promise<any> = (s) => conn.getTransaction(s, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }),
  delayMs = 600,
) {
  for (let i = 0; i < 10; i++) {
    const t = await getTx(sig);
    const ev = (await parseSettled(t?.meta?.logMessages ?? []))[0];
    if (ev) return ev;
    if (i < 9) await new Promise((r) => setTimeout(r, delayMs));
  }
  return null;
}

/** Deterministic payout fallback using core replay/resolve when getTransaction logs are unavailable. */
async function computePayoutFallback(o: ReturnType<typeof decodePlayer>['open'], seed: Uint8Array, forceTimeout = false): Promise<bigint> {
  if (isMultistepGame(o.gameId)) {
    const outcome = await replay(
      o.gameId as any, o.params, o.amount, seed, o.clientSeed, o.nonce,
      o.actions, o.actionCount, o.extraStake, forceTimeout,
    );
    return outcome.payout;
  }
  const kind = gameKind(o.gameId);
  if (!kind) return 0n;
  const count = kind === 'plinko' ? o.params[0] : kind === 'keno' ? 10 : kind === 'baccarat' ? 12 : kind === 'scratch' ? 10 : kind === 'dragon' ? 4 : (kind === 'hotreels' || kind === 'slots777' || kind === 'vaultbreak' || kind === 'sicbo') ? 3 : 1;
  const draws = await u32s(seed, o.clientSeed, o.nonce, count);
  const out = resolveFromDraws(kind, o.params, o.amount, draws);
  return out.payout;
}

/** Send settle tx with up to 3 retries on blockhash-expired/timeout errors, checking if already settled first. */
async function sendSettleResilient(wallet: PublicKey, buildTx: () => Promise<Transaction>): Promise<{ sig: string; alreadySettled: boolean }> {
  let lastErr: any;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      const plAcc = await conn.getAccountInfo(oh.player(wallet));
      if (!plAcc || !decodePlayer(plAcc.data).open.active) {
        return { sig: '', alreadySettled: true };
      }
    }
    try {
      const tx = await buildTx();
      const sig = await sendAndConfirmTransaction(conn, tx, [secrets!.kp], { commitment: 'confirmed' });
      return { sig, alreadySettled: false };
    } catch (e: any) {
      lastErr = e;
      const msg = String(e?.message || e);
      if (!/blockhash|expired|timeout|timed out/i.test(msg)) throw e;
    }
  }
  throw lastErr;
}
const sha = (b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest());

// tiny in memory rate limiter, good enough per serverless instance; the on chain checks are the real guard
const hits = new Map<string, number[]>();
const limited = (k: string, max: number, windowMs: number) => {
  const now = Date.now(), arr = (hits.get(k) ?? []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > max;
};

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2kb' }));
app.use(cors({ origin: ORIGINS.length ? ORIGINS : false, methods: ['GET', 'POST'] }));

const pk = (v: unknown) => { try { return new PublicKey(String(v)); } catch { return null; } };
const fail = (res: express.Response, code: number, error: string) => res.status(code).json({ ok: false, error });
const wrap = (fn: express.RequestHandler): express.RequestHandler => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((e) => { console.error(e); fail(res, 500, explainError(e)); });

/**
 * The RPC must be on the cluster we think it is on. Checked before anything is signed. A check answered by the backup
 * does not count for the main RPC, so it runs again on a later request until the main RPC has answered it.
 */
let clusterOk = false;

app.use((req, res, next) => {
  if (req.path === '/health' || req.path === '/api/health') return next();
  if (!secrets) return fail(res, 503, 'Settler is not configured');
  next();
});

app.use(wrap(async (req, res, next) => {
  if (clusterOk || req.path === '/health' || req.path === '/api/health') return next();
  const g = await conn.getGenesisHash();
  if (g !== GENESIS[CLUSTER]) return fail(res, 503, `RPC is not on ${CLUSTER}, refusing to sign`);
  clusterOk = !rpc.onBackup;
  next();
}));


app.get(['/health', '/api/health'], (_q, res) => res.json({ ok: true, configured: !!secrets, cluster: CLUSTER, program: PROGRAM || null }));

app.get(['/chain/info', '/api/chain/info'], wrap(async (_q, res) => {
  const [cfg, bal] = await Promise.all([conn.getAccountInfo(oh.config()), conn.getBalance(secrets!.kp.publicKey)]);
  if (!cfg) return fail(res, 404, 'Program is not initialised on this cluster');
  const c = decodeConfig(cfg.data);
  cache(res, 30);
  res.json({ ok: true, rpc: rpc.onBackup ? 'backup' : 'main', program: PROGRAM, settler: secrets!.kp.publicKey.toBase58(), settlerMatchesConfig: c.settler.equals(secrets!.kp.publicKey), settlerLamports: bal, paused: c.paused, minBet: c.minBet.toString(), kBps: c.kBps });
}));

/** Commit a fresh seed for a player who has a funded account. Returns only the hash. */
app.post(['/seed/next', '/api/seed/next'], wrap(async (req, res) => {
  const wallet = pk(req.body?.wallet);
  if (!wallet) return fail(res, 400, 'wallet is required');
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '');
  if (limited('ip:' + ip, 60, 60_000) || limited('w:' + wallet.toBase58(), 20, 60_000)) return fail(res, 429, 'Too many requests, slow down');
  const [cfgAcc, plAcc] = await Promise.all([conn.getAccountInfo(oh.config()), conn.getAccountInfo(oh.player(wallet))]);
  if (!cfgAcc) return fail(res, 404, 'Program is not initialised');
  const cfg = decodeConfig(cfgAcc.data);
  if (!cfg.settler.equals(secrets!.kp.publicKey)) return fail(res, 503, 'This settler is not the configured settler');
  if (cfg.paused) return fail(res, 409, 'Betting is paused');
  if (!plAcc) return fail(res, 409, 'Deposit to your player account first');
  const p = decodePlayer(plAcc.data);
  if (p.open.active) return fail(res, 409, 'Finish your open bet first');
  if (p.balance < cfg.minBet) return fail(res, 409, 'Deposit to your player account first');
  const index = randomBytes(8).readBigUInt64LE();
  const hash = sha(seedFor(index));
  const ix = await oh.commitSeed(secrets!.kp.publicKey, hash, index);
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [secrets!.kp], { commitment: 'confirmed' });
  res.json({ ok: true, seedHash: hex(hash), index: index.toString(), tx: sig });
}));

/** Reads the open bet from chain, reveals the seed, lets the program verify and pay. */
app.post(['/bet/settle', '/api/bet/settle'], wrap(async (req, res) => {
  const wallet = pk(req.body?.wallet);
  if (!wallet) return fail(res, 400, 'wallet is required');
  if (limited('s:' + wallet.toBase58(), 30, 60_000)) return fail(res, 429, 'Too many requests, slow down');
  const plAcc = await conn.getAccountInfo(oh.player(wallet));
  if (!plAcc) return fail(res, 404, 'No player account');
  const p = decodePlayer(plAcc.data);
  const o = p.open;
  if (!o.active) return fail(res, 409, 'There is no open bet');
  const kind = gameKind(o.gameId);
  const isMulti = isMultistepGame(o.gameId);
  if (!kind && !isMulti) return fail(res, 501, 'This game is not verified on chain yet, so it cannot be settled here');
  const cAcc = await conn.getAccountInfo(oh.commitment(o.serverSeedHash));
  if (!cAcc) return fail(res, 409, 'Seed commitment is missing, use refund after two minutes');
  const c = decodeCommitment(cAcc.data);
  const seed = seedFor(c.index);
  if (hex(sha(seed)) !== hex(o.serverSeedHash)) return fail(res, 500, 'Seed derivation mismatch, check SEED_MASTER_SECRET');
  const { sig, alreadySettled } = await sendSettleResilient(wallet, async () => {
    const ix = await oh.settleBet(secrets!.kp.publicKey, wallet, o.serverSeedHash, seed, 0n);
    return new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: isMulti ? 400_000 : 200_000 }), ix);
  });
  const ev = alreadySettled || !sig ? null : await fetchSettledEvent(sig);
  const payout = ev ? ev.payout : await computePayoutFallback(o, seed, false);
  res.json({
    ok: true, tx: sig || null, game: o.gameId, amount: o.amount.toString(), nonce: o.nonce.toString(),
    payout: payout.toString(), win: payout > 0n,
    serverSeed: hex(seed), serverSeedHash: hex(o.serverSeedHash), clientSeed: hex(o.clientSeed), params: hex(o.params),
    verifiedOnChain: ev?.verifiedOnChain ?? true,
  });
}));

/** Force-settle a timed-out multi-step round. */
app.post(['/bet/force-settle', '/api/bet/force-settle'], wrap(async (req, res) => {
  const wallet = pk(req.body?.wallet);
  if (!wallet) return fail(res, 400, 'wallet is required');
  if (limited('fs:' + wallet.toBase58(), 10, 60_000)) return fail(res, 429, 'Too many requests, slow down');
  const plAcc = await conn.getAccountInfo(oh.player(wallet));
  if (!plAcc) return fail(res, 404, 'No player account');
  const p = decodePlayer(plAcc.data);
  const o = p.open;
  if (!o.active) return fail(res, 409, 'There is no open bet');
  if (!isMultistepGame(o.gameId)) return fail(res, 400, 'Not a multi-step game');
  const cAcc = await conn.getAccountInfo(oh.commitment(o.serverSeedHash));
  if (!cAcc) return fail(res, 409, 'Seed commitment is missing');
  const c = decodeCommitment(cAcc.data);
  const seed = seedFor(c.index);
  if (hex(sha(seed)) !== hex(o.serverSeedHash)) return fail(res, 500, 'Seed derivation mismatch, check SEED_MASTER_SECRET');
  const { sig, alreadySettled } = await sendSettleResilient(wallet, async () => {
    const ix = await oh.forceSettle(secrets!.kp.publicKey, secrets!.kp.publicKey, wallet, o.serverSeedHash, seed);
    return new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix);
  });
  const ev = alreadySettled || !sig ? null : await fetchSettledEvent(sig);
  const payout = ev ? ev.payout : await computePayoutFallback(o, seed, true);
  res.json({
    ok: true, tx: sig || null, game: o.gameId, amount: o.amount.toString(), nonce: o.nonce.toString(),
    payout: payout.toString(), win: payout > 0n,
    serverSeed: hex(seed), serverSeedHash: hex(o.serverSeedHash), clientSeed: hex(o.clientSeed), params: hex(o.params),
    verifiedOnChain: ev?.verifiedOnChain ?? true,
  });
}));

/** History from transaction logs, nothing is stored off chain. Transactions already read are not read again. */
app.get(['/bets', '/api/bets'], wrap(async (req, res) => {
  const wallet = pk(req.query.wallet);
  if (!wallet) return fail(res, 400, 'wallet is required');
  if (limited('bets:' + (req.ip || 'anon'), 30, 60_000)) return fail(res, 429, 'Too many requests');
  const sigs = await conn.getSignaturesForAddress(oh.player(wallet), { limit: 25 });
  const out: any[] = [];
  for (const s of sigs) {
    if (s.err) continue;
    const t = await getTxCached(s.signature);
    for (const e of await parseSettled(t?.logMessages ?? []))
      if (e.player === wallet.toBase58())
        out.push({ tx: s.signature, time: s.blockTime, game: e.gameId, amount: e.amount.toString(), payout: e.payout.toString(), nonce: e.nonce.toString(), serverSeed: hex(e.serverSeed), serverSeedHash: hex(e.serverSeedHash), clientSeed: hex(e.clientSeed), params: hex(e.params) });
  }
  cache(res, 30);
  res.json({ ok: true, bets: out });
}));

const BASE58_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

app.get(['/rpc/tx', '/api/rpc/tx'], wrap(async (req, res) => {
  const sig = String(req.query.sig || '').trim();
  if (!BASE58_SIG_RE.test(sig)) return fail(res, 400, 'Invalid base58 signature');
  if (limited('rpc_tx:' + (req.ip || 'anon'), 30, 60_000)) return fail(res, 429, 'Too many requests');
  const t = await getTxCached(sig);
  if (!t) return fail(res, 404, 'Transaction not found');
  // A confirmed transaction never changes, so the CDN can keep the answer for a day.
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, immutable');
  res.json({ ok: true, logMessages: t.logMessages, blockTime: t.blockTime, err: t.err });
}));

/**
 * Recent settlements. Always reads the newest 40 vault signatures, answers any smaller limit from that, and only fetches
 * transactions it has not read before. The CDN keeps the answer for a minute, so most visits never reach the RPC.
 */
const FEED_N = 40;
let _feedCache: { events: any[]; at: number } | null = null;
app.get(['/feed', '/api/feed'], wrap(async (req, res) => {
  if (limited('feed:' + (req.ip || 'anon'), 30, 60_000)) return fail(res, 429, 'Too many requests');
  const limit = Math.min(FEED_N, Math.max(1, parseInt(String(req.query.limit || '30'), 10) || 30));
  cache(res, 60);
  if (_feedCache && Date.now() - _feedCache.at < 60_000) {
    return res.json({ ok: true, events: _feedCache.events.slice(0, limit), cached: true });
  }
  const sigs = await conn.getSignaturesForAddress(oh.vault(), { limit: FEED_N });
  const okSigs = sigs.filter((s) => !s.err);
  const events: any[] = [];
  for (let i = 0; i < okSigs.length; i += 5) {
    const batch = okSigs.slice(i, i + 5);
    const txs = await Promise.all(batch.map((s) => getTxCached(s.signature).catch(() => null)));
    for (let j = 0; j < batch.length; j++) {
      const t = txs[j];
      const logs = t?.logMessages;
      if (!logs) continue;
      for (const e of await parseSettled(logs)) {
        events.push({
          tx: batch[j].signature,
          blockTime: batch[j].blockTime || t.blockTime || 0,
          gameId: e.gameId,
          player: e.player,
          amount: e.amount.toString(),
          payout: e.payout.toString(),
          nonce: e.nonce.toString(),
        });
      }
    }
  }
  _feedCache = { events, at: Date.now() };
  res.json({ ok: true, events: events.slice(0, limit) });
}));

let _solPriceCache: { usd: number; source: string; at: number } | null = null;
app.get(['/price/sol', '/api/price/sol'], wrap(async (_req, res) => {
  cache(res, 60);
  if (_solPriceCache && Date.now() - _solPriceCache.at < 60_000) {
    return res.json(_solPriceCache);
  }
  try {
    const pr = await fetch('https://hermes.pyth.network/v2/updates/price/latest?ids[]=ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d');
    if (pr.ok) {
      const pd: any = await pr.json();
      const p = pd?.parsed?.[0]?.price;
      if (p?.price) {
        const usd = +(Number(p.price) * Math.pow(10, p.expo)).toFixed(2);
        _solPriceCache = { usd, source: 'pyth', at: Date.now() };
        return res.json(_solPriceCache);
      }
    }
  } catch {}
  try {
    const cg = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd');
    if (cg.ok) {
      const cd: any = await cg.json();
      const usd = Number(cd?.solana?.usd);
      if (usd > 0) {
        _solPriceCache = { usd: +usd.toFixed(2), source: 'coingecko', at: Date.now() };
        return res.json(_solPriceCache);
      }
    }
  } catch {}
  return fail(res, 503, 'Unable to fetch SOL price from Pyth or CoinGecko');
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function computeRunningMult(game: string, params: Uint8Array, outcome: Awaited<ReturnType<typeof replay>>, amount: bigint): number {
  if (outcome.payout > 0n && amount > 0n) {
    return Number((outcome.payout * 10000n) / amount) / 10000;
  }
  if (game === 'mines') {
    const m = BigInt(params[0]);
    const k = Number(outcome.detail.safeCount ?? 0);
    if (k === 0) return 1;
    let v = (amount * 99n) / 100n;
    const cap = (amount * 25_000n) / 100n;
    for (let i = 0; i < k; i++) {
      const ib = BigInt(i);
      v = (v * (25n - ib)) / (25n - m - ib);
      if (v >= cap) { v = cap; break; }
    }
    return Number((v * 10000n) / amount) / 10000;
  }
  if (game === 'towers') {
    const diff = params[0];
    const cols = BigInt(diff === 0 ? 4 : diff === 1 ? 3 : 2);
    const k = Number(outcome.detail.safeFloors ?? 0);
    if (k === 0) return 1;
    let v = (amount * 99n) / 100n;
    const cap = (amount * 25_000n) / 100n;
    for (let i = 0; i < k; i++) {
      v = (v * cols) / (cols - 1n);
      if (v >= cap) { v = cap; break; }
    }
    return Number((v * 10000n) / amount) / 10000;
  }
  if (game === 'hilo') {
    const streak = Number(outcome.detail.streak ?? 0);
    if (streak === 0) return 1;
    const ranks: number[] = outcome.detail.ranks ?? [];
    let v = (amount * 99n) / 100n;
    const cap = (amount * 25_000n) / 100n;
    for (let i = 0; i < streak; i++) {
      // Approximate or exact? We can't know hi/lo from ranks alone without actions, so we'll compute in buildStepView!
      void ranks;
    }
    return 1;
  }
  return 1;
}

export function buildStepView(
  game: string,
  params: Uint8Array,
  amount: bigint,
  actions: Uint8Array,
  actionCount: number,
  outcome: Awaited<ReturnType<typeof replay>>,
): Record<string, any> {
  const actSlice = Array.from(actions.slice(0, actionCount));
  if (game === 'mines') {
    const minesSet = new Set<number>(outcome.detail.mines ?? []);
    const seen = new Set<number>();
    const revealed: { cell: number; safe: boolean }[] = [];
    let lastAction: { cell: number; safe: boolean; bomb: boolean } | null = null;
    for (const act of actSlice) {
      if (act === 255) break;
      if (act <= 24 && !seen.has(act)) {
        seen.add(act);
        const bomb = minesSet.has(act);
        revealed.push({ cell: act, safe: !bomb });
        lastAction = { cell: act, safe: !bomb, bomb };
        if (bomb) break;
      }
    }
    const multiplier = computeRunningMult(game, params, outcome, amount);
    return { revealed, lastAction, safeCount: outcome.detail.safeCount, multiplier };
  }
  if (game === 'towers') {
    const diff = params[0];
    const cols = diff === 0 ? 4 : diff === 1 ? 3 : 2;
    const bombs: number[] = outcome.detail.bombs ?? [];
    let floor = 0;
    let lastFloor: { floor: number; col: number; safe: boolean; bomb: boolean } | null = null;
    for (const act of actSlice) {
      if (act === 255) break;
      if (act < cols && floor < 8) {
        const bomb = bombs[floor] === act;
        lastFloor = { floor, col: act, safe: !bomb, bomb };
        if (bomb) break;
        floor++;
      }
    }
    const multiplier = computeRunningMult(game, params, outcome, amount);
    return { lastFloor, safeFloors: outcome.detail.safeFloors, multiplier };
  }
  if (game === 'hilo') {
    const ranks: number[] = outcome.detail.ranks ?? [];
    const suits: number[] = outcome.detail.suits ?? [];
    let v = (amount * 99n) / 100n;
    const cap = (amount * 25_000n) / 100n;
    let streak = 0;
    let shown = 1;
    let lastGuess: { guess: 'hi' | 'lo'; win: boolean; card: { r: number; s: number } } | null = null;
    for (const act of actSlice) {
      if (act === 255) break;
      if (act === 0 || act === 1) {
        const curRank = ranks[streak];
        const nextR = ranks[streak + 1];
        const nextS = suits[streak + 1];
        if (curRank === undefined || nextR === undefined) break;
        const nextCard = { r: nextR, s: nextS };
        shown = streak + 2;
        const win = act === 0 ? nextCard.r >= curRank : nextCard.r <= curRank;
        lastGuess = { guess: act === 0 ? 'hi' : 'lo', win, card: nextCard };
        if (!win) { v = 0n; break; }
        const winChoices = BigInt(act === 0 ? 13 - curRank : curRank + 1);
        v = (v * 13n) / winChoices;
        if (v >= cap) v = cap;
        streak++;
      }
    }
    const cards = ranks.slice(0, shown).map((r, i) => ({ r, s: suits[i] }));
    const multiplier = streak === 0 ? 1 : Number((v * 10000n) / amount) / 10000;
    return {
      cards,
      currentCard: cards[cards.length - 1] ?? null,
      lastGuess,
      streak: outcome.detail.streak,
      multiplier,
    };
  }
  if (game === 'blackjack') {
    const playerCards: number[] = outcome.detail.playerCards ?? [];
    const dealerCards: number[] = outcome.detail.dealerCards ?? [];
    return {
      playerCards,
      dealerUpCard: dealerCards[0] ?? null,
      dealerCards: outcome.finished ? dealerCards : (dealerCards.length > 0 ? [dealerCards[0]] : []),
      natural: !!outcome.detail.natural,
    };
  }
  // poker
  return {
    dealt: outcome.detail.dealt ?? [],
    finalHand: outcome.finished ? (outcome.detail.finalHand ?? null) : null,
    mult: outcome.finished ? (outcome.detail.mult ?? 0) : null,
  };
}

/** Step endpoint for multi-step games: replays ONLY on-chain logged actions, settles if finished. */
app.post(['/bet/step', '/api/bet/step'], wrap(async (req, res) => {
  const wallet = pk(req.body?.wallet);
  if (!wallet) return fail(res, 400, 'wallet is required');
  const expectActions = Number(req.body?.expectActions ?? 0);
  if (!Number.isInteger(expectActions) || expectActions < 0 || expectActions > 32) {
    return fail(res, 400, 'expectActions must be 0..32');
  }
  if (limited('step:' + wallet.toBase58(), 60, 60_000)) return fail(res, 429, 'Too many requests, slow down');

  const playerPda = oh.player(wallet);
  let plAcc = await conn.getAccountInfo(playerPda, 'confirmed');
  if (!plAcc) return fail(res, 404, 'No player account');
  let p = decodePlayer(plAcc.data);
  if (!p.open.active) return fail(res, 409, 'There is no open bet');
  if (!isMultistepGame(p.open.gameId)) return fail(res, 400, 'Not a multi-step game');

  if (p.open.actionCount < expectActions) {
    for (let i = 0; i < 10; i++) {
      await sleep(1000);
      plAcc = await conn.getAccountInfo(playerPda, 'confirmed');
      if (!plAcc) return fail(res, 404, 'No player account');
      p = decodePlayer(plAcc.data);
      if (!p.open.active) return fail(res, 409, 'There is no open bet');
      if (p.open.actionCount >= expectActions) break;
    }
    if (p.open.actionCount < expectActions) return fail(res, 409, 'move not confirmed yet');
  }

  const o = p.open;
  const cAcc = await conn.getAccountInfo(oh.commitment(o.serverSeedHash), 'confirmed');
  if (!cAcc) return fail(res, 409, 'Seed commitment is missing');
  const c = decodeCommitment(cAcc.data);
  const seed = seedFor(c.index);
  if (hex(sha(seed)) !== hex(o.serverSeedHash)) return fail(res, 500, 'Seed derivation mismatch, check SEED_MASTER_SECRET');

  const outcome = await replay(
    o.gameId as any, o.params, o.amount, seed, o.clientSeed, o.nonce,
    o.actions, o.actionCount, o.extraStake, false,
  );
  const view = buildStepView(o.gameId, o.params, o.amount, o.actions, o.actionCount, outcome);

  if (outcome.finished) {
    let sig: string;
    let ev: any = null;
    try {
      const resTx = await sendSettleResilient(wallet, async () => {
        const ix = await oh.settleBet(secrets!.kp.publicKey, wallet, o.serverSeedHash, seed, 0n);
        return new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix);
      });
      sig = resTx.sig;
      ev = resTx.alreadySettled || !sig ? null : await fetchSettledEvent(sig);
    } catch (e) {
      console.error('step settle failed', e);
      return fail(res, 502, 'Settlement transaction failed');
    }
    return res.json({
      ok: true,
      game: o.gameId,
      actionCount: o.actionCount,
      finished: true,
      ...view,
      settlement: {
        tx: sig,
        game: o.gameId,
        amount: o.amount.toString(),
        nonce: o.nonce.toString(),
        payout: ev ? ev.payout.toString() : outcome.payout.toString(),
        win: ev ? ev.payout > 0n : outcome.payout > 0n,
        serverSeed: hex(seed),
        serverSeedHash: hex(o.serverSeedHash),
        clientSeed: hex(o.clientSeed),
        params: hex(o.params),
        verifiedOnChain: ev?.verifiedOnChain ?? true,
      },
    });
  }

  res.json({
    ok: true,
    game: o.gameId,
    actionCount: o.actionCount,
    finished: false,
    ...view,
  });
}));

/** Automatic settle job for finished or timed-out multi-step bets. */
app.all(['/admin/settle-open', '/api/admin/settle-open'], wrap(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  if (!isAuthorizedCron(req.headers.authorization)) return fail(res, 401, 'Not allowed');
  // Only accounts with an open bet (byte 160 is the open bet's active flag), so the answer stays small.
  const accs = await conn.getProgramAccounts(oh.programId, {
    filters: [{ dataSize: PLAYER_SIZE }, { memcmp: { offset: 160, bytes: '2' } } /* base58 of the single byte 1 */],
  });
  const now = Math.floor(Date.now() / 1000);
  let scanned = 0, settled = 0, forceSettled = 0, errors = 0;
  for (const a of accs) {
    if (settled + forceSettled >= 20) break;
    scanned++;
    let p; try { p = decodePlayer(a.account.data); } catch { continue; }
    const o = p.open;
    if (!o.active || !isMultistepGame(o.gameId)) continue;
    try {
      const cAcc = await conn.getAccountInfo(oh.commitment(o.serverSeedHash), 'confirmed');
      if (!cAcc) continue;
      const c = decodeCommitment(cAcc.data);
      const seed = seedFor(c.index);
      if (hex(sha(seed)) !== hex(o.serverSeedHash)) continue;
      const outcome = await replay(
        o.gameId, o.params, o.amount, seed, o.clientSeed, o.nonce,
        o.actions, o.actionCount, o.extraStake, false,
      );
      if (outcome.finished) {
        const ix = await oh.settleBet(secrets!.kp.publicKey, p.wallet, o.serverSeedHash, seed, 0n);
        const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix);
        await sendAndConfirmTransaction(conn, tx, [secrets!.kp], { commitment: 'confirmed' });
        settled++;
      } else {
        const refTime = o.actionCount > 0 ? Number(o.lastActionAt) : Number(o.createdAt);
        if (now >= refTime + 600) {
          const ix = await oh.forceSettle(secrets!.kp.publicKey, secrets!.kp.publicKey, p.wallet, o.serverSeedHash, seed);
          const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ix);
          await sendAndConfirmTransaction(conn, tx, [secrets!.kp], { commitment: 'confirmed' });
          forceSettled++;
        }
      }
    } catch (e) {
      console.error('settle-open error', explainError(e));
      errors++;
    }
  }
  res.json({ ok: true, scanned, settled, forceSettled, errors, rpc: rpc.onBackup ? 'backup' : 'main' });
}));

/** Cron target. Takes back rent from commitments that were used or went stale. Needs ADMIN_TOKEN or CRON_SECRET. */
function isAuthorizedCron(authHeader: string | undefined): boolean {
  const given = Buffer.from(String(authHeader ?? ''));
  for (const tok of [env('ADMIN_TOKEN'), env('CRON_SECRET')]) {
    if (!tok) continue;
    const want = Buffer.from(`Bearer ${tok}`);
    if (given.length === want.length && timingSafeEqual(given, want)) return true;
  }
  return false;
}
app.all(['/admin/sweep', '/api/admin/sweep'], wrap(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  if (!isAuthorizedCron(req.headers.authorization)) return fail(res, 401, 'Not allowed');
  // Only this settler's commitments (bytes 8..40 hold the settler key).
  const accs = await conn.getProgramAccounts(oh.programId, {
    filters: [{ dataSize: 90 }, { memcmp: { offset: 8, bytes: secrets!.kp.publicKey.toBase58() } }],
  });
  const now = Math.floor(Date.now() / 1000);
  let reclaimed = 0;
  for (const a of accs) {
    let c; try { c = decodeCommitment(a.account.data); } catch { continue; }
    if (!c.settler.equals(secrets!.kp.publicKey)) continue;
    if (!(c.used || now >= Number(c.committedAt) + 86_400)) continue;
    try {
      const ix = await oh.reclaimCommitment(secrets!.kp.publicKey, c.seedHash);
      await sendAndConfirmTransaction(conn, new Transaction().add(ix), [secrets!.kp], { commitment: 'confirmed' });
      reclaimed++;
    } catch (e) { console.error('reclaim failed', explainError(e)); }
    if (reclaimed >= 25) break;
  }
  res.json({ ok: true, reclaimed });
}));

app.use((_q, res) => fail(res, 404, 'Not found'));

if (require.main === module) {
  const port = Number(env('PORT', '8787'));
  app.listen(port, () => console.log(`settler on :${port} program ${PROGRAM || '(unset)'} configured=${!!secrets}`));
}
export default app;
