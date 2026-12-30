import { RequestHandler } from "express";
import crypto from "crypto";
import { ResumeGrant, RecruitmentFile, Application, Candidate } from "../models/Recruitment";
import * as R from "../utils/recruitmentRules";
import * as s3 from "../services/s3Service";
const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex");


export const postUpload: RequestHandler = async (req, res) => {
  try {
    const token = R.text(req.body.token, 100, true);
    const grant: any = await ResumeGrant.findOne({
      tokenHash: hash(token),
      expiresAt: { $gt: new Date() },
    });
    if (!grant)
      R.fail(
        404,
        "Resume upload session expired. Contact the recruitment team.",
      );
    const application = await Application.findOne({
      _id: grant.applicationId,
      workspaceId: grant.workspaceId,
      archived: false,
    });
    const candidate = await Candidate.findOne({
      _id: grant.candidateId,
      workspaceId: grant.workspaceId,
      archived: false,
    });
    if (!application || !candidate) R.fail(404, "Application is unavailable.");
    const name = R.text(req.body.name, 200, true),
      mime = R.text(req.body.mime, 200, true),
      size = R.number(req.body.size, 1, 10 * 1024 * 1024);
    R.documentFile(mime, size, name);
    if (grant.state === "CONFIRMED") {
      res.json({ confirmed: true });
      return;
    }
    if (grant.state === "CONFIRMING")
      R.fail(409, "This resume is being checked. Please retry shortly.");
    // Claim a single file slot atomically; another file cannot be attached with this grant.
    if (!grant.fileId) {
      const file = new RecruitmentFile({
        workspaceId: grant.workspaceId,
        candidateId: grant.candidateId,
        applicationId: grant.applicationId,
        origin: "PUBLIC_APPLICATION",
        name,
        mime,
        size,
        key: s3.buildObjectKey({
          workspaceId: String(grant.workspaceId),
          module: "recruitment-resume",
          entityId: String(grant.applicationId),
          fileName: name,
        }),
      });
      const claimed = await ResumeGrant.findOneAndUpdate(
        { _id: grant._id, state: "NEW", fileId: null },
        { $set: { fileId: file._id, state: "ISSUED" } },
        { returnDocument: "after" },
      );
      if (!claimed)
        R.fail(
          409,
          "An upload request is already in progress. Retry the same file.",
        );
      try {
        await file.save();
      } catch (error) {
        await ResumeGrant.updateOne(
          { _id: grant._id, fileId: file._id },
          { $set: { state: "NEW" }, $unset: { fileId: 1 } },
        );
        throw error;
      }
      grant.fileId = file._id;
    }
    const file: any = await RecruitmentFile.findOne({
      _id: grant.fileId,
      workspaceId: grant.workspaceId,
      applicationId: grant.applicationId,
    }).select("+key");
    if (!file)
      R.fail(
        409,
        "Upload could not be initialized. Please contact recruitment.",
      );
    if (file.name !== name || file.mime !== mime || file.size !== size)
      R.fail(409, "Retry with the same selected resume file.");
    res.json({
      fileId: file._id,
      url: await s3.getPresignedUploadUrl({
        key: file.key,
        contentType: file.mime,
        expiresInSeconds: 300,
      }),
      mime: file.mime,
    });
  } catch (e: any) {
    res.status(e.status || 500).json({
      message: e.status
        ? e.message
        : "Resume upload is currently unavailable. Your application is still saved.",
    });
  }
};
export const postConfirm: RequestHandler = async (req, res) => {
  let grant: any,
    owned = false;
  const confirmationToken = crypto.randomUUID();
  try {
    const token = R.text(req.body.token, 100, true);
    grant = await ResumeGrant.findOne({
      tokenHash: hash(token),
      expiresAt: { $gt: new Date() },
    });
    if (!grant) R.fail(404, "Upload session expired.");
    if (grant.state === "CONFIRMED") {
      res.json({ message: "Resume already saved." });
      return;
    }
    const claimed = await ResumeGrant.findOneAndUpdate(
      {
        _id: grant._id,
        $or: [
          { state: "ISSUED" },
          { state: "CONFIRMING", leaseUntil: { $lt: new Date() } },
        ],
      },
      {
        $set: {
          state: "CONFIRMING",
          leaseUntil: new Date(Date.now() + 120000),
          confirmationToken,
        },
      },
      { returnDocument: "after" },
    );
    if (!claimed)
      R.fail(409, "This upload is already being processed. Retry shortly.");
    owned = true;
    const app = await Application.findOne({
      _id: grant.applicationId,
      workspaceId: grant.workspaceId,
      archived: false,
    });
    if (!app) R.fail(404, "Application is unavailable.");
    const file: any = await RecruitmentFile.findOne({
      _id: grant.fileId,
      workspaceId: grant.workspaceId,
      applicationId: grant.applicationId,
    }).select("+key");
    if (!file) R.fail(404, "Resume upload not found.");
    if (file.status !== "confirmed") {
      const head = await s3.headObject(file.key);
      if (
        !head ||
        head.sizeBytes !== file.size ||
        head.contentType !== file.mime
      )
        R.fail(
          400,
          "The resume upload is incomplete or does not match the selected file.",
        );
      R.fileHeader(file.mime, await s3.readObjectHeader(file.key, head.etag));
      const source = file.key;
      file.key = await s3.sealContractObject(source, head.etag);
      file.status = "confirmed";
      file.history.push({
        action: "Resume received from public applicant",
        note: "Application-scoped upload; sender identity has not been verified.",
      });
      await file.save();
      try {
        await s3.deleteObject(source);
      } catch {}
    }
    await ResumeGrant.updateOne(
      { _id: grant._id, confirmationToken },
      { $set: { state: "CONFIRMED" }, $unset: { leaseUntil: 1 } },
    );
    res.json({ message: "Resume saved with your application." });
  } catch (e: any) {
    if (grant && owned)
      await ResumeGrant.updateOne(
        { _id: grant._id, state: "CONFIRMING", confirmationToken },
        { $set: { state: "ISSUED" }, $unset: { leaseUntil: 1 } },
      );
    res.status(e.status || 500).json({
      message: e.status
        ? e.message
        : "Resume could not be confirmed. Your application remains saved.",
    });
  }
};
