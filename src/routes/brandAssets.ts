import { Router } from "express";
import { requireWorkspaceUser } from "../middleware/auth";
import { handle } from "../controllers/brandAssets";
const r = Router();
r.use(requireWorkspaceUser);
r.get("/clients", handle("clients"));
r.get("/kits", handle("list"));
r.post("/kits", handle("create"));
r.get("/kits/:kitId", handle("detail"));
r.put("/kits/:kitId/profile", handle("profile"));
r.post("/kits/:kitId/archive", handle("archive-kit"));
r.post("/kits/:kitId/restore", handle("restore-kit"));
r.get("/kits/:kitId/assets", handle("assets"));
r.post("/kits/:kitId/assets", handle("attach"));
r.post("/kits/:kitId/uploads", handle("upload"));
r.post("/kits/:kitId/uploads/:uploadId/renew", handle("renew"));
r.post("/kits/:kitId/uploads/:uploadId/confirm", handle("confirm"));
r.post("/kits/:kitId/uploads/:uploadId/cancel", handle("cancel"));
r.get("/kits/:kitId/history", handle("history"));
r.get("/kits/:kitId/activity", handle("activity"));
r.get("/kits/:kitId/history/:revisionId", handle("revision"));
r.post("/kits/:kitId/history/:revisionId/restore", handle("restore-revision"));
r.get("/kits/:kitId/assets/:assetId", handle("asset"));
r.put("/kits/:kitId/assets/:assetId", handle("edit"));
r.get("/kits/:kitId/assets/:assetId/versions", handle("versions"));
r.post("/kits/:kitId/assets/:assetId/versions", handle("replace"));
r.post("/kits/:kitId/assets/:assetId/status", handle("status"));
r.post("/kits/:kitId/assets/:assetId/archive", handle("archive-asset"));
r.post("/kits/:kitId/assets/:assetId/restore", handle("restore-asset"));
r.get(
  "/kits/:kitId/assets/:assetId/versions/:versionId/url",
  handle("download"),
);
export default r;
