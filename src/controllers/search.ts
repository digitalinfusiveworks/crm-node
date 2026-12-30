import { offFor } from '../services/workspaceSwitch';
import { isPermissionOff } from '../config/globalModules';
import { Request, Response } from "express";
import { Model } from "mongoose";
import Lead from "../models/Lead";
import Deal from "../models/Deal";
import SupportTicket from "../models/SupportTicket";
import Client from "../models/Client";
import Project from "../models/Project";
import Task from "../models/Task";
import Form from "../models/Form";
import AppointmentForm from "../models/AppointmentForm";
import TeamMember from "../models/TeamMember";
import { getLeadAccessFilter } from "./leads";
import { getDealAccessFilter } from "./deals";
import { getAssigneeAccessFilter } from "../utils/recordVisibility";
import { getProjectAccessFilter } from "../utils/projectVisibility";
import { grants } from '../utils/permissionKey';

// Ticket visibility mirrors getTickets()/loadAccessibleTicket() in
// supportTicket.ts: Owner/Admin-accessLevel see every workspace ticket,
// Manager sees their own + their reporting chain's, Executive sees only
// tickets they personally filed.
async function getTicketAccessFilter(req: Request, workspaceId: string) {
  return getAssigneeAccessFilter(
    req,
    workspaceId,
    "createdBy",
    "createdByModel",
  );
}

// ─── Registry ───────────────────────────────────────────────────────────────
// Global search deliberately excludes TeamMember/User (team members) — it is
// scoped to CRM record modules only.
//
// To add a new searchable module later (e.g. Contact, Task), append one entry
// here — nothing else in this file needs to change.

interface SearchResult {
  type: string;
  id: string;
  title: string;
  subtitle?: string;
  status?: string;
  updatedAt: Date;
}

interface SearchModuleConfig {
  type: string; // stable identifier used in the `types` filter and result.type
  label: string; // human-readable label
  model: Model<any>;
  fields: string[]; // string fields matched against the query via regex
  toResult: (doc: any) => Omit<SearchResult, "type">;
  // Optional override for the base scoping filter (beyond workspaceId). Used by
  // modules whose visibility depends on more than just workspace membership —
  // e.g. leads/deals are further scoped to who's allowed to see them (see
  // leads.ts / deals.ts and ../utils/recordVisibility).
  getFilter?: (
    req: Request,
    workspaceId: string,
  ) => Promise<Record<string, any>>;
  // Module key from MODULE_SEEDS (config/modules.ts) that gates whether this
  // module even appears in search for a given team member. Mirrors the same
  // requirePermission(module, 'read') check the direct REST endpoints use —
  // without this, search would leak records from modules a member was never
  // granted read access to. Owners/superadmins bypass this, same as elsewhere.
  permissionModule?: string;
}

/**
 * Tasks inherit their project's visibility — there is no per-task ACL.
 * Resolves the visible project set once, then scopes the task query to it.
 */
async function getTaskSearchFilter(req: Request, workspaceId: string): Promise<Record<string, any>> {
  const projectFilter = await getProjectAccessFilter(req, workspaceId);
  const projects = await Project.find(projectFilter).select("_id").lean();
  return { workspaceId, isDeleted: false, projectId: { $in: projects.map((p) => p._id) } };
}

const SEARCH_MODULES: SearchModuleConfig[] = [
  {
    type: "lead",
    label: "Leads",
    model: Lead,
    fields: ["name", "email", "company", "phone", "title"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.name,
      subtitle: doc.company,
      status: doc.status,
      updatedAt: doc.lastActivityAt ?? doc.updatedAt ?? doc.createdAt,
    }),
    getFilter: getLeadAccessFilter,
    permissionModule: "leads",
  },
  {
    type: "deal",
    label: "Deals",
    model: Deal,
    fields: ["dealName", "company", "contactName", "contactEmail"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.dealName,
      subtitle: doc.company,
      status: doc.stage,
      updatedAt: doc.updatedAt ?? doc.createdAt,
    }),
    getFilter: getDealAccessFilter,
    permissionModule: "deals",
  },
  {
    type: "ticket",
    label: "Support Tickets",
    model: SupportTicket,
    fields: ["subject", "description", "category"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.subject,
      subtitle: doc.category,
      status: doc.status,
      updatedAt: doc.updatedAt ?? doc.createdAt,
    }),
    getFilter: getTicketAccessFilter,
    permissionModule: "support",
  },
 {
    type: "client",
    label: "Clients",
    model: Client,
    fields: ["companyName", "contactName", "contactEmail"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.companyName,
      subtitle: doc.contactName,
      status: doc.status,
      updatedAt: doc.lastActivityAt ?? doc.updatedAt ?? doc.createdAt,
    }),
    // No getFilter override — Client Directory is visible to all roles
    // (workspace-scoped only), unlike Leads/Deals which restrict by assignee.
  },
  {
    type: "project",
    label: "Projects",
    model: Project,
    fields: ["name", "key", "description"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.name,
      subtitle: doc.key,
      status: doc.status,
      updatedAt: doc.lastActivityAt ?? doc.updatedAt ?? doc.createdAt,
    }),
    // Projects use membership + workspace-visibility, NOT the reporting-chain
    // filter Leads and Deals use — project work is collaborative rather than
    // owned. See utils/projectVisibility.ts.
    getFilter: getProjectAccessFilter,
    permissionModule: "projects",
  },
  {
    type: "task",
    label: "Tasks",
    model: Task,
    fields: ["title", "key", "description"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.title,
      subtitle: doc.key,
      status: doc.status,
      updatedAt: doc.updatedAt ?? doc.createdAt,
    }),
    // This is one of only two paths that read tasks across projects (the other
    // is My Tasks). It is bounded by the required search string rather than by
    // projectId, which is why GET /api/tasks can safely demand one.
    getFilter: getTaskSearchFilter,
    permissionModule: "tasks",
  },
  {
    type: "form",
    label: "Website Forms",
    model: Form,
    // Submissions (FormSubmission.data) are a per-form Mixed object keyed by
    // dynamic field ids — there's no fixed "name"/"email" column to regex
    // against, so search targets the form definition itself instead.
    fields: ["name", "title", "description"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.name,
      subtitle: doc.title || undefined,
      status: doc.status,
      updatedAt: doc.updatedAt ?? doc.createdAt,
    }),
    permissionModule: "forms",
  },
  {
    type: "appointmentForm",
    label: "Appointments",
    model: AppointmentForm,
    fields: ["name", "title", "description"],
    toResult: (doc) => ({
      id: String(doc._id),
      title: doc.name,
      subtitle: doc.title || undefined,
      status: doc.status,
      updatedAt: doc.updatedAt ?? doc.createdAt,
    }),
    permissionModule: "appointments",
  },
  // Future modules — plug in once they exist:
  // { type: 'contact', label: 'Contacts', model: Contact, fields: [...], toResult: ... },
  // { type: 'task',    label: 'Tasks',    model: Task,    fields: [...], toResult: ... },
  // Future modules — plug in once they exist:
  // { type: 'contact', label: 'Contacts', model: Contact, fields: [...], toResult: ... },
  // { type: 'task',    label: 'Tasks',    model: Task,    fields: [...], toResult: ... },
];

