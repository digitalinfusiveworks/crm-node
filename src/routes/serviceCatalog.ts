import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import {
  createCategory, listCategories, updateCategory, deleteCategory,
  createService, listServices, getService, updateService,
  duplicateService, deleteService, bulkUpdateStatus,
} from '../controllers/serviceCatalog';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: ServiceCatalog
 *   description: >
 *     Service Catalog — the source of selectable services/products for
 *     Quotations and Invoices. First stage of the Quote-to-Cash workflow:
 *     Client Directory → Service Catalog → Quotation → E-Signature →
 *     Invoice → Payment. Quotations/Invoices snapshot price, tax, and
 *     description at creation time; they never re-read a live catalog
 *     document, so catalog edits don't retroactively change past documents.
 */

// ─── Categories ─────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/catalog/categories:
 *   post:
 *     summary: Create a service category
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               displayOrder: { type: number }
 *     responses:
 *       201: { description: Category created }
 *       400: { description: Missing name }
 *       409: { description: A category with this name already exists }
 */
router.post('/categories', requireAuth, requirePermission('catalog', 'write'), createCategory);

/**
 * @swagger
 * /api/catalog/categories:
 *   get:
 *     summary: List service categories (with live service counts)
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [Active, Inactive] }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200: { description: List of categories }
 */
router.get('/categories', requireAuth, requirePermission('catalog', 'read'), listCategories);

/**
 * @swagger
 * /api/catalog/categories/{id}:
 *   put:
 *     summary: Update a service category
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Category updated }
 *       404: { description: Category not found }
 *       409: { description: A category with this name already exists }
 */
router.put('/categories/:id', requireAuth, requirePermission('catalog', 'update'), updateCategory);

/**
 * @swagger
 * /api/catalog/categories/{id}:
 *   delete:
 *     summary: Delete a service category
 *     description: Blocked (409) while any service still references this category — set it to Inactive instead.
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Category deleted }
 *       404: { description: Category not found }
 *       409: { description: Category still in use by one or more services }
 */
router.delete('/categories/:id', requireAuth, requirePermission('catalog', 'delete'), deleteCategory);

// ─── Services ───────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/catalog/services:
 *   post:
 *     summary: Create a catalog service
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, categoryId, unit, basePrice]
 *             properties:
 *               name: { type: string }
 *               sku: { type: string }
 *               categoryId: { type: string }
 *               description: { type: string }
 *               unit: { type: string, example: Hour }
 *               costPrice: { type: number }
 *               basePrice: { type: number }
 *               taxRatePercent: { type: number, example: 18 }
 *               discountType: { type: string, enum: [percentage, amount] }
 *               discountValue: { type: number }
 *               duration: { type: string }
 *               internalNotes: { type: string }
 *     responses:
 *       201: { description: Service created }
 *       400: { description: Validation error }
 *       409: { description: A service with this SKU already exists }
 */
router.post('/services', requireAuth, requirePermission('catalog', 'write'), createService);

/**
 * @swagger
 * /api/catalog/services:
 *   get:
 *     summary: List/search/filter catalog services
 *     description: >
 *       Pass activeOnly=true for a quotation/invoice line-item picklist —
 *       only Active services are returned. Without it, the admin list view
 *       returns everything except Archived by default (or pass status
 *       explicitly for Active/Inactive/Archived).
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: categoryId
 *         schema: { type: string }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [Active, Inactive, Archived] }
 *       - in: query
 *         name: activeOnly
 *         schema: { type: string, enum: ["true"] }
 *       - in: query
 *         name: minPrice
 *         schema: { type: number }
 *       - in: query
 *         name: maxPrice
 *         schema: { type: number }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [name, basePrice, createdAt] }
 *       - in: query
 *         name: sortDir
 *         schema: { type: string, enum: [asc, desc] }
 *       - in: query
 *         name: page
 *         schema: { type: number }
 *       - in: query
 *         name: limit
 *         schema: { type: number }
 *     responses:
 *       200: { description: Paginated list of services }
 */
router.get('/services', requireAuth, requirePermission('catalog', 'read'), listServices);

/**
 * @swagger
 * /api/catalog/services/{id}:
 *   get:
 *     summary: Get a single service (detail view, includes price history)
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Service detail }
 *       404: { description: Service not found }
 */
router.get('/services/:id', requireAuth, requirePermission('catalog', 'read'), getService);

/**
 * @swagger
 * /api/catalog/services/{id}:
 *   put:
 *     summary: Update a catalog service
 *     description: Appends a price-history entry automatically when basePrice or costPrice changes.
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Service updated }
 *       400: { description: Validation error }
 *       404: { description: Service not found }
 *       409: { description: A service with this SKU already exists }
 */
router.put('/services/:id', requireAuth, requirePermission('catalog', 'update'), updateService);

/**
 * @swagger
 * /api/catalog/services/{id}/duplicate:
 *   post:
 *     summary: Duplicate a service (creates an Inactive copy for review, without SKU)
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201: { description: Duplicate created }
 *       404: { description: Service not found }
 */
router.post('/services/:id/duplicate', requireAuth, requirePermission('catalog', 'write'), duplicateService);

/**
 * @swagger
 * /api/catalog/services/bulk-status:
 *   patch:
 *     summary: Bulk activate/deactivate/archive services
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ids, status]
 *             properties:
 *               ids: { type: array, items: { type: string } }
 *               status: { type: string, enum: [Active, Inactive, Archived] }
 *     responses:
 *       200: { description: Services updated }
 *       400: { description: Validation error }
 */
router.patch('/services/bulk-status', requireAuth, requirePermission('catalog', 'update'), bulkUpdateStatus);

/**
 * @swagger
 * /api/catalog/services/{id}:
 *   delete:
 *     summary: Archive a service (soft delete)
 *     description: >
 *       Never hard-deletes — sets status to 'Archived' so quotations/invoices
 *       that already reference this service keep resolving.
 *     tags: [ServiceCatalog]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Service archived }
 *       404: { description: Service not found }
 */
router.delete('/services/:id', requireAuth, requirePermission('catalog', 'delete'), deleteService);

export default router;