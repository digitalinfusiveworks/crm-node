import {employeeRecruitmentHistory} from '../services/employeeRecruitmentHistory';
import TeamMember from '../models/TeamMember';
import { employeeAccessSummary, issueEmployeeAccess, recruitmentEmployeeAccess } from '../services/employeeAccess';
import { Router } from 'express';
import { requireAuth, requirePermission, requireOwnerOrAdminAccess } from '../middleware/auth';
import {
  listEmployees, getEmployeeProfile, updateEmployeeOrg, getEmployeeAudit,
  listEmployeeCandidates, addEmployee, removeEmployee,
  listDepartments, createDepartment, updateDepartment, deleteDepartment,
  listDesignations, createDesignation, updateDesignation, deleteDesignation,
  listLocations, createLocation, updateLocation, deleteLocation,
} from '../controllers/employees';
import {
  listTeams, createTeam, updateTeam, deleteTeam, addTeamMembers, removeTeamMember,
} from '../controllers/employeeTeams';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Employee Directory
 *   description: >
 *     Searchable master employee directory built on top of Team/TeamMember —
 *     department/designation/location assignment, employment type, joining
 *     date, reporting hierarchy, and an audit trail of organizational
 *     changes. Visibility is tiered by Role.accessLevel: Admin (and the
 *     workspace owner) see every employee; Manager sees themselves + their
 *     reporting subtree; Executive sees only themselves.
 */

// ─── Org master data (Department / Designation / Location) ────────────────
// Admin/owner-managed configuration lists that populate the directory's
// filter dropdowns and an employee's org assignment fields. Registered
// before the /:id routes below so "departments" etc. never get swallowed by
// the :id param.

router.get('/departments',     requireAuth, requirePermission('employees', 'read'),  listDepartments);
router.post('/departments',    requireAuth, requireOwnerOrAdminAccess,                createDepartment);
router.put('/departments/:id', requireAuth, requireOwnerOrAdminAccess,                updateDepartment);
router.delete('/departments/:id', requireAuth, requireOwnerOrAdminAccess,             deleteDepartment);

router.get('/designations',     requireAuth, requirePermission('employees', 'read'), listDesignations);
router.post('/designations',    requireAuth, requireOwnerOrAdminAccess,               createDesignation);
router.put('/designations/:id', requireAuth, requireOwnerOrAdminAccess,               updateDesignation);
router.delete('/designations/:id', requireAuth, requireOwnerOrAdminAccess,            deleteDesignation);

router.get('/locations',     requireAuth, requirePermission('employees', 'read'), listLocations);
router.post('/locations',    requireAuth, requireOwnerOrAdminAccess,               createLocation);
router.put('/locations/:id', requireAuth, requireOwnerOrAdminAccess,               updateLocation);
router.delete('/locations/:id', requireAuth, requireOwnerOrAdminAccess,            deleteLocation);

// ─── Employee Teams ────────────────────────────────────────────────────────
// Named groups of employees. Read = employees:read (non-admins only see teams
// they belong to); every write is owner/Admin only. Registered before /:id so
// "teams" is never swallowed by the :id param.

router.get('/teams',                        requireAuth, requirePermission('employees', 'read'), listTeams);
router.post('/teams',                       requireAuth, requireOwnerOrAdminAccess,              createTeam);
router.put('/teams/:id',                    requireAuth, requireOwnerOrAdminAccess,              updateTeam);
router.delete('/teams/:id',                 requireAuth, requireOwnerOrAdminAccess,              deleteTeam);
router.post('/teams/:id/members',           requireAuth, requireOwnerOrAdminAccess,              addTeamMembers);
router.delete('/teams/:id/members/:memberId', requireAuth, requireOwnerOrAdminAccess,            removeTeamMember);

// ─── Directory ──────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/employees:
 *   get:
 *     summary: List/search the employee directory (filters + pagination)
 *     tags: [Employee Directory]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/candidates', requireAuth, requirePermission('employees', 'write'), listEmployeeCandidates);
router.post('/', requireAuth, requirePermission('employees', 'write'), addEmployee);
router.get('/', requireAuth, requirePermission('employees', 'read'), listEmployees);

/**
 * @swagger
 * /api/employees/{id}:
 *   get:
 *     summary: Get one employee's directory profile + direct reports
 *     tags: [Employee Directory]
 *     security: [{ bearerAuth: [] }]
 *   patch:
 *     summary: Update an employee's organizational assignment (department, designation, location, employment type, joining date, reporting manager)
 *     tags: [Employee Directory]
 *     security: [{ bearerAuth: [] }]
 */
// No requirePermission gate here — "view own profile" must work for every
// role per the access matrix. getEmployeeProfile itself requires
// `employees` read + accessLevel tiering for anyone viewing someone ELSE's
// profile; a self-view always passes.
router.get('/:id', requireAuth, getEmployeeProfile);
router.patch('/:id', requireAuth, requirePermission('employees', 'update'), updateEmployeeOrg);
router.delete('/:id', requireAuth, requirePermission('employees', 'delete'), removeEmployee);

/**
 * @swagger
 * /api/employees/{id}/audit:
 *   get:
 *     summary: Audit trail of organizational field changes for this employee
 *     tags: [Employee Directory]
 *     security: [{ bearerAuth: [] }]
 */
router.get('/:id/audit', requireAuth, requirePermission('employees', 'read'), getEmployeeAudit);

router.get('/:id/recruitment-history',requireAuth,requireOwnerOrAdminAccess,requirePermission('recruitment','read'),async(req,res)=>{
 try{res.json(await employeeRecruitmentHistory(req.params.id,(req as any).workspaceId));}catch{res.status(500).json({message:'Unable to load recruitment history.'});}
});
router.get('/:id/login-access', requireAuth, requireOwnerOrAdminAccess, async(req,res)=>{
 try{res.json(await employeeAccessSummary(req.params.id,(req as any).workspaceId));}catch(e:any){res.status(e.status||500).json({message:e.status?e.message:'Unable to load login access.'});}
});
router.post('/:id/login-access', requireAuth, requireOwnerOrAdminAccess, async(req,res)=>{
 try{
  const member=await TeamMember.findOne({_id:req.params.id,invitedBy:(req as any).workspaceId,isDeleted:{$ne:true}});
  if(!member){res.status(404).json({message:'Employee account not found.'});return;}
  if(String(member._id)===String((req as any).userId)){res.status(400).json({message:'Use your own password settings to change your login.'});return;}
  if(!await recruitmentEmployeeAccess(member._id,(req as any).workspaceId)){res.status(403).json({message:'Login setup here is available only for employees linked through recruitment handover.'});return;}
  if(req.body.confirmReset!==true){res.status(400).json({message:'Confirm that existing credentials and sessions will be replaced.'});return;}
  res.json(await issueEmployeeAccess(member,req.body,(req as any).userId,true));
 }catch(e:any){res.status(e.status||500).json({message:e.status?e.message:'Unable to update login access.'});}
});
export default router;