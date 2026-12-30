/**
 * Process entry point â€” bootstrap ONLY.
 *
 * The Express app (middleware, security guards, every route) is built in
 * ./app.ts and imported here, so production serves exactly what the tests
 * exercise. Do NOT add middleware or routes in this file: put them in app.ts.
 * This file only validates the environment, connects to MongoDB, seeds data,
 * starts the cron jobs and listens.
 */
import { backfillCreditModes } from "./services/leaveAccrualService";
import app, { configuredOrigins } from "./app";
import { apiDocsEnabled } from "./config/swagger";
import { startSalesTargetFinalization } from "./services/salesTargetMetrics";
import { startPerformanceReminders } from "./jobs/performanceReminders";
import {startRecruitmentReminders} from './jobs/recruitmentReminders';
import { initializeBrandAssets } from './models/BrandAssetEvent';
import { startBrandAssetCleanup } from './jobs/brandAssetCleanup';
import { initializeClientDocuments } from './models/ClientDocument';
import { startClientContractReminders } from './jobs/clientContractReminders';
import { startClientDocumentCleanup } from './jobs/clientDocumentCleanup';
import http from "http";
import { connectDB } from "./config/db";
import { assertEnv } from "./config/envCheck";
import { initSocket } from "./realtime/socket";
import { seedModules } from "./config/modules";
import { seedSuperAdmin } from "./config/superadmin";
import { initializeMeetings } from "./jobs/meetingReminders";
import { initializeFieldSales } from "./jobs/fieldSalesReminders";
import { startBlogSchedulerJob } from "./jobs/blogScheduler";
import { startSeoVisibilityJob } from "./jobs/seoVisibility";
import { startSeoAuditJobs } from "./jobs/seoAudit";
import { seedSystemPopupTemplates } from "./services/popupFormService";
import { startPopupCampaignJob } from "./jobs/popupCampaigns";
import { startMarketingJobs } from "./services/marketing/marketingJobs";
import { startAutoCheckoutJob } from "./jobs/autoCheckout";
import { startLeaveBalanceResetJob } from "./jobs/leaveBalanceReset";
import { startLeaveAccrualJob } from "./jobs/leaveAccrual";
import { runLeaveBalanceRepair, startLeaveBalanceRepairJob } from "./jobs/leaveBalanceRepair";
import { startLeaveAutoDeductionJob } from "./jobs/leaveAutoDeduction";
import { startLeaveApprovalReminderJob } from "./jobs/leaveApprovalReminders";
import { startQuotationExpiryJob } from "./jobs/expireQuotations";
import { startInvoiceOverdueJob } from "./jobs/overdueInvoices";
import { startFollowUpReminderJob } from "./jobs/followUpReminders";
import { startScheduledFollowUpJob } from "./jobs/scheduledFollowUps";
import { startProjectManagementJobs } from "./jobs/projectJobs";
import { startUtilityJobs } from "./jobs/utilityJobs";
import { ensureSprintIndexes, syncAllProjectTeams } from "./services/projectTeams";
import { startEmailOutboxWorker } from "./jobs/emailOutboxWorker";
import { startContentFilterRefresh } from "./services/emailContentFilter";
import { startAutomationWorker } from "./jobs/automationWorker";
import { startAppointmentReminderJob } from "./jobs/appointmentReminders";
import { startReferralAttributionRetryJob } from "./jobs/referralAttributionRetry";
import { startPartnerBillingRetryJob } from "./jobs/partnerBillingRetry";
import { startBillingJobs } from "./jobs/billingJobs";
import { seedPlans } from "./services/entitlementService";
import { seedModules as seedBillingModules } from "./services/payments/catalogService";
import { migrateLegacyBilling } from "./services/payments/legacyMigration";
import { syncRunningTrials } from "./services/payments/trialService";
import { backfillEarnedLeaveTypes } from "./controllers/leave";
import { backfillEmployeeFlag } from "./services/employeeBackfill";
import dotenv from "dotenv";
import { recordProcessError, installCronLogging } from "./services/errorLogService";
import { jobsEnabled } from "./config/jobs";

dotenv.config();
assertEnv();
installCronLogging(); // logs failures of every cron.schedule() job to the ErrorLog collection

