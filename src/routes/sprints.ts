import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import {
  updateSprint, deleteSprint, startSprint, completeSprint,
  changeSprintScope, sprintBurndown,
} from '../controllers/sprints';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Sprints
 *   description: >
 *     Time-boxed iterations for the IT preset. One active sprint per project,
 *     enforced by a partial unique index rather than app code. Scope changes
 *     made after a sprint starts are recorded, which is what lets the burndown
 *     draw a scope line instead of blaming the team for work added to them.
 */

/**
 * @swagger
 * /api/sprints/{sprintId}:
 *   put:
 *     summary: Edit a sprint
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: sprintId, required: true, schema: { type: string } }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:      { type: string }
 *               goal:      { type: string }
 *               startDate: { type: string, format: date }
 *               endDate:   { type: string, format: date }
 *               capacityPoints: { type: number }
 *               capacityHours:  { type: number }
 *               retrospective:
 *                 type: string
 *                 description: The retro happens whether or not the tool supports it — this is where it lands instead of someone's notebook.
 *     responses:
 *       200: { description: Updated }
 *   delete:
 *     summary: Delete a sprint
 *     description: Its tasks return to the backlog rather than disappearing with it. An active sprint must be completed first.
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: sprintId, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Deleted }
 *       422: { description: Sprint is active }
 */
router.put('/:sprintId',    requireAuth, requirePermission('tasks', 'update'), updateSprint);
router.delete('/:sprintId', requireAuth, requirePermission('tasks', 'delete'), deleteSprint);

/**
 * @swagger
 * /api/sprints/{sprintId}/start:
 *   patch:
 *     summary: Start a sprint
 *     description: >
 *       Writes the committed-scope snapshot the burndown measures against.
 *       Without a baseline taken at start, "remaining vs ideal" has nothing
 *       honest to compare to. 409 if another sprint in the project is active.
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: sprintId, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Started }
 *       409: { description: Another sprint is already active }
 */
router.patch('/:sprintId/start', requireAuth, requirePermission('tasks', 'update'), startSprint);

/**
 * @swagger
 * /api/sprints/{sprintId}/complete:
 *   patch:
 *     summary: Complete a sprint
 *     description: >
 *       `carryOver` is required — incomplete work must go somewhere explicit
 *       (the backlog, or a named next sprint), never silently vanish.
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: sprintId, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [carryOver]
 *             properties:
 *               carryOver:    { type: string, enum: [backlog, next] }
 *               nextSprintId: { type: string, description: Required when carryOver is "next" }
 *     responses:
 *       200: { description: "{ completedTasks, completedPoints, carriedOver, carriedTo }" }
 *       400: { description: carryOver missing or invalid }
 */
router.patch('/:sprintId/complete', requireAuth, requirePermission('tasks', 'update'), completeSprint);

/**
 * @swagger
 * /api/sprints/{sprintId}/scope:
 *   patch:
 *     summary: Add or remove tasks
 *     description: >
 *       The most-used action during planning. On an ACTIVE sprint every change
 *       is appended to `scopeChanges[]` — cheap to record, and it is the first
 *       question asked in every retro: what got added mid-sprint? Subtasks
 *       follow their parent rather than being sprinted separately. Adding a
 *       task that sits in ANOTHER sprint moves it in one call, and if that
 *       sprint is running it records the removal too. A task still in a
 *       COMPLETED sprint is refused (that sprint is history); everything
 *       under a task — stories and their subtasks — moves with it.
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: sprintId, required: true, schema: { type: string } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               add:    { type: array, items: { type: string } }
 *               remove: { type: array, items: { type: string } }
 *     responses:
 *       200: { description: "{ added, removed, addedKeys, removedKeys, scopeTracked, skipped[{ taskId, reason }] } — skipped: lone subtasks (they follow their parent) and tasks still in a completed sprint" }
 *       422: { description: The sprint is already completed }
 */
router.patch('/:sprintId/scope', requireAuth, requirePermission('tasks', 'update'), changeSprintScope);

/**
 * @swagger
 * /api/sprints/{sprintId}/burndown:
 *   get:
 *     summary: Burndown — remaining, ideal AND scope
 *     description: >
 *       A burndown without the scope line quietly blames the team for work
 *       that was added to them. If the sprint was never started there is no
 *       committed baseline, and the response says so rather than silently
 *       substituting current scope.
 *
 *       One point per IST calendar day from the sprint's first day to its
 *       last. Points, hours and items are counted once each: a parent's own
 *       estimate covers its subtasks', and `count` counts work items (not
 *       subtasks) — the same rule as the start snapshot and scope changes.
 *     tags: [Sprints]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path,  name: sprintId, required: true, schema: { type: string } }
 *       - { in: query, name: unit, schema: { type: string, enum: [points, hours, count], default: points } }
 *     responses:
 *       200: { description: "{ baseline, series[{date, remaining, ideal, scope}], scopeChanges }" }
 */
router.get('/:sprintId/burndown', requireAuth, requirePermission('tasks', 'read'), sprintBurndown);

export default router;