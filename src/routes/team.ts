import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth, requireOwner, requirePermission } from '../middleware/auth';
import { inviteMember, listMembers, updateMember, removeMember, suspendMember, activateMember, archiveMember } from '../controllers/team';

const router = Router();

// A malformed :id is a clean 400, not a database cast error surfacing as a 500 (D-16).
router.param('id', (_req, res, next, id) => {
  if (!mongoose.isValidObjectId(id)) { res.status(400).json({ message: 'Invalid id' }); return; }
  next();
});

/**
 * @swagger
 * tags:
 *   name: Team
 *   description: Team member invitation and management
 */

/**
 * @swagger
 * /api/team/invite:
 *   post:
 *     summary: Invite a team member
 *     tags: [Team]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       `role` must be the ObjectId of a Role in this workspace (see GET /api/roles).
 *       If `accessType` is `role`, permissions are copied from that Role as-is.
 *       If `accessType` is `custom`, provide a `permissions` array (typically the role's
 *       permissions, edited by the inviter) — missing modules default to all-false.
 *       Invite email is not sent yet; record is saved with status `pending`.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, role, accessType]
 *             properties:
 *               name:
 *                 type: string
 *               email:
 *                 type: string
 *                 format: email
 *               role:
 *                 type: string
 *                 description: "ObjectId of a Role in this workspace"
 *               accessType:
 *                 type: string
 *                 enum: [role, custom]
 *                 description: "Possible values: role (permissions mirror the assigned Role) | custom (provide permissions array)"
 *               credentialType:
 *                 type: string
 *                 enum: [link, password]
 *                 description: "Possible values: link (magic-link, future) | password (requires tempPassword)"
 *               tempPassword:
 *                 type: string
 *                 description: "Required when credentialType is password. Hashed on save. Member must change it on first login."
 *               reportingManager:
 *                 type: string
 *                 description: "ObjectId of the direct manager. Must be the workspace owner's ID (if reportingManagerModel is User) or a TeamMember ID in the same workspace."
 *               reportingManagerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *                 description: "Required when reportingManager is set. Possible values: User (workspace owner) | TeamMember (another team member)"
 *               permissions:
 *                 type: array
 *                 description: Only required when accessType is custom
 *                 items:
 *                   type: object
 *                   properties:
 *                     module:
 *                       type: string
 *                     permission:
 *                       type: object
 *                       properties:
 *                         read:   { type: boolean }
 *                         write:  { type: boolean }
 *                         update: { type: boolean }
 *                         delete: { type: boolean }
 *           examples:
 *             role_access_link:
 *               summary: Permissions inherited from the Role, via magic link (no reporting manager)
 *               value:
 *                 name: Maya Chen
 *                 email: maya@acme.com
 *                 role: "64f1a2b3c4d5e6f7a8b9c0aa"
 *                 accessType: role
 *                 credentialType: link
 *             reports_to_owner:
 *               summary: Reports to workspace owner (first hire)
 *               value:
 *                 name: Jordan Smith
 *                 email: jordan@acme.com
 *                 role: "64f1a2b3c4d5e6f7a8b9c0ab"
 *                 accessType: role
 *                 credentialType: password
 *                 tempPassword: TempPass123!
 *                 reportingManager: "64f1a2b3c4d5e6f7a8b9c0d0"
 *                 reportingManagerModel: User
 *             reports_to_member:
 *               summary: Reports to an existing team member
 *               value:
 *                 name: Alex Rivera
 *                 email: alex@acme.com
 *                 role: "64f1a2b3c4d5e6f7a8b9c0aa"
 *                 accessType: role
 *                 credentialType: password
 *                 tempPassword: TempPass123!
 *                 reportingManager: "64f1a2b3c4d5e6f7a8b9c0d1"
 *                 reportingManagerModel: TeamMember
 *             custom_no_manager:
 *               summary: Role picked, but permissions edited before submitting
 *               value:
 *                 name: Sam Lee
 *                 email: sam@acme.com
 *                 role: "64f1a2b3c4d5e6f7a8b9c0ac"
 *                 accessType: custom
 *                 credentialType: link
 *                 permissions:
 *                   - module: leads
 *                     permission:
 *                       read: true
 *                       write: false
 *                       update: false
 *                       delete: false
 *     responses:
 *       201:
 *         description: Team member invited
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 member:  { type: object }
 *       409:
 *         description: This email is already in the team
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         description: Unauthorized
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/invite', requireAuth, requirePermission('team', 'write'), inviteMember);

/**
 * @swagger
 * /api/team:
 *   get:
 *     summary: List all team members in the workspace
 *     tags: [Team]
 *     security:
 *       - BearerAuth: []
 *     description: >
 *       Returns the workspace owner alongside all team members.
 *       Use the `owner` object to populate the reporting manager dropdown for the first invite,
 *       and combine it with `members` for subsequent invites.
 *     responses:
 *       200:
 *         description: Owner and team members
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 owner:
 *                   type: object
 *                   description: "The workspace owner — can be set as reportingManager with reportingManagerModel: User"
 *                   properties:
 *                     _id:      { type: string }
 *                     name:     { type: string }
 *                     email:    { type: string }
 *                     jobTitle: { type: string }
 *                 members:
 *                   type: array
 *                   description: "Team members — can be set as reportingManager with reportingManagerModel: TeamMember"
 *                   items:
 *                     type: object
 *                     properties:
 *                       _id:                  { type: string }
 *                       name:                 { type: string }
 *                       email:                { type: string }
 *                       role:
 *                         type: object
 *                         description: "Populated Role (_id, name, description)"
 *                       status:               { type: string }
 *                       reportingManager:     { type: object, description: "Populated manager object (name, email, role)" }
 *                       reportingManagerModel: { type: string, enum: [User, TeamMember] }
 */
