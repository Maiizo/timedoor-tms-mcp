import { ApiError, TmsSession } from "./session.js";
import { ValidationError } from "./validate.js";

// Read-only admin views. Routes come from the portal's own code (DpXmsQrV.js, Dec 2026).
// Only GET routes are here. Writes to accounts, roles and permissions are NOT built: they change
// other people's access and belong in the portal's admin screens. The portal decides who may read
// each route; a teacher login gets a 403 and the tool reports it as is.

export const ADMIN_VIEWS = {
  admins: { path: "/api/cms/admin", what: "List admin accounts" },
  admin_statistics: { path: "/api/cms/admin/statistic", what: "Admin dashboard counts" },
  teachers: { path: "/api/cms/teacher", what: "List teacher accounts" },
  branches: { path: "/api/cms/branch", what: "List branches" },
  roles: { path: "/api/cms/privilege/role", what: "List roles" },
  permissions: { path: "/api/cms/privilege/permission", what: "List permissions" },
} as const;
export type AdminViewName = keyof typeof ADMIN_VIEWS;

const DETAIL = {
  teacher: "/api/cms/teacher/",
  role: "/api/cms/privilege/role/",
  branch: "/api/cms/branch/",
  admin: "/api/cms/admin/",
} as const;

const ID = /^\d{1,12}$/;

export function parseAdminId(v: unknown): string {
  if (typeof v === "number" && Number.isInteger(v) && v > 0) return String(v);
  if (typeof v === "string" && ID.test(v)) return v;
  throw new ValidationError("id must be a positive whole number");
}

export async function readAdminView(
  s: TmsSession,
  view: AdminViewName,
  query: Record<string, string | number | undefined>,
  id?: unknown,
) {
  const spec = ADMIN_VIEWS[view];
  if (!spec) throw new ValidationError("Unknown admin view");
  const clean = Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined && v !== ""));
  const r = await s.api(spec.path, clean);
  if (r.status === 403) throw new ApiError("Your portal login is not allowed to read this. Ask the portal owner for access.", 403);
  if (r.status >= 400) throw new ApiError(`${view} failed with status ${r.status}`, r.status);
  return { view, what: spec.what, query: clean, body: r.body };
}

export async function readAdminDetail(s: TmsSession, kind: keyof typeof DETAIL, idRaw: unknown) {
  const id = parseAdminId(idRaw);
  const r = await s.api(`${DETAIL[kind]}${id}`);
  if (r.status === 403) throw new ApiError("Your portal login is not allowed to read this. Ask the portal owner for access.", 403);
  if (r.status === 404) throw new ApiError(`No ${kind} with id ${id}`, 404);
  if (r.status >= 400) throw new ApiError(`${kind} detail failed with status ${r.status}`, r.status);
  return { kind, id: Number(id), body: r.body };
}

/**
 * Read-only check after a role or account change: is this id a teacher account, an admin account,
 * or both, and which roles does the portal list. Each part reports its own result or error, so a
 * 403 on one part does not hide the others. Changes nothing.
 */
export async function checkAccess(s: TmsSession, idRaw: unknown) {
  const id = parseAdminId(idRaw);
  const part = async <T>(label: string, fn: () => Promise<T>) => {
    try {
      return { ok: true as const, label, data: await fn() };
    } catch (e) {
      const err = e as ApiError;
      return { ok: false as const, label, error: err.message, status: err.status ?? null };
    }
  };
  const teacher = await part("teacher", () => readAdminDetail(s, "teacher", id));
  const admin = await part("admin", () => readAdminDetail(s, "admin", id));
  const roles = await part("roles", () => readAdminView(s, "roles", {}));
  return {
    id: Number(id),
    teacher_account: teacher,
    admin_account: admin,
    roles_list: roles,
    note: "Read only. Ask the portal's admin screens to make changes. Ask the person to sign in again after a role change.",
  };
}
