import { DurableObject } from 'cloudflare:workers';

export type LedgerEnv = Record<string, never>;

export class Ledger extends DurableObject<LedgerEnv> {
  constructor(ctx: DurableObjectState, env: LedgerEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, receipt_id TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, json TEXT NOT NULL)');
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
}
