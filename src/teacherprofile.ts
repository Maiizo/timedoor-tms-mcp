import { logAction } from "./automation.js";
import { ApiError, TmsSession } from "./session.js";
import { ValidationError } from "./validate.js";

// Teacher's own name. The teacher portal's profile form saves with PATCH /api/tms/profile and the
// whole profile: { branch_ids, course_ids, ...fields, phones: [{id, code, number}] }
// (portal bundle BYw0YZZu.js / BzGhcaVT.js, Dec 2026). The name is the teacher's account name, so it
// shows on every report and class. Changing it is an account change: always preview first.

type Json = Record<string, any>;

export function parseNewName(v: unknown): string {
  if (typeof v !== "string") throw new ValidationError("name must be text");
  const name = v.replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 120) throw new ValidationError("name must be 2 to 120 characters");
  return name;
}

export async function readProfile(s: TmsSession): Promise<Json> {
  const r = await s.api("/api/tms/profile");
  const data = (r.body as { data?: unknown })?.data;
  if (r.status >= 400 || !data || typeof data !== "object") throw new ApiError(`Profile read failed with status ${r.status}`, r.status);
  return data as Json;
}

/** The same body the portal's profile form sends, with only the name changed. */
export function buildProfileBody(profile: Json, name: string): Json {
  const { skills, branches, phone, ...rest } = profile;
  return {
    branch_ids: (branches ?? []).map((b: Json) => b.id),
    course_ids: Array.isArray(skills) ? skills : [],
    ...rest,
    name,
    phones: phone ? [{ id: phone.id, code: phone.code, number: phone.number }] : [],
  };
}

/** Preview by default. With confirm=true it sends one PATCH and reads the profile back. */
export async function changeTeacherName(s: TmsSession, newNameRaw: unknown, confirm: boolean) {
  const name = parseNewName(newNameRaw);
  const before = await readProfile(s);
  if (before.name === name) throw new ValidationError(`The name is already "${name}". Nothing was changed.`);
  const body = buildProfileBody(before, name);
  const summary = { teacher_id: before.id, before_name: before.name, after_name: name };
  if (confirm !== true) {
    return { changed: false, ...summary, message: "Preview only. Run again with confirm=true to change the teacher name on the portal." };
  }
  const r = await s.apiSend("PATCH", "/api/tms/profile", { json: body });
  if (r.status >= 400) throw new ApiError(`The portal refused the name change (status ${r.status}): ${JSON.stringify(r.body).slice(0, 300)}`, r.status);
  const after = await readProfile(s);
  const verified = after.name === name;
  await logAction({ action: "teacher_name_changed", via: "manual", ok: verified, teacher_id: before.id });
  return { changed: true, verified, ...summary, now_name: after.name };
}
