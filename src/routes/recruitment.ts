import { Router } from "express";
import { requireWorkspaceUser, requirePermission } from "../middleware/auth";
import { resumeRouter } from "./recruitmentResume";
import * as handlers from "../controllers/recruitment";
const router = Router();
const guard = (key = "recruitment", action: any = "read") => requirePermission(key, action);
router.use("/public/resume", resumeRouter);

router.get("/public/:workspaceId/jobs", handlers.getPublicWorkspaceIdJobs);

router.post("/public/:workspaceId/jobs/:jobId/apply", handlers.postPublicWorkspaceIdJobsJobIdApply);

router.post("/offer/view", handlers.postOfferView);

router.post("/offer/respond", handlers.postOfferRespond);

router.post("/offer/file", handlers.postOfferFile);

router.post("/offer/pdf", handlers.postOfferPdf);

router.use(requireWorkspaceUser, guard());

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.get("/meta", handlers.getMeta);

router.get("/records/:kind", handlers.getRecordsKind);

router.get("/records/:kind/:id", handlers.getRecordsKindId);

router.post("/records/:kind", guard("recruitment", "write"), handlers.postRecordsKind);

router.patch("/records/:kind/:id", guard("recruitment", "update"), handlers.patchRecordsKindId);

router.post("/records/:kind/:id/archive", guard("recruitment", "delete"), handlers.postRecordsKindIdArchive);

router.post("/jobs/:id/status", guard("recruitment", "update"), handlers.postJobsIdStatus);

router.post("/jobs/:id/publish", guard("recruitment", "update"), handlers.postJobsIdPublish);

router.post("/requisitions/:id/action", guard("recruitment", "update"), handlers.postRequisitionsIdAction);

router.post("/requisitions/:id/create-job", guard("recruitment", "write"), handlers.postRequisitionsIdCreatejob);

router.get("/candidate-job-options", handlers.getCandidateJobOptions);
router.get("/candidates/selection", guard("recruitment", "delete"), handlers.getCandidateSelection);
router.post("/candidates/bulk", guard("recruitment", "delete"), handlers.postCandidateBulk);
router.post("/candidates/:id/delete", guard("recruitment", "delete"), handlers.postCandidateDelete);

router.get("/candidates/:id/duplicates", handlers.getCandidatesIdDuplicates);

router.post("/candidates/:id/merge", guard("recruitment", "delete"), handlers.postCandidatesIdMerge);

router.post("/candidates/import", guard("recruitment", "write"), handlers.postCandidatesImport);

router.post("/applications/:id/action", guard("recruitment", "update"), handlers.postApplicationsIdAction);

router.get("/interviews", handlers.getInterviews);

router.post("/applications/:id/interviews", guard("recruitment", "update"), handlers.postApplicationsIdInterviews);

router.post("/applications/:id/interviews/:interviewId", guard("recruitment", "update"), handlers.postApplicationsIdInterviewsInterviewId);

router.post("/applications/:id/offers", guard("recruitmentOffers", "write"), handlers.postApplicationsIdOffers);

router.get("/applications/:id/offers/:offerId/pdf", guard("recruitmentOffers", "read"), handlers.getApplicationsIdOffersOfferIdPdf);

router.post("/applications/:id/offers/:offerId/action", guard("recruitmentOffers", "update"), handlers.postApplicationsIdOffersOfferIdAction);

router.post("/applications/:id/communicate", guard("recruitment", "update"), handlers.postApplicationsIdCommunicate);

router.post("/applications/:id/handover", guard("recruitment", "update"), handlers.postApplicationsIdHandover);

router.post("/applications/:id/joined", guard("recruitment", "update"), handlers.postApplicationsIdJoined);

router.get("/files", handlers.getFiles);

router.post("/files/upload", guard("recruitment", "update"), handlers.postFilesUpload);

router.post("/files/:id/confirm", guard("recruitment", "update"), handlers.postFilesIdConfirm);

router.get("/files/:id/url", handlers.getFilesIdUrl);

router.get("/reminders", guard("recruitmentSettings", "read"), handlers.getReminders);

router.get("/settings", guard("recruitmentSettings"), handlers.getSettings);

router.put("/settings", guard("recruitmentSettings", "update"), handlers.putSettings);

router.get("/dashboard", handlers.getDashboard);

router.get("/reports", guard("recruitmentReports"), handlers.getReports);

router.get("/export/:kind", guard("recruitmentExport"), handlers.getExportKind);

router.get("/audit", guard("recruitmentAudit"), handlers.getAudit);
export default router;
