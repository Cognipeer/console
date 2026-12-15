/**
 * Bulk user import parsing.
 *
 * Every case here is a real export shape an admin will paste in — Active
 * Directory, Excel, a wiki table — and the failure mode when it is mishandled
 * is silent: a person imported under a mangled name, or a row that vanishes
 * without being reported.
 */
import { describe, expect, it, vi } from 'vitest';
import type { IUser } from '@/lib/database';
import { CsvImportError, MAX_BULK_IMPORT_ROWS, parseUserCsv, updateExistingAttributes } from '@/lib/services/users/csvImport';

describe('parseUserCsv', () => {
  it('reads a header, commas and a quoted name containing a comma', () => {
    const { rows, invalid } = parseUserCsv(
      'email,name\nayse@firma.com,"Yılmaz, Ayşe"\nmehmet@firma.com,Mehmet Demir\n',
    );
    expect(invalid).toEqual([]);
    expect(rows).toEqual([
      { name: 'Yılmaz, Ayşe', email: 'ayse@firma.com' },
      { name: 'Mehmet Demir', email: 'mehmet@firma.com' },
    ]);
  });

  it('accepts either column order', () => {
    expect(parseUserCsv('Ada Lovelace,ada@x.com').rows)
      .toEqual([{ name: 'Ada Lovelace', email: 'ada@x.com' }]);
    expect(parseUserCsv('ada@x.com,Ada Lovelace').rows)
      .toEqual([{ name: 'Ada Lovelace', email: 'ada@x.com' }]);
  });

  it('handles semicolon and tab exports', () => {
    expect(parseUserCsv('Grace Hopper;grace@x.com').rows)
      .toEqual([{ name: 'Grace Hopper', email: 'grace@x.com' }]);
    expect(parseUserCsv('alan@x.com\tAlan Turing').rows)
      .toEqual([{ name: 'Alan Turing', email: 'alan@x.com' }]);
  });

  it('names someone from a bare email list', () => {
    const { rows } = parseUserCsv('a@x.com\nb@x.com\n');
    expect(rows).toEqual([
      { name: 'a', email: 'a@x.com' },
      { name: 'b', email: 'b@x.com' },
    ]);
  });

  it('de-duplicates on email, case-insensitively', () => {
    expect(parseUserCsv('a@x.com,Ada\nA@X.COM,Ada again\n').rows).toHaveLength(1);
  });

  /**
   * A row that cannot be imported must come BACK. An admin who uploads 500
   * rows and reads "480 created" needs the other twenty, by name.
   */
  it('reports unusable rows instead of dropping them', () => {
    const { rows, invalid } = parseUserCsv('email,name\nok@x.com,Fine\n@@@\n');
    expect(rows).toHaveLength(1);
    expect(invalid).toEqual(['@@@']);
  });

  it('skips a header row without reporting it as broken', () => {
    const { rows, invalid } = parseUserCsv('name,email\nok@x.com,Fine\n');
    expect(rows).toHaveLength(1);
    expect(invalid).toEqual([]);
  });

  it('keeps a name-only row rather than refusing the file', () => {
    const { rows } = parseUserCsv('Ada Lovelace\n');
    expect(rows).toEqual([{ name: 'Ada Lovelace', email: undefined }]);
  });

  /**
   * The delimiter is a property of the FILE. Sniffing it per line by mere
   * presence split `"Smith; John",john@x.com` on the `;` inside the quotes and
   * imported a person called `Smith; John,john@x.com` with no email.
   */
  it('sniffs the delimiter once, ignoring separators inside quotes', () => {
    const { rows, invalid } = parseUserCsv(
      '"Smith; John",john@x.com\n"Doe, Jane",jane@x.com\n',
    );
    expect(invalid).toEqual([]);
    expect(rows).toEqual([
      { name: 'Smith; John', email: 'john@x.com' },
      { name: 'Doe, Jane', email: 'jane@x.com' },
    ]);
  });

  it('treats a header-like first line as a header even when the words are not exact', () => {
    const { rows } = parseUserCsv('Email Address,Display Name\nada@x.com,Ada Lovelace\n');
    expect(rows).toEqual([{ name: 'Ada Lovelace', email: 'ada@x.com' }]);
  });

  it('does not mistake a first-line person for a header', () => {
    // "İsmail" contains "mail"; "Ada" starts with "ad". Both are people.
    const { rows } = parseUserCsv('İsmail Kaya\nAda Lovelace\n');
    expect(rows.map((r) => r.name)).toEqual(['İsmail Kaya', 'Ada Lovelace']);
  });

  it('refuses a file past the row cap with the cap in the error', () => {
    const csv = ['a@x.com', 'b@x.com', 'c@x.com'].join('\n');
    expect(() => parseUserCsv(csv, { maxRows: 2 })).toThrow(CsvImportError);
    try {
      parseUserCsv(csv, { maxRows: 2 });
    } catch (error) {
      expect((error as CsvImportError).status).toBe(400);
      expect((error as CsvImportError).details).toEqual({ maxRows: 2 });
    }
    expect(MAX_BULK_IMPORT_ROWS).toBe(2000);
    // Rows the parser skips (duplicates, headers) do not count toward the cap.
    expect(parseUserCsv('email\na@x.com\nA@X.COM\nb@x.com', { maxRows: 2 }).rows).toHaveLength(2);
  });
});

