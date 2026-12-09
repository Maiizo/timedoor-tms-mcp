import { logAction } from "./automation.js";
import { ApiError, TmsSession } from "./session.js";
import { ValidationError } from "./validate.js";

// Report edit. The portal's teacher report edit page saves with PATCH .../report/{id} and a body of
// { learning_session_book_meeting_journal_ids, criterias: [{id, criteria_id, score, note}] }
// (portal bundle DpXZixD_.js, Dec 2026). The server refuses a body without journal ids or criterias,
// so this tool reads the report first and sends the same shape with the changes merged in.
// Whether a teacher_id in the body sets the teacher is checked by the read-back, not assumed.

export interface ReportRef {
  studentId: number;
  sessionId: number;
  bookId: number;
}

export interface CriteriaChange {
  id: number;
  score?: number;
  note?: string;
}

export interface ReportEdit {
  teacher_id?: number;
  criterias?: CriteriaChange[];
}

interface Criteria {
  id: number;
  criteria_id: number;
  score: number | null;
  note: string | null;
}

interface ReportDetail {
  id: number;
  name: string;
  status?: string;
  teacher?: { id?: number; name?: string } | null;
  learning_session_book_meeting_journals?: Array<{ id: number }>;
  criterias?: Criteria[];
  summary?: { lesson_from?: number; lesson_until?: number };
}

export function baseOf(ref: ReportRef): string {
  return `/api/tms/student/${ref.studentId}/learning-session/${ref.sessionId}/book/${ref.bookId}/report`;
}

export function parseReportEdit(a: { teacher_id?: unknown; criterias?: unknown }): ReportEdit {
  const out: ReportEdit = {};
  if (a.teacher_id !== undefined) {
    if (typeof a.teacher_id !== "number" || !Number.isInteger(a.teacher_id) || a.teacher_id <= 0) {
      throw new ValidationError("teacher_id must be a positive whole number");
    }
    out.teacher_id = a.teacher_id;
  }
  if (a.criterias !== undefined) {
    if (!Array.isArray(a.criterias) || a.criterias.length === 0) throw new ValidationError("criterias must be a non-empty list");
    out.criterias = a.criterias.map((c: any) => {
      if (!Number.isInteger(c?.id) || c.id <= 0) throw new ValidationError("each criterias entry needs its row id");
      if (c.score === undefined && c.note === undefined) throw new ValidationError(`criterias row ${c.id} has no score or note to change`);
      if (c.score !== undefined && (typeof c.score !== "number" || c.score < 0 || c.score > 100)) {
        throw new ValidationError(`criterias row ${c.id}: score must be 0 to 100`);
      }
      if (c.note !== undefined && (typeof c.note !== "string" || c.note.trim() === "")) {
        throw new ValidationError(`criterias row ${c.id}: note must be non-empty text`);
      }
      return { id: c.id, score: c.score, note: c.note === undefined ? undefined : c.note.trim() };
    });
  }
  if (out.teacher_id === undefined && out.criterias === undefined) {
    throw new ValidationError("Nothing to change: give teacher_id and/or criterias");
  }
  return out;
}

export async function readDetail(s: TmsSession, ref: ReportRef, reportId: number): Promise<ReportDetail> {
  const r = await s.api(`${baseOf(ref)}/${reportId}`);
  const data = (r.body as { data?: unknown })?.data;
  if (r.status >= 400 || !data || typeof data !== "object") throw new ApiError(`Report read failed with status ${r.status}`, r.status);
  return data as ReportDetail;
}

/** Builds the body the portal's own save sends, with the requested changes merged in. */
export function buildReportBody(detail: ReportDetail, change: ReportEdit): Record<string, unknown> {
  const journalIds = (detail.learning_session_book_meeting_journals ?? []).map((j) => j.id);
  if (journalIds.length === 0) throw new ValidationError("The report has no meeting journals in it, so it cannot be saved from here.");
  const current = detail.criterias ?? [];
  const byId = new Map((change.criterias ?? []).map((c) => [c.id, c]));
  for (const id of byId.keys()) {
    if (!current.some((c) => c.id === id)) throw new ValidationError(`Criteria row ${id} is not on this report. Nothing was changed.`);
  }
  const criterias = current.map((c) => {
    const ch = byId.get(c.id);
    return { id: c.id, criteria_id: c.criteria_id, score: ch?.score ?? c.score, note: ch?.note ?? c.note };
  });
  const body: Record<string, unknown> = { learning_session_book_meeting_journal_ids: journalIds, criterias };
  // Lesson based books (most now) refuse a save without the lesson range the report already has.
  const from = detail.summary?.lesson_from;
  const until = detail.summary?.lesson_until;
  if (typeof from === "number" && typeof until === "number") {
    body.lesson_from = from;
    body.lesson_until = until;
  }
  if (change.teacher_id !== undefined) body.teacher_id = change.teacher_id;
  return body;
}

/** Preview by default. With confirm=true it sends one PATCH, reads the report back and checks the change. */
export async function editReport(s: TmsSession, ref: ReportRef, reportId: number, change: ReportEdit, confirm: boolean) {
  const before = await readDetail(s, ref, reportId);
  const body = buildReportBody(before, change);
  const summary = {
    report_id: reportId,
    name: before.name,
    before: { teacher: before.teacher ?? null, criterias: before.criterias ?? [] },
    change,
  };
  if (confirm !== true) {
    return { changed: false, ...summary, message: "Preview only. Run again with confirm=true to apply this change." };
  }
  const r = await s.apiSend("PATCH", `${baseOf(ref)}/${reportId}`, { json: body });
  if (r.status >= 400) {
    throw new ApiError(`The portal refused the report edit (status ${r.status}): ${JSON.stringify(r.body).slice(0, 300)}`, r.status);
  }
  const after = await readDetail(s, ref, reportId);
  const teacherOk = change.teacher_id === undefined || after.teacher?.id === change.teacher_id;
  const scoresOk = (change.criterias ?? []).every((ch) => {
    const got = (after.criterias ?? []).find((c) => c.id === ch.id);
    return got !== undefined && (ch.score === undefined || got.score === ch.score) && (ch.note === undefined || got.note === ch.note);
  });
  const verified = teacherOk && scoresOk;
  await logAction({ action: "report_edit", via: "manual", ok: verified, studentId: ref.studentId, bookId: ref.bookId, report_id: reportId, changes: Object.keys(body) });
  return { changed: true, verified, ...summary, now: { teacher: after.teacher ?? null, criterias: after.criterias ?? [] } };
}
