import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ApiError, Wallet } from '../server.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-'));
  const dbPath = join(dir, 'test.sqlite');
  let wallet = new Wallet(dbPath);
  let opened = true;
  t.after(() => {
    if (opened) wallet.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get wallet() { return wallet; }, dbPath,
    close() { if (opened) { wallet.close(); opened = false; } },
    reopen() { if (opened) wallet.close(); wallet = new Wallet(dbPath); opened = true; return wallet; },
  };
}

test('transfers funds atomically between accounts', t => {
  const { wallet } = fixture(t);
  const a = wallet.createAccount(), b = wallet.createAccount();
  wallet.deposit(a.id, 500);
  const result = wallet.transfer(a.id, b.id, 200);
  assert.deepEqual(result, {
    from: { accountId: a.id, balancePaise: 300 },
    to: { accountId: b.id, balancePaise: 200 },
  });
});

test('refuses overdraft and leaves both balances unchanged', t => {
  const { wallet } = fixture(t);
  const a = wallet.createAccount(), b = wallet.createAccount();
  wallet.deposit(a.id, 100);
  assert.throws(() => wallet.transfer(a.id, b.id, 101), error => error instanceof ApiError && error.code === 'insufficient_funds');
  assert.equal(wallet.balance(a.id).balancePaise, 100);
  assert.equal(wallet.balance(b.id).balancePaise, 0);
});

test('concurrent transfers on separate connections preserve the total balance', async t => {
  const state = fixture(t);
  const wallet = state.wallet;
  const accounts = Array.from({ length: 12 }, () => wallet.createAccount());
  wallet.deposit(accounts[0].id, 1000);
  state.close();
  const results = await Promise.all(accounts.slice(1).map(account => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../worker/transfer-worker.js', import.meta.url), {
      workerData: { dbPath: state.dbPath, fromId: accounts[0].id, toId: account.id, amount: 30 },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(new Error(`Worker exited with code ${code}`)); });
  })));
  assert.ok(results.every(result => result.ok));
  const reopened = state.reopen();
  assert.equal(accounts.reduce((sum, account) => sum + reopened.balance(account.id).balancePaise, 0), 1000);
});

test('account balances persist after closing and reopening SQLite', t => {
  const state = fixture(t);
  const account = state.wallet.createAccount();
  state.wallet.deposit(account.id, 875);
  assert.equal(state.reopen().balance(account.id).balancePaise, 875);
});

