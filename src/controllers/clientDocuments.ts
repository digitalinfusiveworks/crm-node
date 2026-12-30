import { Request, Response } from "express";
import crypto from "crypto";
import FileAsset from "../models/FileAsset";
import * as service from "../services/clientDocumentService";
import * as signing from "../services/clientDocumentSigning";
import { ClientDocumentVersion } from "../models/ClientDocument";
import {
  getDocument,
  assertAccess,
  oid,
} from "../services/clientDocumentAccess";
import { visibleStatus } from "../services/clientDocumentRules";
export function handle(operation: string) {
  return async (req: Request, res: Response): Promise<void> => {
    (req as any).documentRequestId = crypto.randomUUID();
    try {
      let result: any;
      let status = 200;
      if (operation === "list" || operation === "summary")
        result = await service.list(req, operation === "summary");
      else if (operation === "options") result = await service.options(req);
      else if (operation === "detail")
        result = await service.detail(req, req.params.id);
      else if (operation === "create") {
        const r = await service.createDocument(req);
        result = await service.detail(req, r.id);
        status = 201;
      } else if (operation === "upload") result = await service.uploadUrl(req);
      else if (operation === "confirm") result = await service.confirmFile(req);
      else if (operation === "download") result = await service.download(req);
      else if (
        ["versions-list", "activity", "reminders-list"].includes(operation)
      )
        result = await service.collection(
          req,
          operation === "versions-list"
            ? "versions"
            : operation === "reminders-list"
              ? "reminders"
              : "activity",
        );
      else if (operation === "version-detail") {
        await assertAccess(req);
        await getDocument(req, req.params.id, undefined, true);
        const v: any = await ClientDocumentVersion.findOne({
          _id: oid(req.params.versionId),
          documentId: oid(req.params.id),
          workspaceId: (req as any).workspaceId,
        }).lean();
        if (!v) {
          res
            .status(404)
            .json({ message: "Version not found.", code: "NOT_FOUND" });
          return;
        }
        await service.safeQuote(v, req);
        const files = await FileAsset.find({
          _id: {
            $in: [
              v.originalFileId,
              v.signedFileId,
              ...(v.supportingFileIds || []),
            ].filter(Boolean),
          },
          workspaceId: (req as any).workspaceId,
          status: "confirmed",
        })
          .select("_id originalName mimeType sizeBytes")
          .lean();
        result = { version: { ...v, files, status: visibleStatus(v) } };
      } else if (operation.startsWith("comment-")) {
        const r = await service.comments(req, operation.slice(8));
        result = await service.detail(req, r.id);
      } else if (operation === "signing-preview") {
        result = await signing.previewSigned(req);
      } else if (operation === "sign-now" || operation === "company-sign") {
        const r = await signing.signInternal(req);
        result = await service.detail(req, r.id);
      } else if (operation === "request-signature") {
        const r = await signing.requestSignature(req);
        result = { ...(await service.detail(req, r.id)), signLink: { url: r.signingUrl, emailSent: r.emailSent, emailNote: r.emailNote, expiresAt: r.expiresAt } };
      } else if (operation === "send") {
        await service.sendEmail(req);
        result = await service.detail(req, req.params.id);
      } else {
        const r = await service.mutate(req, operation);
        result = await service.detail(req, r.id);
      }
      if (Buffer.isBuffer(result)) {
        res.status(200).set({ "Content-Type": "application/pdf", "Cache-Control": "no-store", "Content-Disposition": "inline; filename=signature-preview.pdf" }).send(result);
        return;
      }
      res.status(status).json(result);
    } catch (e: any) {
      if (!e.status)
        console.error("[clientDocuments]", (req as any).documentRequestId, e);
      res
        .status(e.status || 500)
        .json({
          message: e.status ? e.message : "Unable to complete this operation.",
          code:
            e.code && typeof e.code === "string" ? e.code : "INTERNAL_ERROR",
          fieldErrors: e.fieldErrors,
          requestId: (req as any).documentRequestId,
        });
    }
  };
}
