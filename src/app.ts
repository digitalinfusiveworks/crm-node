/**
 * Express application — middleware + routes only.
 *
 * Deliberately has no side effects on import (no DB connection, no seeding,
 * no cron jobs, no listen()) so tests (Jest + Supertest, Playwright's e2e
 * server) load the exact production app. Bootstrap lives in src/index.ts.
 */
import performanceRoutes from "./routes/performance";
import recruitmentRoutes from './routes/recruitment';
import brandAssetsRoutes from './routes/brandAssets';
import clientDocumentsRoutes from './routes/clientDocuments';
import express from "express";
import cors, { CorsOptions } from "cors";
import helmet from "helmet";
import morgan from "morgan";
import dotenv from "dotenv";
import authRoutes from "./routes/auth";
import teamRoutes from "./routes/team";
import roleRoutes from "./routes/role";
import modulesRoutes from "./routes/modules";
import shiftRoutes from "./routes/shift";
import attendanceRoutes from "./routes/attendance";
import leaveRoutes from "./routes/leave";
import holidayRoutes from "./routes/holidays";
import policyRoutes from "./routes/policy";
import superadminRoutes from "./routes/superadmin";
import accountManagerRoutes from "./routes/accountManager";
import superadminAffiliateRoutes from "./routes/superadminAffiliate";
import supportTicketRoutes from "./routes/supportTicket";
import hireServiceRoutes from "./routes/hireService.routes";
import leadsRoutes from "./routes/leads";
import dealsRoutes from "./routes/deals";
import salesTargetsRoutes from "./routes/salesTargets";
import fieldSalesRoutes from "./routes/fieldSales";
import meetingsRoutes from "./routes/meetings";
import publicMeetingsRoutes from "./routes/meetingsPublic";
import clientsRoutes from "./routes/clients";
import employeesRoutes from "./routes/employees";
import onboardingRoutes from "./routes/onboarding";
import projectsRoutes from "./routes/projects";
import boardsRoutes from "./routes/boards";
import tasksRoutes from "./routes/tasks";
import sprintsRoutes from "./routes/sprints";
import timeLogsRoutes from "./routes/timeLogs";
import todosRoutes from './routes/todos';
import notesRoutes from './routes/notes';
import timesheetRoutes from './routes/timesheet';
import commentsRoutes from "./routes/comments";
import viewsRoutes from "./routes/views";
import filesRoutes from "./routes/files";
import formsRoutes from "./routes/forms";
import publicFormsRoutes from "./routes/publicForms";
import appointmentFormRoutes from "./routes/appointmentForms";
import publicAppointmentFormRoutes from "./routes/publicAppointmentForms";
import searchRoutes from "./routes/search";
import notificationRoutes from "./routes/notification";
import glossaryRoutes from "./routes/glossary";
import guideRoutes from "./routes/guides";
import mediaRoutes from "./routes/media";
import superadminNotificationRoutes from "./routes/superadminNotification";
import adminStaffRoutes from "./routes/adminStaff";
import emailNotificationRoutes from "./routes/emailNotifications";
import emailVerificationRoutes from "./routes/emailVerification";
import superadminEmailCreditRoutes from "./routes/superadminEmailCredits";
import superadminEmailSafetyRoutes from "./routes/superadminEmailSafety";
import emailWebhookRoutes from "./routes/emailWebhooks";
import blogRoutes from "./routes/blog";
import internalLinksRoutes from "./routes/internalLinks";
import seoAuditRoutes from "./routes/seoAudit";
import sitemapRoutes from "./routes/sitemap";
import kbAdminRoutes from "./routes/knowledgeBaseAdmin";
import kbReaderRoutes, { knowledgeBasePages } from "./routes/knowledgeBaseReader";
import seoVisibilityRoutes from "./routes/seoVisibility";
import blogSeoRoutes from "./routes/blogSeo";
import serviceCatalogRoutes from "./routes/serviceCatalog";
import quotationsRoutes from "./routes/quotations";
import publicQuotationsRoutes from "./routes/publicQuotations";
import publicDocumentSigningRoutes from "./routes/publicDocumentSigning";
import invoicesRoutes from "./routes/invoices";
import financeRoutes from "./routes/finance";
import publicInvoicesRoutes from "./routes/publicInvoices";
import contactInquiryRoutes from "./routes/contactInquiry";
import womenApplicationRoutes from "./routes/womenApplication";
import demoRequestRoutes from "./routes/demoRequest";
import expenseCategoriesRoutes from "./routes/expenseCategories";
import expenseVendorsRoutes from "./routes/expenseVendors";
import expensePoliciesRoutes from "./routes/expensePolicies";
import expensesRoutes from "./routes/expenses";
import payrollConfigRoutes from "./routes/payrollConfig";
import salaryComponentsRoutes from "./routes/salaryComponents";
import salaryStructuresRoutes from "./routes/salaryStructures";
import employeeSalaryRoutes from "./routes/employeeSalary";
import payrollRunsRoutes from "./routes/payrollRuns";
import payslipsRoutes from "./routes/payslips";
import loansRoutes from "./routes/loans";
import statutoryRulesRoutes from "./routes/statutoryRules";
import taxDeclarationsRoutes from "./routes/taxDeclarations";
import form16Routes from "./routes/form16";
import reportsRoutes from "./routes/reports";
import payrollExportsRoutes from "./routes/payrollExports";
import jobsRoutes from "./routes/jobs";
import payrollAuditRoutes from "./routes/payrollAudit";
import popupFormsRoutes from "./routes/popupForms";
import marketingRoutes from "./routes/marketing";
import crmAutomationRoutes from "./routes/crmAutomation";
import publicAutomationRoutes from "./routes/publicAutomation";
import { webhookRoutes as marketingWebhookRoutes, oauthCallbackRoutes as marketingOAuthCallbackRoutes, metricsRoutes as marketingMetricsRoutes } from "./routes/marketingPublic";
import publicPopupFormsRoutes from "./routes/publicPopupForms";
import billingRoutes from "./routes/billing";
import pricingPublicRoutes from "./routes/pricingPublic";
import siteDirectoryRoutes from "./routes/siteDirectory";
import superadminBillingRoutes from "./routes/superadminBilling";
import paymentWebhookRoutes from "./routes/paymentWebhooks";
import { planGate } from "./middleware/planGate";
import { captureServerErrors, errorHandler } from "./middleware/errorLogger";
import errorLogsRoutes from "./routes/errorLogs";
import { blockMongoOperators } from "./middleware/blockMongoOperators";
import swaggerUi from "swagger-ui-express";
import { swaggerSpec, apiDocsEnabled } from "./config/swagger";

