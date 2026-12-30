import { assigned, manager } from './performancePolicy';

export type PerformanceRole = 'employee' | 'manager' | 'hr' | 'approver';
export function explicitPerformanceRoles(p: any, c: any): boolean {
  return c.config?.assignmentVersion === 2 || p?.roleAssignmentVersion === 2;
}
export function performancePerson(p: any, c: any, role: PerformanceRole) {
  if (role === 'employee') return {id: p.employeeId, type: 'TeamMember', name: p.employeeName};
  if (role === 'manager') return {id: p.managerId || c.config?.managerId || c.config?.reviewerId,
    type: p.managerType || c.config?.managerType || c.config?.reviewerType, name: p.managerName || c.config?.managerName || c.config?.reviewerName};
  if (role === 'hr') return {id: p.hrId || c.config?.hrId || p.workspaceId || c.workspaceId,
    type: p.hrType || c.config?.hrType || 'User', name: p.hrName || c.config?.hrName || 'Workspace owner'};
  return {id: c.config?.approverId, type: c.config?.approverType, name: c.config?.approverName};
}
export function assignedPerformanceHR(p: any, c: any, actor: any): boolean {
  const person = performancePerson(p, c, 'hr');
  return !!person.id && assigned(person.id, person.type, actor);
}
export function performanceRoleFlags(p: any, c: any, actor: any) {
  const approver = performancePerson(p, c, 'approver');
  return {isManager: manager(p, actor), isHR: assignedPerformanceHR(p, c, actor),
    isFinalApprover: !!approver.id && assigned(approver.id, approver.type, actor)};
}
