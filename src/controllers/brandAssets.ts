import { Request, Response } from "express";
import * as service from "../services/brandAssetService";
export function handle(name: string) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      let result: any;
      switch (name) {
        case "clients":
          result = await service.clients(req);
          break;
        case "list":
          result = await service.list(req);
          break;
        case "create":
          result = await service.createKit(req);
          break;
        case "detail":
          result = await service.detail(req);
          break;
        case "profile":
          result = await service.saveProfile(req);
          break;
        case "archive-kit":
          result = await service.archiveKit(req, false);
          break;
        case "restore-kit":
          result = await service.archiveKit(req, true);
          break;
        case "assets":
          result = await service.assets(req);
          break;
        case "upload":
          result = await service.uploadIntent(req);
          break;
        case "renew":
          result = await service.renewUpload(req);
          break;
        case "confirm":
          result = await service.confirm(req);
          break;
        case "cancel":
          result = await service.cancel(req);
          break;
        case "attach":
          result = await service.attach(req, false);
          break;
        case "replace":
          result = await service.attach(req, true);
          break;
        case "asset":
          result = await service.assetDetail(req);
          break;
        case "edit":
          result = await service.editAsset(req);
          break;
        case "status":
          result = await service.status(req);
          break;
        case "archive-asset":
          result = await service.archiveAsset(req, false);
          break;
        case "restore-asset":
          result = await service.archiveAsset(req, true);
          break;
        case "download":
          result = await service.download(req);
          break;
        case "revision":
          result = await service.revision(req);
          break;
        case "restore-revision":
          result = await service.restoreRevision(req);
          break;
        default:
          result = await service.collection(req, name);
      }
      res
        .status(["create", "attach", "replace"].includes(name) ? 201 : 200)
        .json(result);
    } catch (e: any) {
      if (!e.status) console.error("[brand-assets]", e.name, e.message);
      res
        .status(e.status || 503)
        .json({
          code:
            e.code && typeof e.code === "string"
              ? e.code
              : "SERVICE_UNAVAILABLE",
          message: e.status
            ? e.message
            : "Brand Assets is temporarily unavailable. Try again.",
          ...(e.details ? { details: e.details } : {}),
        });
    }
  };
}
