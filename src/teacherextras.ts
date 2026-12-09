import { logAction } from "./automation.js";
import { buildProfileBody, readProfile } from "./teacherprofile.js";
import { baseOf, editReport, readDetail, type ReportRef } from "./editreport.js";
import { ApiError, TmsSession } from "./session.js";
import { ValidationError } from "./validate.js";

// Teacher-side tools built on routes seen in the teacher portal's own code (Dec 2026):
//   profile save          PATCH /api/tms/profile                     (whole profile body)
//   report approve        PATCH .../report/{id}/update-status         {status: "approved"}
//   report list           GET  .../book/{b}/report
//   views (GET only)      /api/tms/schedule, /api/tms/time-off, /api/tms/dashboard/statistics,
//                         /api/tms/attendance/summary, /api/tms/attendance/insight,
//                         /api/tms/student/homeroom, /api/tms/student/replacement

type Json = Record<string, any>;

// ---------- 1. profile: phone, email, address ----------

export interface ProfileChanges {
  email?: string;
  phone_code?: string;
  phone_number?: string;
  address?: { label?: string; address?: string; city?: string; province?: string; country?: string };
}

export function parseProfileChanges(a: Json): ProfileChanges {
  const out: ProfileChanges = {};
  if (a.email !== undefined) {
    if (typeof a.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email.trim())) throw new ValidationError("email is not a valid address");
    out.email = a.email.trim();
  }
  if (a.phone_code !== undefined || a.phone_number !== undefined) {
    if (typeof a.phone_code !== "string" || !/^\+\d{1,4}$/.test(a.phone_code)) throw new ValidationError("phone_code must look like +62");
    if (typeof a.phone_number !== "string" || !/^\d{6,15}$/.test(a.phone_number)) throw new ValidationError("phone_number must be 6 to 15 digits, no spaces or country code");
    out.phone_code = a.phone_code;
    out.phone_number = a.phone_number;
  }
  if (a.address !== undefined) {
    const ad = a.address as Json;
    if (!ad || typeof ad !== "object") throw new ValidationError("address must be an object");
    const pick = (k: string) => {
      if (ad[k] === undefined) return undefined;
      if (typeof ad[k] !== "string" || ad[k].length > 200) throw new ValidationError(`address.${k} must be text up to 200 characters`);
      return ad[k].trim();
    };
    out.address = { label: pick("label"), address: pick("address"), city: pick("city"), province: pick("province"), country: pick("country") };
  }
  if (!out.email && !out.phone_number && !out.address) throw new ValidationError("Nothing to change: give email, phone or address");
  return out;
}

function applyProfileChanges(profile: Json, ch: ProfileChanges): Json {
  const body = buildProfileBody(profile, profile.name);
  if (ch.email !== undefined) body.email = ch.email;
  if (ch.phone_number !== undefined) {
    body.phones = [{ id: profile.phone?.id, code: ch.phone_code, number: ch.phone_number }];
  }
  if (ch.address) {
    const clean = Object.fromEntries(Object.entries(ch.address).filter(([, v]) => v !== undefined));
    body.address = { ...(profile.address ?? {}), ...clean };
  }
  return body;
}

export async function changeTeacherProfile(s: TmsSession, changesRaw: Json, confirm: boolean) {
  const ch = parseProfileChanges(changesRaw);
  const before = await readProfile(s);
  const body = applyProfileChanges(before, ch);
  const summary = {
    teacher_id: before.id,
    before: { email: before.email, phone: before.phone ? `${before.phone.code} ${before.phone.number}` : null, address: before.address },
    change: ch,
  };
  if (confirm !== true) return { changed: false, ...summary, message: "Preview only. Run again with confirm=true to save this on the portal." };
  const r = await s.apiSend("PATCH", "/api/tms/profile", { json: body });
  if (r.status >= 400) throw new ApiError(`The portal refused the profile change (status ${r.status}): ${JSON.stringify(r.body).slice(0, 300)}`, r.status);
  const after = await readProfile(s);
  const verified =
    (ch.email === undefined || after.email === ch.email) &&
    (ch.phone_number === undefined || after.phone?.number === ch.phone_number) &&
    (ch.address === undefined || Object.entries(ch.address).every(([k, v]) => v === undefined || after.address?.[k] === v));
  await logAction({ action: "teacher_profile_changed", via: "manual", ok: verified, teacher_id: before.id, fields: Object.keys(ch) });
  return { changed: true, verified, ...summary, now: { email: after.email, phone: after.phone, address: after.address } };
}

