import express from 'express';
import { requireAdminPermission } from '../middleware/adminAccess';
import {
  listRules, createRule, updateRule, setRuleStatus, archiveRule, bulkSetRuleStatus, bulkArchiveRules,
  rescanPost, listOpportunities, addOpportunity, rejectOpportunity, skipOpportunity, undoOpportunity,
} from '../controllers/internalLinks.controller';

const router = express.Router();

// Rule Library — guide § 5-7
router.get('/rules', requireAdminPermission('internalLinks', 'read'), listRules);
router.post('/rules', requireAdminPermission('internalLinks', 'write'), createRule);
router.patch('/rules/bulk-status', requireAdminPermission('internalLinks', 'update'), bulkSetRuleStatus);
router.post('/rules/bulk-archive', requireAdminPermission('internalLinks', 'delete'), bulkArchiveRules);
router.put('/rules/:id', requireAdminPermission('internalLinks', 'update'), updateRule);
router.patch('/rules/:id/status', requireAdminPermission('internalLinks', 'update'), setRuleStatus);
router.delete('/rules/:id', requireAdminPermission('internalLinks', 'delete'), archiveRule); // archives, never hard-deletes — guide § 104

// Scanner — guide § Phase 2
router.post('/scan/:postId', requireAdminPermission('internalLinks', 'update'), rescanPost);

// Blog editor panel — guide § Phase 3
router.get('/opportunities/:postId', requireAdminPermission('internalLinks', 'read'), listOpportunities);
router.post('/opportunities/:id/add', requireAdminPermission('internalLinks', 'update'), addOpportunity);
router.post('/opportunities/:id/reject', requireAdminPermission('internalLinks', 'update'), rejectOpportunity);
router.post('/opportunities/:id/skip', requireAdminPermission('internalLinks', 'update'), skipOpportunity);
router.post('/opportunities/:id/undo', requireAdminPermission('internalLinks', 'update'), undoOpportunity);

export default router;
