import { logAction } from "./automation.js";
import { ApiError, TmsSession } from "./session.js";
import { ValidationError } from "./validate.js";

// Teacher-visible routes found in the portal's front-end code (Dec 2026). Each view is a GET,
// except notification mark-read, which is a PATCH with preview and confirm. Routes that need a
// body we have not confirmed (daily journal page events, internal student notes) are NOT here.

type Q = Record<string, string | number | undefined>;

const VIEWS: Record<string, { path: (id?: number, id2?: number) => string; needsId?: number; query?: string[]; required?: string[] }> = {
  notifications: { path: () => "/api/common/notification", query: ["page", "limit", "is_read", "search"] },
  notification_export_progress: { path: (id) => `/api/common/notification/export-progress/${id}`, needsId: 1 },
  // Teacher-side read routes (GET) from the portal's teacher code. Ids and query names as the portal uses them.
  events: { path: () => "/api/tms/event", query: ["page", "limit", "search", "status", "start_date", "end_date"] },
  event_detail: { path: (id) => `/api/tms/event/${id}`, needsId: 1 },
  event_attendance: { path: (id, id2) => `/api/tms/event/${id}/attendance/${id2}`, needsId: 2 },
  quiz_exams: { path: () => "/api/tms/assestments/quiz-exams", query: ["page", "limit", "search", "status", "class_id"] },
  quiz_exams_grouped: { path: () => "/api/tms/assestments/quiz-exams/grouped-by-student", query: ["page", "limit", "search"] },
  quiz_exams_count: { path: () => "/api/tms/assestments/quiz-exams/count" },
  project_approvals: { path: () => "/api/tms/assestments/project-approvals", query: ["page", "limit", "search", "status"] },
  project_approvals_grouped: { path: () => "/api/tms/assestments/project-approvals/grouped-by-student", query: ["page", "limit", "search"] },
  project_approvals_count: { path: () => "/api/tms/assestments/project-approvals/count" },
  learning_paths: { path: () => "/api/tms/learning-paths", query: ["page", "limit", "search"] },
  programs: { path: () => "/api/tms/program", query: ["page", "limit", "search"] },
  courses: { path: () => "/api/tms/course", query: ["page", "limit", "search", "program_id"] },
  course_books: { path: (id) => `/api/tms/course/${id}/book`, needsId: 1, query: ["page", "limit", "search"] },
  class_detail: { path: (id) => `/api/tms/class/${id}`, needsId: 1 },
  time_off_list: { path: () => "/api/tms/time-off", query: ["page", "limit", "date", "status"], required: ["date"] },
  time_off_detail: { path: (id) => `/api/tms/time-off/${id}`, needsId: 1 },
  schedule_time_off: { path: () => "/api/tms/schedule/time-off", query: ["date", "start_date", "end_date"] },
  dashboard_quests: { path: () => "/api/tms/dashboard/quests" },
  parents_updated_stats: { path: () => "/api/tms/dashboard/statistics/parents-updated", query: ["start_date", "end_date"] },
  students_impacted_stats: { path: () => "/api/tms/dashboard/statistics/students-impacted", query: ["start_date", "end_date"] },
  learning_state: { path: (id) => `/api/tms/learning-state/${id}`, needsId: 1 },
  attendance_approval_badge: { path: () => "/api/cms/notification-badge/attendance-approval" },
  report_approval_badge: { path: () => "/api/cms/student-report/approval-report-notification" },
  config_teacher_dashboard: { path: () => "/api/common/config/teacher-dashboard" },
  config_teacher_dashboard_quests: { path: () => "/api/common/config/teacher-dashboard/quests" },
  config_teacher_report: { path: () => "/api/common/config/teacher-report" },
  config_teacher_schedule_urgency: { path: () => "/api/common/config/teacher-schedule-urgency" },
  config_attendance_tnc: { path: () => "/api/common/config/attendance-tnc" },
  maintenance_status: { path: () => "/api/common/maintenance/status" },
  user_profile: { path: () => "/api/user/profile" },
  countries: { path: () => "/api/location/country" },
  states: { path: () => "/api/location/state", query: ["country_id"] },
  cities: { path: () => "/api/location/city", query: ["state_id"] },
  student_notes: { path: (id) => `/api/cms/student/${id}/note`, needsId: 1 },
  // Dev tools, read-only. Writes (quest save, attendance and student edits, package settings) are not built.
  dev_quests: { path: () => "/api/tms/dashboard/dev-tool/quests" },
  dev_attendance_status: { path: () => "/api/cms/dev-tool/attendance/status" },
  dev_student_status: { path: () => "/api/cms/dev-tool/student/status" },
};

export const TEACHER_BASE_VIEWS = Object.keys(VIEWS) as Array<keyof typeof VIEWS>;

const ALLOWED_QUERY = new Set(["page", "limit", "is_read", "search", "country_id", "state_id", "status", "class_id", "program_id", "date", "start_date", "end_date"]);

export async function readTeacherBase(s: TmsSession, view: string, id: unknown, query: Q, id2?: unknown) {
  const spec = VIEWS[view];
  if (!spec) throw new ValidationError("Unknown view");
  const need = spec.needsId ?? 0;
  const pos = (v: unknown, name: string) => {
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new ValidationError(`${view} needs a positive ${name}`);
    return v;
  };
  let numId: number | undefined;
  let numId2: number | undefined;
  if (need >= 1) numId = pos(id, "id");
  if (need >= 2) numId2 = pos(id2, "id2");
  for (const req of spec.required ?? []) {
    if (query[req] === undefined || query[req] === "") throw new ValidationError(`${view} needs ${req}`);
  }
  const allowed = new Set(spec.query ?? []);
  const clean: Q = {};
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === "") continue;
    if (!ALLOWED_QUERY.has(k) || !allowed.has(k)) throw new ValidationError(`${k} is not a parameter of ${view}`);
    clean[k] = v;
  }
  const r = await s.api(spec.path(numId, numId2), clean);
  if (r.status === 403) throw new ApiError("Your portal login is not allowed to read this.", 403);
  if (r.status >= 400) throw new ApiError(`${view} failed with status ${r.status}`, r.status);
  return { view, query: clean, body: r.body };
}

/** Marks notifications read (PATCH). Preview first; ids or all. */
export async function markNotificationsRead(s: TmsSession, ids: number[] | "all", confirm: boolean) {
  if (ids !== "all") {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw new ValidationError("Give 1 to 100 notification ids, or 'all'");
  }
  const what = ids === "all" ? "all unread notifications" : `${ids.length} notification(s)`;
  if (confirm !== true) return { changed: false, message: `Preview only. Would mark ${what} as read. Run again with confirm=true.` };
  const r = ids === "all"
    ? await s.apiSend("PATCH", "/api/common/notification/read-all", { json: {} })
    : await s.apiSend("PATCH", "/api/common/notification/read", { json: { ids } });
  if (r.status >= 400) throw new ApiError(`The portal refused (status ${r.status}): ${JSON.stringify(r.body).slice(0, 200)}`, r.status);
  await logAction({ action: "notifications_marked_read", via: "manual", ok: true, scope: ids === "all" ? "all" : ids.length });
  return { changed: true, marked: what };
}
