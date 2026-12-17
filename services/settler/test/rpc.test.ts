import test from 'node:test';
import assert from 'node:assert/strict';
import { createFallbackFetch, Lru } from '../src/rpc';

const GEN = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAIN = 'https://main.example/?api-key=x';
const BACKUP = 'https://backup.example';

function mock(mainStatus: () => number, backupGenesis = GEN) {
  const calls: string[] = [];
  const fetchImpl = async (url: any, init?: any) => {
    const body = JSON.parse(init?.body ?? '{}');
    calls.push(`${url === MAIN ? 'main' : 'backup'}:${body.method}`);
    if (url === MAIN) {
      const st = mainStatus();
      if (st === 429) return new Response('max usage reached', { status: 429 });
      return Response.json({ jsonrpc: '2.0', id: body.id, result: 'from-main' });
    }
    if (body.method === 'getGenesisHash') return Response.json({ jsonrpc: '2.0', id: body.id, result: backupGenesis });
    return Response.json({ jsonrpc: '2.0', id: body.id, result: 'from-backup' });
  };
  return { calls, fetchImpl };
}
const call = (f: any, method: string) =>
  f(MAIN, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }) }).then((r: Response) => r.json());

test('main healthy: backup never touched', async () => {
  const m = mock(() => 200);
  const r = createFallbackFetch({ primary: MAIN, fallback: BACKUP, expectedGenesis: GEN, fetchImpl: m.fetchImpl, log: () => {} });
  assert.equal((await call(r.fetch, 'getBalance')).result, 'from-main');
  assert.deepEqual(m.calls, ['main:getBalance']);
  assert.equal(r.onBackup, false);
});

test('main out of credits: same request answered by backup, later ones skip main for 30 min', async () => {
  let t = 1_000_000;
  const m = mock(() => 429);
  const r = createFallbackFetch({ primary: MAIN, fallback: BACKUP, expectedGenesis: GEN, fetchImpl: m.fetchImpl, now: () => t, log: () => {} });
  assert.equal((await call(r.fetch, 'getProgramAccounts')).result, 'from-backup');
  assert.equal(r.onBackup, true);
  assert.equal((await call(r.fetch, 'getAccountInfo')).result, 'from-backup');
  assert.deepEqual(m.calls, ['main:getProgramAccounts', 'backup:getGenesisHash', 'backup:getProgramAccounts', 'backup:getAccountInfo']);
  t += 31 * 60_000;
  assert.equal(r.onBackup, false);
});

test('main recovers after the hold: goes back to main', async () => {
  let t = 0, st = 429;
  const m = mock(() => st);
  const r = createFallbackFetch({ primary: MAIN, fallback: BACKUP, expectedGenesis: GEN, fetchImpl: m.fetchImpl, now: () => t, log: () => {} });
  await call(r.fetch, 'a');
  st = 200; t += 31 * 60_000;
  assert.equal((await call(r.fetch, 'b')).result, 'from-main');
});

test('backup on the wrong cluster: never used, main error is returned', async () => {
  const m = mock(() => 429, 'wrong-genesis');
  const r = createFallbackFetch({ primary: MAIN, fallback: BACKUP, expectedGenesis: GEN, fetchImpl: m.fetchImpl, log: () => {} });
  const res = await r.fetch(MAIN, { method: 'POST', body: JSON.stringify({ id: 1, method: 'x' }) });
  assert.equal(res.status, 429);
  assert.equal(r.onBackup, false);
  assert.ok(!m.calls.includes('backup:x'));
});

test('no backup configured: plain pass-through', async () => {
  const m = mock(() => 429);
  const r = createFallbackFetch({ primary: MAIN, fallback: '', expectedGenesis: GEN, fetchImpl: m.fetchImpl, log: () => {} });
  const res = await r.fetch(MAIN, { method: 'POST', body: JSON.stringify({ id: 1, method: 'x' }) });
  assert.equal(res.status, 429);
});

test('lru keeps the newest entries', () => {
  const c = new Lru<number>(2);
  c.set('a', 1); c.set('b', 2); c.get('a'); c.set('c', 3);
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('a'), 1);
  assert.equal(c.get('c'), 3);
});

test('sendAndConfirm polls status over HTTP until confirmed', async () => {
  const { Keypair, Transaction, SystemProgram } = await import('@solana/web3.js');
  const { sendAndConfirm } = await import('../src/rpc');
  const kp = Keypair.generate();
  let polls = 0;
  const conn: any = {
    getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => 'sig1',
    getSignatureStatuses: async () => ({ value: [++polls < 2 ? null : { err: null, confirmationStatus: 'confirmed' }] }),
    getBlockHeight: async () => 50,
  };
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: kp.publicKey, lamports: 1 }));
  assert.equal(await sendAndConfirm(conn, tx, [kp], { pollMs: 1 }), 'sig1');
  assert.equal(polls, 2);
});

test('sendAndConfirm reports expiry so callers can retry', async () => {
  const { Keypair, Transaction, SystemProgram } = await import('@solana/web3.js');
  const { sendAndConfirm } = await import('../src/rpc');
  const kp = Keypair.generate();
  const conn: any = {
    getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => 'sig2',
    getSignatureStatuses: async () => ({ value: [null] }),
    getBlockHeight: async () => 101,
  };
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: kp.publicKey, lamports: 1 }));
  await assert.rejects(sendAndConfirm(conn, tx, [kp], { pollMs: 1 }), /expired/);
});
