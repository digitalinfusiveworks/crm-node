import { Request } from 'express';
import { PipelineStage, Types } from 'mongoose';
import { BankAccount, BankDecision, BankStatement } from '../../models/Banking';
import Invoice from '../../models/Invoice';
import { financeToday } from './dates';
import { CURRENCIES, Currency } from '../../models/User';
import { bankingCsv, bankDate, digest, offsetDay, parseStatement, statementContentDigest } from './bankStatements';
import { financeActor, FinanceError, financeId, financeText } from './ledger';
import { pageOptions, transactionStages } from './reports';

const accountTypes = ['Current', 'Savings', 'Other'] as const;
export const bankCategories = ['Bank fee', 'Interest', 'Transfer', 'Expense', 'Payroll', 'Customer payment', 'Customer refund', 'Operating', 'Investing', 'Financing', 'Other'];
const methods = ['Bank Transfer', 'UPI'];
type Actor = ReturnType<typeof financeActor>;
type Statement = NonNullable<Awaited<ReturnType<typeof loadStatement>>>;
type BankRow = Statement['rows'][number];
type Body = Record<string, unknown>;
const missing = (label: string) => new FinanceError(404, 'BANK_RECORD_NOT_FOUND', `${label} not found.`);
export const invalidBank = (message: string) => new FinanceError(422, 'INVALID_BANKING_DATA', message);
const conflict = (message: string) => new FinanceError(409, 'BANKING_CONFLICT', message);
const auditActor = ({ actorId, actorModel, actorName }: Actor) => ({ id: actorId, model: actorModel, name: actorName });

export function bankId(value: unknown, label: string) {
  const id = financeId(value);
  if (!id) throw missing(label);
  return id;
}

export async function loadAccount(workspaceId: Types.ObjectId, id: Types.ObjectId, writable = false) {
  const account = await BankAccount.findOne({ _id: id, workspaceId }).lean();
  if (!account) throw missing('Bank account');
  if (writable && account.archivedAt) throw conflict('Restore the archived bank account before making changes.');
  return account;
}

async function loadStatement(workspaceId: Types.ObjectId, id: Types.ObjectId, committed = true) {
  const statement = await BankStatement.findOne({
    workspaceId, _id: id, ...(committed ? { status: 'committed' } : {}),
  }).select('+rows +periodAudit').lean();
  if (!statement) throw missing('Bank statement');
  return statement;
}

// Withdrawing a statement and finalizing / reopening a period are gated at the route by the "banking" Delete
// permission (routes/banking.ts), not by an owner-only check here.

export async function accounts(actor: Actor) {
  const items = await BankAccount.find({ workspaceId: actor.workspaceId }).sort({ archivedAt: 1, label: 1, _id: 1 }).lean();
  const summaries = await BankStatement.aggregate([
    { $match: { workspaceId: actor.workspaceId, status: 'committed' } },
    { $sort: { end: -1, _id: -1 } },
    { $set: { isFinalized: { $eq: ['$periodStatus', 'finalized'] } } },
    { $group: { _id: '$accountId', latestStatementEnd: { $first: '$end' },
      openPeriods: { $sum: { $cond: [{ $eq: ['$periodStatus', 'open'] }, 1, 0] } },
      finalized: { $top: { sortBy: { isFinalized: -1, end: -1 }, output: {
        status: '$periodStatus', end: '$end', start: '$start', balanceMinor: '$closingMinor', id: '$_id',
      } } },
    } },
  ]);
  const byAccount = new Map(summaries.map(summary => [String(summary._id), summary]));
  return { canClose: false, items: items.map(account => {
    const summary = byAccount.get(String(account._id));
    return {
      ...account, latestStatementEnd: summary?.latestStatementEnd, openPeriods: summary?.openPeriods ?? 0,
      latestFinalized: summary?.finalized?.status === 'finalized' ? summary.finalized : undefined,
    };
  }) };
}

