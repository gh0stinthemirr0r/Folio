// The coverage report only means something if it tracks what exists.
import { describe, expect, it } from 'vitest';
import { allCommands } from '../src/index';
// @ts-expect-error the feature list has no type declarations
import { BEYOND, FEATURES } from '../../../scripts/features.mjs';

interface Feature {
  name: string;
  status: string;
  commands: string[];
  checked: string;
  gap: string;
}

const rows = Object.values(FEATURES as Record<string, Feature[]>).flat();

describe('the coverage report', () => {
  it('names only commands that exist', () => {
    const known = new Set(allCommands().map((c) => c.id));
    const missing = rows.flatMap((r) => r.commands.filter((c) => !known.has(c)).map((c) => `${r.name}: ${c}`));
    expect(missing).toEqual([]);
  });

  it('accounts for every command', () => {
    const named = new Set(rows.flatMap((r) => r.commands));
    expect(allCommands().map((c) => c.id).filter((id) => !named.has(id))).toEqual([]);
  });

  it('gives a reason for everything short of full', () => {
    expect(rows.filter((r) => r.status !== 'full' && !r.gap).map((r) => r.name)).toEqual([]);
  });

  it('says how every working feature was checked', () => {
    expect(rows.filter((r) => r.status !== 'none' && !r.checked).map((r) => r.name)).toEqual([]);
  });

  it('claims nothing it has no code for', () => {
    expect(rows.filter((r) => r.status === 'none' && r.commands.length).map((r) => r.name)).toEqual([]);
  });

  it('uses only the agreed words', () => {
    expect(rows.filter((r) => !['full', 'partial', 'external', 'none'].includes(r.status)).map((r) => r.name)).toEqual([]);
    expect((BEYOND as unknown[]).length).toBeGreaterThan(0);
  });
});
