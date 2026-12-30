# Roles Module — Frontend Handoff

> **Scope:** Roles CRUD + changes to the Team and Auth APIs that came with it
> **Base URL:** `http://localhost:8000` (dev) — swap for prod URL when deploying
> **Swagger UI:** `http://localhost:8000/api-docs` — all endpoints are documented and testable there
> **Breaking changes:** Yes — see [Section 5](#5-what-changed-in-the-team-api-breaking) and [Section 6](#6-what-changed-in-the-auth-api). If your frontend already calls `/api/team/invite` or `/api/team/:id`, it needs updating.

---

## 1. Auth — Who Is Who

Every request needs a `Bearer` token in the `Authorization` header.

```
Authorization: Bearer <token>
```

| Account type | Token payload includes | What they can do |
|---|---|---|
| **Owner / Admin** (User) | `accountType: "owner"` | Full access to roles + team |
| **Team Member** | `accountType: "member"`, `invitedBy: <ownerId>` | Same endpoints, scoped to their own workspace |

All Roles endpoints use `requireAuth` (any valid token for the workspace), not an owner-only check — the backend resolves the right workspace via `invitedBy`/`workspaceId` in the token either way.

---

## 2. Core Concepts

### What a Role is
A Role is a named, fixed set of module permissions — e.g. **Manager** can read/write/update Leads but not delete them. Roles live **per workspace**: each account has its own set, seeded independently.

### Permissions shape
Every permission entry is per-module, with four boolean flags:

```json
{
  "module": "leads",
  "permission": { "read": true, "write": true, "update": true, "delete": false }
}
```

`module` must match a key from `GET /api/modules` (e.g. `leads`, `deals`, `contacts`, `campaigns`, `reports`, `team`, `settings`, `billing`). Any module you don't include in a role/permissions array is treated as **all-false** — the backend fills gaps automatically.

### Default (starter) roles
The first time a workspace calls `GET /api/roles`, five starter roles are auto-created if none exist yet: **Admin, Manager, Rep, Marketing, Viewer**. They come with sensible default permissions (Admin = full access everywhere; the rest are scoped down). These are marked `isDefault: true` for display purposes only — they are **fully editable and deletable**, same as any custom role.

### How roles connect to Team Members
When inviting or editing a team member, the frontend:
1. Calls `GET /api/roles` to list available roles and shows the picker.
2. When the admin selects a role, pre-fill the permission checkboxes from that role's `permissions` array (fetch via `GET /api/roles/:id` if you need the full detail).
3. If the admin submits without touching the checkboxes, send `accessType: "role"` — the backend copies the role's permissions verbatim.
4. If the admin edits any checkbox before submitting, send `accessType: "custom"` along with the edited `permissions` array — the member's permissions then diverge from the role's template until someone changes them again.

Editing a role later (`PUT /api/roles/:id`) updates permissions for every member with `accessType: "role"` on that role. Members with `accessType: "custom"` are unaffected — they keep their manual overrides.

### Deleting a role
Blocked with `409` while any team member is still assigned to it. Reassign those members to a different role first, then delete.

---

## 3. Data Shapes

### Role

```json
{
  "_id": "64f1a2b3c4d5e6f7a8b9c0ab",
  "workspaceId": "64f1a2b3c4d5e6f7a8b9c000",
  "name": "Manager",
  "description": "Manages leads, deals, contacts, and the team; read-only on reports and settings",
  "isDefault": true,
  "permissions": [
    { "module": "leads",     "permission": { "read": true, "write": true,  "update": true,  "delete": false } },
    { "module": "deals",     "permission": { "read": true, "write": true,  "update": true,  "delete": false } },
    { "module": "contacts",  "permission": { "read": true, "write": true,  "update": true,  "delete": false } },
    { "module": "campaigns", "permission": { "read": true, "write": false, "update": false, "delete": false } },
    { "module": "reports",   "permission": { "read": true, "write": false, "update": false, "delete": false } },
    { "module": "team",      "permission": { "read": true, "write": true,  "update": true,  "delete": false } },
    { "module": "settings",  "permission": { "read": true, "write": false, "update": false, "delete": false } },
    { "module": "billing",   "permission": { "read": false, "write": false, "update": false, "delete": false } }
  ],
  "createdAt": "...",
  "updatedAt": "..."
}
```

### TeamMember (relevant fields only — see Section 5 for the full picture)

```json
{
  "_id": "...",
  "name": "Maya Chen",
  "email": "maya@acme.com",
  "role": { "_id": "64f1a2b3c4d5e6f7a8b9c0ab", "name": "Manager", "description": "..." },
  "accessType": "role",
  "permissions": [ /* same shape as Role.permissions — the member's effective/resolved permissions */ ]
}
```

`role` is populated on read (`GET /api/team`, and the login response for members) so the frontend gets the name directly without a second lookup.

---

## 4. Roles Endpoints

---

### `GET /api/roles` — List all roles in the workspace

Auto-seeds the five starter roles on first call if the workspace has none yet.

**Response `200`:**
```json
{ "roles": [ { "_id": "...", "name": "Admin", "isDefault": true, "permissions": [...] }, ... ] }
```

---

### `GET /api/roles/:id` — Get a single role

Use this to fetch full permission detail for a role, e.g. to pre-fill the invite/edit modal.

**Response `200`:**
```json
{ "role": { "_id": "...", "name": "Manager", "description": "...", "permissions": [...] } }
```

**Error `404`:** Role not found (or belongs to a different workspace).

---

### `POST /api/roles` — Create a custom role

**Body:**
```json
{
  "name": "Support Agent",
  "description": "Handles inbound support tickets",
  "permissions": [
    { "module": "leads",    "permission": { "read": true, "write": true, "update": true, "delete": false } },
    { "module": "contacts", "permission": { "read": true, "write": false, "update": false, "delete": false } }
  ]
}
```

- `name` is required. `description` and `permissions` are optional — omitted modules default to all-false.
- Role names must be unique within the workspace (case-insensitive).

**Response `201`:**
```json
{ "message": "Role created", "role": { ... } }
```

**Error `409`:** `A role named "Support Agent" already exists`

---

### `PUT /api/roles/:id` — Update a role

Send only the fields you want to change. Updating `permissions` immediately changes access for every team member on `accessType: "role"` assigned to this role.

**Body (all optional):**
```json
{
  "name": "Support Lead",
  "description": "Updated description",
  "permissions": [
    { "module": "leads", "permission": { "read": true, "write": true, "update": true, "delete": true } }
  ]
}
```

**Response `200`:**
```json
{ "message": "Role updated", "role": { ... } }
```

**Error `404`:** Role not found. **Error `409`:** Name collision.

---

### `DELETE /api/roles/:id` — Delete a role

**Response `200`:**
```json
{ "message": "Role deleted" }
```

**Error `409`:**
```json
{ "message": "This role is assigned to one or more team members. Reassign them before deleting it." }
```

**Error `404`:** Role not found.

---

## 5. What Changed in the Team API (breaking)

The Team endpoints (`POST /api/team/invite`, `GET /api/team`, `PUT /api/team/:id`, `DELETE /api/team/:id`) still exist at the same URLs, but two fields changed shape.

| Field | Before | Now |
|---|---|---|
| `role` | String enum: `admin \| manager \| rep \| marketing \| viewer` | **ObjectId** of a Role in the workspace (fetch options from `GET /api/roles`) |
| `accessType` | `full \| custom` — `full` auto-granted all-CRUD on every module | **`role \| custom`** — `role` copies the selected Role's permissions as-is; `custom` uses the `permissions` array you send |

### `POST /api/team/invite` — updated body

```json
{
  "name": "Maya Chen",
  "email": "maya@acme.com",
  "role": "64f1a2b3c4d5e6f7a8b9c0ab",
  "accessType": "role",
  "credentialType": "link"
}
```

To invite with edited permissions instead of the role's defaults:
```json
{
  "name": "Sam Lee",
  "email": "sam@acme.com",
  "role": "64f1a2b3c4d5e6f7a8b9c0ac",
  "accessType": "custom",
  "credentialType": "link",
  "permissions": [
    { "module": "leads", "permission": { "read": true, "write": false, "update": false, "delete": false } }
  ]
}
```

`role` must be a valid Role `_id` belonging to the caller's workspace — an unknown or foreign role id now returns:
```json
{ "message": "role not found in your workspace" }
```
(`400`)

### `PUT /api/team/:id` — updated body

Same field changes apply. A few behaviors worth knowing:
- Sending only `role` (no `accessType`) keeps the member's existing `accessType` and recomputes `permissions` from the new role if they're on `accessType: "role"`.
- Sending only `accessType: "role"` (no `role` field) re-syncs the member's permissions to their **current** role's latest permissions — useful as a "reset to role defaults" action.
- Sending `accessType: "custom"` with a `permissions` array applies exactly what you send.

### `GET /api/team` — updated response

`role` is now a populated object (`_id`, `name`, `description`) instead of a plain string:

```json
{
  "members": [
    {
      "_id": "...",
      "name": "Maya Chen",
      "role": { "_id": "64f1a2b3c4d5e6f7a8b9c0ab", "name": "Manager", "description": "..." },
      "accessType": "role",
      "status": "active"
    }
  ]
}
```

If your frontend was rendering `member.role` directly as a string badge, change it to `member.role.name`.

---

## 6. What Changed in the Auth API

`POST /api/auth/login` — for **team member** logins only (owner login is unchanged), the response's `user.role` is now a populated object instead of a raw ObjectId:

```json
{
  "message": "Login successful",
  "token": "...",
  "user": {
    "id": "...",
    "name": "Maya Chen",
    "email": "maya@acme.com",
    "accountType": "member",
    "role": { "_id": "64f1a2b3c4d5e6f7a8b9c0ab", "name": "Manager", "description": "..." },
    "firstLogin": false,
    "permissions": [ ... ]
  }
}
```

The JWT itself still embeds just the role's id (not the full object) to keep the token small.

---

## 7. Screen-by-Screen Implementation Guide

### Screen: Admin — Role Management

1. On load, call `GET /api/roles` (auto-seeds defaults on first visit).
2. List roles as cards or rows: name, description, a "Default" tag if `isDefault: true`, and a permission summary (e.g. "8 modules, full access" or a mini-grid of checkmarks).
3. **Create button** → form with name, description, and a permission checklist (build the checklist from `GET /api/modules`) → `POST /api/roles` → refresh list.
4. **Edit button** → `GET /api/roles/:id` to pre-fill → same checklist form → `PUT /api/roles/:id` → refresh list. Warn the admin: *"Changing this role updates access for everyone assigned to it."*
5. **Delete button** → confirm dialog → `DELETE /api/roles/:id`. If it returns `409`, show: *"This role is still assigned to N team members — reassign them first."*

---

### Screen: Admin — Invite / Edit Team Member (updated)

1. On load, call `GET /api/roles` to populate the role dropdown.
2. When a role is selected, pull its `permissions` into the permission checklist state (either from the list response or a `GET /api/roles/:id` call).
3. Let the admin toggle individual permission checkboxes.
4. On submit:
   - If the checklist still matches the selected role's permissions exactly → send `accessType: "role"` (omit `permissions`, or include it — the backend uses the role's permissions either way when `accessType` is `"role"`).
   - If anything was changed → send `accessType: "custom"` with the edited `permissions` array.
5. Call `POST /api/team/invite` (new member) or `PUT /api/team/:id` (existing member).
6. On the member list/detail view, show `member.role.name` as the role badge, and an indicator (e.g. small "Custom" tag) when `accessType === "custom"` so admins know that member has diverged from the role template.

---

## 8. Error Reference

| Status | Meaning |
|---|---|
| `400` | Validation error — missing `name`/`role`/`accessType`, or `role` not found in the workspace |
| `401` | No token or expired token |
| `404` | Role or team member not found (or not in caller's workspace) |
| `409` | Duplicate role name, or role deletion blocked (still assigned to members), or duplicate team member email |
| `500` | Server error |

All errors return: `{ "message": "..." }`