dotenv.config();

const app = express();
// Browser origins allowed to call this API. Set per environment with
// CORS_ORIGINS (comma-separated), so promoting main -> stage -> Prod never
// overwrites another environment's list. Without it, the defaults below apply.
// Production: https://cubigent.com,https://www.cubigent.com,https://apps.cubigent.com,https://admin.cubigent.com
const DEFAULT_ORIGINS = [
  "https://cubigent.com",
  "https://www.cubigent.com",
  "https://apps.cubigent.com",
  "https://admin.cubigent.com",
  "https://crm.keywordsfly.com",
  "https://admin.keywordsfly.com",
];
export const configuredOrigins = (process.env.CORS_ORIGINS?.trim()
  ? process.env.CORS_ORIGINS.split(",")
  : DEFAULT_ORIGINS
)
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const allowedOrigins = new Set(configuredOrigins);
const allowedOriginPatterns = [/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i];

const isAllowedOrigin = (origin: string) => {
  return (
    allowedOrigins.has(origin) ||
    allowedOriginPatterns.some((pattern) => pattern.test(origin))
  );
};

const corsOptions: CorsOptions = {
  origin(origin, callback) {
    if (!origin) {
      callback(null, true);
      return;
    }

    if (isAllowedOrigin(origin)) {
      callback(null, true);
      return;
    }

    console.warn(`CORS blocked origin: ${origin}`);
    callback(new Error("Not allowed by CORS"));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Origin",
    "X-Requested-With",
    "Content-Type",
    "Accept",
    "Authorization",
    "X-Pricing-Session",
    "Idempotency-Key",
    "If-Match",
  ],
  exposedHeaders: ["X-Request-Id"],
  credentials: true,
  optionsSuccessStatus: 204,
};

