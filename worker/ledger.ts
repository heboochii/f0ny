import { DurableObject } from 'cloudflare:workers';

export interface LedgerEnv {
  APP_CREDIT_CAP: string;
}

export class Ledger extends DurableObject<LedgerEnv> {
  constructor(ctx: DurableObjectState, env: LedgerEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, worst INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, receipt_id TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, json TEXT NOT NULL)');
  }

  async reserve(
    worst: number,
    owner: boolean,
    now = Date.now(),
    fallbackWorst?: number,
  ): Promise<{ id: string | null; reason: 'budget' | 'minute' | 'day' | null; worst: number }> {
    try {
      return this.ctx.storage.transactionSync(() => {
        if (!Number.isSafeInteger(worst) || worst < 0) return { id: null, reason: 'budget' as const, worst: 0 };
        const sql = this.ctx.storage.sql;
        const cap = Number(this.env.APP_CREDIT_CAP);
        if (!Number.isFinite(cap) || cap < 0) return { id: null, reason: 'budget' as const, worst: 0 };
        const reservedRow = sql.exec<{ total: number }>('SELECT COALESCE(SUM(worst), 0) AS total FROM reservations').toArray()[0];
        const spent = this.counter('spent');
        const reserved = Number(reservedRow?.total ?? 0);
        let reservedWorst = worst;
        if (spent + reserved + worst > cap) {
          if (
            typeof fallbackWorst !== 'number' ||
            !Number.isSafeInteger(fallbackWorst) ||
            fallbackWorst <= 0 ||
            fallbackWorst >= worst ||
            spent + reserved + fallbackWorst > cap
          ) {
            return { id: null, reason: 'budget' as const, worst: 0 };
          }
          reservedWorst = fallbackWorst;
        }

        const minute = Math.floor(now / 60_000);
        const day = Math.floor(now / 86_400_000);
        sql.exec("DELETE FROM counters WHERE key LIKE 'minute:%' AND CAST(substr(key, 8) AS INTEGER) < ?", minute - 1);
        sql.exec("DELETE FROM counters WHERE key LIKE 'day:%' AND CAST(substr(key, 5) AS INTEGER) < ?", day - 1);
        const minuteKey = `minute:${minute}`;
        const dayKey = `day:${day}`;
        const publicMinuteCount = this.counter(minuteKey);
        const checksToday = this.counter(dayKey);
        if (!owner && publicMinuteCount >= 4) return { id: null, reason: 'minute' as const, worst: 0 };
        if (checksToday >= 30) return { id: null, reason: 'day' as const, worst: 0 };

        const id = this.randomId();
        sql.exec('INSERT INTO reservations (id, worst) VALUES (?, ?)', id, reservedWorst);
        if (!owner) this.setCounter(minuteKey, publicMinuteCount + 1);
        this.setCounter(dayKey, checksToday + 1);
        return { id, reason: null, worst: reservedWorst };
      });
    } catch {
      return { id: null, reason: 'budget', worst: 0 };
    }
  }

  async settle(id: string, actual: number): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec<{ worst: number }>('SELECT worst FROM reservations WHERE id = ?', id).toArray()[0];
      if (!row) return;
      const safeActual = Number.isFinite(actual) && actual >= 0 ? Math.min(actual, row.worst) : row.worst;
      this.setCounter('spent', this.counter('spent') + safeActual);
      sql.exec('DELETE FROM reservations WHERE id = ?', id);
    });
  }

  async cacheGet(key: string): Promise<string | null> {
    const row = this.ctx.storage.sql.exec<{ receipt_id: string }>('SELECT receipt_id FROM cache WHERE key = ?', key).toArray()[0];
    return row?.receipt_id ?? null;
  }

  async cachePut(key: string, receiptId: string): Promise<void> {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO cache (key, receipt_id) VALUES (?, ?)', key, receiptId);
  }

  async putReceipt(id: string, receiptJson: string): Promise<void> {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO receipts (id, json) VALUES (?, ?)', id, receiptJson);
  }

  async getReceipt(id: string): Promise<string | null> {
    const row = this.ctx.storage.sql.exec<{ json: string }>('SELECT json FROM receipts WHERE id = ?', id).toArray()[0];
    return row?.json ?? null;
  }

  async state(now = Date.now()): Promise<{ cap: number; spent: number; reserved: number; checksToday: number }> {
    const reservedRow = this.ctx.storage.sql.exec<{ total: number }>('SELECT COALESCE(SUM(worst), 0) AS total FROM reservations').toArray()[0];
    const cap = Number(this.env.APP_CREDIT_CAP);
    if (!Number.isFinite(cap) || cap < 0) throw new Error('Invalid credit cap');
    return {
      cap,
      spent: this.counter('spent'),
      reserved: Number(reservedRow?.total ?? 0),
      checksToday: this.counter(`day:${Math.floor(now / 86_400_000)}`),
    };
  }

  private counter(key: string): number {
    return Number(this.ctx.storage.sql.exec<{ value: number }>('SELECT value FROM counters WHERE key = ?', key).toArray()[0]?.value ?? 0);
  }

  private setCounter(key: string, value: number): void {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO counters (key, value) VALUES (?, ?)', key, value);
  }

  private randomId(): string {
    const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    const bytes = new Uint8Array(10);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
  }
}
