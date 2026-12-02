import type { BrowserRecord } from './browser-vault.ts';
export class UnsupportedCryptoError extends Error {}
export class WalletWorker {
  locked = true;
  private worker = new Worker('/wallet-worker.js', { type: 'module' });
  private next = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  constructor() {
    this.worker.onmessage = ({ data }) => {
      this.locked = data.locked;
      const call = this.pending.get(data.id);
      if (!call) return;
      this.pending.delete(data.id);
      if (data.error === 'unsupported-crypto') call.reject(new UnsupportedCryptoError());
      else if (data.error) call.reject(new Error('Operation failed. Check the passphrase, file, credential validity and service availability. Incomplete registrations retain their keys.'));
      else call.resolve(data.result);
    };
    this.worker.onerror = () => {
      this.locked = true;
      for (const call of this.pending.values()) call.reject(new Error('Wallet crypto unavailable. Reload in a supported browser.'));
      this.pending.clear();
    };
  }
  call<T = void>(method: string, ...args: unknown[]): Promise<T> {
    const id = ++this.next;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.worker.postMessage({ id, method, args }); });
  }
  lock() { this.locked = true; void this.call('lock'); }
  initialize(password: string) { return this.call('initialize', password); }
  unlock(password: string) { return this.call('unlock', password); }
  records() { return this.call<BrowserRecord[]>('records'); }
  importFile(text: string, password: string) { return this.call('importFile', text, password); }
}