// ---------- 2. bulk approve (one book, explicit ids) ----------

async function listBookReports(s: TmsSession, ref: ReportRef): Promise<Json[]> {
  const r = await s.api(baseOf(ref));
  const data = (r.body as Json)?.data;
  if (r.status >= 400 || !Array.isArray(data)) throw new ApiError(`Report list failed with status ${r.status}`, r.status);
  return data;
}

export async function bulkApproveReports(s: TmsSession, ref: ReportRef, ids: number[], confirm: boolean) {
  if (!ids.length || ids.length > 20) throw new ValidationError("Give 1 to 20 report ids");
  const reports = await listBookReports(s, ref);
  const rows = ids.map((id) => {
    const rep = reports.find((x) => x.id === id);
    if (!rep) return { report_id: id, ok: false, reason: "not on this book" };
    if (rep.status === "approved") return { report_id: id, ok: false, reason: "already approved" };
    return { report_id: id, ok: true, name: rep.name, status: rep.status };
  });
  const toApprove = rows.filter((x) => x.ok).map((x) => x.report_id);
  if (confirm !== true) return { changed: false, plan: rows, message: `Preview only. ${toApprove.length} report(s) would be approved. Run again with confirm=true.` };

  const results: Json[] = [];
  for (const id of toApprove) {
    const r = await s.apiSend("PATCH", `${baseOf(ref)}/${id}/update-status`, { json: { status: "approved" } });
    results.push({ report_id: id, http: r.status, ok: r.status < 400 });
  }
  const after = await listBookReports(s, ref);
  const final = toApprove.map((id) => ({ report_id: id, verified: after.find((x) => x.id === id)?.status === "approved" }));
  await logAction({ action: "reports_bulk_approved", via: "manual", ok: final.every((x) => x.verified), studentId: ref.studentId, bookId: ref.bookId, report_ids: toApprove });
  return { changed: true, plan: rows, results, verified: final };
}

// ---------- 3. criteria editor across several reports of one book ----------

export async function batchEditCriteria(
  s: TmsSession,
  ref: ReportRef,
  reportIds: number[],
  criteriaId: number,
  change: { score?: number; note?: string },
  confirm: boolean,
) {
  if (!reportIds.length || reportIds.length > 20) throw new ValidationError("Give 1 to 20 report ids");
  if (change.score === undefined && change.note === undefined) throw new ValidationError("Give a score and/or a note");
  if (change.score !== undefined && (change.score < 0 || change.score > 100)) throw new ValidationError("score must be 0 to 100");
  const plan: Json[] = [];
  for (const id of reportIds) {
    const d = await readDetail(s, ref, id);
    const row = (d.criterias ?? []).find((c) => c.criteria_id === criteriaId);
    if (!row) plan.push({ report_id: id, ok: false, reason: `no criteria ${criteriaId} on this report` });
    else plan.push({ report_id: id, ok: true, row_id: row.id, before: { score: row.score, note: row.note }, after: { score: change.score ?? row.score, note: change.note ?? row.note } });
  }
  const todo = plan.filter((p) => p.ok);
  if (confirm !== true) return { changed: false, plan, message: `Preview only. ${todo.length} report(s) would change. Run again with confirm=true.` };

  const results: Json[] = [];
  for (const p of todo) {
    const r = await editReport(s, ref, p.report_id, { criterias: [{ id: p.row_id, score: change.score, note: change.note }] }, true);
    results.push({ report_id: p.report_id, verified: "verified" in r ? r.verified : false });
  }
  return { changed: true, plan, results, verified: results.every((x) => x.verified) };
}

// ---------- 4. read-only views (GET only, whitelisted paths) ----------

export const TEACHER_VIEWS = {
  schedule: "/api/tms/schedule",
  time_off: "/api/tms/time-off",
  dashboard_stats: "/api/tms/dashboard/statistics",
  attendance_summary: "/api/tms/attendance/summary",
  attendance_insight: "/api/tms/attendance/insight",
  homeroom: "/api/tms/student/homeroom",
  replacement: "/api/tms/student/replacement",
} as const;
export type ViewName = keyof typeof TEACHER_VIEWS;

export async function readTeacherView(s: TmsSession, view: ViewName, query: Record<string, string | number | undefined>) {
  const path = TEACHER_VIEWS[view];
  if (!path) throw new ValidationError("Unknown view");
  const clean = Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined && v !== ""));
  const r = await s.api(path, clean);
  if (r.status >= 400) throw new ApiError(`${view} failed with status ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`, r.status);
  return { view, query: clean, body: r.body };
}
