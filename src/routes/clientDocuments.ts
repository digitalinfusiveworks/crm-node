import { Router } from "express";
import { requireWorkspaceUser, requirePermission } from "../middleware/auth";
import { handle } from "../controllers/clientDocuments";
const router = Router();
router.use(
  requireWorkspaceUser,
  requirePermission("contractsProposals", "read"),
);
router.use((req, res, next) => {
  if (req.body == null) req.body = {};
  if (
    ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
    (!req.body || typeof req.body !== "object" || Array.isArray(req.body))
  ) {
    res.status(400).json({
      code: "VALIDATION_ERROR",
      message: "A JSON object body is required.",
    });
    return;
  }
  next();
});
/** @swagger
 * tags:
 *   name: Contracts and Proposals
 *   description: Client-linked documents, immutable signed versions and internal renewal reminders.
 */
router.get("/", handle("list"));
router.get("/summary", handle("summary"));
router.get("/options", handle("options"));
router.post(
  "/",
  requirePermission("contractsProposals", "write"),
  handle("create"),
);
router.get("/:id", handle("detail"));
router.put(
  "/:id",
  requirePermission("contractsProposals", "update"),
  handle("update"),
);
router.get("/:id/versions", handle("versions-list"));
router.get("/:id/versions/:versionId", handle("version-detail"));
router.get("/:id/activity", handle("activity"));
router.get("/:id/reminders", handle("reminders-list"));
router.post(
  "/:id/reminders/:reminderId/retry",
  requirePermission("contractsProposals", "update"),
  handle("reminder-retry"),
);
router.post(
  "/:id/upload-url",
  requirePermission("contractsProposals", "update"),
  handle("upload"),
);
router.post(
  "/:id/files/:fileId/confirm",
  requirePermission("contractsProposals", "update"),
  handle("confirm"),
);
router.post(
  "/:id/files/:fileId/attach",
  requirePermission("contractsProposals", "update"),
  handle("attach"),
);
router.delete(
  "/:id/files/:fileId/link",
  requirePermission("contractsProposals", "update"),
  handle("unlink"),
);
router.get("/:id/files/:fileId/url", handle("download"));
router.get("/:id/signing-preview", handle("signing-preview"));
for (const op of ["record-sent", "record-signature", "versions", "send", "sign-now", "company-sign", "request-signature"])
  router.post(
    `/:id/${op}`,
    requirePermission("contractsProposals", "update"),
    handle(op),
  );
router.put(
  "/:id/reminder-settings",
  requirePermission("contractsProposals", "update"),
  handle("reminders"),
);
for (const op of ["duplicate", "renew"])
  router.post(
    `/:id/${op}`,
    requirePermission("contractsProposals", "write"),
    handle(op),
  );
for (const op of ["archive", "restore"])
  router.post(
    `/:id/${op}`,
    requirePermission("contractsProposals", "delete"),
    handle(op),
  );
router.post(
  "/:id/comments",
  requirePermission("contractsProposals", "update"),
  handle("comment-create"),
);
router.put(
  "/:id/comments/:commentId",
  requirePermission("contractsProposals", "update"),
  handle("comment-update"),
);
router.delete(
  "/:id/comments/:commentId",
  requirePermission("contractsProposals", "update"),
  handle("comment-delete"),
);
export default router;

/**
 * @swagger
 * /api/client-documents:
 *   get:
 *     summary: List documents with filters and pagination
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 *   post:
 *     summary: Create a numbered Draft and its initial version
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/summary:
 *   get:
 *     summary: Accessible document counts and upcoming renewals
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/options:
 *   get:
 *     summary: Client, owner and authorized quotation picker options
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}:
 *   get:
 *     summary: Read a document and available actions
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 *   put:
 *     summary: Edit a mutable Draft with optimistic revision checks
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/versions:
 *   get:
 *     summary: Read version history
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 *   post:
 *     summary: Create an amendment Draft
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/versions/{versionId}:
 *   get:
 *     summary: Read an immutable historical version
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: versionId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/upload-url:
 *   post:
 *     summary: Authorize a version-scoped file upload
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/files/{fileId}/confirm:
 *   post:
 *     summary: Inspect uploaded content and seal the stored bytes
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/files/{fileId}/attach:
 *   post:
 *     summary: Attach a confirmed original or supporting file
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/files/{fileId}/link:
 *   delete:
 *     summary: Remove a mutable Draft file association
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/files/{fileId}/url:
 *   get:
 *     summary: Get an authorized temporary download or preview URL
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: fileId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/record-sent:
 *   post:
 *     summary: Record sending completed outside the CRM
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/record-signature:
 *   post:
 *     summary: Record externally signed evidence and signer metadata
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/reminder-settings:
 *   put:
 *     summary: Replace internal renewal reminder settings
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/reminders:
 *   get:
 *     summary: Read reminder schedule and delivery history
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/reminders/{reminderId}/retry:
 *   post:
 *     summary: Retry an eligible failed reminder
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: reminderId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/duplicate:
 *   post:
 *     summary: Create an independent new Draft
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/renew:
 *   post:
 *     summary: Create a linked renewal Draft
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/archive:
 *   post:
 *     summary: Archive and cancel pending reminders
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/restore:
 *   post:
 *     summary: Restore visibility with reminders disabled
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/activity:
 *   get:
 *     summary: Read paginated audit history
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/comments:
 *   post:
 *     summary: Add an internal comment
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
/**
 * @swagger
 * /api/client-documents/{id}/comments/{commentId}:
 *   put:
 *     summary: Edit your own comment
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 *   delete:
 *     summary: Tombstone your own comment
 *     tags: [Contracts and Proposals]
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       '200': { description: Success (create returns 201) }
 *       '400': { description: Validation failed }
 *       '403': { description: Permission or plan denied }
 *       '409': { description: Revision or lifecycle conflict }
 */
