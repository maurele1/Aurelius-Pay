import { isValidAccountNumber } from '../accounts/account-number.js';
import { PAYROLL_COLUMNS, PAYROLL_POLICY, PAYROLL_REASON_COLUMN } from './payroll.policy.js';

/**
 * The payroll file (spec ch. 8, ADR-0011): UTF-8 CSV, comma or semicolon separated, one header
 * line `reference_ligne,numero_aurelius,montant,devise` with an optional fifth column `motif`.
 * `montant` is the net to pay in minor units of the currency, digits only (XAF has no decimals:
 * 150000 = 150 000 FCFA). Nothing in the file is ever executed or evaluated.
 */
export interface PayrollLine {
  lineNo: number;
  reference: string;
  accountNumber: string;
  amountMinor: bigint;
  currency: string;
  reason: string | null;
}

export type LineError =
  | 'COLUMN_COUNT'
  | 'REFERENCE_INVALID'
  | 'ACCOUNT_NUMBER_INVALID'
  | 'AMOUNT_INVALID'
  | 'CURRENCY_INVALID'
  | 'CURRENCY_MISMATCH'
  | 'REASON_INVALID';

export type FileError = 'EMPTY_FILE' | 'HEADER_INVALID' | 'TOO_MANY_LINES' | 'FILE_TOO_LARGE';

export type ParseResult =
  | { ok: true; lines: PayrollLine[] }
  | { ok: false; fileError?: FileError; lineErrors: { line: number; errors: LineError[] }[] };

const MAX_MINOR = 9_223_372_036_854_775_807n;
const REFERENCE = /^[A-Za-z0-9_./-]{1,40}$/;

export function parsePayrollCsv(text: string, batchCurrency: string): ParseResult {
  if (Buffer.byteLength(text, 'utf8') > PAYROLL_POLICY.maxFileBytes) {
    return { ok: false, fileError: 'FILE_TOO_LARGE', lineErrors: [] };
  }
  const records = splitRecords(text.replace(/^\uFEFF/, ''));
  if (records.length === 0) return { ok: false, fileError: 'EMPTY_FILE', lineErrors: [] };
  const header = records[0]!;
  const delimiter = header.raw.includes(';') && !header.raw.includes(',') ? ';' : ',';
  const names = splitFields(header.raw, delimiter).map((f) => f.trim().toLowerCase());
  const withReason = names.length === PAYROLL_COLUMNS.length + 1;
  const expected = withReason ? [...PAYROLL_COLUMNS, PAYROLL_REASON_COLUMN] : [...PAYROLL_COLUMNS];
  if (names.length !== expected.length || names.some((n, i) => n !== expected[i])) {
    return { ok: false, fileError: 'HEADER_INVALID', lineErrors: [] };
  }
  const body = records.slice(1);
  if (body.length === 0) return { ok: false, fileError: 'EMPTY_FILE', lineErrors: [] };
  if (body.length > PAYROLL_POLICY.maxLines) {
    return { ok: false, fileError: 'TOO_MANY_LINES', lineErrors: [] };
  }

  const lines: PayrollLine[] = [];
  const lineErrors: { line: number; errors: LineError[] }[] = [];
  body.forEach((record, i) => {
    const lineNo = i + 1;
    const fields = splitFields(record.raw, delimiter).map((f) => f.trim());
    if (fields.length !== expected.length) {
      lineErrors.push({ line: lineNo, errors: ['COLUMN_COUNT'] });
      return;
    }
    const [reference, rawNumber, rawAmount, rawCurrency, rawReason] = fields as [
      string,
      string,
      string,
      string,
      string | undefined,
    ];
    const errors: LineError[] = [];
    if (!REFERENCE.test(reference)) errors.push('REFERENCE_INVALID');
    const accountNumber = rawNumber.replace(/\s+/g, '').toUpperCase();
    if (!isValidAccountNumber(accountNumber)) errors.push('ACCOUNT_NUMBER_INVALID');
    const amount = /^[1-9]\d{0,18}$/.test(rawAmount) ? BigInt(rawAmount) : null;
    if (amount === null || amount > MAX_MINOR) errors.push('AMOUNT_INVALID');
    const currency = rawCurrency.toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) errors.push('CURRENCY_INVALID');
    else if (currency !== batchCurrency) errors.push('CURRENCY_MISMATCH');
    const reason = rawReason ? rawReason : null;
    if (reason !== null && (reason.length < 3 || reason.length > 200)) {
      errors.push('REASON_INVALID');
    }
    if (errors.length) {
      lineErrors.push({ line: lineNo, errors });
      return;
    }
    lines.push({ lineNo, reference, accountNumber, amountMinor: amount!, currency, reason });
  });
  return lineErrors.length ? { ok: false, lineErrors } : { ok: true, lines };
}

/** Records of the file: quoted fields may hold separators, quotes ("") and line breaks. */
function splitRecords(text: string): { raw: string }[] {
  const out: { raw: string }[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') quoted = !quoted;
    if (!quoted && (c === '\n' || c === '\r')) {
      if (c === '\r' && text[i + 1] === '\n') i++;
      if (current.trim() !== '') out.push({ raw: current });
      current = '';
      continue;
    }
    current += c;
  }
  if (current.trim() !== '') out.push({ raw: current });
  return out;
}

function splitFields(record: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < record.length; i++) {
    const c = record[i]!;
    if (quoted) {
      if (c === '"' && record[i + 1] === '"') {
        current += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        current += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === delimiter) {
      fields.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * One CSV cell for an export (spec ch. 8: protection against dangerous formulas). A value that a
 * spreadsheet would read as a formula (= + - @, tab or carriage return first) is prefixed with a
 * single quote; every cell is quoted.
 */
export function csvCell(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return `"${v.replace(/"/g, '""')}"`;
}

export function csvRow(values: ReadonlyArray<string | null | undefined>): string {
  return values.map(csvCell).join(',');
}

/** The downloadable template (spec ch. 8 "modèle téléchargeable"); its numbers are not real. */
export const PAYROLL_TEMPLATE = `${[...PAYROLL_COLUMNS, PAYROLL_REASON_COLUMN].join(',')}\r\n`;
