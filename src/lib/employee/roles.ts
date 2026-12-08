export const employeeRoles = ["viewer", "staff", "manager", "admin"] as const;

export type EmployeeRole = (typeof employeeRoles)[number];

export const roleLabels: Record<EmployeeRole, string> = {
  viewer: "Viewer",
  staff: "Staff",
  manager: "Manager",
  admin: "Admin",
};

export const roleRank: Record<EmployeeRole, number> = {
  viewer: 0,
  staff: 1,
  manager: 2,
  admin: 3,
};

export const rolePermissions = {
  "workspace:view": ["viewer", "staff", "manager", "admin"],
  "tasks:manage": ["staff", "manager", "admin"],
  "approvals:review": ["manager", "admin"],
  "projects:create": ["manager", "admin"],
  "automations:manage": ["manager", "admin"],
  "employees:invite": ["admin"],
  "emails:send": ["staff", "manager", "admin"],
  "emails:share": ["manager", "admin"],
} as const satisfies Record<string, readonly EmployeeRole[]>;

export type EmployeePermission = keyof typeof rolePermissions;

export function isEmployeeRole(value: unknown): value is EmployeeRole {
  return typeof value === "string" && (employeeRoles as readonly string[]).includes(value);
}

export function parseEmployeeRole(value: unknown): EmployeeRole {
  return isEmployeeRole(value) ? value : "viewer";
}

export interface EmployeeMembershipAuthorization {
  companyId: string;
  role: string;
  status: string;
}

export function resolveEmployeeSessionRole(
  profile: { role: unknown; status: unknown } | null,
  membership: EmployeeMembershipAuthorization | null,
  companyId: string
): EmployeeRole | null {
  if (
    !profile ||
    profile.status !== "active" ||
    !membership ||
    membership.companyId !== companyId ||
    membership.status !== "active"
  ) {
    return null;
  }

  let membershipRoleCeiling: EmployeeRole;
  switch (membership.role) {
    case "owner":
    case "admin":
      membershipRoleCeiling = "admin";
      break;
    case "operator":
      membershipRoleCeiling = "staff";
      break;
    case "viewer":
      membershipRoleCeiling = "viewer";
      break;
    default:
      return null;
  }

  const profileRole = parseEmployeeRole(profile.role);
  return roleRank[profileRole] <= roleRank[membershipRoleCeiling]
    ? profileRole
    : membershipRoleCeiling;
}

export function hasPermission(
  role: EmployeeRole,
  permission: EmployeePermission
): boolean {
  return (rolePermissions[permission] as readonly EmployeeRole[]).includes(role);
}

export function hasRoleAtLeast(role: EmployeeRole, minimum: EmployeeRole): boolean {
  return roleRank[role] >= roleRank[minimum];
}
