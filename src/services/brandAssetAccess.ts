import { Request } from "express";
import { hasModulePermission, PermissionAction } from "../middleware/auth";
import Client from "../models/Client";
import { BrandKit } from "../models/BrandKit";
import { BrandAsset } from "../models/BrandAsset";
import { fail, oid } from "./brandAssetRules";
export function workspace(req: Request) {
  if (
    !["owner", "member"].includes((req as any).accountType) ||
    !(req as any).workspaceId
  )
    fail(403, "FORBIDDEN", "Workspace access required.");
  return oid((req as any).workspaceId);
}
export async function access(req: Request, action: PermissionAction = "read") {
  const w = workspace(req);
  if (
    !(await hasModulePermission(req, "brandAssets", "read")) ||
    !(await hasModulePermission(req, "brandAssets", action))
  )
    fail(
      403,
      "FORBIDDEN",
      "You do not have permission for this Brand Assets action.",
    );
  return w;
}
export async function client(req: Request, id: any, session?: any) {
  const c: any = await Client.findOne({
    _id: oid(id),
    workspaceId: workspace(req),
    isDeleted: { $ne: true },
  }).session(session || null);
  if (!c) fail(404, "NOT_FOUND", "Client is unavailable.");
  return c;
}
export async function kit(
  req: Request,
  id: any,
  session?: any,
  editable = false,
) {
  const k: any = await BrandKit.findOne({
    _id: oid(id),
    workspaceId: workspace(req),
  }).session(session || null);
  if (!k) fail(404, "NOT_FOUND", "Brand kit not found.");
  await client(req, k.clientId, session);
  if (editable && k.archivedAt)
    fail(409, "ARCHIVED", "Restore this brand kit before editing it.");
  return k;
}
export async function asset(
  req: Request,
  k: any,
  id: any,
  session?: any,
  editable = false,
) {
  const a: any = await BrandAsset.findOne({
    _id: oid(id),
    workspaceId: workspace(req),
    kitId: k._id,
  }).session(session || null);
  if (!a) fail(404, "NOT_FOUND", "Asset not found.");
  if (editable && a.archivedAt)
    fail(409, "ARCHIVED", "Restore this asset before editing it.");
  return a;
}
