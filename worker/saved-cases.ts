import type { Receipt } from '../shared/types';
import { queryVariants } from './engine';

export type SavedCaseMatch = Pick<Receipt, 'id' | 'query' | 'subject' | 'aliases'>;

export function findSavedCase(query: string, savedCases: readonly SavedCaseMatch[]): SavedCaseMatch | undefined {
  const key = queryVariants(query).key;
  if (!key) return undefined;
  return savedCases.find((item) =>
    [item.subject, ...(item.aliases ?? [])].some((alias) => queryVariants(alias).key === key),
  );
}

export function findUpdatedSavedCase(
  receipt: Pick<Receipt, 'mode' | 'query' | 'subject'>,
  savedCases: readonly SavedCaseMatch[],
): { id: string; subject: string; question: string } | undefined {
  if (receipt.mode !== 'live') return undefined;
  const saved = findSavedCase(receipt.query || receipt.subject, savedCases);
  return saved ? { id: saved.id, subject: saved.subject, question: saved.query } : undefined;
}
