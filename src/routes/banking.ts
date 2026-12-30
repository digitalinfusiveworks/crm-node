import { Request, Response, Router } from 'express';
import { financeResponseError } from '../controllers/invoices';
import { hasModulePermission, requireAuth, requireModuleByMethod } from '../middleware/auth';
import {
  accounts, bankId, bankTransactions, changeAccountArchive, changePeriod, commitStatement,
  decideBankRow, withdrawStatement, invalidBank, periodDetails, previewStatement, reverseBankDecision, saveAccount, statements, suggestions, unmatchedCrmMovements,
} from '../services/finance/banking';
import { BankingBusyError, withBankingLock } from '../services/finance/bankingLock';
import { financeActor, FinanceError } from '../services/finance/ledger';

const router = Router();
// Banking & Reconciliation permission: GET → Read, POST/PATCH → Write/Update, and the destructive POSTs
// (withdraw a statement, reverse a match) → Delete. Reconciling decisions and archiving → Update.
router.use(
  requireAuth,
  requireModuleByMethod('banking', [
    [/\/rows\/[^/]+\/decision$/, 'update'],
    [/\/archive$/, 'update'],
    [/\/withdraw$/, 'delete'],
    [/\/periods\/[^/]+\/(finalize|reopen)$/, 'delete'], // closing / reopening the books is a Delete-level action
    [/\/decisions\/[^/]+\/reverse$/, 'delete'],
    [/\/statements\/preview$/, 'write'],
  ]),
);
type Actor = ReturnType<typeof financeActor>;
type Handler = (req: Request, res: Response, actor: Actor) => Promise<unknown>;

function route(handler: Handler, write = false) {
  return async (req: Request, res: Response) => {
    try {
      const actor = financeActor(req);
      if (write && req.body != null && (typeof req.body !== 'object' || Array.isArray(req.body))) {
        throw invalidBank('Provide a JSON object.');
      }
      req.body ??= {};
      if (write) await withBankingLock(actor.workspaceId, () => handler(req, res, actor));
      else await handler(req, res, actor);
    } catch (error) {
      if (res.headersSent) return;
      financeResponseError(res, error instanceof BankingBusyError ? new FinanceError(503, 'BANKING_BUSY', error.message) : error);
    }
  };
}

const accountId = (req: Request) => bankId(req.params.accountId, 'Bank account');
const statementId = (req: Request) => bankId(req.params.statementId, 'Bank statement');
const rowId = (req: Request) => bankId(req.params.rowId, 'Bank transaction');

router.get('/accounts', route(async (req, res, actor) => {
  // `canClose` tells the UI whether to offer finalize / reopen / withdraw — the caller's Banking → Delete permission.
  res.json({ ...await accounts(actor), canClose: await hasModulePermission(req, 'banking', 'delete') });
}));
router.post('/accounts', route(async (req, res, actor) => res.status(201).json(await saveAccount(actor, req.body)), true));
router.patch('/accounts/:accountId', route(async (req, res, actor) =>
  res.json(await saveAccount(actor, req.body, accountId(req))), true));
router.post('/accounts/:accountId/archive', route(async (req, res, actor) => {
  if (typeof req.body.archived !== 'boolean') throw invalidBank('Choose whether to archive or restore the account.');
  res.json(await changeAccountArchive(actor, accountId(req), req.body.archived));
}, true));
router.get('/accounts/:accountId/statements', route(async (req, res, actor) =>
  res.json(await statements(actor.workspaceId, accountId(req), req.query))));
router.post('/accounts/:accountId/statements/preview', route(async (req, res, actor) => {
  const result = await previewStatement(actor, accountId(req), req.body);
  res.json(result);
}, true));
router.post('/statements/:statementId/commit', route(async (req, res, actor) =>
  res.json(await commitStatement(actor, statementId(req), req.body)), true));
router.post('/statements/:statementId/withdraw', route(async (req, res, actor) =>
  res.json(await withdrawStatement(actor, statementId(req), req.body)), true));
router.get('/transactions', route(async (req, res, actor) =>
  res.json(await bankTransactions(actor.workspaceId, req.query))));
router.get('/transactions/export', route(async (req, res, actor) => {
  const csv = await bankTransactions(actor.workspaceId, req.query, true);
  res.type('text/csv; charset=utf-8').attachment('bank-transactions.csv').send(csv);
}));
router.get('/periods/:statementId', route(async (req, res, actor) => res.json(await periodDetails(actor, statementId(req)))));
router.get('/periods/:statementId/crm-only', route(async (req, res, actor) =>
  res.json(await unmatchedCrmMovements(actor, statementId(req)))));
router.get('/periods/:statementId/report', route(async (req, res, actor) => {
  const report = await periodDetails(actor, statementId(req));
  const basename = `bank-reconciliation-${report.end}-v${report.periodVersion}.json`;
  res.attachment(basename).json(report);
}));
router.get('/periods/:statementId/rows/:rowId/suggestions', route(async (req, res, actor) => {
  const invoiceId = req.query.invoiceId ? bankId(req.query.invoiceId, 'Invoice') : undefined;
  res.json(await suggestions(actor, statementId(req), rowId(req), invoiceId, req.query.combine === 'true'));
}));
router.post('/periods/:statementId/rows/:rowId/decision', route(async (req, res, actor) =>
  res.json(await decideBankRow(actor, statementId(req), rowId(req), req.body)), true));
router.post('/periods/:statementId/decisions/:decisionId/reverse', route(async (req, res, actor) =>
  res.json(await reverseBankDecision(actor, statementId(req), bankId(req.params.decisionId, 'Bank decision'), req.body)), true));
for (const [path, action] of [['open', 'opened'], ['finalize', 'finalized'], ['reopen', 'reopened']] as const) {
  router.post(`/periods/:statementId/${path}`, route(async (req, res, actor) =>
    res.json(await changePeriod(actor, statementId(req), action, req.body)), true));
}

export default router;
