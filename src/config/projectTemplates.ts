/**
 * Project presets — the "one engine, two presets" model.
 *
 * A template is only a SEED, never a lock: it supplies the initial board
 * columns and feature toggles when a project is created, and after that the
 * project's own `settings` and `taskStatuses` are the source of truth. A
 * Standard-preset workspace that later wants a Gantt chart flips one toggle;
 * there is no migration and no second code path.
 *
 * See PROJECT_MANAGEMENT_PLAN.md §1.
 */

export const PROJECT_TEMPLATES = ['standard', 'it'] as const;
export type ProjectTemplate = typeof PROJECT_TEMPLATES[number];

/**
 * Which top-level work-item types a project may CREATE.
 *
 * Standard projects are plain task trackers: Task and Bug only (a subtask is
 * still allowed underneath, it is not something you pick). Software projects
 * (`it`) also get Story and Epic. Like the rest of the template this is a rule
 * about what can be created or changed TO - work that already exists as a
 * story/epic in an older Standard project is left alone.
 */
export const TEMPLATE_TASK_TYPES: Record<ProjectTemplate, readonly string[]> = {
  standard: ['task', 'bug', 'subtask'],
  it:       ['task', 'story', 'bug', 'epic', 'subtask'],
};

export function isTaskTypeAllowed(template: string | undefined, type: string): boolean {
  const list = TEMPLATE_TASK_TYPES[(template as ProjectTemplate)] ?? TEMPLATE_TASK_TYPES.standard;
  return list.includes(type);
}

export function typeNotAllowedMessage(type: string): string {
  const label = type.charAt(0).toUpperCase() + type.slice(1);
  return `${label} isn't available in a Standard project - use Task or Bug (switch to a Software project for Stories and Epics).`;
}

/**
 * The stable, machine-readable layer under a column's human label.
 * Customers rename columns to anything ("Awaiting Client Sign-off"); every
 * report, progress bar and "is it finished" check reads `category`, never the
 * label. Same reasoning as Deal pipeline stages.
 */
export const STATUS_CATEGORIES = ['todo', 'in_progress', 'done'] as const;
export type StatusCategory = typeof STATUS_CATEGORIES[number];

export interface SeedStatus {
  key:      string;
  label:    string;
  color:    string;
  order:    number;
  category: StatusCategory;
  wipLimit: number | null;
}

export interface ProjectSettingsShape {
  enableSprints:      boolean;
  enableGantt:        boolean;
  enableTimeTracking: boolean;
  enableStoryPoints:  boolean;
  enableDependencies: boolean;
  requireTimeApproval: boolean;
  enforceWipLimit:    boolean;
}

const STANDARD_STATUSES: SeedStatus[] = [
  { key: 'todo',        label: 'To Do',       color: '#94A3B8', order: 0, category: 'todo',        wipLimit: null },
  { key: 'in_progress', label: 'In Progress', color: '#3B82F6', order: 1, category: 'in_progress', wipLimit: null },
  { key: 'done',        label: 'Done',        color: '#22C55E', order: 2, category: 'done',        wipLimit: null },
];

// In Prod, Cancelled and Completed are all category 'done': each one ends the
// task's life on the board, so it stops counting as open/overdue, gets
// completedAt stamped, and doesn't block or carry over when a sprint closes.
// Cancelled counts as 'done' for the same reason Jira files "Won't do" under
// Done; leaving it 'todo' would keep dead work overdue forever.
const IT_STATUSES: SeedStatus[] = [
  { key: 'backlog',     label: 'Backlog',     color: '#94A3B8', order: 0, category: 'todo',        wipLimit: null },
  { key: 'proposed',    label: 'Proposed',    color: '#64748B', order: 1, category: 'todo',        wipLimit: null },
  { key: 'in_progress', label: 'In Progress', color: '#3B82F6', order: 2, category: 'in_progress', wipLimit: null },
  { key: 'in_review',   label: 'In Review',   color: '#A855F7', order: 3, category: 'in_progress', wipLimit: null },
  { key: 'qa_done',     label: 'QA Done',     color: '#F59E0B', order: 4, category: 'in_progress', wipLimit: null },
  { key: 'in_stage',    label: 'In Stage',    color: '#EC4899', order: 5, category: 'in_progress', wipLimit: null },
  { key: 'in_prod',     label: 'In Prod',     color: '#14B8A6', order: 6, category: 'done',        wipLimit: null },
  { key: 'cancelled',   label: 'Cancelled',   color: '#EF4444', order: 7, category: 'done',        wipLimit: null },
  { key: 'completed',   label: 'Completed',   color: '#22C55E', order: 8, category: 'done',        wipLimit: null },
];

