import { createHash } from 'node:crypto';
import { FinanceError, currencyFactor, financeDate, financeText } from './ledger';

export const MAX_CSV_BYTES = 256 * 1024;
const MAX_ROWS = 1000;
const DAY = 86400000;
const FIELD_NAMES = ['booking_date', 'value_date', 'reference', 'description', 'debit', 'credit', 'amount', 'balance', 'currency', 'last_four'] as const;
const invalid = (message: string) => new FinanceError(422, 'INVALID_BANK_STATEMENT', message);

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function bankDate(value: unknown, label: string) {
  if (typeof value !== 'string' || value.length !== 10) throw invalid(`Enter a valid ${label.toLowerCase()} (YYYY-MM-DD).`);
  financeDate(value, label);
  return value;
}
export function offsetDay(day: string, offset: number) {
  return new Date(+new Date(day) + offset * DAY).toISOString().slice(0, 10);
}

export function bankAmount(input: unknown, currency: string, decimalComma = false) {
  const raw = typeof input === 'string' || typeof input === 'number' ? String(input).trim() : '';
  const pattern = decimalComma ? /^([+-]?)(\d{1,12})(?:,(\d{1,3}))?$/ : /^([+-]?)(\d{1,12})(?:\.(\d{1,3}))?$/;
  const match = pattern.exec(raw);
  const units = currencyFactor(currency);
  const decimals = Math.log10(units);
  if (!match || (match[3] || '').length > decimals) throw invalid(`Enter a ${currency} amount with up to ${decimals} decimal places and no thousands separator.`);
  const absolute = Number(match[2]) * units + Number((match[3] || '').padEnd(decimals, '0'));
  return match[1] === '-' && absolute ? -absolute : absolute;
}

function csvRows(raw: string, delimiter: string) {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const result: { number: number; cells: string[] }[] = [];
  let line = 1;
  let start = line;
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  for (let index = 0; index <= text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === undefined) throw invalid(`Row ${start} has an unclosed quotation mark.`);
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') { quoted = false; closed = true; }
      else { cell += char; if (char === '\n') line += 1; }
      continue;
    }
    if (char === delimiter || char === '\n' || char === undefined) {
      cells.push(cell);
      cell = '';
      closed = false;
      if (char === delimiter) continue;
      if (cells.some(value => value.trim())) result.push({ number: start, cells });
      if (result.length > MAX_ROWS + 1) throw invalid(`A statement can contain at most ${MAX_ROWS} transactions.`);
      cells = [];
      line += 1;
      start = line;
    } else if (!closed && char === '"' && cell === '') quoted = true;
    else if (closed || char === '"') throw invalid(`Row ${start} contains invalid CSV quotation marks.`);
    else cell += char;
  }
  return result;
}

const aliases: Record<string, string[]> = {
  booking_date: ['booking date', 'transaction date', 'txn date', 'posting date', 'date', 'tran date'],
  value_date: ['value date', 'effective date'],
  reference: ['reference number', 'ref no', 'utr', 'utr no', 'utr number', 'transaction id', 'cheque no', 'chq ref no'],
  description: ['narration', 'particulars', 'remarks', 'transaction description', 'details'],
  debit: ['debit amount', 'withdrawal', 'withdrawals', 'withdrawal amount', 'withdrawal amt', 'dr'],
  credit: ['credit amount', 'deposit', 'deposits', 'deposit amount', 'deposit amt', 'cr'],
  amount: ['transaction amount', 'signed amount', 'amount inr'],
  balance: ['running balance', 'closing balance', 'available balance'],
  currency: ['currency code', 'ccy'],
  last_four: ['last four', 'account last four', 'last 4 digits', 'account ending'],
};
const normalizeHeader = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function detectStatementFormat(csv: string, start: string, end: string) {
  for (const delimiter of [',', ';', '\t']) {
    let records;
    try { records = csvRows(csv, delimiter); }
    catch (error) {
      if (!(error instanceof FinanceError)) throw error;
      continue;
    }
    const [header, ...rows] = records;
    if (!header) continue;
    const columns = Object.fromEntries(FIELD_NAMES.flatMap(field => {
      const allowed = [normalizeHeader(field), ...aliases[field]];
      const found = header.cells.filter(value => allowed.includes(normalizeHeader(value)));
      if (found.length > 1) throw invalid(`Multiple columns match ${field}. Keep one matching header.`);
      return found.length ? [[field, found[0].trim()]] : [];
    }));
    const debitCredit = Boolean(columns.debit && columns.credit);
    if (!columns.booking_date || (!debitCredit && !columns.amount)) continue;
    const booking = header.cells.findIndex(value => value.trim() === columns.booking_date);
    const valueDate = header.cells.findIndex(value => value.trim() === columns.value_date);
    const dates = rows.flatMap(row => [row.cells[booking], row.cells[valueDate]].map(value => value?.trim()).filter(Boolean));
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const local = /^(\d{2})[-/](\d{2})[-/](\d{4})$/;
    let dateFormat = 'ISO';
    if (dates.some(value => !iso.test(value))) {
      const convert = (value: string, format: string) => {
        const parts = local.exec(value);
        if (!parts) return '';
        const [, first, second, year] = parts;
        const day = format === 'DMY' ? first : second;
        const month = format === 'DMY' ? second : first;
        const key = `${year}-${month}-${day}`;
        try { bankDate(key, 'Date'); return key; }
        catch { return ''; }
      };
      const candidates = ['DMY', 'MDY'].filter(format =>
        dates.every(value => Boolean(convert(value, format))) &&
        rows.every(row => {
          const key = convert(row.cells[booking]?.trim() || '', format);
          return key >= start && key <= end;
        }));
      if (!candidates.length || (candidates.length === 2 &&
        dates.some(value => convert(value, 'DMY') !== convert(value, 'MDY')))) {
        throw invalid('The statement date format could not be determined safely. Use YYYY-MM-DD for all dates.');
      }
      dateFormat = candidates[0];
    }
    const numeric = ['debit', 'credit', 'amount', 'balance'].flatMap(field => {
      if (!columns[field]) return [];
      const index = header.cells.findIndex(value => value.trim() === columns[field]);
      return rows.map(row => row.cells[index]?.trim() || '');
    });
    const decimal = numeric.some(value => /^[+-]?\d+,\d{1,3}$/.test(value)) ? ',' : '.';
    return { delimiter, dateFormat, amountMode: debitCredit ? 'columns' : 'signed', decimal, mapping: columns };
  }
  throw invalid('Could not recognize statement headers. Use booking_date and debit/credit, or booking_date and a signed amount.');
}

