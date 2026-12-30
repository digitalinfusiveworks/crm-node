import { createHash } from 'node:crypto';
import { TAX_ENGINE_VERSION, type TaxEvaluation, type TaxFacts, type TaxRule } from './types';

/** JSON with sorted keys, so equal data always hashes equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const sha = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

export const hashRules = (rules: readonly TaxRule[]) => sha([...rules].sort((a, b) => a.id.localeCompare(b.id)));
export const hashFacts = (facts: TaxFacts) => sha(facts);

export interface SnapshotV2 {
  schema: 2; engineVersion: string; configRevision: number; rulesHash: string; factsHash: string;
  facts: TaxFacts; evaluation: Omit<TaxEvaluation, 'engineVersion'>; digest: string;
}

/**
 * The frozen record stored on an issued invoice. `ref` ties the digest to the exact
 * invoice version the user previewed, so an edit after preview invalidates it.
 */
export function buildSnapshot(
  rules: readonly TaxRule[], facts: TaxFacts, evaluation: TaxEvaluation, configRevision: number,
  ref: { invoiceId: string; version: number },
): SnapshotV2 {
  const { engineVersion: _engine, ...rest } = evaluation;
  const rulesHash = hashRules(rules);
  const factsHash = hashFacts(facts);
  const digest = sha([ref, TAX_ENGINE_VERSION, configRevision, rulesHash, factsHash, rest]);
  return { schema: 2, engineVersion: TAX_ENGINE_VERSION, configRevision, rulesHash, factsHash, facts, evaluation: rest, digest };
}