export async function saveAccount(actor: Actor, body: Body, id?: Types.ObjectId) {
  const label = financeText(body.label, 'Account label', 100, true);
  const bankName = financeText(body.bankName, 'Bank name', 100, true);
  const type = financeText(body.type, 'Account type', 20, true) as typeof accountTypes[number];
  const currency = financeText(body.currency, 'Currency', 3, true) as Currency;
  const lastFour = financeText(body.lastFour, 'Account ending', 4, true)!;
  if (!accountTypes.includes(type) || !CURRENCIES.includes(currency) || !/^\d{4}$/.test(lastFour)) {
    throw invalidBank('Choose a supported account type and currency, and enter exactly the last four digits.');
  }
  const fields = { label, bankName, type, currency, lastFour };
  if (!id) return BankAccount.create({ ...fields, workspaceId: actor.workspaceId, createdBy: auditActor(actor) });
  const existing = await loadAccount(actor.workspaceId, id, true);
  if ((currency !== existing.currency || lastFour !== existing.lastFour) &&
      await BankStatement.exists({ workspaceId: actor.workspaceId, accountId: id })) {
    throw conflict('Currency and account ending are locked once a statement has been previewed.');
  }
  return BankAccount.findOneAndUpdate({ _id: id, workspaceId: actor.workspaceId },
    { $set: { ...fields, updatedBy: auditActor(actor) } }, { returnDocument: 'after', runValidators: true }).lean();
}

export async function changeAccountArchive(actor: Actor, accountId: Types.ObjectId, archive: boolean) {
  const account = await loadAccount(actor.workspaceId, accountId);
  if (Boolean(account.archivedAt) === archive) return account;
  if (archive && await BankStatement.exists({ workspaceId: actor.workspaceId, accountId, status: 'committed', periodStatus: { $ne: 'finalized' } })) {
    throw conflict('Close all imported statement periods before archiving the account.');
  }
  return BankAccount.findOneAndUpdate({ _id: accountId, workspaceId: actor.workspaceId },
    archive ? { $set: { archivedAt: new Date(), archivedBy: auditActor(actor) } }
      : { $unset: { archivedAt: 1, archivedBy: 1 }, $set: { updatedBy: auditActor(actor) } },
    { returnDocument: 'after' }).lean();
}

function findOverlap(workspaceId: Types.ObjectId, accountId: Types.ObjectId, start: string, end: string) {
  return BankStatement.findOne({ workspaceId, accountId, status: 'committed', start: { $lte: end }, end: { $gte: start } })
    .select('start end').lean();
}

export async function previewStatement(actor: Actor, accountId: Types.ObjectId, body: Body) {
  const account = await loadAccount(actor.workspaceId, accountId, true);
  const { errors, errorCount, controlError, computedClosingMinor, ...parsed } = parseStatement(body, account.currency, account.lastFour);
  if (parsed.end > await financeToday(actor.workspaceId)) throw invalidBank('Statement end cannot be in the future.');
  if (!errorCount && !controlError) {
    const committed = await BankStatement.findOne({
      workspaceId: actor.workspaceId, accountId, start: parsed.start, end: parsed.end, status: 'committed',
    }).select('+rows').lean();
    if (committed && statementContentDigest(committed) === statementContentDigest(parsed)) {
      return { statement: committed, duplicate: true, computedClosingMinor };
    }
  }
  const overlap = await findOverlap(actor.workspaceId, accountId, parsed.start, parsed.end);
  const overlapError = overlap ? `Statement dates overlap the committed import for ${overlap.start} to ${overlap.end}.` : '';
  if (errorCount || controlError || overlapError) {
    const { rows, ...details } = parsed;
    return { errors, errorCount, controlError, overlapError, computedClosingMinor, statement: {
      ...details, rows: rows.slice(0, 40), rowCount: rows.length, currency: account.currency,
    } };
  }
  const existing = await BankStatement.findOne({ workspaceId: actor.workspaceId, accountId, identityDigest: parsed.identityDigest })
    .select('+rows').lean();
  if (existing?.status === 'committed') throw conflict('This statement file already belongs to a committed import.');
  if (existing?.formatDigest === parsed.formatDigest && existing.accountFieldsVerified === parsed.accountFieldsVerified && existing.previewExpiresAt && existing.previewExpiresAt > new Date()) {
    return { statement: existing, computedClosingMinor };
  }
  if (existing) await BankStatement.deleteOne({ _id: existing._id, workspaceId: actor.workspaceId, status: 'preview' });
  const statement = await BankStatement.create({
    ...parsed, accountId, workspaceId: actor.workspaceId, currency: account.currency, rowCount: parsed.rows.length,
    status: 'preview', createdBy: auditActor(actor), previewExpiresAt: new Date(Date.now() + 86400000),
  });
  return { statement, computedClosingMinor };
}

