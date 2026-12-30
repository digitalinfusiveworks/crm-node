import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { listTodos, todoSummary, createTodo, updateTodo, moveTodo, deleteTodo, restoreTodo } from '../controllers/todos';

// Personal to-dos. No role permission: everyone gets their own, and only their own.
const router = Router();

/**
 * @swagger
 * /api/todos:
 *   get:
 *     summary: The caller's to-dos (view=today|upcoming|all|done)
 *     tags: [To-Do]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 *   post:
 *     summary: Add a to-do
 *     tags: [To-Do]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/todos/summary:
 *   get:
 *     summary: Overdue, due today and open counts
 *     tags: [To-Do]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: OK }
 * /api/todos/{id}:
 *   patch:
 *     summary: Edit, complete or reopen
 *     tags: [To-Do]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 *   delete:
 *     summary: Delete (can be undone)
 *     tags: [To-Do]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 * /api/todos/{id}/move:
 *   patch:
 *     summary: Reorder
 *     tags: [To-Do]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 * /api/todos/{id}/restore:
 *   post:
 *     summary: Undo a delete
 *     tags: [To-Do]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: OK }
 */
router.get('/', requireAuth, listTodos);
router.get('/summary', requireAuth, todoSummary);
router.post('/', requireAuth, createTodo);
router.patch('/:id', requireAuth, updateTodo);
router.patch('/:id/move', requireAuth, moveTodo);
router.delete('/:id', requireAuth, deleteTodo);
router.post('/:id/restore', requireAuth, restoreTodo);

export default router;
