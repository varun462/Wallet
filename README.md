# Paise Wallet API

A small Node.js HTTP service for accounts and transfers. Balances are integer paise; transfers run in SQLite transactions and cannot overdraw an account. SQLite persists accounts and idempotency records across restarts.

## Run

Requires Node.js 22.5 or newer (uses the built-in `node:sqlite` module).

```sh
node server.js
```

The service listens on `http://localhost:3000`. Set `PORT` to change the port or `DB_PATH` to change the SQLite file (default: `./wallet.sqlite`). Run the tests with `node --test`.

## API

- `POST /accounts` → `201 { "id": 1, "balancePaise": 0 }`
- `POST /accounts/:id/deposits` with `{ "amountPaise": 500 }`
- `POST /transfers` with `{ "fromAccountId": 1, "toAccountId": 2, "amountPaise": 150 }`
- `GET /accounts/:id/balance`

Send an `Idempotency-Key` header with a deposit, transfer, or account creation to replay a completed request. Reusing a key with a different request returns `409`. As a small exercise implementation, the business update and idempotency record are separate SQLite writes; a process crash between them could allow a retry to repeat the operation. Amounts must be positive safe integers, and balances cannot exceed JavaScript's safe integer range. Errors use `{ "error": { "code": "...", "message": "..." } }`.

## Design note

SQLite's `BEGIN IMMEDIATE` serializes balance-changing transactions, so a transfer checks funds and updates both accounts as one operation. The idempotency record is stored alongside the durable account data. For a larger service, I would move idempotency checks and writes into the same database transaction as each operation, and add authentication and a ledger before exposing this beyond a small exercise.
