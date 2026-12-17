/**
 * RPC plumbing for the settler.
 *
 * 1. Backup RPC at the HTTP layer. When the main RPC answers 429 (rate limited, or "max usage reached" once a plan's
 *    credits are gone), the same request is sent to the backup straight away, and later requests go to the backup for a
 *    while (30 minutes for a used-up plan, 1 minute for a plain rate limit). Every RPC call goes through this, so no route
 *    can miss the switch. The backup must report the expected cluster's genesis hash before anything is sent to it.
 * 2. Confirmation over HTTP polling instead of a websocket. The websocket endpoint is derived from the main RPC URL, so it
 *    stops working when the main plan runs out; polling goes through (1) and keeps working on the backup.
 */
import type { Connection, Keypair, Transaction } from '@solana/web3.js';

type FetchFn = (input: any, init?: any) => Promise<Response>;

export interface FallbackOptions {
  primary: string;
  fallback: string;
  /** Genesis hash the backup must report before it is used. */
  expectedGenesis: string;
  fetchImpl?: FetchFn;
  now?: () => number;
  log?: (msg: string) => void;
  quotaHoldMs?: number;
  rateHoldMs?: number;
}

export const QUOTA_RE = /max usage|credits|quota|exceeded your/i;

export function createFallbackFetch(o: FallbackOptions) {
  const base: FetchFn = o.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string) => console.warn(m));
  const quotaHold = o.quotaHoldMs ?? 30 * 60_000;
  const rateHold = o.rateHoldMs ?? 60_000;
  const enabled = !!o.fallback && o.fallback !== o.primary;
  let backupUntil = 0;
  let checkedAt = 0;
  let checkOk = false;

  /** One genesis check per instance, retried at most once a minute if it failed. */
  async function backupIsSafe(): Promise<boolean> {
    if (checkOk) return true;
    if (checkedAt && now() - checkedAt < 60_000) return false;
    checkedAt = now();
    try {
      const r = await base(o.fallback, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }),
      });
      const j: any = await r.json();
      checkOk = j?.result === o.expectedGenesis;
      if (!checkOk) log('Backup RPC is not on the expected cluster; staying on the main RPC');
    } catch {
      checkOk = false;
    }
    return checkOk;
  }

  const fetchFn: FetchFn = async (input, init) => {
    if (!enabled) return base(input, init);
    if (now() < backupUntil) return base(o.fallback, init);
    const res = await base(input, init);
    if (res.status !== 429) return res;
    const text = await res.clone().text().catch(() => '');
    if (!(await backupIsSafe())) return res;
    const quota = QUOTA_RE.test(text);
    backupUntil = now() + (quota ? quotaHold : rateHold);
    log(quota
      ? 'Main RPC is out of credits (429); using the backup RPC for 30 minutes'
      : 'Main RPC is rate limiting (429); using the backup RPC for 1 minute');
    return base(o.fallback, init);
  };

  return {
    fetch: fetchFn,
    /** True while requests are being sent to the backup. */
    get onBackup() { return enabled && now() < backupUntil; },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sign, send and wait for "confirmed" by polling signature status over HTTP. Throws a message with "expired" if the
 * blockhash runs out first, so callers that retry on expiry keep working.
 */
export async function sendAndConfirm(
  conn: Connection, tx: Transaction, signers: Keypair[],
  opts: { pollMs?: number; timeoutMs?: number } = {},
): Promise<string> {
  const pollMs = opts.pollMs ?? 800;
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  if (!tx.feePayer) tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' });
  const started = Date.now();
  for (let i = 0; ; i++) {
    await sleep(pollMs);
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`Transaction ${sig} failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
    // Block height is checked every 4th poll only, to keep the call count low.
    if (i % 4 === 3 && (await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) {
      throw new Error(`Transaction ${sig} expired: block height exceeded`);
    }
    if (Date.now() - started > timeoutMs) throw new Error(`Transaction ${sig} timed out waiting for confirmation`);
  }
}

/** Small bounded cache. Settled transactions never change, so their logs can be kept for the life of an instance. */
export class Lru<V> {
  private m = new Map<string, V>();
  constructor(private max: number) {}
  get(k: string) {
    const v = this.m.get(k);
    if (v !== undefined) { this.m.delete(k); this.m.set(k, v); }
    return v;
  }
  set(k: string, v: V) {
    this.m.delete(k); this.m.set(k, v);
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string);
  }
}
