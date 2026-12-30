import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStatement, statementContentDigest } from '../src/services/finance/bankStatements';

const base = { opening: '10000.00', closing: '13950.00', start: '2026-12-01', end: '2026-12-13', autoDetect: true };
test('detects common bank headings, date format and decimal convention', () => {
  const parsed = parseStatement({ ...base, csv:
    'Transaction Date;Withdrawal Amount;Deposit Amount;UTR Number;Running Balance;Account Ending\n' +
    '13/12/2026;;4000,00;REF1;14000,00;0097\n13/12/2026;50,00;;FEE;13950,00;0097' }, 'INR', '0097');
  assert.equal(parsed.errorCount, 0);
  assert.equal(parsed.controlError, '');
  assert.equal(parsed.accountFieldsVerified, true);
  assert.equal(parsed.rows[0].signedMinor, 400000);
});

test('recognizes equivalent CSV and Excel row data and requires confirmation when account data is absent', () => {
  const parse = (csv: string) => parseStatement({ ...base, closing: '14000', csv }, 'INR', '0097');
  const csv = parse('Transaction Date,Debit,Credit,Reference\n2026-12-13,,4000.00,REF1\r\n');
  const excel = parse('booking_date,debit,credit,reference\n2026-12-13,,4000,REF1');
  assert.equal(excel.accountFieldsVerified, false);
  assert.notEqual(excel.fileDigest, csv.fileDigest);
  assert.equal(statementContentDigest(excel), statementContentDigest(csv));
});

test('rejects ambiguous local date formats', () => {
  assert.throws(() => parseStatement({ ...base, start: '2026-01-01',
    csv: 'Date,Debit,Credit\n01/02/2026,,4000' }, 'INR', '0097'), /date format/);
});