describe('parseUserCsv with department and cost centre columns', () => {
  it('reads the columns by their header, in any order', () => {
    const { rows, invalid } = parseUserCsv('Cost Centre,Email,Department,Name\nCC-1,ada@x.com,Sales,Ada Lovelace\n');
    expect(invalid).toEqual([]);
    expect(rows).toEqual([{ name: 'Ada Lovelace', email: 'ada@x.com', department: 'Sales', costCenter: 'CC-1' }]);
  });

  it('accepts the common spellings of the cost centre header', () => {
    for (const header of ['cost_center', 'cost center', 'costCenter', 'COST CENTRE']) {
      const { rows } = parseUserCsv(`email,${header}\nada@x.com,CC-7\n`);
      expect(rows[0]?.costCenter, header).toBe('CC-7');
    }
  });

  it('leaves an empty cell unset and trims and cuts a long one', () => {
    const { rows } = parseUserCsv(`email,department,cost_center\nada@x.com,,  ${'z'.repeat(130)} \n`);
    expect(rows[0].department).toBeUndefined();
    expect(rows[0].costCenter).toBe('z'.repeat(120));
  });

  it('keeps a row with an email and no name usable (named from the email, as before)', () => {
    const { rows } = parseUserCsv('email,department\nada@x.com,Sales\n');
    expect(rows).toEqual([{ name: 'ada', email: 'ada@x.com', department: 'Sales' }]);
  });

  it('keeps reading a file without such a header the old way, whatever its header says', () => {
    // swapped data under a name,email header: only the attribute headers switch the header-aware reader on
    expect(parseUserCsv('name,email\nada@x.com,Ada Lovelace\n').rows).toEqual([{ name: 'Ada Lovelace', email: 'ada@x.com' }]);
    expect(parseUserCsv('Ada Lovelace,ada@x.com,Sales').rows[0]).not.toHaveProperty('department');
  });
});

describe('updateExistingAttributes', () => {
  const actor = { id: 'admin-1', role: 'admin' };
  const people = [
    { _id: 'u1', role: 'user', email: 'ada@x.com', name: 'Ada', department: 'Old' },
    { _id: 'u2', role: 'user', email: 'bob@x.com', name: 'Bob', authProvider: 'ldap' },
    { _id: 'o1', role: 'owner', email: 'owner@x.com', name: 'Olga' },
  ] as unknown as IUser[];

  it('matches by email (case-insensitively) and writes only non-empty, changed cells', async () => {
    const apply = vi.fn().mockResolvedValue(true);
    const outcome = await updateExistingAttributes({
      rows: [
        { name: 'x', email: 'ADA@x.com', department: 'Sales', costCenter: 'CC-1' },
        { name: 'x', email: 'nobody@x.com', department: 'Sales' },
        { name: 'x', department: 'Sales' },
      ],
      existing: people,
      actor,
      lockedFor: () => [],
      apply,
    });
    expect(outcome).toEqual({ updated: 1, lockedSkipped: 0, refusedSkipped: 0 });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(people[0], { department: 'Sales', costCenter: 'CC-1' });
  });

  it('never clears: an empty cell or a value the person already has changes nothing', async () => {
    const apply = vi.fn().mockResolvedValue(true);
    const outcome = await updateExistingAttributes({
      rows: [{ name: 'x', email: 'ada@x.com', department: 'Old' }, { name: 'x', email: 'ada@x.com' }],
      existing: people,
      actor,
      lockedFor: () => [],
      apply,
    });
    expect(outcome.updated).toBe(0);
    expect(apply).not.toHaveBeenCalled();
  });

  it('skips and counts a field the directory fills, but still writes the other one', async () => {
    const apply = vi.fn().mockResolvedValue(true);
    const outcome = await updateExistingAttributes({
      rows: [{ name: 'x', email: 'bob@x.com', department: 'Sales', costCenter: 'CC-2' }],
      existing: people,
      actor,
      lockedFor: (user) => (String(user._id) === 'u2' ? ['costCenter'] : []),
      apply,
    });
    expect(outcome).toEqual({ updated: 1, lockedSkipped: 1, refusedSkipped: 0 });
    expect(apply).toHaveBeenCalledWith(people[1], { department: 'Sales' });
  });

  it('counts a person the actor may not edit as refused', async () => {
    const apply = vi.fn().mockResolvedValue(true);
    const outcome = await updateExistingAttributes({
      rows: [{ name: 'x', email: 'owner@x.com', department: 'Sales' }],
      existing: people,
      actor,
      lockedFor: () => [],
      apply,
    });
    expect(outcome).toEqual({ updated: 0, lockedSkipped: 0, refusedSkipped: 1 });
    expect(apply).not.toHaveBeenCalled();
  });

  it('carries on after a write that fails', async () => {
    const apply = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(true);
    const outcome = await updateExistingAttributes({
      rows: [
        { name: 'x', email: 'ada@x.com', department: 'Sales' },
        { name: 'x', email: 'bob@x.com', department: 'Ops' },
      ],
      existing: people,
      actor,
      lockedFor: () => [],
      apply,
    });
    expect(outcome.updated).toBe(1);
  });
});
