import { Request } from "express";
import mongoose from "mongoose";
import { hasModulePermission, PermissionAction } from "../middleware/auth";
import TeamMember from "../models/TeamMember";
import Client from "../models/Client";
import {
  ClientDocument,
  ClientDocumentFileLink,
} from "../models/ClientDocument";
import { getEntitlements, planLimitsEnforced } from "./entitlementService";
import { gateDecision } from "../middleware/planGate";
import { fail } from "./clientDocumentRules";
export function oid(value: unknown) {
  if (!/^[a-f\d]{24}$/i.test(String(value || "")))
    fail(400, "VALIDATION_ERROR", "Invalid record identifier.");
  return new mongoose.Types.ObjectId(String(value));
}
export function workspace(req: Request) {
  if (
    !["owner", "member"].includes((req as any).accountType) ||
    !(req as any).workspaceId
  )
    fail(403, "FORBIDDEN", "Workspace access required.");
  return oid((req as any).workspaceId);
}
export async function entitlement(workspaceId: string, quotation = false) {
  if (!planLimitsEnforced()) return;
  const ent = await getEntitlements(workspaceId);
  const decision = gateDecision(
    {
      path: quotation ? "/api/quotations" : "/api/client-documents",
      method: "GET",
    } as any,
    ent,
  );
  if (!decision.allow)
    fail(403, "FEATURE_NOT_INCLUDED", String(decision.body.message));
}
export async function quotationAccess(req: Request) {
  if ((req as any).accountType === "owner") return true;
  const m: any = await TeamMember.findOne({
    _id: (req as any).userId,
    invitedBy: workspace(req),
    isDeleted: { $ne: true },
    status: "active",
  })
    .populate("role", "accessLevel")
    .lean();
  return m?.role?.accessLevel === "Admin";
}
export async function assertAccess(
  req: Request,
  action: PermissionAction = "read",
) {
  const w = workspace(req);
  if (
    !(await hasModulePermission(req, "contractsProposals", "read")) ||
    !(await hasModulePermission(req, "contractsProposals", action))
  )
    fail(403, "FORBIDDEN", "You do not have access to this document action.");
  await entitlement(String(w));
  return w;
}
export async function getDocument(
  req: Request,
  id: unknown,
  session?: any,
  allowArchived = false,
) {
  const w = workspace(req);
  const d: any = await ClientDocument.findOne({
    _id: oid(id),
    workspaceId: w,
  }).session(session || null);
  if (!d) fail(404, "NOT_FOUND", "Document not found.");
  const client = await Client.findOne({
    _id: d.clientId,
    workspaceId: w,
    isDeleted: { $ne: true },
  }).session(session || null);
  if (!client) fail(404, "NOT_FOUND", "Client is unavailable.");
  if (d.sourceMode === "quotation") {
    if (!(await quotationAccess(req)))
      fail(403, "FORBIDDEN", "Quotation proposals require Owner/Admin access.");
    await entitlement(String(w), true);
  }
  if (d.archivedAt && !allowArchived)
    fail(409, "ARCHIVED", "Restore this document before changing it.");
  return { d, client: client! };
}
// Used on the generic file API as well as feature routes. No trusted link means no access.
export async function authorizeContractFile(
  req: Request,
  file: any,
  action: PermissionAction = "read",
) {
  if (file.module !== "contractDocument") return;
  await assertAccess(req, action);
  const links: any[] = await ClientDocumentFileLink.find({
    fileId: file._id,
    workspaceId: workspace(req),
  }).lean();
  if (!links.length) fail(404, "NOT_FOUND", "File association not found.");
  let allowed = false;
  for (const link of links) {
    try {
      await getDocument(req, link.documentId, undefined, action === "read");
      allowed = true;
      break;
    } catch (e: any) {
      if (e.status !== 403 && e.status !== 404) throw e;
    }
  }
  if (!allowed) fail(403, "FORBIDDEN", "This file is unavailable.");
}
