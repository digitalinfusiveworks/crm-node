import {goalProgressState} from '../utils/performanceProgress';
import { fromZonedTime, formatInTimeZone } from "date-fns-tz";
import { performanceDate } from '../utils/performanceDates';
import { EVIDENCE_TYPES, evidenceLimit, evidenceLinks, evidenceSignature } from '../utils/performanceEvidence';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import crypto from 'crypto';
import { PerformanceCycle as Cycle, PerformanceParticipant as Participant, PerformanceTemplate as Template, PerformanceRecommendation as Recommendation, PerformanceEvent as Event, PerformanceFile as File } from '../models/Performance';
import TeamMember from '../models/TeamMember';
import { explicitPerformanceRoles, performancePerson, assignedPerformanceHR, performanceRoleFlags } from '../utils/performanceRoles';
import { queuePerformanceNotification, flushPerformanceNotifications, queuePerformanceRoleRequest, flushPerformanceStageRequests } from '../services/performanceNotifications';
import User from '../models/User';
import { hasModulePermission } from '../middleware/auth';
import { finite, rating, weights, attainment, validateConfig, calculate, problem, normalizedWeights, goalText, suggestedGoalRating } from '../services/performanceScoring';
import { same, assigned, employee, manager, visibleParticipant } from '../utils/performancePolicy';
import { getEmailProvider } from '../services/emailProvider';
import { simpleEmailHtml } from '../services/emailLayout';
import { workspaceBrandName } from '../services/emailTemplateRenderer';
import PDFDocument from 'pdfkit';
import path from 'path';
import fs from 'fs';
import * as s3 from '../services/s3Service';
import { grants } from '../utils/permissionKey';
const id = (v: any) => {
  if (!mongoose.isValidObjectId(v)) problem('Invalid identifier.');
  return String(v);
};
const text = (v: any, max = 5000, required = false) => {
  if (v != null && typeof v !== 'string') problem('Expected text.');
  const s = String(v || '').trim();
  if (s.length > max || required && !s) problem(required ? 'Required text is missing or too long.' : 'Text is too long.');
  return s;
};
const date = (v: any) => {
  const d = new Date(v);
  if (!v || !Number.isFinite(+d)) problem('Valid date required.');
  return d;
};
function cycleTime(value: any, timezone: string) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(value)) {
    const converted = value.length === 10 ? performanceDate(value, timezone) : fromZonedTime(value, timezone);
    if (!Number.isFinite(+converted)) problem('Invalid date in the cycle timezone.');
    return converted;
  }
  return date(value);
}
const actor = (req: any) => ({
  id: String(req.userId),
  type: req.accountType === 'member' ? 'TeamMember' : 'User'
});
const workspace = (req: any) => id(req.workspaceId);
const can = (req: Request, key: string, action: any = 'read') => ['read','update'].includes(action) && (req as any).performanceRoleGrants?.includes(key) ? Promise.resolve(true) : hasModulePermission(req, key, action);
async function need(req: Request, key: string, action: any = 'update') {
  if (!(await can(req, key, action))) problem('Permission denied.', 403);
}
async function get(req: Request, Model: any, which: any) {
  const doc = await Model.findOne({
    _id: id(which),
    workspaceId: workspace(req)
  });
  if (!doc) problem('Record not found.', 404);
  return doc;
}
async function workspaceAdmin(req: Request): Promise<boolean> {
  const r = req as any;
  if (typeof r.performanceAdmin === 'boolean') return r.performanceAdmin;
  if (r.accountType === 'owner') return r.performanceAdmin = true;
  const member = await TeamMember.findOne({_id: actor(req).id, invitedBy: workspace(req), isDeleted: false, status: 'active'});
  await member?.populate?.('role', 'accessLevel');
  return r.performanceAdmin = (member?.role as any)?.accessLevel === 'Admin';
}
const finalApprover = (req: Request, cycle: any) => assigned(cycle.config.approverId, cycle.config.approverType, actor(req));
async function canReassign(req: Request, cycle: any) { return finalApprover(req, cycle) || await workspaceAdmin(req); }
async function rights(req: Request, p: any, cycle: any) {
  const strict = explicitPerformanceRoles(p, cycle);
  return {
    hr: strict ? assignedPerformanceHR(p, cycle, actor(req)) : finalApprover(req, cycle) || await workspaceAdmin(req) || await can(req, 'performanceAppraisals'),
    reviewAccess: finalApprover(req, cycle) || await workspaceAdmin(req) || await can(req, 'performanceAppraisals'),
    peerMinimum: cycle.config.peerMinimum
  };
}
async function canManageCycle(req: Request, c: any) {
  return await workspaceAdmin(req) || assignedPerformanceHR({},c,actor(req)) || await hasModulePermission(req,'performanceSettings','update');
}
async function presentCycle(req: Request, c: any) {
  return {...(c.toObject ? c.toObject() : c), workflowPermissions:{canManageCycle:await canManageCycle(req,c)}};
}
/** Appointed role holders can act on their own records without workspace-wide HR grants. */
async function authorizeMutation(req: Request, p: any, c: any, action: string) {
  const a=actor(req), flags=performanceRoleFlags(p,c,a), strict=explicitPerformanceRoles(p,c), own=employee(p,a);
  const hrActions=['calculate','calibrate','publish','correct','return-assessment','assessment-return','waive-self','exclude','resolve-appeal','correction','close-exception','email'];
  const managerActions=['approve-goals','return-goals','verify-goal','cancel-goal','invite-peer'];
  if (strict && hrActions.includes(action) && (!flags.isHR || own)) problem('Only the assigned HR can perform this action.',403);
  if (strict && managerActions.includes(action) && (!flags.isManager || own)) problem('Only the assigned manager can perform this action.',403);
  if (strict && ['goal','submit-goals','progress'].includes(action) && !own && !flags.isManager) problem('Only the employee or assigned manager can update goals.',403);
  const managerScoped=flags.isManager && !own && [...managerActions,'goal','submit-goals','progress','assessment-save','assessment-submit','feedback','checkin','development','file'].includes(action);
  const hrScoped=flags.isHR && !own && [...hrActions,'feedback','checkin','development','file'].includes(action);
  if (!['approve','reassign'].includes(action) && !(strict && (managerScoped || hrScoped)) && !(await can(req,'performance','update'))) problem('You have view-only Performance access.',403);
  if (strict && !own) (req as any).performanceRoleGrants=[...(hrScoped ? ['performance','performanceAppraisals','performanceCalibration','performanceSettings'] : managerScoped ? ['performance'] : [])];
}