export async function commitStatement(actor: Actor, id: Types.ObjectId, body: Body) {
  const statement = await loadStatement(actor.workspaceId, id, false);
  if (statement.status === 'committed') return statement;
  const account = await loadAccount(actor.workspaceId, statement.accountId, true);
  if (statement.status !== 'preview') throw conflict('This import is no longer available.');
  if (statement.end > await financeToday(actor.workspaceId)) throw invalidBank('Statement end cannot be in the future.');
  if (body.accountVerified !== true) throw invalidBank('Confirm that the selected account belongs to this statement.');
  if (statement.accountFieldsVerified === false && body.statementLastFour !== account.lastFour) {
    throw invalidBank('Enter the four account digits from the statement to confirm the selected account.');
  }
  if (!statement.previewExpiresAt || statement.previewExpiresAt <= new Date()) throw conflict('Preview expired. Upload the statement again.');
  if (await findOverlap(actor.workspaceId, statement.accountId, statement.start, statement.end)) {
    throw conflict('Dates overlap an imported statement. Use a statement for the uncovered dates.');
  }
  if (await BankStatement.exists({
    workspaceId: actor.workspaceId, accountId: statement.accountId, periodStatus: 'finalized', start: { $gt: statement.start },
  })) throw conflict('Reopen later finalized periods before importing this earlier statement.');
  return BankStatement.findOneAndUpdate({ _id: id, workspaceId: actor.workspaceId, status: 'preview' }, {
    $set: { status: 'committed', committedAt: new Date(), committedBy: auditActor(actor) },
    $unset: { previewExpiresAt: 1 },
  }, { returnDocument: 'after' }).lean();
}

export async function withdrawStatement(actor: Actor, id: Types.ObjectId, body: Body) {
  const statement = await loadStatement(actor.workspaceId, id);
  await loadAccount(actor.workspaceId, statement.accountId, true);
  const reason = financeText(body.reason, 'Withdrawal reason', 500, true);
  if (statement.periodStatus === 'finalized' || await BankDecision.exists({
    workspaceId: actor.workspaceId, statementId: id, active: true,
  })) throw conflict('Reopen the period and reverse its active decisions before withdrawing the import.');
  if (await BankStatement.exists({
    workspaceId: actor.workspaceId, accountId: statement.accountId, periodStatus: 'finalized', start: { $gt: statement.end },
  })) throw conflict('Reopen later finalized periods first.');
  await BankStatement.updateOne({ _id: id, workspaceId: actor.workspaceId, status: 'committed' }, {
    $set: { status: 'withdrawn', withdrawnAt: new Date(), withdrawnBy: auditActor(actor),
      withdrawalReason: reason, identityDigest: digest(String(id) + ':withdrawn:' + statement.identityDigest) },
  });
  return { id, status: 'withdrawn' };
}

