import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export class Wallet {
  constructor(path = process.env.DB_PATH ?? './wallet.sqlite') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        balance_paise INTEGER NOT NULL DEFAULT 0 CHECK(balance_paise >= 0)
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        body TEXT NOT NULL,
        status INTEGER NOT NULL,
        response TEXT NOT NULL
      );
    `);
  }

  createAccount() {
    const result = this.db.prepare('INSERT INTO accounts DEFAULT VALUES').run();
    return { id: Number(result.lastInsertRowid), balancePaise: 0 };
  }

  balance(id) {
    const row = this.db.prepare('SELECT balance_paise FROM accounts WHERE id = ?').get(id);
    if (!row) throw new ApiError(404, 'account_not_found', 'Account not found');
    return { accountId: Number(id), balancePaise: row.balance_paise };
  }

  deposit(id, amount) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT balance_paise FROM accounts WHERE id = ?').get(id);
      if (!row) throw new ApiError(404, 'account_not_found', 'Account not found');
      if (row.balance_paise + amount > Number.MAX_SAFE_INTEGER) throw new ApiError(400, 'amount_too_large', 'Balance would exceed the supported range');
      this.db.prepare('UPDATE accounts SET balance_paise = balance_paise + ? WHERE id = ?').run(amount, id);
      this.db.exec('COMMIT');
      return this.balance(id);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  transfer(fromId, toId, amount) {
    if (fromId === toId) throw new ApiError(400, 'same_account', 'Source and destination must differ');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const get = this.db.prepare('SELECT balance_paise FROM accounts WHERE id = ?');
      const from = get.get(fromId), to = get.get(toId);
      if (!from || !to) throw new ApiError(404, 'account_not_found', 'Source or destination account not found');
      if (from.balance_paise < amount) throw new ApiError(409, 'insufficient_funds', 'Insufficient funds');
      if (to.balance_paise + amount > Number.MAX_SAFE_INTEGER) throw new ApiError(400, 'amount_too_large', 'Destination balance would exceed the supported range');
      const update = this.db.prepare('UPDATE accounts SET balance_paise = balance_paise + ? WHERE id = ?');
      update.run(-amount, fromId);
      update.run(amount, toId);
      this.db.exec('COMMIT');
      return { from: this.balance(fromId), to: this.balance(toId) };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  close() { this.db.close(); }
}

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const send = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
};

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16_384) throw new ApiError(413, 'body_too_large', 'Request body is too large');
  }
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw new ApiError(400, 'invalid_json', 'Request body must be valid JSON'); }
}

function validateAmount(body) {
  if (!Number.isSafeInteger(body.amountPaise) || body.amountPaise <= 0) {
    throw new ApiError(400, 'invalid_amount', 'amountPaise must be a positive safe integer');
  }
  return body.amountPaise;
}

export function createApp(wallet = new Wallet()) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {};
      const key = req.headers['idempotency-key'];
      const fingerprint = JSON.stringify({ method: req.method, path: url.pathname, body });

      if (key) {
        if (key.length > 200) throw new ApiError(400, 'invalid_idempotency_key', 'Idempotency-Key is too long');
        const saved = wallet.db.prepare('SELECT * FROM idempotency WHERE key = ?').get(key);
        if (saved) {
          if (saved.method !== req.method || saved.path !== url.pathname || saved.body !== fingerprint) {
            throw new ApiError(409, 'idempotency_conflict', 'This key was already used for a different request');
          }
          return send(res, saved.status, JSON.parse(saved.response));
        }
      }

      let status = 200, result;
      if (req.method === 'POST' && url.pathname === '/accounts') {
        status = 201; result = wallet.createAccount();
      } else if (req.method === 'POST' && /^\/accounts\/\d+\/deposits$/.test(url.pathname)) {
        const id = Number(url.pathname.split('/')[2]);
        result = wallet.deposit(id, validateAmount(body));
      } else if (req.method === 'POST' && url.pathname === '/transfers') {
        if (!Number.isSafeInteger(body.fromAccountId) || body.fromAccountId <= 0 || !Number.isSafeInteger(body.toAccountId) || body.toAccountId <= 0) {
          throw new ApiError(400, 'invalid_account_id', 'fromAccountId and toAccountId must be positive integers');
        }
        result = wallet.transfer(body.fromAccountId, body.toAccountId, validateAmount(body));
      } else {
        const match = url.pathname.match(/^\/accounts\/(\d+)\/balance$/);
        if (req.method === 'GET' && match) result = wallet.balance(Number(match[1]));
        else throw new ApiError(404, 'route_not_found', 'Route not found');
      }

      if (key) {
        wallet.db.prepare('INSERT INTO idempotency(key, method, path, body, status, response) VALUES (?, ?, ?, ?, ?, ?)')
          .run(key, req.method, url.pathname, fingerprint, status, JSON.stringify(result));
      }
      send(res, status, result);
    } catch (error) {
      const apiError = error instanceof ApiError ? error : new ApiError(500, 'internal_error', 'Internal server error');
      send(res, apiError.status, { error: { code: apiError.code, message: apiError.message } });
    }
  });
  return { server, wallet };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { server } = createApp();
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, () => console.log(`Wallet API listening on http://localhost:${port}`));
}
