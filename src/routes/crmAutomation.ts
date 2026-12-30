import { Router } from 'express';
import { requireAuth, requirePermission } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import * as c from '../controllers/crmAutomation';

/**
 * CRM Automation & Engagement — /api/crm-automation
 * Permissions (module keys; owner and Admin-level members always pass):
 *   crmAutomation              read = view workflows & reports · write = create · update = edit/pause · delete = archive
 *   crmAutomationActivate      write = activate / resume a workflow
 *   crmAutomationCampaigns     email + WhatsApp campaigns
 *   crmAutomationTemplates     message templates
 *   crmAutomationIntegrations  channel settings + suppression list
 *   crmAutomationLogs          read = message history, runs, lead timeline
 */
const router = Router();
router.use(requireAuth);

const sendLimit = rateLimit({ windowMs: 60_000, max: 20, name: 'crm-automation-send', code: 'RATE_LIMITED', message: 'Too many send requests. Please wait a minute.', key: (req) => `u:${(req as any).userId}` });
const P = requirePermission;

router.get('/meta', P('crmAutomation', 'read'), c.meta);
router.get('/options', P('crmAutomation', 'read'), c.options);
router.get('/overview', P('crmAutomation', 'read'), c.overview);
router.get('/analytics', P('crmAutomation', 'read'), c.analytics);

router.get('/workflows', P('crmAutomation', 'read'), c.listWorkflows);
router.post('/workflows', P('crmAutomation', 'write'), c.createWorkflow);
router.get('/workflows/:id', P('crmAutomation', 'read'), c.getWorkflow);
router.put('/workflows/:id', P('crmAutomation', 'update'), c.updateWorkflow);
router.post('/workflows/:id/validate', P('crmAutomation', 'read'), c.validateWorkflow);
router.post('/workflows/:id/test', P('crmAutomation', 'update'), c.testWorkflow);
router.post('/workflows/:id/activate', P('crmAutomationActivate', 'write'), c.activateWorkflow);
router.post('/workflows/:id/pause', P('crmAutomation', 'update'), c.pauseWorkflow);
router.post('/workflows/:id/duplicate', P('crmAutomation', 'write'), c.duplicateWorkflow);
router.post('/workflows/:id/archive', P('crmAutomation', 'delete'), c.archiveWorkflow);
router.post('/recipes/:key/use', P('crmAutomation', 'write'), c.useRecipe);
router.get('/records/search', P('crmAutomation', 'update'), c.searchRecords);

router.get('/executions', P('crmAutomationLogs', 'read'), c.listExecutions);
router.get('/executions/:id', P('crmAutomationLogs', 'read'), c.getExecution);
router.post('/executions/:id/stop', P('crmAutomation', 'update'), c.stopExecution);
router.get('/history', P('crmAutomationLogs', 'read'), c.listHistory);
router.get('/history/export', P('crmAutomationLogs', 'read'), c.exportHistory);
router.get('/timeline', P('crmAutomationLogs', 'read'), c.getTimeline);

router.get('/templates', P('crmAutomationTemplates', 'read'), c.listTemplates);
router.get('/templates/starter', P('crmAutomationTemplates', 'read'), c.starterTemplates);
router.post('/templates/starter/install', P('crmAutomationTemplates', 'write'), c.installStarters);
router.get('/templates/whatsapp-sources', P('crmAutomationTemplates', 'read'), c.whatsappSources);
router.post('/templates', P('crmAutomationTemplates', 'write'), c.createTemplate);
router.put('/templates/:id', P('crmAutomationTemplates', 'update'), c.updateTemplate);
router.post('/templates/:id/archive', P('crmAutomationTemplates', 'delete'), c.archiveTemplate);
router.post('/templates/:id/duplicate', P('crmAutomationTemplates', 'write'), c.duplicateTemplate);
router.post('/templates/:id/preview', P('crmAutomationTemplates', 'read'), c.previewTemplate);
router.post('/templates/:id/test-email', P('crmAutomationTemplates', 'update'), sendLimit, c.testTemplateEmail);

router.get('/campaigns', P('crmAutomationCampaigns', 'read'), c.listCampaigns);
router.post('/campaigns', P('crmAutomationCampaigns', 'write'), c.createCampaign);
router.post('/campaigns/preview-audience', P('crmAutomationCampaigns', 'read'), c.previewAudience);
router.get('/campaigns/:id', P('crmAutomationCampaigns', 'read'), c.getCampaign);
router.put('/campaigns/:id', P('crmAutomationCampaigns', 'update'), c.updateCampaign);
router.delete('/campaigns/:id', P('crmAutomationCampaigns', 'delete'), c.deleteCampaign);
router.post('/campaigns/:id/preview', P('crmAutomationCampaigns', 'read'), c.previewCampaign);
router.post('/campaigns/:id/send', P('crmAutomationCampaigns', 'write'), sendLimit, c.sendCampaign);
router.post('/campaigns/:id/cancel', P('crmAutomationCampaigns', 'update'), c.cancelCampaign);

router.get('/integrations', P('crmAutomationIntegrations', 'read'), c.getIntegrations);
router.get('/suppressions', P('crmAutomationIntegrations', 'read'), c.listSuppressions);
router.post('/suppressions', P('crmAutomationIntegrations', 'write'), c.addSuppression);
router.delete('/suppressions/:id', P('crmAutomationIntegrations', 'delete'), c.removeSuppression);

export default router;