// Node's default for both is to crash; keep that (pm2/docker restarts us) but write the row first.
process.on("unhandledRejection", async (reason) => {
  console.error("[unhandledRejection]", reason);
  await Promise.race([recordProcessError("unhandledRejection", reason), new Promise((r) => setTimeout(r, 2000))]);
  process.exit(1);
});
process.on("uncaughtException", async (err) => {
  console.error("[uncaughtException]", err);
  await Promise.race([recordProcessError("uncaughtException", err, "fatal"), new Promise((r) => setTimeout(r, 2000))]);
  process.exit(1);
});

const PORT = process.env.PORT || 5000;

// Wrap in a plain http.Server so Socket.io can attach to the same port as Express.
const server = http.createServer(app);
initSocket(server);

// Start
connectDB().then(async () => {
  await initializeClientDocuments();
  await initializeBrandAssets();
  await seedModules();
  await initializeFieldSales();
  await initializeMeetings();
  await seedSuperAdmin();
  await seedPlans();
  await seedBillingModules();
  await migrateLegacyBilling()
    .then((log) => { if (log.length) console.log(log.join("\n")); })
    .catch((err) => console.error("[billing-migration] failed", err));
  await syncRunningTrials("system:startup")
    .then((n) => { if (n) console.log(`[trial] applied the free-trial settings to ${n} running trial(s)`); })
    .catch((err) => console.error("[trial] settings sync failed", err));
  await backfillEarnedLeaveTypes();
  await backfillCreditModes(); // before any balance is created or credited
  await runLeaveBalanceRepair(); // heal any missing leave balances before the accrual job starts
  await backfillEmployeeFlag();
  await seedSystemPopupTemplates();
  await startContentFilterRefresh(); // blocked words: every process that can send email needs them
  const runJobs = jobsEnabled();
  if (runJobs) {
    startAutoCheckoutJob();
    startLeaveBalanceResetJob();
    startLeaveBalanceRepairJob();
    startLeaveAccrualJob();
    startLeaveAutoDeductionJob();
    startLeaveApprovalReminderJob();
    startQuotationExpiryJob();
    startInvoiceOverdueJob();
    startFollowUpReminderJob();
    startSalesTargetFinalization();
    startRecruitmentReminders();
    startPerformanceReminders();
    startClientContractReminders();
    startClientDocumentCleanup();
    startBrandAssetCleanup();
    startScheduledFollowUpJob();
    startUtilityJobs(); // to-do reminders, trash purge
    startProjectManagementJobs();
  } else {
    console.log("[jobs] RUN_JOBS=false: scheduled jobs and workers are off in this process");
  }
  await ensureSprintIndexes();
  await syncAllProjectTeams();

  if (runJobs) {
    startEmailOutboxWorker();
    startAutomationWorker(); // CRM Automation: due workflow steps, campaign batches, time-based triggers
    startAppointmentReminderJob(); // 8 AM + 1-hour-before reminder emails to appointment bookers
    startReferralAttributionRetryJob();
    startPartnerBillingRetryJob();
    startBillingJobs();
    startPopupCampaignJob();
    startMarketingJobs(); // publishing, webhooks, WhatsApp campaigns, automation, insights (MARKETING_JOBS_DISABLED=true to switch off)
    startBlogSchedulerJob(); // publishes scheduled blog posts when their time comes
    startSeoVisibilityJob(); // keeps sitemap.xml / robots.txt / llms.txt fresh (event-driven + daily reconcile)
    startSeoAuditJobs(); // SEO audit worker, schedules and reminders (SEO_AUDIT_WORKER_DISABLED=true to switch off)
  }

  server.listen(PORT, async () => {
    const url = `http://localhost:${PORT}/api-docs`;
    console.log(`Server running on port ${PORT}`);
    if (apiDocsEnabled()) console.log(`Swagger UI â†’ ${url}`);
    console.log(
      `CORS origins â†’ ${configuredOrigins.length ? configuredOrigins.join(", ") : "localhost/127.0.0.1 only"}`,
    );

    if (process.env.NODE_ENV !== "production" && apiDocsEnabled()) {
      const { default: open } = await import("open");
      setTimeout(() => open(url), 500);
    }
  });
});

export default app;