async function goalActor(req: Request, p: any) {
  const a = actor(req);
  const person: any = a.type === 'User'
    ? await User.findById(workspace(req)).select('_id name')
    : await TeamMember.findOne({_id: a.id, invitedBy: workspace(req)});
  return {actorId: a.id, actorType: a.type, actorName: person?.name || 'Name unavailable',
    actorRole: employee(p, a) ? 'Employee' : manager(p, a) ? 'Assigned manager' : 'Assigned HR'};
}
async function show(req: Request, p: any, c: any) {
  if (c.status === 'DRAFT' && !(await can(req, 'performanceSettings'))) problem('Record not found.', 404);
  const view = visibleParticipant(p, actor(req), await rights(req, p, c));
  if (!view.peerOnly) {
    const strict=explicitPerformanceRoles(p,c), flags=performanceRoleFlags(p,c,actor(req)), own=employee(p,actor(req));
    view.hrId=performancePerson(p,c,'hr').id;view.hrType=performancePerson(p,c,'hr').type;view.hrName=performancePerson(p,c,'hr').name;
    view.workflowPermissions={...flags,assignedRoles:strict,canReassign:await canReassign(req,c),
      canManageCycle:await canManageCycle(req,c), canReviewGoals:!own && (strict ? flags.isManager : manager(p,actor(req)) || await can(req,'performanceAppraisals','update')),
      canAppraise:!own && (strict ? flags.isHR : manager(p,actor(req)) || await can(req,'performanceAppraisals','update')),
      canCalibrate:!own && (strict ? flags.isHR : manager(p,actor(req)) || await can(req,'performanceCalibration','update')),
      canPublish:!own && (strict ? flags.isHR : await can(req,'performanceAppraisals','update')),
      canResolveAppeal:!own && flags.isHR,
    };
  }
  return view;
}
async function reviewAccess(req: Request, p: any) {
  if(employee(p,actor(req)))problem('You can suggest goals, but the assigned manager makes the final review decision.',403);
  if (!manager(p, actor(req)) && !(await can(req, 'performanceAppraisals', 'update'))) problem('Only the assigned manager can perform this action.', 403);
}
function checkRevision(doc: any, b: any) {
  if (b.revision !== doc.__v) problem('This record changed. Reload before trying again.', 409);
}
function snapshot(doc: any) {
  if (doc.versions?.length >= 20) problem('Maximum 20 revisions in one cycle. Open a new cycle or agree an archival policy.');
  const copy = doc.toObject ? doc.toObject() : structuredClone(doc);
  delete copy.versions;
  delete copy.progress;
  return copy;
}
async function save(req: Request, doc: any, action: string, reason = '') {
  if (Buffer.byteLength(JSON.stringify(doc.toObject())) > 8 * 1024 * 1024) problem('This performance record has reached its safe size limit.');
  doc.history.push({
    at: new Date(),
    actorId: actor(req).id,
    actorType: actor(req).type,
    action,
    reason: text(reason, 2000),
    revision: doc.__v
  });
  doc.markModified?.('appraisal');
  doc.markModified?.('config');
  doc.markModified?.('eligibility');
  await doc.save();
  await flushPerformanceNotifications(doc);
  return doc;
}
function open(p: any, c: any) {
  if (+new Date() < +new Date(c.start)) problem('The cycle has not started.', 409);
  if (p.status !== 'ACTIVE' || ['DRAFT', 'COMPLETED', 'CANCELLED'].includes(c.status)) problem('This record is locked.', 409);
  if (p.appraisal?.publications?.length && !p.appraisal?.correcting) problem('Published appraisals require a correction revision.', 409);
}
function deadline(v: any) {
  if (+new Date() > +new Date(v)) problem('This deadline has passed. Ask HR for an extension.', 409);
}
function invalidate(p: any) {
  if (['SUBMITTED', 'LOCKED'].includes(p.manager.status)) problem('Return the manager assessment before changing scored inputs.', 409);
  p.appraisal = {
    ...p.appraisal,
    status: 'MANAGER_REVIEW',
    calculation: null,
    calibration: null,
    approval: null
  };
}
function notify(req: Request, p: any, key: string, title: string, message: string, recipient: any = p.employeeId) {
  queuePerformanceNotification(p, workspace(req), key, title, message, recipient);
}
function validateReviewFields(c: any) {
  if (c.questions.some((q: any) => !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(q.key) || ['constructor', 'prototype', '__proto__'].includes(q.key)) || c.competencies.some((k: any) => ['constructor', 'prototype', '__proto__'].includes(k))) problem('Use safe, distinct question keys and competency names.');
  if (new Set(c.competencies).size !== c.competencies.length || c.competencies.length > 30 || c.questions.length > 30 || new Set(c.questions.map((q: any) => q.key)).size !== c.questions.length) problem('Use distinct competencies and question keys, maximum 30.');
}
function configData(b: any) {
  if (b.assignmentVersion===2) for (const role of ['manager','hr','approver']) {
    if (!b[role+'Id'] || !['User','TeamMember'].includes(b[role+'Type'])) problem(`Select a valid ${role==='hr'?'HR':role==='approver'?'final approver':'manager'} for this cycle.`);
  }
  const c = {
    goalWeight: finite(b.goalWeight ?? 60, 'Goal weight', 0, 100),
    competencyWeight: finite(b.competencyWeight ?? 40, 'Competency weight', 0, 100),
    peerWeight: finite(b.peerWeight ?? 0, 'Peer weight', 0, 100),
    requiredSelf: b.requiredSelf !== false,
    requiredCalibration: b.requiredCalibration !== false,
    peerMinimum: finite(b.peerMinimum ?? 3, 'Peer minimum', 3, 20),
    competencies: Array.isArray(b.competencies) ? b.competencies.map((v: any) => text(v, 100, true)) : ['Ownership', 'Communication', 'Execution'],
    questions: Array.isArray(b.questions) ? b.questions.map((q: any) => ({
      key: text(q.key, 80, true),
      label: text(q.label, 200, true),
      required: q.required !== false,
      rated: !!q.rated
    })) : [{
      key: 'achievements',
      label: 'Achievements',
      required: true
    }, {
      key: 'development',
      label: 'Development priorities',
      required: true
    }],
    ...(b.assignmentVersion === 2 ? {assignmentVersion:2, managerId:id(b.managerId),managerType:b.managerType === 'TeamMember' ? 'TeamMember' : 'User',hrId:id(b.hrId),hrType:b.hrType === 'TeamMember' ? 'TeamMember' : 'User'} : {}),
    ...(b.reviewerId ? {reviewerId: id(b.reviewerId), reviewerType: b.reviewerType === 'TeamMember' ? 'TeamMember' : 'User'} : {}),
    approverId: id(b.approverId),
    approverType: b.approverType === 'TeamMember' ? 'TeamMember' : 'User',
    policyConfirmed: b.policyConfirmed === true,
    version: 1
  };
  validateReviewFields(c);
  validateConfig(c);
  return c;
}
async function validatePerson(req: Request, which: any, type: string) {
  if (!['User', 'TeamMember'].includes(type)) problem('Choose a valid reviewer account.');
  if (type === 'User') {
    if (!same(which, workspace(req))) problem('Invalid workspace owner.');
    return User.findById(workspace(req)).select('_id name');
  }
  const person = await TeamMember.findOne({
    _id: id(which),
    invitedBy: workspace(req),
    status: 'active',
    isDeleted: false
  });
  if (!person) problem('Active reviewer not found in this workspace.');
  return person;
}
async function validateAssignedPerson(req: Request, which: any, type: string) {
  const person: any = await validatePerson(req,which,type);
  if (type==='TeamMember') {
    await person?.populate?.('role','accessLevel');
    if (person?.role?.accessLevel!=='Admin' && !grants(person?.permissions,'performance','read')) problem(`${person?.name || 'This person'} needs Performance read access in Roles before they can be assigned.`);
  }
  return person;
}
async function editableCycle(req: Request) {
  const c = await get(req, Cycle, req.params.id);
  if (!(await canManageCycle(req,c))) problem('Only an authorized cycle administrator or its assigned HR can manage this cycle.',403);
  checkRevision(c, req.body);
  if (c.eligibility.enrollmentLock) problem('Employee enrollment is running. Wait before changing this cycle.', 409);
  return c;
}
export const handle = (fn: (req: Request, res: Response) => Promise<any>) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (e: any) {
    const status = e.status || (e.code === 11000 ? 409 : e.name === 'VersionError' ? 409 : e.name === 'ValidationError' ? 400 : 500);
    if (status === 500) console.error('[performance]', e.name);
    res.status(status).json({
      message: status === 500 ? 'Unable to complete the performance operation.' : e.code === 11000 ? 'This record already exists.' : e.name === 'VersionError' ? 'Record changed. Reload and retry.' : e.message,
      code: status === 409 ? 'CONFLICT' : 'PERFORMANCE_ERROR'
    });
  }
};
export const meta = handle(async (req, res) => {
  const admin = await can(req, 'performanceSettings');
  const a = actor(req);
  const reassignmentAccess = await workspaceAdmin(req) || !!(await Cycle.exists({workspaceId: workspace(req), 'config.approverId': a.id, 'config.approverType': a.type}));
  const roleHR = !!(await Participant.exists({workspaceId: workspace(req), hrId:a.id, hrType:a.type})) || !!(await Cycle.exists({workspaceId:workspace(req),'config.hrId':a.id,'config.hrType':a.type}));
  const nominate = admin || reassignmentAccess || roleHR || !!(await Participant.exists({
    workspaceId: workspace(req),
    managerId: a.id,
    managerType: a.type
  }));
  const members: any[] = await TeamMember.find({
    invitedBy: workspace(req),
    isDeleted: false,
    status: 'active',
    ...(nominate ? {} : {
      _id: a.id
    })
  }).select('_id name employeeCode isEmployee department location reportingManager reportingManagerModel permissions role').populate('role','accessLevel');
  const owner: any = await User.findById(workspace(req)).select('_id name');
  res.json({
    employees: admin ? members.filter(m => m.isEmployee) : [],
    roleCandidates: nominate ? [{_id:owner?._id,name:owner?.name || 'Owner',type:'User'},...members.filter(m=>m.role?.accessLevel==='Admin' || grants(m.permissions,'performance','read')).map(m=>({_id:m._id,name:m.name,type:'TeamMember'}))] : [],
    reviewers: nominate ? [{
      _id: owner?._id,
      name: owner?.name || 'Owner',
      type: 'User'
    }, ...members.map(m => ({
      _id: m._id,
      name: m.name,
      type: 'TeamMember'
    }))] : [],
    permissions: Object.fromEntries(await Promise.all(['performanceSettings', 'performanceAppraisals', 'performanceCalibration', 'performanceCompensation', 'performanceReports', 'performanceExport', 'performanceAudit'].map(async key => [key, {
      read: await can(req, key),
      write: await can(req, key, 'write'),
      update: await can(req, key, 'update')
    }]))),
    actor: a,
    isAdmin: await workspaceAdmin(req),
    roleAssignments: {hr:roleHR,finalApprover:reassignmentAccess}
  });
});
export const cycles = handle(async (req, res) => {
  if (req.method === 'POST') {
    await need(req, 'performanceSettings', 'write');
    const b = req.body,
      c: any = configData(b.config || {});
    for (const [field, kind, key] of [['formTemplateId', 'FORM', 'questions'], ['competencyTemplateId', 'COMPETENCY', 'competencies']]) {
      if (b[field]) {
        const template = await get(req, Template, b[field]);
        if (template.kind !== kind || template.status !== 'PUBLISHED') problem('Choose a published template of the correct kind.');
        c[key] = template[key].map((v: any) => v.toObject ? v.toObject() : v);
        c[kind === 'FORM' ? 'formTemplateRef' : 'competencyTemplateRef'] = String(template._id) + ':' + template.version;
      }
    }
    validateReviewFields(c);
    validateConfig(c);
    const approver = await validatePerson(req, c.approverId, c.approverType);
    c.approverName = approver?.name || 'Workspace owner';
    if (c.assignmentVersion === 2) {
      const managerPerson=await validateAssignedPerson(req,c.managerId,c.managerType),hrPerson=await validateAssignedPerson(req,c.hrId,c.hrType);
      await validateAssignedPerson(req,c.approverId,c.approverType);
      c.managerName=managerPerson?.name || 'Workspace owner';c.hrName=hrPerson?.name || 'Workspace owner';
    }
    if (b.dateOnly === true && !c.reviewerId && !c.managerId) problem('Select the Manager / HR reviewer for this cycle.');
    if (c.reviewerId) {
      const reviewer = await validatePerson(req, c.reviewerId, c.reviewerType);
      c.reviewerName = reviewer?.name || 'Workspace owner';
    }
    const data: any = {
      workspaceId: workspace(req),
      dateOnly: b.dateOnly === true,
      createdBy: actor(req).id,
      name: text(b.name, 200, true),
      description: text(b.description),
      type: text(b.type || 'ANNUAL', 50),
      timezone: text(b.timezone || 'Asia/Kolkata', 100),
      config: c
    };
    try {
      new Intl.DateTimeFormat('en', {
        timeZone: data.timezone
      });
    } catch {
      problem('Invalid timezone.');
    }
    for (const k of ['start', 'end', 'goalDeadline', 'selfDeadline', 'managerDeadline', 'peerDeadline', 'ackDeadline']) data[k] = data.dateOnly ? performanceDate(b[k], data.timezone, k === 'start' ? 'start' : 'end') : (/^\d{4}-\d{2}-\d{2}$/.test(b[k]) && k === 'start' ? performanceDate(b[k], data.timezone, 'start') : cycleTime(b[k], data.timezone));
    if (!(data.start < data.goalDeadline && data.goalDeadline <= data.selfDeadline && data.selfDeadline <= data.managerDeadline && data.peerDeadline >= data.start && data.peerDeadline <= data.managerDeadline && data.managerDeadline <= data.ackDeadline && data.ackDeadline <= data.end)) problem('Order the cycle dates: start < goals ≤ self ≤ manager ≤ acknowledgement ≤ end; peer deadline must be between cycle start and manager deadline.');
    data.eligibility = {
      employeeIds: Array.isArray(b.employeeIds) ? b.employeeIds.map(id) : [],
      cutoff: data.start
    };
    const doc = new Cycle(data);
    await save(req, doc, 'Cycle drafted');
    return res.status(201).json(doc);
  }
  let query: any = {
    workspaceId: workspace(req)
  };
  if (!(await can(req, 'performanceSettings')) && !(await can(req, 'performanceAppraisals'))) {
    const a = actor(req);
    const ps = await Participant.find({
      workspaceId: workspace(req),
      $or: [{
        employeeId: a.id
      }, {
        managerId: a.id,
        managerType: a.type
      }, {hrId:a.id,hrType:a.type}, {
        peers: {
          $elemMatch: {
            reviewerId: a.id,
            reviewerType: a.type
          }
        }
      }]
    }).select('cycleId');
    query.$or = [{_id: {$in: ps.map((p: any) => p.cycleId)}}, {'config.approverId': a.id, 'config.approverType': a.type}, {'config.hrId':a.id,'config.hrType':a.type}];
  }
  if (!(await can(req, 'performanceSettings'))) query.status = {
    $ne: 'DRAFT'
  };
    if (req.query.activeOnly === 'true') query.status = {$in: ['GOAL_SETTING', 'IN_PROGRESS', 'SELF_ASSESSMENT', 'MANAGER_REVIEW', 'CALIBRATION', 'FINALIZATION']};
  const docs = await Cycle.find(query).sort({
    createdAt: -1
  }).limit(100);
  res.json({
    items: await Promise.all(docs.map((c: any)=>presentCycle(req,c)))
  });
});
export const cycleDetail = handle(async (req, res) => {
  const c = await get(req, Cycle, req.params.id);
  if (!(await can(req, 'performanceSettings')) && !(await can(req, 'performanceAppraisals'))) {
    const a = actor(req);
    const p = await Participant.findOne({
      workspaceId: workspace(req),
      cycleId: c._id,
      $or: [{
        employeeId: a.id
      }, {
        managerId: a.id,
        managerType: a.type
      }, {hrId:a.id,hrType:a.type}, {
        peers: {
          $elemMatch: {
            reviewerId: a.id,
            reviewerType: a.type
          }
        }
      }]
    });
    if (!p && !finalApprover(req, c) && !assignedPerformanceHR({},c,actor(req))) problem('Record not found.', 404);
  }
  res.json(await presentCycle(req,c));
});
export const cycleAction = handle(async (req, res) => {
  const c = await editableCycle(req),
    b = req.body;
  const action = req.params.action;
  if (action === 'preview' || action === 'publish') {
    if (c.status !== 'DRAFT') problem('Roster is already frozen.', 409);
    const base: any = {
      invitedBy: workspace(req), isEmployee: true, isDeleted: false, status: 'active',
      joiningDate: {$lte: c.dateOnly ? performanceDate(formatInTimeZone(c.start, c.timezone, 'yyyy-MM-dd'), c.timezone) : c.start},
      ...(c.eligibility.employeeIds?.length && !c.eligibility.selectionSaved ? {_id: {$in: c.eligibility.employeeIds}} : {})
    };
    let selectedIds: string[] = [];
    if (action === 'publish') {
      if (!Array.isArray(b.employeeIds) || !b.employeeIds.length) problem('Select at least one employee before enrolling.');
      if (b.employeeIds.length > 5000) problem('Select at most 5,000 employees in one cycle.');
      selectedIds = [...new Set<string>(b.employeeIds.map(id))];
      base._id = {$in: selectedIds};
      if (c.eligibility.employeeIds?.length && !c.eligibility.selectionSaved && selectedIds.some(which => !c.eligibility.employeeIds.map(String).includes(which))) problem('An employee is outside this cycle’s eligibility group.');
    }
    // Full records are loaded only for publication. Preview carries at most 50 names
    // per page plus compact IDs for selecting all matches across pages.
    const people: any[] = await TeamMember.find(base)
      .select(action === 'preview' ? '_id name email employeeCode department reportingManager reportingManagerModel' : '_id name email employeeCode department location reportingManager reportingManagerModel')
      .populate('department', 'name').populate('location', 'name').sort({name: 1, _id: 1}).limit(5001);
    if (people.length > 5000) problem('This preview supports up to 5,000 eligible employees. Create a smaller eligibility group.');
    if (action === 'publish' && people.length !== selectedIds.length) problem('Some selected employees are no longer eligible. Refresh the employee list and select again.', 409);
    const managerIds = [...new Set(people.filter(e => e.reportingManagerModel === 'TeamMember' && e.reportingManager).map(e => String(e.reportingManager)))];
    const validManagers = new Set((await TeamMember.find({_id: {$in: managerIds}, invitedBy: workspace(req), status: 'active', isDeleted: false}).select('_id')).map((m: any) => String(m._id)));
    if (c.config.managerId) await validatePerson(req,c.config.managerId,c.config.managerType);
    if (c.config.hrId) await validatePerson(req,c.config.hrId,c.config.hrType);
    if (c.config.reviewerId) await validatePerson(req, c.config.reviewerId, c.config.reviewerType);
    const selectedManagerId=c.config.managerId || c.config.reviewerId, selectedManagerType=c.config.managerType || c.config.reviewerType;
    const blockedReason = (e: any) => selectedManagerType === 'TeamMember' && same(selectedManagerId, e._id)
      ? 'The selected manager cannot review their own appraisal.'
      : c.config.hrType === 'TeamMember' && same(c.config.hrId,e._id) ? 'The selected HR cannot review their own appraisal.' : c.dateOnly && c.config.approverType === 'TeamMember' && same(c.config.approverId, e._id)
        ? 'The selected final approver cannot approve their own appraisal.' : '';
    const ready = (e: any) => !blockedReason(e) && (selectedManagerId ? true : e.reportingManagerModel === 'User' ? same(e.reportingManager, workspace(req))
      : e.reportingManagerModel === 'TeamMember' && !same(e.reportingManager, e._id) && validManagers.has(String(e.reportingManager)));
    if (action === 'preview') {
      const search = text(b.q, 100).toLowerCase();
      const departmentId = b.departmentId ? id(b.departmentId) : '';
      const only = Array.isArray(b.selectedOnly) ? new Set(b.selectedOnly.map(id)) : null;
      const matches = people.filter(e => (!search || [e.name, e.email, e.employeeCode].some(v => String(v || '').toLowerCase().includes(search)))
        && (!departmentId || same(e.department?._id || e.department, departmentId)) && (!only || only.has(String(e._id))));
      const limit = 50, pages = Math.max(1, Math.ceil(matches.length / limit));
      const page = Math.min(pages, Math.max(1, Math.floor(Number(b.page) || 1)));
      const departments = new Map<string, string>();
      for (const e of people) if (e.department?._id) departments.set(String(e.department._id), e.department.name || 'Department');
      return res.json({
        items: matches.slice((page - 1) * limit, page * limit).map(e => ({_id: e._id, name: e.name, employeeCode: e.employeeCode,
          department: e.department?.name, managerMissing: !ready(e), ready: ready(e), reviewerName: c.config.reviewerName, blockedReason: blockedReason(e) || undefined})),
        eligible: matches.length, eligibleTotal: people.length, ready: matches.filter(ready).length,
        missingManagers: matches.filter(e => !ready(e)).length, selectableIds: matches.filter(ready).map(e => String(e._id)),
        departments: [...departments].map(([value, label]) => ({value, label})), page, limit, pages
      });
    }
    if (!c.config.policyConfirmed) problem('Confirm the scoring, privacy and eligibility policy before publishing.');
    if (!people.length || people.some(e => !ready(e))) problem(selectedManagerId ? 'The selected manager, HR and final approver cannot review or approve their own appraisal. Remove blocked employees from this cycle’s selection.' : 'Selected employees need valid reporting managers. Refresh the list to remove blocked employees.', 409);
    // Employees may participate in multiple cycles, including overlapping periods.
    // The participant index still prevents duplicates within this same cycle.
    const lock = crypto.randomUUID();
    const acquired = await Cycle.updateOne({_id: c._id, workspaceId: workspace(req), status: 'DRAFT', __v: c.__v,
      'eligibility.enrollmentLock': {$exists: false}}, {$set: {'eligibility.enrollmentLock': lock}});
    if (acquired.matchedCount !== 1) problem('Enrollment is already running or this cycle changed. Refresh before trying again.', 409);
    try {
      // A failed draft attempt is not a published roster. Reconcile it with the
      // explicitly confirmed selection before retrying, while holding the lock.
      await Participant.deleteMany({workspaceId: workspace(req), cycleId: c._id, employeeId: {$nin: selectedIds}});
      const operations = people.map(e => ({updateOne: {
        filter: {workspaceId: workspace(req), cycleId: c._id, employeeId: e._id},
        update: {$set: {workspaceId: workspace(req), cycleId: c._id, employeeId: e._id,
          employeeName: e.name, employeeEmail: e.email, employeeCode: e.employeeCode,
          managerId: c.config.managerId || c.config.reviewerId || e.reportingManager, managerType: c.config.managerType || c.config.reviewerType || e.reportingManagerModel,
          managerName: c.config.managerName || c.config.reviewerName,
          hrId:c.config.hrId || workspace(req),hrType:c.config.hrType || 'User',hrName:c.config.hrName || 'Workspace owner',roleAssignmentVersion:c.config.assignmentVersion,
          departmentId: e.department?._id, departmentName: e.department?.name,
          locationId: e.location?._id, locationName: e.location?.name, createdBy: actor(req).id}}, upsert: true
      }}));
      for (let offset = 0; offset < operations.length; offset += 200) await Participant.bulkWrite(operations.slice(offset, offset + 200), {ordered: true});
      c.eligibility = {...c.eligibility, employeeIds: selectedIds, selectionSaved: true, selectedCount: selectedIds.length};
      delete c.eligibility.enrollmentLock;
      c.status = 'GOAL_SETTING'; c.rosterFrozenAt = new Date();
      await save(req, c, 'Selected employees enrolled', `${selectedIds.length} employees explicitly selected`);
    } finally {
      await Cycle.updateOne({_id: c._id, workspaceId: workspace(req), 'eligibility.enrollmentLock': lock}, {$unset: {'eligibility.enrollmentLock': 1}});
    }
    const enrolled = await Participant.find({workspaceId: workspace(req), cycleId: c._id}).select('_id employeeId __v');
    const events = enrolled.map((p: any) => ({updateOne: {
      filter: {workspaceId: workspace(req), key: `${p._id}:cycle-opened:${p.__v}:${p.employeeId}`},
      update: {$setOnInsert: {workspaceId: workspace(req), key: `${p._id}:cycle-opened:${p.__v}:${p.employeeId}`,
        recipientId: p.employeeId, title: 'Performance cycle opened', message: 'You were enrolled in a performance cycle. Review and agree your goals.',
        link: '/dashboard/performance?tab=goals', status: 'PENDING'}}, upsert: true
    }}));
    try {
      for (let offset = 0; offset < events.length; offset += 200) await Event.bulkWrite(events.slice(offset, offset + 200), {ordered: true});
    } catch {
      console.warn('[performance] Cycle enrolled; notification queue needs a retry.');
      return res.json({...c.toObject(), message: 'Employees enrolled successfully. Some notifications could not be queued; employee records are available in Performance.'});
    }
  } else if (action === 'phase') {
    const order = ['GOAL_SETTING', 'IN_PROGRESS', 'SELF_ASSESSMENT', 'MANAGER_REVIEW', 'CALIBRATION', 'FINALIZATION'];
    const pos = order.indexOf(c.status);
    if (pos < 0 || b.status !== order[pos + 1]) problem('Advance only to the next phase.', 409);
    if (+new Date() < +new Date(c.start)) problem('The cycle has not started.', 409);
    c.status = b.status;
    c.pendingStageNotification={phase:c.status,revision:c.__v+1};
    await save(req, c, 'Cycle phase advanced');
    await flushPerformanceStageRequests(c);
  } else if (action === 'reopen-review' || action === 'reopen-self') {
    if (['DRAFT', 'COMPLETED', 'CANCELLED'].includes(c.status)) problem('Only an active cycle may reopen a review window.', 409);
    const reason = text(b.reason, 2000, true);
    c.status = action === 'reopen-self' ? 'SELF_ASSESSMENT' : 'MANAGER_REVIEW';
    await save(req, c, 'Review phase reopened', reason);
  } else if (action === 'extend') {
    if (['COMPLETED', 'CANCELLED'].includes(c.status)) problem('Closed cycle cannot be extended.', 409);
    const key = b.field;
    if (!['goalDeadline', 'selfDeadline', 'managerDeadline', 'peerDeadline', 'ackDeadline', 'end'].includes(key)) problem('Invalid deadline.');
    const d = c.dateOnly ? performanceDate(b.value, c.timezone) : cycleTime(b.value, c.timezone);
    if (d <= c[key]) problem('Extensions must move forward.');
    const reason = text(b.reason, 2000, true);
    const copy = {
      goalDeadline: c.goalDeadline,
      selfDeadline: c.selfDeadline,
      managerDeadline: c.managerDeadline,
      peerDeadline: c.peerDeadline,
      ackDeadline: c.ackDeadline,
      end: c.end,
      [key]: d
    };
    if (!(copy.goalDeadline <= copy.selfDeadline && copy.selfDeadline <= copy.managerDeadline && copy.peerDeadline <= copy.managerDeadline && copy.managerDeadline <= copy.ackDeadline && copy.ackDeadline <= copy.end)) problem('Extend later deadlines first so dates remain ordered.');
    c[key] = d;
    await save(req, c, 'Deadline extended', reason);
  } else if (action === 'complete') {
    if (c.status !== 'FINALIZATION') problem('Reach finalization first.', 409);
    if (+new Date() < +new Date(c.ackDeadline)) problem('Wait until the acknowledgement/appeal deadline before completing the cycle.', 409);
    const incomplete = await Participant.countDocuments({
      workspaceId: workspace(req),
      cycleId: c._id,
      status: 'ACTIVE',
      $or: [
        {'appraisal.status': {$ne: 'COMPLETED'}},
        {'appraisal.correcting': true},
        {'appraisal.appeals': {$elemMatch: {status: 'OPEN'}}},
        {'manager.status': {$nin: ['SUBMITTED', 'LOCKED']}}
      ]
    });
    if (incomplete) problem(`${incomplete} included appraisals are not completed.`, 409);
    c.status = 'COMPLETED';
    await save(req, c, 'Cycle completed');
  } else if (action === 'cancel') {
    if (['COMPLETED', 'CANCELLED'].includes(c.status)) problem('Cycle is closed.', 409);
    c.status = 'CANCELLED';
    await save(req, c, 'Cycle cancelled', text(b.reason, 2000, true));
  } else problem('Unknown cycle action.');
  res.json(await presentCycle(req,c));
});
async function scoped(req: Request, includePeers = true) {
  const a = actor(req),
    query: any = {
      workspaceId: new mongoose.Types.ObjectId(workspace(req))
    };
  if (!(await can(req, 'performanceAppraisals'))) query.$or = [{
    employeeId: new mongoose.Types.ObjectId(a.id)
  }, {
    managerId: new mongoose.Types.ObjectId(a.id),
    managerType: a.type
  }, ...(includePeers ? [{
    peers: {
      $elemMatch: {
        reviewerId: new mongoose.Types.ObjectId(a.id),
        reviewerType: a.type
      }
    }
  }] : [])];
  if (query.$or) {
    const approvals = await Cycle.find({workspaceId: workspace(req), $or:[{'config.approverId': a.id, 'config.approverType': a.type},{'config.hrId':a.id,'config.hrType':a.type}]}).select('_id config');
    query.$or.push({hrId:a.id,hrType:a.type},{cycleId: {$in: approvals.map((c: any) => c._id)},hrId:{$exists:false}});
    query.$or.push({cycleId:{$in:approvals.filter((c: any)=>assigned(c.config.approverId,c.config.approverType,a)).map((c: any)=>c._id)}});
  }
  if (!(await can(req, 'performanceSettings'))) {
    const visible = await Cycle.find({
      workspaceId: new mongoose.Types.ObjectId(workspace(req)),
      status: {
        $ne: 'DRAFT'
      }
    }).select('_id');
    const ids = visible.map((c: any) => c._id);
    query.cycleId = {
      $in: req.query.cycleId ? ids.filter((v: any) => same(v, req.query.cycleId)) : ids
    };
    } else if (req.query.cycleId) query.cycleId = new mongoose.Types.ObjectId(id(req.query.cycleId));
  if (req.query.activeOnly === 'true') {
    const activeCycles = await Cycle.find({workspaceId: new mongoose.Types.ObjectId(workspace(req)), status: {$in: ['GOAL_SETTING', 'IN_PROGRESS', 'SELF_ASSESSMENT', 'MANAGER_REVIEW', 'CALIBRATION', 'FINALIZATION']}}).select('_id');
    // Intersect with the actor/cycle scope above; never replace authorization filters.
    query.$and = [...(query.$and || []), {cycleId: {$in: activeCycles.map((c: any) => c._id)}}];
  }
  return query;
}
export const participants = handle(async (req, res) => {
  const view = String(req.query.view || '');
  const query = await scoped(req, !view || view === 'peer');
  const a = actor(req);
  if (req.query.activeOnly === 'true') query.status = 'ACTIVE';
  // Workflow tabs are separate work queues, not copies of the employee directory.
  const phases: Record<string, string[]> = {
    goals: ['GOAL_SETTING', 'IN_PROGRESS'],
    assessments: ['SELF_ASSESSMENT', 'MANAGER_REVIEW'],
    appraisals: ['MANAGER_REVIEW', 'CALIBRATION', 'FINALIZATION'],
    calibration: ['CALIBRATION'],
    feedback: ['GOAL_SETTING', 'IN_PROGRESS', 'SELF_ASSESSMENT', 'MANAGER_REVIEW', 'CALIBRATION', 'FINALIZATION'],
    peer: ['SELF_ASSESSMENT', 'MANAGER_REVIEW']
  };
  if (view === 'appeals') {
    query.$and=[...(query.$and || []), {'appraisal.appeals':{$elemMatch:{status:'OPEN'}}}];
    if (!(await workspaceAdmin(req))) query.$and.push({$or:[{hrId:a.id,hrType:a.type}, {hrId:{$exists:false},workspaceId:a.type==='User' ? a.id : null}]});
  }
  if (phases[view]) {
    const relevant = await Cycle.find({workspaceId: workspace(req), status: {$in: phases[view]}}).select('_id');
    query.$and = [...(query.$and || []), {cycleId: {$in: relevant.map((c: any) => c._id)}}, {status: 'ACTIVE'}];
  }
  if (view === 'appraisals' || view === 'calibration') query.$and = [...(query.$and || []), {
    'manager.status': {$in: ['SUBMITTED', 'LOCKED']}
  }, {$or: [{'appraisal.publications.0': {$exists: false}}, {'appraisal.correcting': true}]}];
  if (view === 'feedback') query.$and = [...(query.$and || []), {$or: [
    {'feedback.0': {$exists: true}}, {'checkins.0': {$exists: true}}
  ]}];
  if (view === 'development') {
    const planCycles = await Cycle.find({workspaceId: workspace(req), status: {$nin: ['DRAFT', 'CANCELLED']}}).select('_id');
    query.$and = [...(query.$and || []), {cycleId: {$in: planCycles.map((c: any) => c._id)}}, {'development.0': {$exists: true}}, {status: 'ACTIVE'}];
  }
  if (req.query.view === 'peer') query.$and = [...(query.$and || []), {
    peers: { $elemMatch: { reviewerId: new mongoose.Types.ObjectId(a.id), reviewerType: a.type } }
  }];
  if (req.query.view === 'history') query.$and = [...(query.$and || []), {
    'appraisal.publications.0': { $exists: true }
  }];
  const page = Math.max(1, Number(req.query.page) || 1),
    limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  if (req.query.q) query.employeeName = {
    $regex: text(req.query.q, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    $options: 'i'
  };
  const [docs, total] = await Promise.all([Participant.find(query).sort({
    employeeName: 1,
    _id: 1
  }).skip((page - 1) * limit).limit(limit), Participant.countDocuments(query)]);
  // Count over the full authorized result set; the browser only loads one page.
  const workspaceReviews = await can(req, 'performanceAppraisals');
  const approvalCycles = workspaceReviews ? [] : await Cycle.find({workspaceId: workspace(req), 'config.approverId': a.id, 'config.approverType': a.type}).select('_id');
  const summaryScope = workspaceReviews ? query : { $and: [query, { $or: [
    { employeeId: new mongoose.Types.ObjectId(a.id) }, { managerId: new mongoose.Types.ObjectId(a.id), managerType: a.type },
    {cycleId: {$in: approvalCycles.map((c: any) => c._id)}}, {hrId:a.id,hrType:a.type}
  ] }] };
  const count = (extra: any) => Participant.countDocuments({ $and: [summaryScope, { status: 'ACTIVE' }, extra] });
  const [included, selfSubmitted, managerSubmitted, published] = await Promise.all([
    count({}), count({ 'self.status': { $in: ['SUBMITTED', 'LOCKED'] } }),
    count({ 'manager.status': { $in: ['SUBMITTED', 'LOCKED'] } }),
    count({ 'appraisal.publications.0': { $exists: true } })
  ]);
  const items = [];
  for (const p of docs) {
    const c = await get(req, Cycle, p.cycleId);
    const v = await show(req, p, c);
    items.push({
      _id: v._id,
      cycleId: v.cycleId,
      cycle: { _id: c._id, name: c.name, status: c.status, start: c.start, timezone: c.timezone,
        goalDeadline: c.goalDeadline, selfDeadline: c.selfDeadline, managerDeadline: c.managerDeadline,
        peerDeadline: c.peerDeadline, ackDeadline: c.ackDeadline, config:{assignmentVersion:c.config.assignmentVersion,hrName:c.config.hrName,approverName:c.config.approverName,approverId:c.config.approverId,approverType:c.config.approverType} },
      managerId: v.managerId,
      managerType: v.managerType,
      hrId:v.hrId,hrType:v.hrType,hrName:v.hrName,managerName:v.managerName,workflowPermissions:v.workflowPermissions,
      goalSetState: !v.goals?.some((g: any) => g.status !== 'CANCELLED') ? 'NONE'
        : v.goals.filter((g: any) => g.status !== 'CANCELLED').every((g: any) => g.agreement === 'APPROVED') ? 'APPROVED'
        : v.goals.filter((g: any) => g.status !== 'CANCELLED').every((g: any) => g.agreement === 'SUBMITTED') ? 'SUBMITTED' : 'DRAFT',
      pendingVerification: v.goals?.filter((g: any) => g.status !== 'CANCELLED' && !g.verified).length,
      publicationCount: v.appraisal?.publications?.length || 0,
      hasPeerTask: p.peers.some((r: any) => assigned(r.reviewerId, r.reviewerType, a)),
      peerTaskStatus: p.peers.find((r: any) => assigned(r.reviewerId, r.reviewerType, a))?.status,
      employeeId: v.employeeId,
      employeeName: v.employeeName,
      employeeCode: v.employeeCode,
      departmentName: v.departmentName,
      status: v.status,
      goalCount: v.goals?.filter((g: any) => g.status !== 'CANCELLED').length,
      selfStatus: v.self?.status,
      managerStatus: v.manager?.status,
      appraisalStatus: v.appraisal?.status || 'MANAGER_REVIEW',
      peerOnly: v.peerOnly
    });
  }
  res.json({
    items,
    total,
    page,
    limit,
    summary: { included, selfSubmitted, managerSubmitted, published }
  });
});
export const participant = handle(async (req, res) => {
  const p = await get(req, Participant, req.params.id),
    c = await get(req, Cycle, p.cycleId);
  res.json({
    ...(await show(req, p, c)),
    cycle: await presentCycle(req,c)
  });
});
export const participantAction = handle(async (req, res) => {
  const p = await get(req, Participant, req.params.id),
    c = await get(req, Cycle, p.cycleId),
    a = actor(req),
    b = req.body,
    action = req.params.action;
  await show(req, p, c);
  await authorizeMutation(req,p,c,String(req.params.action));
  checkRevision(p, b);
  if (action === 'reassign' || action === 'exclude' || action === 'waive-self') {
    const role=b.role || 'manager';
    if (action === 'reassign') {if (!(await canReassign(req,c))) problem('Only Admin or this cycle’s final approver can change assignments.',403);}
    else await need(req,'performanceSettings');
    const reason=text(b.reason,1500,true);
    let auditReason=reason;
    if (action === 'reassign' && role === 'hr') {
      if (c.status === 'CANCELLED') problem('Cancelled cycles are locked.',409);
      const newHR=await validateAssignedPerson(req,b.hrId,b.hrType), previous=performancePerson(p,c,'hr');
      if (b.hrType==='TeamMember' && same(b.hrId,p.employeeId)) problem('An employee cannot be their own HR reviewer.');
      if (assigned(b.hrId,b.hrType,{id:String(previous.id),type:previous.type})) problem('Choose a different HR.');
      p.hrId=id(b.hrId);p.hrType=b.hrType;p.hrName=newHR?.name || 'Workspace owner';p.roleAssignmentVersion=2;
      auditReason=`${previous.name || previous.id} → ${p.hrName}. ${reason}`;
      if (!p.appraisal.publications?.length || p.appraisal.correcting) {
        if (p.appraisal.calibration) p.appraisal.calibrationHistory=[...(p.appraisal.calibrationHistory || []),p.appraisal.calibration];
        p.appraisal.calibration=null;p.appraisal.approval=null;
        p.appraisal.hrRecheckRequired=!!(c.config.requiredCalibration && p.appraisal.calculation);
        p.appraisal.status=c.config.requiredCalibration ? 'CALIBRATION' : 'HR_REVIEW';
      }
      for (const appeal of p.appraisal.appeals || []) if (appeal.status==='OPEN') {appeal.assignedHrId=p.hrId;appeal.assignedHrType=p.hrType;appeal.assignedHrName=p.hrName;}
      const appealOpen=p.appraisal.appeals?.some((v:any)=>v.status==='OPEN');
      queuePerformanceRoleRequest(p,c,'hr',appealOpen ? 'appeal-submitted' : 'hr-reassigned',appealOpen ? 'Employee appeal reassigned to you' : 'HR responsibility assigned',`${p.employeeName}: review your assigned HR work.`,appealOpen ? 'appeals' : 'appraisals');
    } else {
      if (['COMPLETED','CANCELLED'].includes(c.status) || p.appraisal.publications?.length) problem('Use correction workflow for closed records.',409);
      if (action==='reassign') {
        if (role!=='manager') problem('Choose Manager or HR to reassign.');
        const person=await validateAssignedPerson(req,b.managerId,b.managerType);
        if (b.managerType==='TeamMember' && same(b.managerId,p.employeeId)) problem('An employee cannot be their own manager.');
        if (assigned(b.managerId,b.managerType,{id:String(p.managerId),type:p.managerType})) problem('Choose a different manager.');
        const previous=p.managerName || String(p.managerId), oldReview=snapshot(p.manager);
        p.managerId=id(b.managerId);p.managerType=b.managerType;p.managerName=person?.name || 'Workspace owner';
        p.manager={status:'OPEN',answers:{},goalRatings:{},competencyRatings:{},goalRatingReasons:{},versions:[...(p.manager.versions || []),oldReview]};
        p.goals.forEach((g:any)=>{g.verified=false;g.verifiedAt=undefined;g.verifiedById=undefined;g.verifiedByName=undefined;g.verifiedByRole=undefined;if(g.metric==='MANUAL')g.manualRating=undefined;});
        invalidate(p);auditReason=`${previous} → ${p.managerName}. ${reason}`;
        queuePerformanceRoleRequest(p,c,'manager','manager-reassigned','Manager responsibility assigned',`You are now the manager for ${p.employeeName}.`,'assessments');
      }
      if(action==='exclude'){p.status='EXCLUDED';p.excludedReason=reason;}
      if(action==='waive-self')p.exceptions.push({type:'SELF_WAIVER',reason,actorId:a.id,at:new Date()});
    }
    await save(req,p,action==='reassign' ? role==='hr' ? 'HR reassigned' : 'Reviewer reassigned' : action,auditReason);
    return res.json(await show(req,p,c));
  }
  if (action !== 'development') open(p, c);
  if (action === 'goal') {
    if (!employee(p, a) && !manager(p, a) && !(await can(req, 'performanceAppraisals', 'update'))) problem('Not your goal set.', 403);
    if (!['GOAL_SETTING', 'IN_PROGRESS'].includes(c.status)) problem('Goal editing window is closed.', 409);
    deadline(c.goalDeadline);
    invalidate(p);
    const g = b.goalId ? p.goals.id(id(b.goalId)) : null;
    if (b.goalId && !g) problem('Goal not found.', 404);
    const data: any = {
      title: goalText(b.title, 'Goal title', 200, true),
      description: goalText(b.description, 'Expected result and evidence', 5000, true),
      metric: b.metric,
      baseline: finite(b.baseline === undefined ? 0 : b.baseline, 'Starting value', -1e12, 1e12),
      target: finite(b.target === undefined ? 100 : b.target, 'Target', -1e12, 1e12),
      unit: text(b.unit, 60),
      weight: finite(b.weight, 'Weight', 0.01, 100),
      due: cycleTime(b.due || c.goalDeadline, c.timezone)
    };
    if (!b.due) problem('Choose a target completion date.');
    if (data.due < c.start || data.due > c.end) problem('Goal due date must fall inside the cycle.');
    if (!['HIGHER', 'LOWER', 'BINARY', 'MILESTONE', 'MANUAL'].includes(data.metric)) problem('Choose a supported metric.');
    const otherWeight = p.goals.filter((goal:any)=>goal.status!=='CANCELLED' && String(goal._id)!==String(b.goalId || '')).reduce((n:number,goal:any)=>n+goal.weight,0);
    if(otherWeight + data.weight > 100 + 1e-9) problem(`Only ${Math.max(0,100-otherWeight).toFixed(2)}% goal weight is available. Reduce another goal before adding this allocation.`);
    if (data.metric === 'MILESTONE') {
      if (!Array.isArray(b.milestones) || !b.milestones.length || b.milestones.length > 30) problem('Add up to 30 milestones.');
      data.milestones = b.milestones.map((m: any, index: number) => ({
        title: goalText(m.title, `Milestone ${index+1} title`, 200, true),
        weight: finite(m.weight, `Milestone ${index+1} weight`, 0.01, 100),
        done: false
      }));
      if(new Set(data.milestones.map((m:any)=>m.title.toLowerCase())).size!==data.milestones.length)problem('Give every milestone a different title.');
      const shares=normalizedWeights(data.milestones.map((m:any)=>m.weight));
      data.milestones.forEach((m:any,i:number)=>m.weight=shares[i]);
    }
    attainment({
      ...data,
      current: 0,
      manualRating: 1
    });
    if (g) {
      if (g.agreement === 'APPROVED' && !manager(p, a) && !(await can(req, 'performanceAppraisals', 'update'))) problem('Manager approval is required to amend an agreed goal.', 403);
      const methodChanged = g.metric !== data.metric;
      if(methodChanged && b.resetProgress !== true) problem('Changing the review method resets current progress and verification. Confirm the reset; previous evidence remains in history.');
      const priorProgress = g.progress.map((v:any)=>v.toObject ? v.toObject() : v);
      g.versions.push({...snapshot(g),progress:priorProgress});
      if(!methodChanged && data.metric==='MILESTONE') {
        const old=g.milestones.map((m:any)=>m.toObject ? m.toObject() : m);
        data.milestones=data.milestones.map((m:any)=>{const match=old.find((x:any)=>x.title===m.title);return {...m,...(match?{_id:match._id,done:match.done}:{})};});
      }
      if(methodChanged){
        g.activity.push({at:new Date(),action:'measurement-reset',...(await goalActor(req,p)),note:`Review method changed from ${g.metric} to ${data.metric}. Previous total: ${g.current}. ${text(b.reason,2000,true)}`,previousProgress:priorProgress});
        g.progress=[];g.current=['HIGHER','LOWER'].includes(data.metric)?data.baseline:0;g.status='NOT_STARTED';g.deliveryStage='NOT_STARTED';g.workStatus='ON_TRACK';g.manualRating=undefined;
      } else if(data.metric==='MILESTONE') {
        g.current=data.milestones.filter((m:any)=>m.done).reduce((sum:number,m:any)=>sum+m.weight,0);
        g.status=g.current>=100?'COMPLETED':g.current>0?'IN_PROGRESS':'NOT_STARTED';
      }
      delete p.manager.goalRatings[String(g._id)];
      if(p.manager.goalRatingReasons)delete p.manager.goalRatingReasons[String(g._id)];
      g.set({
        ...data,
        agreement: 'DRAFT',
        version: g.version + 1,
        verified: false, approvedAt: undefined, approvedByName: undefined, approvedById: undefined,
        verifiedAt: undefined, verifiedByName: undefined, verifiedById: undefined, verifiedByRole: undefined
      });
    } else {
      if (p.goals.length >= 50) problem('Maximum 50 goals per employee per cycle.');
      p.goals.push({...data, current: ['HIGHER', 'LOWER'].includes(data.metric) ? data.baseline : 0});
    }
    const savedGoal = g || p.goals[p.goals.length - 1];
    savedGoal.activity.push({at: new Date(), action: 'goal', ...(await goalActor(req, p)), note: g ? text(b.reason, 2000, true) : 'Goal created'});
    p.goalSetRevision++;
    await save(req, p, 'Goal saved', g ? text(b.reason, 2000, true) : '');
  } else if (action === 'submit-goals') {
    if (!employee(p, a) && !manager(p, a)) await reviewAccess(req, p);
    deadline(c.goalDeadline);
    if (!['GOAL_SETTING', 'IN_PROGRESS'].includes(c.status)) problem('Goal agreement phase has closed.', 409);
    const included=p.goals.filter((g:any)=>g.status!=='CANCELLED');
    const shares=normalizedWeights(included.map((g:any)=>g.weight));
    included.forEach((g:any,i:number)=>g.weight=shares[i]);
    p.goals.forEach((g: any) => {
      if (g.status !== 'CANCELLED') g.agreement = 'SUBMITTED';
    });
    queuePerformanceRoleRequest(p,c,'manager','goals-submitted','Goal approval requested',`${p.employeeName} submitted goals for your approval.`);
    await save(req, p, 'Goals submitted');
  } else if (action === 'approve-goals' || action === 'return-goals') {
    await reviewAccess(req, p);
    if (!['GOAL_SETTING', 'IN_PROGRESS'].includes(c.status)) problem('Goal agreement phase has closed.', 409);
    deadline(c.goalDeadline);
    if (!p.goals.length || p.goals.some((g: any) => g.status !== 'CANCELLED' && g.agreement !== 'SUBMITTED')) problem('Submit the entire goal set first.', 409);
    weights(p.goals.filter((g: any) => g.status !== 'CANCELLED').map((g: any) => g.weight));
    const stamp = await goalActor(req, p);
    p.goals.forEach((g: any) => {
      if (g.status !== 'CANCELLED') {
        g.agreement = action === 'approve-goals' ? 'APPROVED' : 'CHANGES_REQUIRED';
        g.approvedAt = action === 'approve-goals' ? new Date() : undefined;
        g.approvedByName = action === 'approve-goals' ? stamp.actorName : undefined;
        g.approvedById = action === 'approve-goals' ? stamp.actorId : undefined;
        g.activity.push({at: new Date(), action, ...stamp, note: text(b.reason, 2000)});
      }
    });
    notify(req, p, action, 'Goal review update', 'Your goal set has been reviewed. Open Performance for the result.');
    await save(req, p, action, action === 'return-goals' ? text(b.reason, 2000, true) : '');
  } else if (action === 'progress' || action === 'verify-goal' || action === 'cancel-goal') {
    const g = p.goals.id(id(b.goalId));
    if (!g) problem('Goal not found.', 404);
    if (g.status === 'CANCELLED') problem('Cancelled goals cannot be changed.', 409);
    if (g.agreement !== 'APPROVED') problem('Approve this goal first.', 409);
    if (action === 'cancel-goal') {
      if (!['GOAL_SETTING', 'IN_PROGRESS'].includes(c.status)) problem('Goal editing window is closed.', 409);
      deadline(c.goalDeadline);
    }
    invalidate(p);
    const stamp = await goalActor(req, p);
    if (action === 'progress') {
      if (!employee(p, a) && !manager(p, a)) problem('Only the employee or assigned manager can record progress.', 403);
      if (!['GOAL_SETTING', 'IN_PROGRESS'].includes(c.status)) problem('Progress window closed.', 409);
      if (g.status === 'CANCELLED') problem('Cancelled goal cannot receive progress.');
      const previous = g.current;
      const mode = b.mode || 'TOTAL'; // Older clients submit cumulative totals.
      if (!['ADD', 'TOTAL'].includes(mode)) problem('Choose add work or set total.');
      if (mode === 'ADD' && g.metric !== 'HIGHER') problem('Additional work is only supported for count goals.');
      const input = finite(b.current, mode === 'ADD' ? 'Additional work' : 'Current total', mode === 'ADD' ? 0 : -1e12, 1e12);
      g.current = finite(mode === 'ADD' ? previous + input : input, 'Resulting total', -1e12, 1e12);
      if (g.metric === 'BINARY' && b.deliveryStage) g.current=b.deliveryStage==='READY_FOR_REVIEW'?1:0;
      if (g.metric === 'BINARY' && ![0, 1].includes(g.current)) problem('Binary value must be 0 or 1.');
      if (g.metric === 'MILESTONE') {
        const selected = Array.isArray(b.completedMilestones) ? b.completedMilestones.map(String) : [];
        if(selected.some((key:string)=>!g.milestones.some((m:any)=>String(m._id)===key)))problem('Select only milestones belonging to this goal.');
        g.milestones.forEach((m: any) => {
          m.done = selected.includes(String(m._id));
        });
      }
      // Quality is rated by the reviewer when verifying, not by the employee.
      if (g.metric === 'MANUAL') g.manualRating = undefined;
      if (g.metric === 'MILESTONE') g.current = g.milestones.filter((m: any) => m.done).reduce((n: number, m: any) => n + m.weight, 0);
      goalProgressState(g,b);
      g.verified = false;
      delete p.manager.goalRatings[String(g._id)];
      if(p.manager.goalRatingReasons)delete p.manager.goalRatingReasons[String(g._id)];
      g.verifiedAt = undefined; g.verifiedByName = undefined; g.verifiedById = undefined; g.verifiedByRole = undefined;
      const links = evidenceLinks(b.links);
      if (b.fileIds !== undefined && (!Array.isArray(b.fileIds) || b.fileIds.length > 5)) problem('Attach up to five evidence files per update.');
      const fileIds: string[] = [...new Set<string>((b.fileIds || []).map(id))];
      const files = fileIds.length ? await File.find({_id: {$in: fileIds}, workspaceId: workspace(req), participantId: p._id,
        goalId: g._id, ownerId: a.id, ownerType: a.type, status: 'CONFIRMED', visibility: 'EMPLOYEE_SHARED'}).select('_id name mime size') : [];
      if (files.length !== fileIds.length) problem('An evidence file is missing, unavailable, or belongs to another goal or uploader.', 409);
      queuePerformanceRoleRequest(p,c,'manager','evidence-review-request','Goal evidence needs review',`${p.employeeName}: review the latest progress for ${g.title}.`);
      g.progress.push({
        fileIds, links, files: files.map((f: any) => ({fileId: f._id, name: f.name, mime: f.mime, size: f.size})),
        at: new Date(),
        value: g.current,
        note: goalText(b.note, 'Progress update and evidence', 2000, true),
        ...stamp, previous, delta: g.current - previous, mode, status: g.status, deliveryStage:g.deliveryStage, workStatus:g.workStatus
      });
    } else {
      await reviewAccess(req, p);
      if (action === 'verify-goal') {
        if (!g.progress.length) problem('Record progress and evidence before verification.', 409);
        if (g.metric === 'MANUAL') g.manualRating = finite(b.manualRating, 'Quality rating', 1, 5);
        g.verified = true;
        g.verifiedAt = new Date(); g.verifiedByName = stamp.actorName; g.verifiedById = stamp.actorId; g.verifiedByRole = stamp.actorRole;
      } else {
        g.status = 'CANCELLED';
        g.verified = false;
      }
    }
    g.activity.push({at: new Date(), action, ...stamp, value: g.current, status: g.status, deliveryStage:g.deliveryStage,workStatus:g.workStatus,
      note: text(action === 'cancel-goal' ? b.reason : b.note, 2000), manualRating: g.manualRating});
    await save(req, p, action, action === 'cancel-goal' ? text(b.reason, 2000, true) : '');
  } else if (action === 'assessment-save' || action === 'assessment-submit') {
    const kind = b.kind;
    if (!['self', 'manager'].includes(kind)) problem('Choose self or manager assessment.');
    const target = p[kind];
    if (kind === 'self' && !employee(p, a)) problem('Only the employee can write the self assessment.', 403);
    if (kind === 'manager' && !manager(p, a)) problem('Only the assigned manager can write the manager assessment.', 403);
    if (target.status === 'SUBMITTED' || target.status === 'LOCKED') problem('Submitted assessment is locked. Request an authorized return.', 409);
    if (kind === 'self') {
      if (c.status !== 'SELF_ASSESSMENT') problem('Self assessment phase is not open.', 409);
      deadline(c.selfDeadline);
    } else {
      if (c.status !== 'MANAGER_REVIEW') problem('Manager review phase is not open.', 409);
      deadline(c.managerDeadline);
    }
    const answers: any = {};
    for (const q of c.config.questions) {
      const value = text(b.answers?.[q.key], 5000);
      if (action === 'assessment-submit' && q.required && !value) problem('Complete ' + q.label + '.');
      answers[q.key] = value;
    }
    target.answers = answers;
    target.summary = text(b.summary, 10000);
    target.actorId = a.id;
    target.actorType = a.type;
    const previousRatings = {...target.goalRatings};
    target.goalRatings = {};
    target.goalRatingReasons = {};
    target.competencyRatings = {};
    for (const g of p.goals.filter((v: any) => v.status !== 'CANCELLED')) {
      const key=String(g._id), value=b.goalRatings?.[key];
      if(kind==='manager'){
        if(g.metric==='MANUAL' && (!g.verified || g.manualRating==null)) {
          if(action==='assessment-submit')problem(`Verify quality evidence and set the quality rating for “${g.title}” first.`);
          continue;
        }
        const suggested=suggestedGoalRating(g);
        const actual=value==null||value===''?suggested:rating(value);
        const reason=goalText(b.goalRatingReasons?.[key], `Rating change reason for “${g.title}”`,2000);
        if(Math.abs(actual-suggested)>0.000001&&!reason)problem(`Explain why the rating for “${g.title}” differs from the suggested ${suggested}/5.`);
        target.goalRatings[key]=actual;
        if(reason)target.goalRatingReasons[key]=reason;
        if(previousRatings[key]!==actual || reason) target.ratingChanges.push({at:new Date(),goalId:key,previous:previousRatings[key],suggested,rating:actual,reason,actorId:a.id,actorType:a.type});
      }else if(value!=null&&value!=='')target.goalRatings[key]=rating(value);
    }
    if(kind==='manager')target.ratingPolicyVersion=2;
    for (const key of c.config.competencies) {
      const value = b.competencyRatings?.[key];
      if (value != null && value !== '') target.competencyRatings[key] = rating(value);else if (action === 'assessment-submit' && kind === 'manager' && c.config.competencyWeight) problem('Rate every competency.');
    }
    target.status = action === 'assessment-submit' ? 'SUBMITTED' : 'DRAFT';
    if (action === 'assessment-submit') {
      if (!target.summary) problem('Add an assessment summary.');
      target.submittedAt = new Date();
      if (kind === 'manager') {
        if (p.goals.some((g: any) => g.status !== 'CANCELLED' && (!g.verified || g.agreement !== 'APPROVED'))) problem('Approve and verify every included goal before manager submission.', 409);
        calculate(p, c.config);
      }
    }
    if (action==='assessment-submit' && kind==='manager') queuePerformanceRoleRequest(p,c,'hr','hr-review-request','Manager assessment ready for HR',`${p.employeeName}: calculate and review the completed assessment.`,'appraisals');
    if (action==='assessment-submit' && kind==='self' && c.status==='MANAGER_REVIEW') queuePerformanceRoleRequest(p,c,'manager','manager-review-request','Manager assessment requested',`${p.employeeName}: the employee self-review is ready.`,'assessments');
    await save(req, p, kind + ' assessment ' + target.status.toLowerCase());
  } else if (action === 'return-assessment' || action === 'assessment-return') {
    await need(req, 'performanceAppraisals');
    const kind = b.kind;
    if (!['self', 'manager'].includes(kind)) problem('Invalid assessment kind.');
    const target = p[kind];
    target.versions.push(snapshot(target));
    target.status = 'DRAFT';
    if (kind === 'self' && ['SUBMITTED', 'LOCKED'].includes(p.manager.status)) {
      p.manager.versions.push(snapshot(p.manager));
      p.manager.status = 'DRAFT';
    }
    p.appraisal = {
      ...p.appraisal,
      status: 'MANAGER_REVIEW',
      calculation: null,
      calibration: null,
      approval: null
    };
    await save(req, p, 'Assessment returned', text(b.reason, 2000, true));
  } else if (action === 'invite-peer') {
    await reviewAccess(req, p);
    if (c.status !== 'MANAGER_REVIEW' && c.status !== 'SELF_ASSESSMENT') problem('Peer invitation phase is not open.', 409);
    deadline(c.peerDeadline);
    await validatePerson(req, b.reviewerId, b.reviewerType);
    if (same(b.reviewerId, p.employeeId) || p.peers.some((r: any) => assigned(r.reviewerId, r.reviewerType, {
      id: b.reviewerId,
      type: b.reviewerType
    }))) problem('Do not invite the employee or a duplicate reviewer.');
    if (p.peers.length >= 20) problem('Maximum 20 peer assignments.');
    p.peers.push({
      reviewerId: b.reviewerId,
      reviewerType: b.reviewerType,
      source: text(b.source || 'PEER', 50)
    });
    notify(req, p, 'peer-invite', 'Performance feedback requested', 'You have an assigned peer review task in Performance.', b.reviewerId);
    await save(req, p, 'Peer reviewer invited');
  } else if (action === 'peer-save' || action === 'peer-submit' || action === 'peer-decline') {
    const peer = p.peers.id(id(b.peerId));
    if (!peer || !assigned(peer.reviewerId, peer.reviewerType, a)) problem('Assigned peer review not found.', 404);
    deadline(c.peerDeadline);
    if (!['SELF_ASSESSMENT', 'MANAGER_REVIEW'].includes(c.status)) problem('Peer review phase is closed.', 409);
    if (['SUBMITTED', 'DECLINED'].includes(peer.status)) problem('Peer response is locked.', 409);
    if (action === 'peer-decline') {
      peer.status = 'DECLINED';
      peer.comments = text(b.comments, 5000, true);
    } else {
      peer.rating = rating(b.rating);
      peer.comments = text(b.comments, 5000, action === 'peer-submit');
      peer.status = action === 'peer-submit' ? 'SUBMITTED' : 'DRAFT';
      if (action === 'peer-submit') peer.submittedAt = new Date();
    }
    if (action === 'peer-submit' && c.config.peerWeight > 0) {
      p.appraisal = { ...p.appraisal, status: 'MANAGER_REVIEW', calculation: null, calibration: null, approval: null };
    }
    await save(req, p, 'Peer review ' + peer.status.toLowerCase());
  } else if (action === 'feedback') {
    if (!employee(p, a) && !manager(p, a) && !(await can(req, 'performanceAppraisals', 'update'))) problem('Feedback access denied.', 403);
    const visibility = b.visibility;
    if (!['AUTHOR_PRIVATE', 'EMPLOYEE_SHARED', 'REVIEW_TEAM', 'HR_RESTRICTED'].includes(visibility)) problem('Choose feedback visibility.');
    if (visibility === 'HR_RESTRICTED') await need(req, 'performanceAppraisals');
    if (p.feedback.length >= 200) problem('Maximum 200 feedback entries per cycle.');
    p.feedback.push({
      authorId: a.id,
      authorType: a.type,
      type: text(b.type || 'GENERAL', 50),
      visibility,
      text: text(b.text, 5000, true)
    });
    await save(req, p, 'Feedback recorded');
  } else if (action === 'checkin') {
    await reviewAccess(req, p);
    const check = b.checkinId ? p.checkins.id(id(b.checkinId)) : null;
    if (b.checkinId && !check) problem('Check-in not found.', 404);
    if (check && !assigned(check.authorId, check.authorType, a)) problem('Only the check-in author can edit it.', 403);
    const data = {
      date: cycleTime(b.date, c.timezone),
      agenda: text(b.agenda, 3000, true),
      sharedSummary: text(b.sharedSummary),
      privateNotes: text(b.privateNotes),
      authorId: a.id,
      authorType: a.type,
      status: ['SCHEDULED', 'COMPLETED', 'CANCELLED'].includes(b.status) ? b.status : 'SCHEDULED',
      actions: Array.isArray(b.actions) ? b.actions.slice(0, 30).map((v: any) => ({
        title: text(v.title, 300, true),
        ownerId: p.employeeId,
        due: cycleTime(v.due, c.timezone),
        status: ['PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(v.status) ? v.status : 'PLANNED'
      })) : []
    };
    if (check) check.set(data);else {
      if (p.checkins.length >= 100) problem('Maximum 100 check-ins per cycle.');
      p.checkins.push(data);
    }
    await save(req, p, 'Check-in saved');
  } else if (action === 'calculate' || action === 'calibrate' || action === 'approve' || action === 'publish' || action === 'correct') {
    if (employee(p, a)) problem('You cannot calculate, calibrate, approve or publish your own appraisal.', 403);
    if (action === 'approve') { if (!finalApprover(req, c)) problem('Only the selected final approver can approve this appraisal.', 403); }
    else if (!['calculate', 'calibrate'].includes(String(action)) || !manager(p, a)) { if (action === 'calibrate') await need(req, 'performanceCalibration'); else await need(req, 'performanceAppraisals'); }
    if (action === 'calculate') {
      if (!['MANAGER_REVIEW', 'CALIBRATION', 'FINALIZATION'].includes(c.status)) problem('Assessment/calibration phase is not open.', 409);
      const calculation = calculate(p, c.config);
      if (JSON.stringify(calculation) === JSON.stringify(p.appraisal.calculation)) return res.json(await show(req, p, c));
      if ((p.appraisal.calibration || p.appraisal.approval) && b.confirmReset !== true) problem('Recalculation will reset the HR check and final approval. Confirm before continuing.', 409);
      p.appraisal.calculation = calculation;
      p.appraisal.status = c.config.requiredCalibration ? 'CALIBRATION' : 'HR_REVIEW';
      p.appraisal.calibration = null;
      p.appraisal.approval = null;
      if (c.status==='FINALIZATION' && !c.config.requiredCalibration) queuePerformanceRoleRequest(p,c,'approver','final-approval-request','Final appraisal approval requested',`${p.employeeName}: the HR calculation is ready.`,'appraisals');
    }
    if (action === 'calibrate') {
      if (!(c.status === 'CALIBRATION' || c.status === 'FINALIZATION' && p.appraisal.hrRecheckRequired) || !p.appraisal.calculation) problem('Calculate the appraisal and open calibration first.', 409);
      p.appraisal.calibration = {
        rating: rating(b.rating),
        reason: text(b.reason, 2000, true),
        actorId: a.id,
        at: new Date()
      };
      p.appraisal.approval = null;
      p.appraisal.status = 'HR_REVIEW';
      p.appraisal.hrRecheckRequired=false;
      if(c.status==='FINALIZATION')queuePerformanceRoleRequest(p,c,'approver','final-approval-request','Final appraisal approval requested',`${p.employeeName}: replacement HR has completed the rating check.`,'appraisals');
    }
    if (action === 'approve') {
      if (c.status !== 'FINALIZATION' || !p.appraisal.calculation || c.config.requiredCalibration && !p.appraisal.calibration) problem('Complete scoring/calibration and open finalization.', 409);
      if (!assigned(c.config.approverId, c.config.approverType, a) || employee(p, a)) problem('Only the configured independent final approver can approve this appraisal.', 403);
      p.appraisal.approval = {
        actorId: a.id,
        actorType: a.type,
        at: new Date()
      };
      p.appraisal.status = 'APPROVED';
      queuePerformanceRoleRequest(p,c,'hr','publish-request','Approved appraisal ready to share',`${p.employeeName}: final approval is complete. Share the result with the employee.`,'appraisals');
    }
    if (action === 'publish') {
      if (c.status !== 'FINALIZATION') problem('Open finalization before sharing the result.', 409);
      if (p.appraisal.status !== 'APPROVED' || !p.appraisal.approval) problem('Approve the current appraisal first.', 409);
      const publication = {
        version: (p.appraisal.publications?.length || 0) + 1,
        rating: p.appraisal.calibration?.rating || p.appraisal.calculation.rating,
        calculatedRating: p.appraisal.calculation.rating,
        score: p.appraisal.calculation.score,
        // The web app's Publish button sends no summary; use a neutral line rather than
        // releasing the reviewer's assessment text without them choosing to.
        summary: b.summary == null || b.summary === '' ? `Your appraisal for ${c.name} has been published.` : text(b.summary, 10000, true),
        development: p.development.map((v: any) => v.toObject()),
        publishedAt: new Date(),
        acknowledgedAt: null,
        calculationVersion: p.appraisal.calculation.version
      };
      p.appraisal.publications = [...(p.appraisal.publications || []), publication];
      p.appraisal.status = 'ACKNOWLEDGEMENT_PENDING';
      p.appraisal.correcting = false;
      p.self.status = 'LOCKED';
      p.manager.status = 'LOCKED';
    }
    if (action === 'correct') {
      problem('Use the correction action on the released appraisal.', 409);
    }
    if (action === 'publish') notify(req, p, 'publish', 'Your appraisal is available', 'Open Performance to review and acknowledge your published appraisal.');
    await save(req, p, action === 'publish' ? 'Appraisal published' : action === 'approve' ? 'Appraisal approved' : action === 'calibrate' ? 'Rating calibrated' : 'Calculation recorded', b.reason);

  } else if (action === 'development') {
    if (!manager(p, a) && !(await can(req, 'performanceAppraisals', 'update'))) problem('Only the assigned manager or HR can define development actions.', 403);
    const actionDoc = b.developmentId ? p.development.id(id(b.developmentId)) : null;
    if (b.developmentId && !actionDoc) problem('Development action not found.', 404);
    const data = {
      objective: text(b.objective, 500, true),
      competency: text(b.competency, 200),
      ownerId: p.employeeId,
      mentor: text(b.mentor, 200),
      due: cycleTime(b.due, c.timezone),
      status: ['PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(b.status) ? b.status : 'PLANNED',
      evidence: text(b.evidence, 5000)
    };
    if (data.status === 'COMPLETED' && !data.evidence) problem('Completion evidence is required.');
    if (actionDoc) actionDoc.set(data);else {
      if (p.development.length >= 100) problem('Maximum 100 development actions per cycle.');
      p.development.push(data);
    }
    await save(req, p, 'Development action saved');
  } else problem('Unknown participant action.');
  res.json(await show(req, p, c));
});
export const releasedAction = handle(async (req, res) => {
  const p = await get(req, Participant, req.params.id),
    c = await get(req, Cycle, p.cycleId),
    a = actor(req),
    b = req.body;
  await show(req, p, c);
  await authorizeMutation(req,p,c,String(req.params.action));
  checkRevision(p, b);
  const action = req.params.action,
    publication = p.appraisal.publications?.at(-1);
  if (!publication && action !== 'development-progress') problem('No published appraisal.', 409);
  if (action === 'acknowledge') {
    if (!employee(p, a)) problem('Only the employee can acknowledge receipt.', 403);
    if (publication.acknowledgedAt) problem('Already acknowledged.', 409);
    // checkRevision() above already rejects a stale record; the version is an extra
    // check for clients that send it (the web app sends only the revision).
    if (b.version !== undefined && b.version !== publication.version) problem('Publication changed. Review the latest version.', 409);
    publication.acknowledgedAt = new Date();
    publication.acknowledgementComment = text(b.comment, 2000);
    if (!p.appraisal.correcting) p.appraisal.status = (p.appraisal.appeals || []).some((v: any) => v.status === 'OPEN') ? 'APPEAL_OPEN' : 'COMPLETED';
    await save(req, p, 'Employee acknowledged');
  } else if (action === 'appeal') {
    if (!employee(p, a)) problem('Only the employee may appeal their published appraisal.', 403);
    deadline(c.ackDeadline);
    if (p.appraisal.appeals?.some((v: any) => v.status === 'OPEN')) problem('An appeal is already open.', 409);
    p.appraisal.appeals = [...(p.appraisal.appeals || []), {
      id: crypto.randomUUID(),
      version: publication.version,
      reason: text(b.reason, 5000, true),
      status: 'OPEN',
      assignedHrId:performancePerson(p,c,'hr').id,assignedHrType:performancePerson(p,c,'hr').type,assignedHrName:performancePerson(p,c,'hr').name,
      at: new Date()
    }];
    if (!p.appraisal.correcting) p.appraisal.status = 'APPEAL_OPEN';
    queuePerformanceRoleRequest(p,c,'hr','appeal-submitted','Employee appraisal appeal',`${p.employeeName} raised an appeal. Review it and record your resolution.`,'appeals');
    await save(req, p, 'Appeal submitted');
  } else if (action === 'resolve-appeal') {
    if (!assignedPerformanceHR(p,c,a)) problem('Only the HR assigned to this appraisal may resolve its appeal.',403);
    await need(req, 'performanceAppraisals');
    if (employee(p, a)) problem('You cannot resolve your own appeal.', 403);
    const assignedRoles=explicitPerformanceRoles(p,c);
    const soleAdministrator = !assignedRoles && b.soleAdministrator === true;
    if (soleAdministrator) {
      if (a.type !== 'User' || !same(a.id, workspace(req))) problem('Only the workspace owner may use the sole-administrator exception.', 403);
      if (b.confirmNoReviewer !== true) problem('Confirm that no independent reviewer is available.');
      text(b.exceptionReason, 2000, true);
    } else if (!assignedRoles && manager(p, a)) problem('An independent HR reviewer must resolve this appeal. The workspace owner can use a documented sole-administrator exception.', 403);
    const appeal = p.appraisal.appeals.find((v: any) => v.id === b.appealId && v.status === 'OPEN');
    if (!appeal) problem('Open appeal not found.');
    const resolution = text(b.reason, 5000, true);
    const reviewer = await goalActor(req, p);
    appeal.status = 'RESOLVED';
    appeal.resolution = resolution;
    appeal.resolvedBy = a.id;
    appeal.resolvedByType = a.type;
    appeal.resolutionMode = assignedRoles ? 'ASSIGNED_HR' : soleAdministrator ? 'SOLE_ADMINISTRATOR' : 'INDEPENDENT_REVIEW';
    appeal.resolvedByName = reviewer.actorName;
    if (soleAdministrator) appeal.internalNotes = 'Sole-administrator exception: ' + text(b.exceptionReason, 2000, true);
    appeal.resolvedAt = new Date();
    if (!p.appraisal.correcting) p.appraisal.status = publication.acknowledgedAt ? 'COMPLETED' : 'ACKNOWLEDGEMENT_PENDING';
    notify(req,p,'appeal-resolved','Your appraisal appeal has a response','Your assigned HR has recorded a resolution. Open your appraisal to read it.');
    await save(req, p, 'Appeal resolved', assignedRoles ? 'Resolved by the assigned HR.' : soleAdministrator ? 'Workspace owner used the sole-administrator exception; independent reviewer unavailable.' : 'Independent reviewer resolution.');
  } else if (action === 'correction') {
    await need(req, 'performanceAppraisals');
    if (employee(p, a)) problem('You cannot open a correction of your own appraisal.', 403);
    if (p.appraisal.correcting) problem('A correction is already open.', 409);
    if (['COMPLETED', 'CANCELLED'].includes(c.status)) problem('Closed cycle corrections need an approved cycle reopening policy; this release keeps them immutable.', 409);
    p.appraisal = {
      ...p.appraisal,
      status: 'MANAGER_REVIEW',
      correcting: true,
      calculation: null,
      calibration: null,
      approval: null
    };
    p.manager.versions.push(snapshot(p.manager));
    p.manager.status = 'DRAFT';
    await save(req, p, 'Correction opened', text(b.reason, 2000, true));
  } else if (action === 'close-exception') {
    await need(req, 'performanceAppraisals');
    if (employee(p, a)) problem('You cannot administratively close your own appraisal.', 403);
    if (p.appraisal.correcting) problem('Finish and publish the correction before closing.', 409);
    if (+new Date() <= +new Date(c.ackDeadline)) problem('Wait until the employee confirmation deadline before administrative closure.', 409);
    if (p.appraisal.appeals?.some((v: any) => v.status === 'OPEN')) problem('Resolve the open appeal before administrative closure.', 409);
    p.appraisal.status = 'COMPLETED';
    p.appraisal.closedWithoutAcknowledgement = {
      at: new Date(),
      actorId: a.id,
      reason: text(b.reason, 2000, true)
    };
    await save(req, p, 'Appraisal closed with exception', b.reason);
  } else if (action === 'development-progress') {
    if (!employee(p, a) && !manager(p, a)) await need(req, 'performanceAppraisals');
    const d = p.development.id(id(b.developmentId));
    if (!d) problem('Development action not found.');
    d.status = ['IN_PROGRESS', 'COMPLETED'].includes(b.status) ? b.status : 'IN_PROGRESS';
    d.evidence = text(b.evidence, 5000, d.status === 'COMPLETED');
    await save(req, p, 'Development action saved');
  } else problem('Unknown released appraisal action.');
  res.json(await show(req, p, c));
});
export const templates = handle(async (req, res) => {
  await need(req, 'performanceSettings', req.method === 'GET' ? 'read' : 'update');
  if (req.method === 'GET') return res.json({
    items: await Template.find({
      workspaceId: workspace(req)
    }).sort({
      name: 1,
      version: -1
    }).limit(100)
  });
  if (req.params.id) {
    const t = await get(req, Template, req.params.id);
    checkRevision(t, req.body);
    if (req.body.action !== 'publish' && req.body.action !== 'archive') problem('Supported actions: publish or archive.');
    if (req.body.action === 'publish' && t.status !== 'DRAFT') problem('Only drafts may be published.', 409);
    if (req.body.action === 'publish') validateReviewFields(t);
    t.status = req.body.action === 'publish' ? 'PUBLISHED' : 'ARCHIVED';
    await save(req, t, 'Template ' + t.status.toLowerCase());
    return res.json(t);
  }
  const b = req.body;
  const doc = new Template({
    workspaceId: workspace(req),
    createdBy: actor(req).id,
    name: text(b.name, 200, true),
    kind: b.kind,
    version: finite(b.version || 1, 'Version', 1, 10000),
    description: text(b.description),
    competencies: Array.isArray(b.competencies) ? b.competencies.map((v: any) => text(v, 100, true)) : [],
    questions: Array.isArray(b.questions) ? b.questions.map((q: any) => ({
      key: text(q.key, 80, true),
      label: text(q.label, 200, true),
      required: q.required !== false,
      rated: false
    })) : []
  });
  if (!['FORM', 'COMPETENCY'].includes(b.kind)) problem('This release supports form and competency templates; the five-point rating framework is fixed.');
  if (b.kind === 'FORM' && !doc.questions.length || b.kind === 'COMPETENCY' && !doc.competencies.length) problem('Add template questions or competencies.');
  validateReviewFields(doc);
  await save(req, doc, 'Template drafted');
  res.status(201).json(doc);
});
export const recommendations = handle(async (req, res) => {
  await need(req, 'performanceCompensation', req.method === 'GET' ? 'read' : 'update');
  if (req.method === 'GET') {
    const query: any = {
      workspaceId: workspace(req)
    };
    if (req.query.participantId) query.participantId = id(req.query.participantId);
    if(actor(req).type==='TeamMember'){const own=await Participant.find({workspaceId:workspace(req),employeeId:actor(req).id}).select('_id');query.participantId={...(req.query.participantId?{$eq:id(req.query.participantId)}:{}),$nin:own.map((p:any)=>p._id)};}
    if (req.query.export === 'csv') {
      await need(req, 'performanceExport', 'read');
      query.status = {
        $in: ['APPROVED', 'EXPORTED']
      };
      const records = await Recommendation.find(query).sort({
        createdAt: -1
      }).limit(1001);
      if (records.length > 1000) problem('Select a participant to export at most 1,000 recommendations.');
      const rows: any[] = [['Employee', 'Employee code', 'Type', 'Proposal', 'Amount', 'Currency', 'Effective date', 'Status', 'Payroll applied']];
      for (const d of records) {
        const p = await get(req, Participant, d.participantId);
        if (!p.appraisal?.approval || +new Date(d.appraisalApprovalAt) !== +new Date(p.appraisal.approval.at)) continue;
        rows.push([p.employeeName, p.employeeCode, d.type, d.proposal, d.amount, d.currency, d.effectiveDate.toISOString().slice(0, 10), d.status, 'No — manual handoff only']);
      }
      const cell = (v: any) => '"' + String(v ?? '').replace(/^[\s]*[=+\-@]/, "' $&").replace(/"/g, '""') + '"';
      res.type('text/csv').setHeader('Content-Disposition', 'attachment; filename="approved-performance-recommendations.csv"');
      return res.send(rows.map(r => r.map(cell).join(',')).join('\r\n'));
    }
    return res.json({
      items: await Recommendation.find(query).sort({
        createdAt: -1
      }).limit(100)
    });
  }
  if (!req.params.id) {
    const b = req.body,
      p = await get(req, Participant, b.participantId);
    if (employee(p, actor(req))) problem('You cannot create a restricted recommendation about yourself.', 403);
    if (!p.appraisal?.approval) problem('Approve the appraisal before making a recommendation.', 409);
    const doc = new Recommendation({
      workspaceId: workspace(req),
      createdBy: actor(req).id,
      participantId: p._id,
      type: b.type,
      appraisalApprovalAt: p.appraisal.approval.at,
      proposal: text(b.proposal, 5000, true),
      currency: text(b.currency || 'INR', 10),
      amount: b.amount == null || b.amount === '' ? undefined : finite(b.amount, 'Proposed amount'),
      effectiveDate: date(b.effectiveDate)
    });
    await save(req, doc, 'Recommendation drafted');
    return res.status(201).json(doc);
  }
  const d = await get(req, Recommendation, req.params.id),
    b = req.body;
  checkRevision(d, b);
  const p = await get(req, Participant, d.participantId);
  if(employee(p,actor(req)))problem('You cannot act on your own restricted recommendation.',403);
  if (!p.appraisal?.approval || +new Date(d.appraisalApprovalAt) !== +new Date(p.appraisal.approval.at)) problem('Appraisal approval changed. Create a new recommendation for the current approved appraisal.', 409);
  const next: any = {
    submit: ['DRAFT', 'SUBMITTED'],
    approve: ['SUBMITTED', 'APPROVED'],
    reject: ['SUBMITTED', 'REJECTED'],
    export: ['APPROVED', 'EXPORTED']
  };
  const transition = next[b.action];
  if (!transition || d.status !== transition[0]) problem('Invalid recommendation transition.', 409);
  if (b.action === 'approve' && (same(d.createdBy, actor(req).id) || employee(p, actor(req)))) problem('A different authorized approver must approve the recommendation.', 403);
  d.status = transition[1];
  if (b.action === 'approve') d.approvedBy = actor(req).id;
  if (b.action === 'export') d.exportedAt = new Date();
  await save(req, d, 'Recommendation ' + b.action, text(b.reason, 2000, b.action === 'reject'));
  res.json({
    record: d,
    message: b.action === 'export' ? 'Marked exported for manual handoff. No payroll or designation changes have been applied.' : 'Recommendation updated.'
  });
});
export const reports = handle(async (req, res) => {
  await need(req, 'performanceReports', 'read');
  const query = await scoped(req, false);
  const rows: any[] = await Participant.find(query).limit(5001);
  if (rows.length > 5000) problem('Select a cycle to keep this report within 5,000 participants.');
  const included = rows.filter(p => p.status === 'ACTIVE'),
    released = included.filter(p => p.appraisal.publications?.length);
  const distribution = [1, 2, 3, 4, 5].map(band => ({
    band,
    count: released.filter(p => Math.max(1, Math.min(5, Math.round(p.appraisal.publications.at(-1).rating))) === band).length
  }));
  const summary = {
    enrolled: rows.length,
    included: included.length,
    excluded: rows.length - included.length,
    selfSubmitted: included.filter(p => ['SUBMITTED', 'LOCKED'].includes(p.self.status)).length,
    managerSubmitted: included.filter(p => ['SUBMITTED', 'LOCKED'].includes(p.manager.status)).length,
    published: released.length,
    acknowledged: released.filter(p => p.appraisal.publications.at(-1).acknowledgedAt).length,
    completed: included.filter(p => p.appraisal.status === 'COMPLETED').length,
    openAppeals: included.filter(p => p.appraisal.appeals?.some((a: any) => a.status === 'OPEN')).length,
    distribution,
    basis: 'Current published revision; frozen roster department. Counts are not performance scores.',
    asOf: new Date()
  };
  if (req.query.export === 'csv') {
    await need(req, 'performanceExport', 'read');
    const cell = (v: any) => '"' + String(v ?? '').replace(/^[=+\-@\t\r]/, "' $&").replace(/"/g, '""') + '"';
    const lines = [['Employee', 'Employee code', 'Department (roster)', 'Appraisal status', 'Published rating', 'Acknowledged'], ...rows.map(p => {
      const pub = p.appraisal.publications?.at(-1);
      return [p.employeeName, p.employeeCode, p.departmentName, p.appraisal.status, pub?.rating, pub?.acknowledgedAt ? 'Yes' : 'No'];
    })];
    res.setHeader('Content-Disposition', 'attachment; filename="performance-summary.csv"');
    res.type('text/csv').send(lines.map(r => r.map(cell).join(',')).join('\r\n'));
    return;
  }
  res.json(summary);
});
export const audit = handle(async (req, res) => {
  await need(req, 'performanceAudit', 'read');
  const page = Math.max(1, Number(req.query.page) || 1),
    limit = 50,
    match = await scoped(req, false);
  const [items, total] = await Promise.all([Participant.aggregate([{
    $match: match
  }, {
    $unwind: '$history'
  }, {
    $project: {
      employeeName: 1,
      cycleId: 1,
      event: (await can(req, 'performanceAppraisals')) ? { $cond: [ { $eq: ['$employeeId', new mongoose.Types.ObjectId(actor(req).id)] }, { action:'$history.action', at:'$history.at' }, '$history' ] } : {
        action: '$history.action',
        at: '$history.at'
      }
    }
  }, {
    $sort: {
      'event.at': -1
    }
  }, {
    $skip: (page - 1) * limit
  }, {
    $limit: limit
  }]), Participant.aggregate([{ $match: match }, { $unwind: '$history' }, { $count: 'total' }])]);
  res.json({
    items,
    page,
    limit,
    total: total[0]?.total || 0
  });
});
export const delivery = handle(async (req, res) => {
  await need(req, 'performanceSettings', 'read');
  res.json({
    items: await Event.find({
      workspaceId: workspace(req)
    }).sort({
      createdAt: -1
    }).limit(100)
  });
});
export const fileList = handle(async (req, res) => {
  const p = await get(req, Participant, req.params.id),
    c = await get(req, Cycle, p.cycleId);
  const view = await show(req, p, c);
  if (view.peerOnly) problem('Peer reviewers cannot access appraisal files.', 403);
  const query: any = {
    workspaceId: workspace(req),
    participantId: p._id,
    status: {
      $in: ['CONFIRMED', 'PENDING']
    },
    $or: [{
      status: 'CONFIRMED'
    }, {
      ownerId: actor(req).id,
      ownerType: actor(req).type
    }]
  };
  if (employee(p, actor(req))) query.visibility = 'EMPLOYEE_SHARED';
  const files = await File.find(query).sort({createdAt: -1}).limit(100);
  res.json({items: files.map((f: any) => ({...f.toObject(), linked: linkedEvidence(p, f._id)}))});
});
function linkedEvidence(p: any, fileId: any): boolean {
  // Goal revisions and method changes retain their original supporting evidence.
  return (p.goals || []).some((g: any) => {
    const updates = [...(g.progress || []), ...(g.activity || []).flatMap((a: any) => a.previousProgress || []), ...(g.versions || []).flatMap((v: any) => v.progress || [])];
    return updates.some((update: any) => (update.fileIds || []).some((id: any) => same(id, fileId)) || (update.files || []).some((f: any) => same(f.fileId, fileId)));
  });
}
export const fileUpload = handle(async (req, res) => {
  const p = await get(req, Participant, req.params.id),
    c = await get(req, Cycle, p.cycleId),
    a = actor(req);
  const view = await show(req, p, c);
  if (view.peerOnly) problem('Peer reviewers cannot upload files.', 403);
  await authorizeMutation(req,p,c,'file');
  open(p, c);
  const b = req.body;
  const mime = text(b.mime, 200),
    name = text(b.name, 200, true),
    size = finite(b.size, 'File size', 1, evidenceLimit(mime));
  const goalId = b.goalId ? id(b.goalId) : undefined;
  if (goalId) {
    const goal = p.goals.id(goalId);
    if (!goal || goal.status === 'CANCELLED' || goal.agreement !== 'APPROVED') problem('Choose an active, approved goal for this evidence.');
    if (!employee(p, a) && !manager(p, a)) problem('Only the employee or assigned reviewer can add goal evidence.', 403);
    if (!['GOAL_SETTING', 'IN_PROGRESS'].includes(c.status)) problem('The goal progress window is closed.', 409);
  }
  if (/[\x00-\x1f\x7f\\/]/.test(name)) problem('Use a filename without control characters or path separators.');
  if (EVIDENCE_TYPES[name.split('.').pop()!.toLowerCase()] !== mime) problem('Use PDF, DOC, DOCX, JPG, PNG, WEBP, MP4, WEBM, MP3 or WAV. Documents/images: 10 MiB; video/audio: 25 MiB.');
  // Expire abandoned goal-upload drafts, retaining anything linked to saved evidence/history.
  const abandoned=await File.find({workspaceId:workspace(req),participantId:p._id,goalId:{$exists:true},status:{$ne:'DELETED'},createdAt:{$lt:new Date(Date.now()-86400000)}}).select('+key');
  for(const draft of abandoned) if(!linkedEvidence(p,draft._id)) {
    draft.status='DELETED';await draft.save();try {await s3.deleteObject(draft.key);} catch {}
  }
  if ((await File.countDocuments({
    workspaceId: workspace(req),
    participantId: p._id,
    status: {
      $ne: 'DELETED'
    }
  })) >= 100) problem('Maximum 100 evidence files per participant.');
  if (!s3.s3Configured()) problem('File storage is not configured.', 503);
  const visibility = !goalId && b.visibility === 'REVIEW_TEAM' ? 'REVIEW_TEAM' : 'EMPLOYEE_SHARED';
  if (visibility === 'REVIEW_TEAM' && (employee(p, a) || !manager(p, a) && !(await can(req, 'performanceAppraisals')))) problem('Review-team files are restricted.', 403);
  const key = s3.buildObjectKey({
    workspaceId: workspace(req),
    module: 'performance',
    entityId: String(p._id),
    fileName: name
  });
  const url = await s3.getPresignedUploadUrl({
    key,
    contentType: mime,
    expiresInSeconds: 600
  });
  const file = await File.create({
    workspaceId: workspace(req),
    participantId: p._id,
    ownerId: a.id,
    ownerType: a.type,
    goalId,
    name,
    mime,
    size,
    key,
    visibility
  });
  res.status(201).json({
    fileId: file._id,
    url,
    scanStatus: 'NOT_CONFIGURED',
    message: 'Private evidence upload ready.'
  });
});
export const fileAction = handle(async (req, res) => {
  const f: any = await File.findOne({
    _id: id(req.params.id),
    workspaceId: workspace(req)
  }).select('+key');
  if (!f) problem('File not found.', 404);
  const p = await get(req, Participant, f.participantId),
    c = await get(req, Cycle, p.cycleId),
    a = actor(req);
  const view = await show(req, p, c);
  if (req.method==='POST') await authorizeMutation(req,p,c,'file');
  if (view.peerOnly || f.visibility === 'REVIEW_TEAM' && (employee(p, a) || !manager(p, a) && !assignedPerformanceHR(p,c,a) && !(await can(req, 'performanceAppraisals')))) problem('File not found.', 404);
  if (req.params.action === 'discard') {
    if (!f.goalId || !assigned(f.ownerId,f.ownerType,a)) problem('Only the uploader can discard a temporary goal attachment.',403);
    if (linkedEvidence(p,f._id)) return res.json({retained:true,message:'Saved evidence retained.'});
    f.status='DELETED';await f.save();
    try {await s3.deleteObject(f.key);} catch {}
    return res.json({message:'Unused attachment discarded.'});
  }
  if (req.params.action === 'confirm') {
    if (!assigned(f.ownerId, f.ownerType, a)) problem('Only the uploader can confirm.', 403);
    open(p, c);
    if (f.status === 'CONFIRMED') return res.json({
      message: 'Already confirmed.'
    });
    if (f.status !== 'PENDING') problem('Upload unavailable.', 409);
    const head = await s3.headObject(f.key);
    if (!head || head.sizeBytes !== f.size || head.contentType?.split(';')[0] !== f.mime) problem('Upload size/type does not match.');
    const header = await s3.readObjectHeader(f.key, head.etag),
      ext = f.name.split('.').pop().toLowerCase();
    const ok = evidenceSignature(ext, header);
    if (!ok) problem('File signature does not match its extension.');
    const source = f.key;
    f.key = await s3.sealContractObject(source, head.etag);
    f.status = 'CONFIRMED';
    await f.save();
    try {
      await s3.deleteObject(source);
    } catch {}
    if (!f.goalId) await save(req, p, 'Evidence file confirmed');
    return res.json({
      message: 'Evidence uploaded.', fileId: f._id, name: f.name, mime: f.mime, size: f.size
    });
  }
  if (req.params.action === 'remove') {
    if (!assigned(f.ownerId, f.ownerType, a) && !(await can(req, 'performanceAppraisals', 'update'))) problem('File removal denied.', 403);
    open(p, c);
    if (linkedEvidence(p, f._id)) problem('Evidence attached to a saved progress update is retained with its review history.', 409);
    f.status = 'DELETED';
    await f.save();
    await save(req, p, 'Evidence file removed');
    return res.json({
      message: 'File access removed. Storage retention remains subject to your retention policy.'
    });
  }
  const preview = req.path.endsWith('/preview');
  if (preview && !/^(image\/(png|jpeg|webp)|video\/(mp4|webm)|audio\/(mpeg|wav))$/.test(f.mime)) problem('Preview is not available for this file type. Download it instead.');
  if ((!preview && req.params.action !== 'download' && !req.path.endsWith('/download')) || f.status !== 'CONFIRMED') problem('Confirmed file not found.', 404);
  res.json({
    url: await s3.getPresignedDownloadUrl({
      key: f.key,
      downloadFileName: f.name,
      ...(preview ? {previewMimeType: f.mime} : {}),
      expiresInSeconds: 300
    })
  });
});
export const appraisalPdf = handle(async (req, res) => {
  const p = await get(req, Participant, req.params.id),
    c = await get(req, Cycle, p.cycleId);
  const v = await show(req, p, c);
  if (v.peerOnly) problem('Access denied.', 403);
  const version = Number(req.query.version) || p.appraisal.publications?.length;
  const pub = p.appraisal.publications?.find((r: any) => r.version === version);
  if (!pub) problem('Published appraisal not found.', 404);
  const doc = new PDFDocument({
    size: 'A4',
    margin: 52
  });
  const chunks: Buffer[] = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const font = path.resolve(__dirname, '../assets/fonts/DejaVuSans.ttf');
  const sourceFont = path.resolve(__dirname, '../../src/assets/fonts/DejaVuSans.ttf');
  if (fs.existsSync(font) || fs.existsSync(sourceFont)) doc.font(fs.existsSync(font) ? font : sourceFont);
  doc.fontSize(21).text('Performance appraisal');
  doc.moveDown().fontSize(11).text(`Employee: ${p.employeeName}\nEmployee code: ${p.employeeCode || '—'}\nCycle: ${c.name}\nPublication version: ${pub.version}\nPublished: ${new Date(pub.publishedAt).toISOString()}\nFinal rating: ${Number(pub.rating).toFixed(2)} / 5`);
  doc.moveDown().text(pub.summary);
  for (const d of pub.development || []) {
    doc.moveDown().text(`Development: ${d.objective}\nDue: ${new Date(d.due).toISOString().slice(0, 10)}`);
  }
  doc.moveDown().text('Acknowledgement confirms receipt, not agreement.');
  doc.end();
  const buffer = await done;
  res.type('application/pdf').setHeader('Content-Disposition', 'attachment; filename="performance-appraisal.pdf"');
  res.send(buffer);
});
export const email = handle(async (req, res) => {
  const p = await get(req, Participant, req.params.id),
    c = await get(req, Cycle, p.cycleId);
  await show(req, p, c);
  await authorizeMutation(req,p,c,'email');
  await need(req,'performanceAppraisals');
  const pub = p.appraisal.publications?.at(-1);
  if (!pub) problem('Publish the appraisal before sending the release email.', 409);
  const b = req.body;
  checkRevision(p, b);
  const frontend = process.env.CLIENT_URL;
  if (!frontend || !/^https?:\/\//.test(frontend)) problem('Configure CLIENT_URL before sending email.', 503);
  const provider = getEmailProvider();
  const key = `email:${p._id}:publication:${pub.version}`;
  const existing = await Event.findOne({
    workspaceId: workspace(req),
    key
  });
  if (existing) problem('This release email was already attempted. Review its delivery record before a manual follow-up.', 409);
  const event = await Event.create({
    workspaceId: workspace(req),
    key,
    recipientId: p.employeeId,
    title: 'Appraisal release email',
    message: 'Sending',
    status: 'PENDING'
  });
  try {
    const body = `Hello ${p.employeeName},\n\nYour appraisal for ${c.name} is available. Sign in to review the published result and acknowledge receipt.\n\n${frontend.replace(/\/$/, '')}/dashboard/performance?tab=history\n\nAcknowledgement confirms receipt, not agreement.`;
    await provider.send({
      workspaceId: String(workspace(req)),
      toTeam: true,
      to: p.employeeEmail,
      subject: 'Your performance appraisal is available',
      text: body,
      html: simpleEmailHtml({
        brandName: await workspaceBrandName(workspace(req)),
        external: true,
        title: 'Your performance appraisal is available',
        text: `Hello ${p.employeeName},\n\nYour appraisal for ${c.name} is available. Sign in to review the published result and acknowledge receipt.\n\nAcknowledgement confirms receipt, not agreement.`,
        cta: { text: 'View your appraisal', url: `${frontend.replace(/\/$/, '')}/dashboard/performance?tab=history` },
        reason: 'You received this email because an appraisal was published for you.',
      })
    });
    event.status = 'DONE';
    event.message = provider.name === 'log' ? 'LOG_ONLY: no email delivered.' : 'Email accepted by provider; reading is not confirmed.';
    await event.save();
    await save(req, p, 'Appraisal release email attempted');
    res.json({
      message: event.message
    });
  } catch (e) {
    event.status = 'FAILED';
    event.message = 'Delivery uncertain or failed. Check with the recipient before sending manually.';
    await event.save();
    throw e;
  }
});
