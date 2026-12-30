import { describe, it, expect } from 'vitest';
import { matchesRecordSearch } from './recordSearch';

describe('matchesRecordSearch', () => {
  const fields = ['DILSHAD CHAPAL', '100-12', null, 'Online transfer', undefined, 'Advance for  Eid stock'];

  it('matches everything on an empty or blank search', () => {
    expect(matchesRecordSearch('', fields)).toBe(true);
    expect(matchesRecordSearch('   ', [])).toBe(true);
  });
  it('matches account name, code and narration, ignoring case', () => {
    expect(matchesRecordSearch('dilshad', fields)).toBe(true);
    expect(matchesRecordSearch('100-12', fields)).toBe(true);
    expect(matchesRecordSearch('ADVANCE', fields)).toBe(true);
  });
  it('matches words in any order, across fields and uneven spacing', () => {
    expect(matchesRecordSearch(' eid  dilshad ', fields)).toBe(true);
    expect(matchesRecordSearch('for eid', fields)).toBe(true);
  });
  it('rejects when any word is missing, and never matches on null fields', () => {
    expect(matchesRecordSearch('dilshad salary', fields)).toBe(false);
    expect(matchesRecordSearch('null', fields)).toBe(false);
  });
});

import { byDateThenNo } from './recordSearch';

describe('byDateThenNo', () => {
  it('orders oldest date first, then by number, undated last', () => {
    const rows = [
      { date: '2026-12-11', no: 154 }, { date: '2026-09-24', no: 80 }, { date: null, no: 1 },
      { date: '2026-09-24T00:00:00.000Z', no: 77 }, { date: '2026-10-02', no: 87 },
    ];
    expect(rows.sort(byDateThenNo).map(r => r.no)).toEqual([77, 80, 87, 154, 1]);
  });
});
