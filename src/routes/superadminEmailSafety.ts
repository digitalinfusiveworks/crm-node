import { Router, Request, Response } from 'express';
import EmailSuppression from '../models/EmailSuppression';
import { requireSuperAdmin } from '../middleware/auth';
import { changeWords, cleanWords, currentContentFilter, findBlockedWord, loadContentFilter, saveContentFilter } from '../services/emailContentFilter';

const router = Router();
router.use(requireSuperAdmin);

const run = (label: string, fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
  try { await fn(req, res); } catch (e) { console.error(`[superadmin/email-safety] ${label}`, e); res.status(500).json({ message: 'Something went wrong. Please try again.' }); }
};

/**
 * @swagger
 * /api/superadmin/email-safety/words:
 *   get:
 *     summary: The words that stop an email from being sent (super admin)
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ enabled, words }' }
 *   put:
 *     summary: Replace the blocked words, or switch the filter on or off (super admin)
 *     description: Whole words, any case. A trailing * also matches longer words. Phrases are allowed.
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               enabled: { type: boolean }
 *               words: { type: array, items: { type: string }, example: ['badword', 'scam*', 'send your password'] }
 *     responses:
 *       200: { description: '{ enabled, words }' }
 *       400: { description: Invalid list }
 */
router.get('/words', run('get', async (_req, res) => { await loadContentFilter(); res.json(currentContentFilter()); }));

router.put('/words', run('put', async (req, res) => {
  const b = req.body || {};
  if (b.enabled === undefined && b.words === undefined) { res.status(400).json({ message: 'Send enabled, words or both' }); return; }
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') { res.status(400).json({ message: 'enabled must be true or false' }); return; }
  await loadContentFilter(); // start from what is saved, not from what this process last saw
  const now = currentContentFilter();
  let words = now.words;
  if (b.words !== undefined) {
    const r = cleanWords(b.words);
    if ('error' in r) { res.status(400).json({ message: r.error }); return; }
    words = r.words;
  }
  await saveContentFilter({ enabled: b.enabled ?? now.enabled, words }, userId(req));
  res.json(currentContentFilter());
}));

/**
 * @swagger
 * /api/superadmin/email-safety/words/add:
 *   post:
 *     summary: Add blocked words to the list, keeping the ones already there (super admin)
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [words], properties: { words: { type: array, items: { type: string }, example: ['scam*'] } } }
 *     responses:
 *       200: { description: '{ enabled, words }' }
 *       400: { description: Invalid word }
 * /api/superadmin/email-safety/words/remove:
 *   post:
 *     summary: Remove one blocked word from the list (super admin)
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [word], properties: { word: { type: string, example: 'scam*' } } }
 *     responses:
 *       200: { description: '{ enabled, words }' }
 *       400: { description: The word is not on the list }
 */
const userId = (req: Request): string | null => String((req as any).userId || '') || null;
router.post('/words/add', run('add', async (req, res) => {
  const bad = await changeWords({ add: req.body?.words ?? null }, userId(req));
  if (bad) { res.status(400).json({ message: bad.error }); return; }
  res.json(currentContentFilter());
}));
router.post('/words/remove', run('remove', async (req, res) => {
  const bad = await changeWords({ remove: String(req.body?.word ?? '') }, userId(req));
  if (bad) { res.status(400).json({ message: bad.error }); return; }
  res.json(currentContentFilter());
}));

/**
 * @swagger
 * /api/superadmin/email-safety/words/test:
 *   post:
 *     summary: Check whether a text would be blocked, without sending anything (super admin)
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: '{ blocked, word }' }
 */
router.post('/words/test', run('test', async (req, res) => {
  const word = findBlockedWord(String(req.body?.text ?? ''));
  res.json({ blocked: !!word, word });
}));

/**
 * @swagger
 * /api/superadmin/email-safety/bounced/{address}:
 *   get:
 *     summary: Is this address blocked because it bounced? (super admin)
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     parameters: [{ in: path, name: address, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: '{ blocked, detail, provider, since }' }
 *   delete:
 *     summary: Allow sending to a bounced address again (super admin). SES keeps its own list too; remove it there as well.
 *     tags: [SuperAdmin]
 *     security: [{ BearerAuth: [] }]
 *     parameters: [{ in: path, name: address, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: '{ removed }' }
 */
const address = (req: Request) => String(req.params.address).trim().toLowerCase();
router.get('/bounced/:address', run('bounced', async (req, res) => {
  const s = await EmailSuppression.findOne({ address: address(req) }).lean();
  res.json({ blocked: !!s, detail: s?.detail ?? null, provider: s?.provider ?? null, since: s?.createdAt ?? null });
}));
router.delete('/bounced/:address', run('unblock', async (req, res) => {
  const r = await EmailSuppression.deleteOne({ address: address(req) });
  res.json({ removed: r.deletedCount > 0 });
}));

export default router;
