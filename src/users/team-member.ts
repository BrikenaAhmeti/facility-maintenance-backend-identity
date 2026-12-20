import type { Organization, User } from '../database/identity-schema';

export type TeamDetails = Pick<User, 'cityCodes' | 'skills' | 'allSkills'>;

type Membership = Pick<User, 'organizationId' | 'role' | 'status' | 'manageMaintenance'>;
type TeamAccount = Membership & TeamDetails & Pick<User, 'id' | 'unitIds'>;
type Mode = Organization['maintenanceMode'] | null;

export function canManageMaintenance(user: Membership, mode: Mode) {
  return (
    user.manageMaintenance &&
    user.organizationId !== null &&
    user.role === 'client_technician' &&
    user.status === 'active' &&
    mode === 'self'
  );
}

export function teamPermissions(user: Membership, mode: Mode): 'manage_maintenance'[] {
  return canManageMaintenance(user, mode) ? ['manage_maintenance'] : [];
}

export function teamMember(user: TeamAccount, mode: Mode, organizationActive: boolean) {
  const active = organizationActive && user.status === 'active';
  return {
    userId: user.id,
    role: user.role,
    status: user.status,
    active,
    unitIds: user.unitIds,
    cityCodes: user.cityCodes,
    skills: user.skills,
    allSkills: user.allSkills,
    permissions: teamPermissions(user, active ? mode : null),
  };
}

export type TeamMember = ReturnType<typeof teamMember>;

export function platformTeamMember(user: TeamAccount, membershipRevision: number) {
  return { ...teamMember(user, null, true), orgId: null, membershipRevision };
}

export type PlatformTeamMemberSnapshot = ReturnType<typeof platformTeamMember>;
