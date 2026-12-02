import { parentPort, workerData } from 'node:worker_threads';
import { Wallet } from '../server.js';

const wallet = new Wallet(workerData.dbPath);
try {
  wallet.transfer(workerData.fromId, workerData.toId, workerData.amount);
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, message: error.message });
} finally {
  wallet.close();
}