// Behind nginx / a load balancer: make req.ip the visitor's address so the
// per-IP rate limiters work. Set TRUST_PROXY=0 if exposed directly.
app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));

// Logs every >= 500 response to the ErrorLog collection. Must stay first so webhooks / public routes are covered too.
app.use(captureServerErrors);

// Express 5 re-parses req.query on every access, so assignments like
// `(req.query as any).projectId = id` are silently lost. Board, backlog,
// Gantt and Gantt-export depend on that, so snapshot it as a writable own
// property once per request.
app.use((req, _res, next) => {
  Object.defineProperty(req, "query", { value: { ...req.query }, writable: true, configurable: true, enumerable: true });
  next();
});

// Email provider events (SES through SNS, Brevo): bounces, complaints, delivery. Reads its own raw body, so before any JSON parser.
app.use("/api/webhooks", emailWebhookRoutes);

// Payment gateway webhooks (Razorpay, Cashfree, PayPal + the legacy
// /api/webhooks/razorpay URL) need the exact raw bytes for their signatures,
// so they are mounted before any JSON body parser.
app.use("/api/webhooks", express.raw({ type: "*/*", limit: "1mb" }), paymentWebhookRoutes);

// Marketing provider webhooks (Meta / WhatsApp): the signature is over the exact raw bytes, so this precedes every JSON parser.
app.use(["/api/v1/marketing/webhooks", "/api/v1/webhooks"], express.raw({ type: "*/*", limit: "1mb" }), marketingWebhookRoutes);

// Swagger FIRST — before helmet so CSP never blocks it. Off in production unless ENABLE_API_DOCS=true.
if (apiDocsEnabled()) app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
// Email unsubscribe link (signed token; GET confirms, POST unsubscribes).
app.use("/api/public/automation", publicAutomationRoutes);
app.use(
  "/api/public/forms",
  cors({ origin: true, methods: ["GET", "POST", "OPTIONS"] }),
  express.json(),
  blockMongoOperators,
  publicFormsRoutes,
);

app.use(
  "/api/public/appointment-forms",
  cors({ origin: true, methods: ["GET", "POST", "OPTIONS"] }),
  express.json(),
  blockMongoOperators,
  publicAppointmentFormRoutes,
);

app.use(
  ["/api/public/popup-forms", "/api/v1/public/popup-forms"],
  cors({ origin: true, methods: ["GET", "POST", "OPTIONS"], maxAge: 86400 }),
  express.json({ limit: "100kb" }),
  express.text({ type: "text/plain", limit: "100kb" }),
  blockMongoOperators,
  publicPopupFormsRoutes,
);

// Public pricing calculator ("Build your plan") — no login, called from the marketing site.
app.use(
  ["/api/v1/pricing", "/api/public/pricing"],
  cors({ origin: true, methods: ["GET", "POST", "PUT", "OPTIONS"], allowedHeaders: ["Content-Type", "X-Pricing-Session"], maxAge: 86400 }),
  express.json({ limit: "20kb" }),
  blockMongoOperators,
  pricingPublicRoutes,
);

// Public site directory for the website's /sitemap page — read-only, no login.
app.use("/api/public/sitemap", cors({ origin: true, methods: ["GET", "OPTIONS"], maxAge: 86400 }), siteDirectoryRoutes);