export function statementContentDigest(statement: {
  start: string; end: string; openingMinor: number; closingMinor: number;
  rows: { bookingDate: string; valueDate?: string | null; reference?: string | null; description?: string | null; signedMinor: number; balanceMinor?: number | null }[];
}) {
  return digest(JSON.stringify([statement.start, statement.end, statement.openingMinor, statement.closingMinor,
    statement.rows.map(row => [row.bookingDate, row.valueDate || '', row.reference || '', row.description || '',
      row.signedMinor, row.balanceMinor ?? null])]));
}

export function parseStatement(body: Record<string, unknown>, currency: string, lastFour: string) {
  const csv = body.csv;
  if (typeof csv !== 'string' || !csv || Buffer.byteLength(csv) > MAX_CSV_BYTES || /[\u0000\uFFFD]/.test(csv)) {
    throw invalid('Upload a nonempty UTF-8 CSV up to 256 KiB.');
  }
  const start = bankDate(body.start, 'Statement start');
  const end = bankDate(body.end, 'Statement end');
  if (start > end) throw invalid('The statement start must precede or equal its end.');
  const detected = body.autoDetect === true ? detectStatementFormat(csv, start, end) : undefined;
  const delimiter = detected?.delimiter ?? body.delimiter ?? ',';
  const dateFormat = detected?.dateFormat ?? body.dateFormat ?? 'ISO';
  const amountMode = detected?.amountMode ?? body.amountMode ?? 'columns';
  const decimal = detected?.decimal ?? body.decimal ?? '.';
  const balanceInput = (value: unknown) => detected && decimal === ',' && typeof value === 'string'
    ? value.replace('.', ',') : value;
  if (typeof delimiter !== 'string' || ![',', ';', '\t'].includes(delimiter) ||
    !['ISO', 'DMY', 'MDY'].includes(String(dateFormat)) ||
    !['columns', 'signed', 'reverse'].includes(String(amountMode)) || !['.', ','].includes(String(decimal))) {
    throw invalid('Choose a supported delimiter, date format, decimal separator and amount layout.');
  }
  const decimalComma = decimal === ',';
  const openingMinor = bankAmount(balanceInput(body.opening), currency, decimalComma);
  const closingMinor = bankAmount(balanceInput(body.closing), currency, decimalComma);
  const [header, ...records] = csvRows(csv, delimiter);
  if (!header || header.cells.length > 60) throw invalid('The CSV must have a header with at most 60 columns.');
  const headers = header.cells.map(value => value.trim().toLowerCase());
  if (headers.includes('amount (minor units)') && headers.includes('payment id')) {
    throw invalid('This is a CRM payment export. Download the statement CSV from your bank and upload that file.');
  }
  if (new Set(headers).size !== headers.length || headers.some(value => !value)) throw invalid('CSV headers must be unique and nonempty.');
  const supplied = detected?.mapping ?? body.mapping;
  if (supplied != null && (typeof supplied !== 'object' || Array.isArray(supplied))) throw invalid('Provide a valid column mapping.');
  const mapping = supplied as Record<string, unknown> | undefined;
  const required = amountMode === 'columns' ? ['booking_date', 'debit', 'credit'] : ['booking_date', 'amount'];
  const indices = Object.fromEntries(FIELD_NAMES.map(field => {
    const selected = mapping?.[field];
    if (selected !== undefined && typeof selected !== 'string') throw invalid(`Choose a column for ${field}.`);
    const index = headers.indexOf(typeof selected === 'string' ? selected.trim().toLowerCase() : field);
    if (index < 0 && (required.includes(field) || selected)) throw invalid(`Column for ${field} was not found.`);
    return [field, index];
  })) as Record<typeof FIELD_NAMES[number], number>;
  const amountFields = amountMode === 'columns' ? ['debit', 'credit'] : ['amount'];
  const used = FIELD_NAMES.filter(field => indices[field] >= 0 &&
    (!['amount', 'debit', 'credit'].includes(field) || amountFields.includes(field)));
  if (new Set(used.map(field => indices[field])).size !== used.length) throw invalid('Map each field to a different CSV column.');

  const statementDay = (value: string, label: string) => {
    if (dateFormat === 'ISO') return bankDate(value, label);
    const parts = /^(\d{2})([-/])(\d{2})\2(\d{4})$/.exec(value);
    if (!parts) throw invalid(`${label} does not follow the selected date format.`);
    const [month, day] = dateFormat === 'DMY' ? [parts[3], parts[1]] : [parts[1], parts[3]];
    return bankDate(`${parts[4]}-${month}-${day}`, label);
  };
  const errors: { row: number; message: string }[] = [];
  let creditMinor = 0;
  let debitMinor = 0;
  let running = openingMinor;
  let lastBooking = start;
  let accountFieldsVerified = records.length > 0;
  const rows = records.flatMap(({ number, cells }) => {
    try {
      if (cells.length !== header.cells.length) throw invalid('Column count differs from the header.');
      const read = (field: keyof typeof indices) => (cells[indices[field]] || '').trim();
      const bookingDate = statementDay(read('booking_date'), 'Booking date');
      const valueDate = read('value_date') ? statementDay(read('value_date'), 'Value date') : undefined;
      if (bookingDate < start || bookingDate > end || bookingDate < lastBooking) {
        throw invalid('Use ascending booking dates within the chosen statement dates.');
      }
      if (read('currency') && read('currency').toUpperCase() !== currency) throw invalid('Currency differs from the selected account.');
      if (!read('last_four')) accountFieldsVerified = false;
      if (read('last_four') && read('last_four') !== lastFour) throw invalid('Account ending differs from the selected account.');
      let signedMinor: number;
      if (amountMode === 'columns') {
        const debit = read('debit') ? bankAmount(read('debit'), currency, decimalComma) : 0;
        const credit = read('credit') ? bankAmount(read('credit'), currency, decimalComma) : 0;
        if (debit < 0 || credit < 0 || Boolean(debit) === Boolean(credit)) throw invalid('Enter exactly one positive debit or credit.');
        signedMinor = credit - debit;
      } else {
        signedMinor = bankAmount(read('amount'), currency, decimalComma) * (amountMode === 'reverse' ? -1 : 1);
        if (!signedMinor) throw invalid('Enter a nonzero transaction amount.');
      }
      const balanceMinor = read('balance') ? bankAmount(read('balance'), currency, decimalComma) : undefined;
      const reference = financeText(read('reference'), 'Reference', 160);
      const description = financeText(read('description'), 'Description', 500);
      if (balanceMinor !== undefined && balanceMinor !== running + signedMinor) throw invalid('Running balance differs from opening plus transactions.');
      if (![running + signedMinor, creditMinor + Math.max(signedMinor, 0), debitMinor + Math.max(-signedMinor, 0)]
        .every(Number.isSafeInteger)) throw invalid('Statement totals exceed the supported amount range.');
      running += signedMinor;
      lastBooking = bookingDate;
      creditMinor += Math.max(signedMinor, 0);
      debitMinor += Math.max(-signedMinor, 0);
      return [{ sourceRow: number, bookingDate, valueDate, reference, description, signedMinor, balanceMinor }];
    } catch (error) {
      if (!(error instanceof FinanceError)) throw error;
      if (errors.length < 30) errors.push({ row: number, message: error.message });
      return [];
    }
  });
  let controlError = '';
  if (running !== closingMinor) controlError = 'Opening plus credits minus debits differs from the stated closing balance.';
  const fileDigest = digest(csv.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
  const format = { delimiter, dateFormat, amountMode, decimal, columns: Object.fromEntries(used.map(field => [field, header.cells[indices[field]]])) };
  return {
    start, end, openingMinor, closingMinor, creditMinor, debitMinor, computedClosingMinor: running,
    fileDigest, identityDigest: records.length ? fileDigest : digest(JSON.stringify([fileDigest, start, end])),
    format, formatDigest: digest(JSON.stringify([start, end, openingMinor, closingMinor, format])),
    rows, accountFieldsVerified: detected ? accountFieldsVerified : undefined, errorCount: records.length - rows.length, errors, controlError,
  };
}

export function bankingCsv(rows: unknown[][]) {
  return rows.map(row => row.map(value => {
    if (typeof value === 'number') return String(value);
    const cell = String(value ?? '');
    const safe = /^[\s\uFEFF]*[=+\-@\t\r\n]/.test(cell) ? `'${cell}` : cell;
    return `"${safe.replace(/"/g, '""')}"`;
  }).join(',')).join('\r\n');
}