const DEFAULT_PER_MODULE_LIMIT = 10;
const MAX_PER_MODULE_LIMIT = 50;
const MIN_QUERY_LENGTH = 2;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ─── SEARCH ───────────────────────────────────────────────────────────────────
export async function globalSearch(req: Request, res: Response): Promise<void> {
  try {
    const workspaceId =
      (req as any).workspaceId ?? (req as any).user?._id ?? (req as any).userId;
    if (!workspaceId) {
      res
        .status(401)
        .json({ message: "Unauthorized: workspace not identified" });
      return;
    }

    const { q, types, limit } = req.query as Record<string, string | undefined>;

    const query = (q ?? "").trim();
    if (query.length < MIN_QUERY_LENGTH) {
      res
        .status(400)
        .json({ message: `q must be at least ${MIN_QUERY_LENGTH} characters` });
      return;
    }

    const requestedTypes = types
      ? types
          .split(",")
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
      : null;

    const perModuleLimit = Math.min(
      MAX_PER_MODULE_LIMIT,
      Math.max(1, parseInt(limit ?? "", 10) || DEFAULT_PER_MODULE_LIMIT),
    );

    const modules = requestedTypes
      ? SEARCH_MODULES.filter((m) => requestedTypes.includes(m.type))
      : SEARCH_MODULES;

    if (requestedTypes && modules.length === 0) {
      res.status(400).json({
        message: `No matching searchable modules for types: ${requestedTypes.join(", ")}`,
        available: SEARCH_MODULES.map((m) => m.type),
      });
      return;
    }

    // Parts the SuperAdmin switched off are not searched, for anyone.
    const off = await offFor(workspaceId);
    const switchedOn = modules.filter((m) => !m.permissionModule || !isPermissionOff(m.permissionModule, off));

    // Drop any module the requesting team member doesn't have read access to —
    // otherwise search would surface records from modules they were never
    // granted, bypassing the requirePermission(module, 'read') gate that the
    // direct REST endpoints (GET /api/leads, /api/deals, /api/support-tickets)
    // already enforce. Owners/superadmins are unrestricted, same as elsewhere.
    const accountType = (req as any).accountType;
    let readableModules = switchedOn;
    if (accountType === "member") {
      const member = await TeamMember.findById((req as any).userId)
        .select("permissions")
        .lean();
      readableModules = switchedOn.filter(
        (m) => !m.permissionModule || grants(member?.permissions, m.permissionModule, "read"),
      );
    }

    const regex = new RegExp(escapeRegex(query), "i");

    const perModuleResults = await Promise.all(
      readableModules.map(async (mod) => {
        const baseFilter = mod.getFilter
          ? await mod.getFilter(req, String(workspaceId))
          : { workspaceId };
        const filter = {
          ...baseFilter,
          isDeleted: { $ne: true },
          $or: mod.fields.map((field) => ({ [field]: regex })),
        };
        const docs = await mod.model
          .find(filter)
          .sort({ updatedAt: -1 })
          .limit(perModuleLimit)
          .lean();
        return {
          type: mod.type,
          label: mod.label,
          count: docs.length,
          results: docs.map((doc) => ({
            type: mod.type,
            ...mod.toResult(doc),
          })) as SearchResult[],
        };
      }),
    );

    const allResults = perModuleResults
      .flatMap((m) => m.results)
      .sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );

    res.json({
      query,
      total: allResults.length,
      byType: perModuleResults.map(({ type, label, count }) => ({
        type,
        label,
        count,
      })),
      results: allResults,
    });
  } catch (err: any) {
    console.error("[search/global]", err);
    res.status(500).json({ message: "Server error" });
  }
}
