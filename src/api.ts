import type { CheckResponse, Receipt } from '../shared/types';

const KEY = 'f0ny-unlock';
export const getUnlock = () => sessionStorage.getItem(KEY) ?? '';
export const setUnlock = (v: string) => (v ? sessionStorage.setItem(KEY, v) : sessionStorage.removeItem(KEY));

export async function fetchCases(): Promise<Receipt[]> {
  const r = await fetch('/api/cases', { cache: 'no-store' });
  if (!r.ok) throw new Error('Saved cases are unavailable.');
  const j: any = await r.json();
  return Array.isArray(j) ? j : j.cases ?? [];
}

export async function fetchReceipt(id: string): Promise<Receipt | null> {
  const r = await fetch(`/api/receipt/${encodeURIComponent(id)}`, { cache: 'no-store' });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('Receipt unavailable.');
  const j: any = await r.json();
  const receipt = j.receipt ?? (j.id ? j : null);
  return receipt && j.updated ? { ...receipt, updated: j.updated } : receipt;
}

export async function postCheck(q: string): Promise<CheckResponse> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const k = getUnlock();
  if (k) headers['x-f0ny-unlock'] = k;
  try {
    const r = await fetch('/api/check', { method: 'POST', headers, body: JSON.stringify({ q }) });
    return (await r.json()) as CheckResponse;
  } catch {
    return { status: 'error', message: 'The check did not reach our server. Try again in a moment.' };
  }
}