router.get('/', requireAuth, requirePermission('team', 'read'), listMembers);

/**
 * @swagger
 * /api/team/{id}:
 *   put:
 *     summary: Update a team member's role or access
 *     tags: [Team]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               role:
 *                 type: string
 *                 description: "ObjectId of a Role in this workspace"
 *               accessType:
 *                 type: string
 *                 enum: [role, custom]
 *                 description: "Possible values: role (mirror the Role's permissions) | custom (provide permissions array)"
 *               credentialType:
 *                 type: string
 *                 enum: [link, password]
 *                 description: "Possible values: link | password"
 *               tempPassword:
 *                 type: string
 *                 description: "Required when changing credentialType to password"
 *               reportingManager:
 *                 type: string
 *                 nullable: true
 *                 description: "ObjectId of the direct manager. Pass null to remove the reporting relationship."
 *               reportingManagerModel:
 *                 type: string
 *                 enum: [User, TeamMember]
 *                 description: "Required when reportingManager is set. Possible values: User | TeamMember"
 *               permissions:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     module:
 *                       type: string
 *                     permission:
 *                       type: object
 *                       properties:
 *                         read:   { type: boolean }
 *                         write:  { type: boolean }
 *                         update: { type: boolean }
 *                         delete: { type: boolean }
 *           examples:
 *             promote_to_admin:
 *               summary: Promote to the Admin role, inheriting its permissions
 *               value:
 *                 role: "64f1a2b3c4d5e6f7a8b9c0ab"
 *                 accessType: role
 *             downgrade_to_viewer:
 *               summary: Move to Viewer role with a manual permission tweak
 *               value:
 *                 role: "64f1a2b3c4d5e6f7a8b9c0ac"
 *                 accessType: custom
 *                 permissions:
 *                   - module: leads
 *                     permission:
 *                       read: true
 *                       write: false
 *                       update: false
 *                       delete: false
 *             set_temp_password:
 *               summary: Set a new temporary password
 *               value:
 *                 credentialType: password
 *                 tempPassword: NewTemp456!
 *             reassign_to_owner:
 *               summary: Reassign to report to the workspace owner
 *               value:
 *                 reportingManager: "64f1a2b3c4d5e6f7a8b9c0d0"
 *                 reportingManagerModel: User
 *             reassign_to_member:
 *               summary: Reassign to report to another team member
 *               value:
 *                 reportingManager: "64f1a2b3c4d5e6f7a8b9c0d2"
 *                 reportingManagerModel: TeamMember
 *             remove_manager:
 *               summary: Remove reporting manager
 *               value:
 *                 reportingManager: null
 *     responses:
 *       200:
 *         description: Member updated
 *       404:
 *         description: Member not found
 */
router.put('/:id', requireAuth, requirePermission('team', 'update'), updateMember);

/**
 * @swagger
 * /api/team/{id}/suspend:
 *   patch:
 *     summary: Temporarily suspend a team member's access (active -> suspended)
 *     description: >
 *       Immediately revokes access — the member's existing session is rejected on their
 *       next request and login is blocked — without losing their record, role, or history.
 *       Only valid from status `active`.
 *     tags: [Team]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Access suspended
 *       400:
 *         description: Member is not in a suspendable state
 *       404:
 *         description: Member not found
 */
router.patch('/:id/suspend', requireAuth, requirePermission('team', 'update'), suspendMember);

/**
 * @swagger
 * /api/team/{id}/activate:
 *   patch:
 *     summary: Restore a team member's access (suspended -> active, or archived -> active)
 *     description: Reactivates a suspended member, or restores an archived one back to active status.
 *     tags: [Team]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Access activated/member restored
 *       400:
 *         description: Member is not in an activatable state
 *       404:
 *         description: Member not found
 */
router.patch('/:id/activate', requireAuth, requirePermission('team', 'update'), activateMember);

/**
 * @swagger
 * /api/team/{id}/archive:
 *   patch:
 *     summary: Archive a team member who has left the organization (active/suspended -> archived)
 *     description: >
 *       Revokes access while retaining the member's historical records (leads, deals,
 *       attendance, etc. stay linked). Use Activate/Restore to bring them back.
 *     tags: [Team]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Member archived
 *       400:
 *         description: Member is not in an archivable state
 *       404:
 *         description: Member not found
 */
router.patch('/:id/archive', requireAuth, requirePermission('team', 'update'), archiveMember);

/**
 * @swagger
 * /api/team/{id}:
 *   delete:
 *     summary: Permanently delete a team member (owner only)
 *     description: >
 *       Hard, controlled deletion. Allowed for status `archived` (archive an active/
 *       suspended employee first) or `pending` (cancel an invite outright). Marks the
 *       record isDeleted=true (hidden from the team list, not shown anywhere in the
 *       app) and frees up their email for a new invite.
 *     tags: [Team]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Member permanently deleted
 *       400:
 *         description: Member must be archived before deletion
 *       404:
 *         description: Member not found
 */
router.delete('/:id', requireOwner, removeMember);

export default router;