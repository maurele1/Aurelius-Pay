import { describe, expect, it } from 'vitest';
import { generateAccountNumber } from '../accounts/account-number.js';
import { csvCell, csvRow, parsePayrollCsv, PAYROLL_TEMPLATE } from './payroll-csv.js';

const A = generateAccountNumber('CM');
const B = generateAccountNumber('CM');
const HEADER = 'reference_ligne,numero_aurelius,montant,devise';

describe('payroll file', () => {
  it('reads the documented columns, with spaces in numbers and CRLF line ends', () => {
    const spaced = A.replace(/(.{4})(?=.)/g, '$1 ');
    const res = parsePayrollCsv(
      `\uFEFF${HEADER}\r\nNOV-001,${spaced},150000,XAF\r\nNOV-002,${B.toLowerCase()},98000,xaf\r\n`,
      'XAF',
    );
    expect(res).toEqual({
      ok: true,
      lines: [
        {
          lineNo: 1,
          reference: 'NOV-001',
          accountNumber: A,
          amountMinor: 150000n,
          currency: 'XAF',
          reason: null,
        },
        {
          lineNo: 2,
          reference: 'NOV-002',
          accountNumber: B,
          amountMinor: 98000n,
          currency: 'XAF',
          reason: null,
        },
      ],
    });
  });

  it('accepts semicolons and an optional regularization reason, quoted', () => {
    const res = parsePayrollCsv(
      `reference_ligne;numero_aurelius;montant;devise;motif\nREG-001;${A};5000;XAF;"Prime oubliée; novembre"\n`,
      'XAF',
    );
    expect(res.ok && res.lines[0]).toMatchObject({ reason: 'Prime oubliée; novembre' });
  });

  it('lists every format error per line instead of guessing', () => {
    const bad = `${A.slice(0, -1)}${(Number(A.slice(-1)) + 1) % 10}`;
    const res = parsePayrollCsv(
      [
        HEADER,
        `OK-1,${A},1000,XAF`,
        `bad ref!,${bad},12.50,EUR`,
        `OK-2,${B},-5,XAF`,
        `OK-3,${B},0100,XAF`,
        'too,few',
      ].join('\n'),
      'XAF',
    );
    expect(res).toEqual({
      ok: false,
      lineErrors: [
        {
          line: 2,
          errors: [
            'REFERENCE_INVALID',
            'ACCOUNT_NUMBER_INVALID',
            'AMOUNT_INVALID',
            'CURRENCY_MISMATCH',
          ],
        },
        { line: 3, errors: ['AMOUNT_INVALID'] },
        { line: 4, errors: ['AMOUNT_INVALID'] },
        { line: 5, errors: ['COLUMN_COUNT'] },
      ],
    });
  });

  it('refuses a wrong header, an empty file, too many lines and a file over 1 MB', () => {
    expect(parsePayrollCsv('ref,compte,montant,devise\n', 'XAF')).toMatchObject({
      fileError: 'HEADER_INVALID',
    });
    expect(parsePayrollCsv(`${HEADER}\n`, 'XAF')).toMatchObject({ fileError: 'EMPTY_FILE' });
    expect(parsePayrollCsv('', 'XAF')).toMatchObject({ fileError: 'EMPTY_FILE' });
    const many = Array.from({ length: 501 }, (_, i) => `L${i},${A},1000,XAF`).join('\n');
    expect(parsePayrollCsv(`${HEADER}\n${many}`, 'XAF')).toMatchObject({
      fileError: 'TOO_MANY_LINES',
    });
    expect(parsePayrollCsv(`${HEADER}\n${'x'.repeat(1024 * 1024)}`, 'XAF')).toMatchObject({
      fileError: 'FILE_TOO_LARGE',
    });
  });

  it('neutralizes formulas in exported cells (spec ch. 8)', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    for (const v of ['+1', '-1', '@SUM(A1)', '\tx', '\rx'])
      expect(csvCell(v).startsWith(`"'`)).toBe(true);
    expect(csvCell('NOV-001')).toBe('"NOV-001"');
    expect(csvCell(null)).toBe('""');
    expect(csvRow(['a', 'b"c'])).toBe('"a","b""c"');
  });

  it('offers a template with the documented header', () => {
    expect(PAYROLL_TEMPLATE).toBe(`${HEADER},motif\r\n`);
  });
});
