export const employeeRoutePrefixes = [
  "/dashboard",
  "/projects",
  "/tasks",
  "/my-tasks",
  "/team",
  "/assistant",
  "/approvals",
  "/automations",
  "/integrations",
  "/settings",
  "/activity",
  "/admin",
] as const;

export function isEmployeeRoute(pathname: string): boolean {
  return employeeRoutePrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}