const STANDARD_SETTINGS: ProjectSettingsShape = {
  enableSprints:       false,
  // Gantt is available to every workspace on every tier — off by default on
  // the Standard preset, not hidden and not gated behind a plan.
  enableGantt:         false,
  enableTimeTracking:  true,
  enableStoryPoints:   false,
  enableDependencies:  false,
  requireTimeApproval: true,
  // Soft WIP limits by default: the column warns, the move still succeeds.
  // A hard limit in a young product mostly teaches people to rename columns
  // to escape it.
  enforceWipLimit:     false,
};

const IT_SETTINGS: ProjectSettingsShape = {
  enableSprints:       true,
  enableGantt:         true,
  enableTimeTracking:  true,
  enableStoryPoints:   true,
  enableDependencies:  true,
  requireTimeApproval: true,
  enforceWipLimit:     false,
};

export const TEMPLATE_SEEDS: Record<ProjectTemplate, { statuses: SeedStatus[]; settings: ProjectSettingsShape }> = {
  standard: { statuses: STANDARD_STATUSES, settings: STANDARD_SETTINGS },
  it:       { statuses: IT_STATUSES,       settings: IT_SETTINGS },
};

export function seedStatusesFor(template: ProjectTemplate): SeedStatus[] {
  // Deep copy — the seed arrays are module-level constants and must never be
  // handed to Mongoose by reference, or one project's column rename would
  // mutate the template for every project created afterwards in the same
  // process.
  return TEMPLATE_SEEDS[template].statuses.map((s) => ({ ...s }));
}

export function seedSettingsFor(template: ProjectTemplate): ProjectSettingsShape {
  return { ...TEMPLATE_SEEDS[template].settings };
}

/**
 * Validate and normalise a caller-supplied set of board columns.
 *
 * Shared by project CREATE (the setup popup, where the user adds their own
 * columns and orders them) and the later "edit columns" endpoint, so both
 * enforce exactly the same rules. A second copy of these checks would drift
 * and let one path create a board the other considers invalid.
 *
 * `order` comes from the ARRAY POSITION, not from a client-sent number — the
 * popup's drag order is the order, and two columns can't claim the same slot.
 */
export function normalizeTaskStatuses(
  input: any[],
): { ok: true; value: SeedStatus[] } | { ok: false; message: string; status: number } {
  if (!Array.isArray(input) || !input.length) {
    return { ok: false, status: 400, message: 'taskStatuses must be a non-empty array' };
  }
  if (input.length > 20) {
    return { ok: false, status: 422, message: 'A board can have at most 20 columns' };
  }

  const seen = new Set<string>();
  const value: SeedStatus[] = [];

  for (const [i, raw] of input.entries()) {
    const label = String(raw?.label ?? '').trim();
    if (!label) return { ok: false, status: 400, message: `taskStatuses[${i}].label is required` };

    // Key is derived from the label when not given, so the popup only has to
    // ask for a name.
    const key = String(raw?.key || label).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!key)          return { ok: false, status: 400, message: `taskStatuses[${i}] needs a key or a label with letters in it` };
    if (seen.has(key)) return { ok: false, status: 400, message: `Duplicate column key "${key}" — column names must be distinct` };

    if (!STATUS_CATEGORIES.includes(raw?.category)) {
      return { ok: false, status: 400, message: `taskStatuses[${i}].category must be one of: ${STATUS_CATEGORIES.join(', ')}` };
    }
    if (raw?.wipLimit !== undefined && raw.wipLimit !== null && (!Number.isInteger(raw.wipLimit) || raw.wipLimit < 1)) {
      return { ok: false, status: 400, message: `taskStatuses[${i}].wipLimit must be a positive integer or null` };
    }

    seen.add(key);
    value.push({
      key,
      label,
      color: raw?.color || '#94A3B8',
      order: i,
      category: raw.category,
      wipLimit: raw?.wipLimit ?? null,
    });
  }

  // Every board needs somewhere to start and somewhere to finish, or progress,
  // "is it done" and every report have no anchor.
  if (!value.some((s) => s.category === 'todo')) {
    return { ok: false, status: 422, message: 'At least one column must have category "todo"' };
  }
  if (!value.some((s) => s.category === 'done')) {
    return { ok: false, status: 422, message: 'At least one column must have category "done"' };
  }

  return { ok: true, value };
}

export function isProjectTemplate(value: any): value is ProjectTemplate {
  return PROJECT_TEMPLATES.includes(value);
}