export async function statements(workspaceId: Types.ObjectId, accountId: Types.ObjectId, query: Request['query']) {
  await loadAccount(workspaceId, accountId);
  const filter = { workspaceId, accountId, status: 'committed' as const };
  const { page, limit } = pageOptions(query);
  const [items, total] = await Promise.all([
    BankStatement.find(filter).sort({ end: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    BankStatement.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}

export async function bankTransactions(workspaceId: Types.ObjectId, query: Request['query'], exportCsv = false) {
  const accountId = bankId(query.accountId, 'Bank account');
  await loadAccount(workspaceId, accountId);
  const statementId = query.statementId ? bankId(query.statementId, 'Bank statement') : undefined;
  const from = query.from ? bankDate(query.from, 'From date') : undefined;
  const to = query.to ? bankDate(query.to, 'To date') : undefined;
  const search = financeText(query.search, 'Search', 100);
  const { direction, state } = query;
  if ((from && to && from > to) || (direction && !['credit', 'debit'].includes(String(direction))) ||
    (state && !['match', 'exception', 'unmatched'].includes(String(state)))) throw invalidBank('Choose valid transaction filters.');
  const { page, limit } = pageOptions(query);
  const dateRange = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  const pattern = search?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pipeline: PipelineStage[] = [
    { $match: { workspaceId, accountId, status: 'committed', ...(statementId ? { _id: statementId } : {}),
      ...(from ? { end: { $gte: from } } : {}), ...(to ? { start: { $lte: to } } : {}) } },
    { $unwind: '$rows' },
    { $match: {
      ...(from || to ? { 'rows.bookingDate': dateRange } : {}),
      ...(direction ? { 'rows.signedMinor': direction === 'credit' ? { $gt: 0 } : { $lt: 0 } } : {}),
      ...(pattern ? { $or: ['rows.reference', 'rows.description'].map(field => ({ [field]: { $regex: pattern, $options: 'i' } })) } : {}),
    } },
    { $lookup: { from: BankDecision.collection.name, localField: 'rows._id', foreignField: 'rowId',
      pipeline: [{ $match: { workspaceId, active: true } }], as: 'decision' } },
    { $set: { decision: { $first: '$decision' } } },
    ...(state ? [{ $match: { 'decision.kind': state === 'unmatched' ? { $exists: false } : state } }] : []),
    { $project: { _id: 0, statementId: '$_id', currency: 1, periodStatus: 1, row: '$rows', decision: 1 } },
  ];
  const order: PipelineStage.Sort = { $sort: { 'row.bookingDate': -1, statementId: -1, 'row.sourceRow': -1 } };
  if (exportCsv) {
    const rows = await BankStatement.aggregate([...pipeline, order, { $limit: 5001 }]).allowDiskUse(true);
    if (rows.length > 5000) throw invalidBank('Narrow the export to 5,000 transactions or fewer.');
    return bankingCsv([['Booking date', 'Value date', 'Reference', 'Description', 'Currency', 'Signed minor units',
      'Bank balance minor units', 'Status', 'Statement ID', 'Source row', 'Invoice', 'Exception category', 'Reason'],
    ...rows.map(({ row, currency, decision, statementId }) => [row.bookingDate, row.valueDate, row.reference, row.description, currency,
      row.signedMinor, row.balanceMinor, decision?.kind || 'unmatched', String(statementId), row.sourceRow,
      decision?.invoiceNumber, decision?.category, decision?.reason])]);
  }
  const [result] = await BankStatement.aggregate([...pipeline, { $facet: {
    items: [order, { $skip: (page - 1) * limit }, { $limit: limit }],
    count: [{ $count: 'total' }],
  } }]).allowDiskUse(true);
  return { items: result.items, total: result.count[0]?.total || 0, page, limit };
}

const matchingScope = (statement: Statement) => ({ workspaceId: statement.workspaceId, statementId: statement._id });
function rowAt(statement: Statement, rowId: Types.ObjectId) {
  const row = statement.rows.find(item => item._id.equals(rowId));
  if (!row) throw missing('Bank transaction');
  return row;
}

async function bankSourceCandidates(statement: Statement, row: BankRow, invoiceId?: Types.ObjectId, selected?: Types.ObjectId, combined = false) {
  const kind = row.signedMinor > 0 ? 'receipt' : 'refund';
  const q = { currency: statement.currency, type: kind,
    ...(invoiceId ? {} : { from: offsetDay(row.bookingDate, -3), to: offsetDay(row.bookingDate, 3) }) };
  const exactReference = (row.reference || '').trim().toLowerCase();
  const result = await Invoice.aggregate([
    ...transactionStages(statement.workspaceId, q, { invoiceId }),
    { $match: { amountMinor: combined ? { $gt: 0, $lte: Math.abs(row.signedMinor) } : Math.abs(row.signedMinor), paymentMethod: { $in: methods } } },
    { $set: {
      sourceId: kind === 'receipt' ? { $toString: '$paymentId' } : '$_id',
      referenceConflict: { $and: [
        { $literal: Boolean(exactReference) },
        { $ne: [{ $trim: { input: { $ifNull: ['$referenceNumber', ''] } } }, ''] },
        { $ne: [{ $toLower: { $trim: { input: { $ifNull: ['$referenceNumber', ''] } } } }, { $literal: exactReference }] },
      ] },
      referenceMatches: { $and: [
        { $literal: Boolean(exactReference) },
        { $eq: [{ $toLower: { $trim: { input: { $ifNull: ['$referenceNumber', ''] } } } }, { $literal: exactReference }] },
      ] },
    } },
    ...(selected ? [{ $match: { sourceId: String(selected) } }] : []),
    { $set: { sourceKey: { $concat: [`${kind}:`, '$sourceId'] },
      dayDistance: { $abs: { $dateDiff: { startDate: new Date(row.bookingDate), endDate: '$effectiveAt', unit: 'day' } } } } },
    { $lookup: { from: BankDecision.collection.name, let: { key: '$sourceKey' },
      pipeline: [{ $match: { workspaceId: statement.workspaceId, active: true, $expr: { $or: [
        { $eq: ['$sourceKey', '$$key'] }, { $in: ['$$key', { $ifNull: ['$sourceKeys', []] }] },
      ] } } }], as: 'allocations' } },
    { $match: { 'allocations.0': { $exists: false } } },
    { $sort: { referenceMatches: -1, dayDistance: 1, sourceId: 1 } },
    { $limit: 26 },
    { $project: { _id: 0, kind: 1, sourceId: 1, sourceKey: 1, invoiceId: 1, invoiceNumber: 1, client: 1,
      amountMinor: 1, currency: 1, effectiveAt: 1, referenceNumber: 1, paymentMethod: 1, referenceMatches: 1, referenceConflict: 1, dayDistance: 1 } },
  ]).allowDiskUse(true);
  return result;
}

export async function suggestions(actor: Actor, id: Types.ObjectId, rowId: Types.ObjectId, invoiceId?: Types.ObjectId, combine = false) {
  const statement = await loadStatement(actor.workspaceId, id);
  const row = rowAt(statement, rowId);
  const items = await bankSourceCandidates(statement, row, invoiceId, undefined, combine && row.signedMinor > 0);
  return { items: items.slice(0, 25), more: items.length > 25 };
}

export async function unmatchedCrmMovements(actor: Actor, id: Types.ObjectId) {
  const statement = await loadStatement(actor.workspaceId, id);
  const finalizedAt = [...statement.periodAudit].reverse().find(entry => entry.action === 'finalized')?.at;
  const items = await Invoice.aggregate([
    ...transactionStages(actor.workspaceId, { currency: statement.currency, to: statement.end }, {}),
    { $match: { kind: { $in: ['receipt', 'refund'] }, paymentMethod: { $in: methods } } },
    { $set: { sourceKey: { $concat: ['$kind', ':', {
      $cond: [{ $eq: ['$kind', 'receipt'] }, { $toString: '$paymentId' }, '$_id'],
    }] } } },
    { $lookup: { from: BankDecision.collection.name, let: { key: '$sourceKey' },
      pipeline: [{ $match: { workspaceId: actor.workspaceId, active: true, $expr: { $or: [
        { $eq: ['$sourceKey', '$$key'] }, { $in: ['$$key', { $ifNull: ['$sourceKeys', []] }] },
      ] } } }], as: 'allocations' } },
    { $match: { 'allocations.0': { $exists: false } } },
    { $sort: { effectiveAt: -1, _id: -1 } }, { $limit: 51 },
    { $project: { invoiceId: 1, invoiceNumber: 1, amountMinor: 1, currency: 1, kind: 1, effectiveAt: 1, referenceNumber: 1, recordedAt: 1 } },
  ]).allowDiskUse(true);
  return { items: items.slice(0, 50).map(item => ({
    ...item, postedAfterClose: Boolean(finalizedAt && item.recordedAt && item.recordedAt > finalizedAt),
  })), more: items.length > 50 };
}

async function writablePeriod(actor: Actor, id: Types.ObjectId) {
  const statement = await loadStatement(actor.workspaceId, id);
  await loadAccount(actor.workspaceId, statement.accountId, true);
  if (statement.periodStatus !== 'open') throw conflict('Open or reopen the reconciliation before changing its decisions.');
  return statement;
}

export async function decideBankRow(actor: Actor, id: Types.ObjectId, rowId: Types.ObjectId, body: Body) {
  const statement = await writablePeriod(actor, id);
  const { signedMinor } = rowAt(statement, rowId);
  const kind = body.kind;
  if (kind !== 'match' && kind !== 'exception') throw invalidBank('Choose a match or exception.');
  const reason = financeText(body.reason, 'Reason', 500, kind === 'exception');
  const category = kind === 'exception' ? financeText(body.category, 'Category', 50, true) : undefined;
  if (category && !bankCategories.includes(category)) throw invalidBank('Choose a supported exception category.');
  const sourceKind = signedMinor > 0 ? 'receipt' : 'refund';
  const combined = body.movements !== undefined;
  if (combined && (kind !== 'match' || signedMinor <= 0 || !Array.isArray(body.movements)
    || body.movements.length < 2 || body.movements.length > 25)) {
    throw invalidBank('Choose 2 to 25 receipts to match a combined bank credit.');
  }
  const movements = kind !== 'match' ? [] : (combined ? body.movements as Body[] : [body]).map(item => {
    if (!item || typeof item !== 'object') throw invalidBank('Choose a valid CRM receipt.');
    return { sourceId: bankId(item.sourceId, 'CRM payment or refund'), invoiceId: bankId(item.invoiceId, 'Invoice') };
  });
  const sourceKeys = movements.map(item => `${sourceKind}:${item.sourceId}`).sort();
  if (new Set(sourceKeys).size !== sourceKeys.length) throw invalidBank('Select each CRM movement once.');
  if (combined && !reason) throw invalidBank('Enter supporting evidence for the combined deposit.');
  const base = { ...matchingScope(statement), rowId, active: true };
  const existing = await BankDecision.findOne(base).lean();
  if (existing) {
    const keys = existing.sourceKeys ?? (existing.sourceKey ? [existing.sourceKey] : []);
    if (existing.kind === kind && JSON.stringify(keys) === JSON.stringify(sourceKeys) &&
        existing.category === category && existing.reason === reason) return existing;
    throw conflict('This row already has a decision. Reverse it before making a new one.');
  }
  let source = {};
  if (movements.length) {
    const row = rowAt(statement, rowId);
    const candidates = [];
    for (const movement of movements) {
      const [candidate] = await bankSourceCandidates(statement, row, movement.invoiceId, movement.sourceId, combined);
      if (!candidate) throw conflict('A selected CRM movement is already matched or ineligible for this bank entry.');
      if (candidate.referenceConflict && (body.confirmReferenceConflict !== true || !reason)) {
        throw invalidBank('References differ. Confirm the override and document your evidence.');
      }
      if (candidate.dayDistance > 3 && !reason) throw invalidBank('Enter evidence for matching a movement more than three days from the booking date.');
      candidates.push(candidate);
    }
    if (candidates.reduce((total, candidate) => total + candidate.amountMinor, 0) !== Math.abs(signedMinor)) {
      throw invalidBank('The selected movements must total the bank entry exactly.');
    }
    const first = candidates[0];
    source = combined ? {
      sourceKind, sourceKeys, invoiceNumber: candidates.map(candidate => candidate.invoiceNumber).join(', '),
      allocations: candidates.map(({ sourceId, invoiceId, invoiceNumber, effectiveAt, amountMinor }) =>
        ({ sourceId, invoiceId, invoiceNumber, effectiveAt, amountMinor })),
    } : {
      sourceKind, sourceKeys, sourceId: first.sourceId, sourceKey: first.sourceKey,
      invoiceId: first.invoiceId, invoiceNumber: first.invoiceNumber, effectiveAt: first.effectiveAt,
    };
  }
  try {
    return await BankDecision.create({ ...base, ...source, kind, category, reason, signedMinor, createdBy: auditActor(actor) });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw conflict('This bank row or CRM movement was already assigned.');
    throw error;
  }
}

export async function reverseBankDecision(actor: Actor, id: Types.ObjectId, decisionId: Types.ObjectId, body: Body) {
  const statement = await writablePeriod(actor, id);
  const reason = financeText(body.reason, 'Reversal reason', 500, true);
  const filter = { ...matchingScope(statement), _id: decisionId };
  const decision = await BankDecision.findOne(filter).lean();
  if (!decision) throw missing('Bank decision');
  if (!decision.active) {
    if (decision.reversalReason === reason) return decision;
    throw conflict('This decision was already reversed.');
  }
  return BankDecision.findOneAndUpdate({ ...filter, active: true }, { $set: {
    active: false, reversedAt: new Date(), reversedBy: auditActor(actor), reversalReason: reason,
  } }, { returnDocument: 'after' }).lean();
}

async function periodSummary(statement: Statement) {
  const decisions = await BankDecision.find(matchingScope(statement)).sort({ createdAt: 1, _id: 1 }).lean();
  const active = decisions.filter(decision => decision.active);
  const matches = active.filter(decision => decision.kind === 'match');
  const exceptions = active.filter(decision => decision.kind === 'exception');
  const matchedNetMinor = matches.reduce((total, item) => total + item.signedMinor, 0);
  const exceptionNetMinor = exceptions.reduce((total, item) => total + item.signedMinor, 0);
  const differenceMinor = statement.closingMinor - (statement.openingMinor + (statement.creditMinor - statement.debitMinor));
  const decisionDigest = digest(JSON.stringify(active.map(decision => String(decision._id))));
  return { decisions, active, matched: matches.length, exceptions: exceptions.length,
    exceptionCreditMinor: exceptions.reduce((total, item) => total + Math.max(0, item.signedMinor), 0),
    exceptionDebitMinor: exceptions.reduce((total, item) => total + Math.max(0, -item.signedMinor), 0),
    verification: exceptions.length ? 'statement_with_exceptions' : 'statement_matches_reviewed',
    unresolved: statement.rowCount - active.length, differenceMinor, decisionDigest, matchedNetMinor, exceptionNetMinor };
}

export async function periodDetails(actor: Actor, id: Types.ObjectId) {
  const statement = await loadStatement(actor.workspaceId, id);
  const { active, decisions, ...summary } = await periodSummary(statement);
  const byRow = new Map(active.map(decision => [String(decision.rowId), decision]));
  return { ...statement, ...summary, decisions, rows: statement.rows.map(row => ({ ...row, decision: byRow.get(String(row._id)) })) };
}

export async function changePeriod(actor: Actor, id: Types.ObjectId, action: 'opened' | 'finalized' | 'reopened', body: Body) {
  const statement = await loadStatement(actor.workspaceId, id);
  await loadAccount(actor.workspaceId, statement.accountId, true);
  const { periodStatus: state, periodVersion: version } = statement;
  const next = action === 'finalized' ? 'finalized' : 'open';
  const latest = statement.periodAudit[statement.periodAudit.length - 1];
  if (state === next && latest?.action === action &&
      (action === 'opened' || body.version === version - 1)) return periodDetails(actor, id);
  if (action !== 'opened' && (typeof body.version !== 'number' || body.version !== version)) {
    throw conflict('This period changed. Reload it before taking another action.');
  }
  const expected = action === 'opened' ? undefined : action === 'reopened' ? 'finalized' : 'open';
  if (state !== expected) throw conflict('This action is unavailable in the current period state.');
  const accountScope = { workspaceId: statement.workspaceId, accountId: statement.accountId, status: 'committed' as const };
  const reason = financeText(body.reason, 'Reason', 500, action === 'reopened');
  const entry: Record<string, unknown> = { action, at: new Date(), by: auditActor(actor), reason, version: version + 1 };
  if (action === 'reopened' && await BankStatement.exists({ ...accountScope, periodStatus: 'finalized', start: { $gt: statement.end } })) {
    throw conflict('Reopen later finalized periods first.');
  }
  if (action === 'finalized') {
    if (statement.end > await financeToday(actor.workspaceId)) throw invalidBank('Statement end cannot be in the future.');
    if (await BankStatement.exists({ ...accountScope, start: { $lt: statement.start }, periodStatus: { $ne: 'finalized' } })) {
      throw conflict('Finalize earlier imported statements for this account first.');
    }
    const previous = await BankStatement.findOne({ ...accountScope, periodStatus: 'finalized', end: { $lt: statement.start } })
      .sort({ end: -1 }).select('end closingMinor').lean();
    if (previous && (offsetDay(previous.end, 1) !== statement.start || previous.closingMinor !== statement.openingMinor)) {
      throw conflict('Resolve the gap or opening balance difference from the previous finalized statement.');
    }
    const summary = await periodSummary(statement);
    if (summary.unresolved || summary.differenceMinor) throw conflict('Resolve all transaction rows and the closing balance difference before finalizing.');
    if (body.decisionDigest !== summary.decisionDigest) {
      throw conflict('Row decisions changed. Reload the period and review the current decisions before finalizing.');
    }
    if (summary.exceptions && (body.acceptExceptions !== true || !reason)) {
      throw invalidBank('Acknowledge the recorded exceptions and enter the reason for closing with exceptions.');
    }
    Object.assign(entry, {
      digest: digest(JSON.stringify([statement.fileDigest, statement.formatDigest, summary.decisionDigest])),
      matched: summary.matched, exceptions: summary.exceptions, matchedNetMinor: summary.matchedNetMinor,
      exceptionNetMinor: summary.exceptionNetMinor,
    });
  }
  const updated = await BankStatement.updateOne({ ...accountScope, _id: id, periodVersion: version },
    { $set: { periodStatus: next }, $inc: { periodVersion: 1 }, $push: { periodAudit: entry } });
  if (!updated.modifiedCount) throw conflict('This period changed. Reload and retry.');
  return periodDetails(actor, id);
}
