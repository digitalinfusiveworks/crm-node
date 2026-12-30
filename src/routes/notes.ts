import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { listNotes, getNote, createNote, updateNote, trashNote, restoreNote, deleteNoteForever } from '../controllers/notes';

// Personal notes. No role permission: everyone gets their own, and only their own.
const router = Router();

/**
 * @swagger
 * /api/notes:
 *   get:
 *     summary: Previews of the caller's notes (view=active|archived|trash)
 *     tags: [Notes]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Create a note
 *     tags: [Notes]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/notes/{id}:
 *   get:
 *     summary: Read a note
 *     tags: [Notes]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 *   patch:
 *     summary: Update (send expectedUpdatedAt)
 *     tags: [Notes]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Move to trash
 *     tags: [Notes]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 * /api/notes/{id}/restore:
 *   post:
 *     summary: Restore from trash
 *     tags: [Notes]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 * /api/notes/{id}/permanent:
 *   delete:
 *     summary: Delete for good
 *     tags: [Notes]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 */
router.get('/', requireAuth, listNotes);
router.get('/:id', requireAuth, getNote);
router.post('/', requireAuth, createNote);
router.patch('/:id', requireAuth, updateNote);
router.delete('/:id', requireAuth, trashNote);
router.post('/:id/restore', requireAuth, restoreNote);
router.delete('/:id/permanent', requireAuth, deleteNoteForever);

export default router;