app.use(
  "/api/v1/public/meetings",
  cors({ origin: true, methods: ["GET", "POST", "OPTIONS"], allowedHeaders: ["Content-Type", "Idempotency-Key"], maxAge: 86400 }),
  express.json({ limit: "50kb" }),
  blockMongoOperators,
  publicMeetingsRoutes,
);

// Security middleware (applied to all other routes)
app.use(helmet());
app.use((req, res, next) => {
  if (req.headers["access-control-request-private-network"] === "true") {
    res.setHeader("Access-Control-Allow-Private-Network", "true");
  }

  next();
});
app.options(/.*/, cors(corsOptions));
app.use(cors(corsOptions));
// Request logging is noisy in automated test runs — silence it there.
if (process.env.NODE_ENV !== "test") app.use(morgan("dev"));
app.use(["/api/blog", "/api/glossary"], express.json({ limit: "5mb" }));
// Performance enrollment sends an explicit roster of up to 5,000 employee IDs.
app.use("/api/performance", express.json({ limit: "512kb" }));
app.use("/api/superadmin/kb", express.json({ limit: "2mb" }));
app.use("/api/finance/banking", express.json({ limit: "1mb" }));
// Notes hold up to 200 KB of HTML; leave room for JSON escaping.
app.use("/api/notes", express.json({ limit: "512kb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Express 5 leaves req.body undefined when a request has no body; handlers destructure it, so default to {} (D-17).
app.use((req, _res, next) => { if (req.body === undefined || req.body === null) req.body = {}; next(); });
// Reject MongoDB operator keys ($ne, $gt, ...) in any body / query string (CVE-2026-125119 hardening).
app.use(blockMongoOperators);
app.use("/", sitemapRoutes);
app.use("/", knowledgeBasePages);
// /blog/:slug as the frontend page with per-post SEO tags (only reached if the proxy forwards it here)
app.use("/", blogSeoRoutes);

// Root: the docs when they are on, otherwise a bare status (nothing about the API is listed).
app.get("/", (_req, res) => (apiDocsEnabled() ? res.redirect("/api-docs") : res.json({ status: "ok" })));

// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Plan feature gating by URL (config/plans.ts › FEATURES). No-op until
// ENFORCE_PLAN_LIMITS=true. Must sit before the module routers.
app.use(planGate);

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/superadmin/billing", superadminBillingRoutes);
app.use("/api/team", teamRoutes);
app.use("/api/roles", roleRoutes);
app.use("/api/modules", modulesRoutes);
app.use("/api/shifts", shiftRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/leaves", leaveRoutes);
app.use("/api/holidays", holidayRoutes);
app.use("/api/policies", policyRoutes);
// Before the generic /api/superadmin routers so nothing there can shadow it.
app.use("/api/superadmin/error-logs", errorLogsRoutes);
app.use("/api/superadmin/kb", kbAdminRoutes);
app.use("/api/kb", kbReaderRoutes);
app.use("/api/superadmin", superadminRoutes);
app.use("/api/superadmin", accountManagerRoutes);
app.use("/api/support-tickets", supportTicketRoutes);
app.use("/api/hire-services", hireServiceRoutes);
app.use("/api/leads", leadsRoutes);
app.use("/api/crm-automation", crmAutomationRoutes);
app.use("/api/deals", dealsRoutes);
app.use("/api/sales-targets", salesTargetsRoutes);
app.use("/api/field-sales", fieldSalesRoutes);
app.use("/api/v1/meetings", meetingsRoutes);
app.use("/api/clients", clientsRoutes);
app.use("/api/client-documents", clientDocumentsRoutes);
app.use("/api/brand-assets", brandAssetsRoutes);
app.use("/api/recruitment", recruitmentRoutes);
app.use("/api/performance", performanceRoutes);
app.use("/api/employees", employeesRoutes);
app.use("/api/onboarding", onboardingRoutes);
app.use("/api/payroll/runs", payrollRunsRoutes); 
app.use("/api/payroll", payrollConfigRoutes);
app.use("/api/salary-components", salaryComponentsRoutes);
app.use("/api/salary-structures", salaryStructuresRoutes);
app.use("/api", employeeSalaryRoutes);
app.use("/api/payslips", payslipsRoutes);
app.use("/api/loans", loansRoutes);
app.use("/api/payroll/statutory", statutoryRulesRoutes);
app.use("/api/tax-declarations", taxDeclarationsRoutes);
app.use("/api/form16", form16Routes);
app.use("/api/reports", reportsRoutes);
app.use("/api/payroll/exports", payrollExportsRoutes);
app.use("/api/jobs", jobsRoutes);
app.use("/api/payroll/audit", payrollAuditRoutes);
app.use("/api/projects", projectsRoutes);
app.use("/api/projects", boardsRoutes);
app.use("/api/tasks", tasksRoutes);
app.use("/api/sprints", sprintsRoutes);
app.use("/api/time-logs", timeLogsRoutes);
app.use("/api/comments", commentsRoutes);
app.use("/api/todos", todosRoutes);
app.use("/api/notes", notesRoutes);
app.use("/api/timesheet", timesheetRoutes);
app.use("/api/views", viewsRoutes);
app.use("/api/files", filesRoutes);
app.use("/api/catalog", serviceCatalogRoutes);
app.use("/api/quotations", quotationsRoutes);
app.use("/api/public/quotations", publicQuotationsRoutes);
app.use("/api/public/document-signing", publicDocumentSigningRoutes);
app.use("/api/invoices", invoicesRoutes);
app.use("/api/finance", financeRoutes);
app.use("/api/public/invoices", publicInvoicesRoutes);
app.use("/api/contact-inquiries", contactInquiryRoutes);
app.use("/api/women-applications", womenApplicationRoutes);
app.use("/api/demo-requests", demoRequestRoutes);
app.use("/api/expense-categories", expenseCategoriesRoutes);
app.use("/api/expense-vendors", expenseVendorsRoutes);
app.use("/api/expense-policies", expensePoliciesRoutes);
app.use("/api/expenses", expensesRoutes);
app.use("/api/forms", formsRoutes);
app.use(["/api/popup-forms", "/api/v1/popup-forms"], popupFormsRoutes);
// Marketing. The OAuth callback is public (browser redirect; the single-use state is the credential) and must precede the authenticated router.
app.use("/api/v1/marketing/integrations", marketingOAuthCallbackRoutes);
app.use("/api/v1/marketing/metrics", marketingMetricsRoutes); // token-protected, off unless MARKETING_METRICS_TOKEN is set
app.use("/api/v1/marketing", marketingRoutes);
app.use("/api/glossary", glossaryRoutes);
// Training videos (website /guide) and blog / glossary cover images.
app.use("/api/guides", guideRoutes);
app.use("/api/media", mediaRoutes);

app.use("/api/appointment-forms", appointmentFormRoutes);
app.use("/api/search", searchRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/superadmin/notifications", superadminNotificationRoutes);
app.use("/api/superadmin/staff", adminStaffRoutes);
// Affiliate program console for crm-admin (proxied to the partner service).
app.use("/api/superadmin/affiliate", superadminAffiliateRoutes);
app.use("/api/superadmin/email-credits", superadminEmailCreditRoutes);
app.use("/api/superadmin/email-safety", superadminEmailSafetyRoutes);
app.use("/api/email-notifications", emailNotificationRoutes);
app.use("/api/email-verification", emailVerificationRoutes);
app.use("/api/blog", blogRoutes);
app.use("/api/internal-links", internalLinksRoutes);
app.use("/api/seo-visibility", seoVisibilityRoutes); // robots.txt / llms.txt / sitemap settings: draft, publish, rollback, audit (admin only)
app.use("/api/seo-audit", seoAuditRoutes); // SEO audit centre: audits, issues, developer fixes (admin only, permission-guarded per route)

// Must be last: turns thrown / next(err) errors into a JSON 500 and feeds the ErrorLog.
app.use(errorHandler);

export default app;