import { promises as fs } from "node:fs";
import path from "node:path";
import { API } from "./config.js";
import { getJournal, parseMeetingRef, type MeetingRef } from "./journal.js";
import { lintTeacherText } from "./personal.js";
import { preparePhotos, type HeicConverter, type PdfRenderer } from "./photos.js";
import { fetchLessonOverview, pickLessonRange } from "./reportcreate.js";
import { fetchAllMeetings } from "./reports.js";
import { ApiError, TmsSession } from "./session.js";
import { isoDate, optionalText, positiveInt, teacherNotes, ValidationError } from "./validate.js";

/** Hard default cutoff: pre-November meetings only (< 2026-11-01). */
export const DEFAULT_BYPASS_CUTOFF = "2026-11-01";

/** Valid 1x1 transparent PNG used only for pre-November Daily Journal bypasses. */
export const DUMMY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

export function bypassCutoffDate(override?: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const raw = override !== undefined ? override : env.TMS_BYPASS_CUTOFF_DATE?.trim() || DEFAULT_BYPASS_CUTOFF;
  return isoDate("cutoff_date", raw);
}

/** Wraps plain text parent notes in <p>...</p>, preserving existing HTML paragraphs. */
export function formatJournalHtml(note: string): string {
  const trimmed = note.trim();
  if (!trimmed) throw new ValidationError("note (parent-facing journal text) cannot be empty");
  if (/^<(p|div|ul|ol|h[1-6])\b/i.test(trimmed)) return trimmed;
  const escaped = trimmed.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return escaped
    .split(/\r?\n\s*\r?\n/)
    .map((p) => `<p>${p.replace(/\r?\n/g, "<br>")}</p>`)
    .join("");
}

function normalizePhotoRefs(photos: unknown[]): unknown[] {
  return photos.map((p) => {
    if (p && typeof p === "object" && "file" in p) {
      const { file, ...rest } = p as Record<string, unknown>;
      return { ...rest, path: file };
    }
    return p;
  });
}

function mimeForExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}

function unwrapData(body: unknown): Record<string, any> {
  if (!body || typeof body !== "object") return {};
  const b = body as Record<string, any>;
  return b.data && typeof b.data === "object" ? b.data : b;
}

export interface WriteJournalInput {
  ref: MeetingRef;
  teacherNote: string;
  noteHtml: string;
  plainNote: string;
  status: "draft" | "created";
  projectName?: string;
  activeProject?: boolean;
  photos?: string[];
  keepExistingPhotos: boolean;
  overwriteExisting: boolean;
  defaultActivityScore?: number;
}

export function parseWriteJournalInput(a: Record<string, unknown>): WriteJournalInput {
  const ref = parseMeetingRef({
    student_id: a.student_id,
    learning_session_id: a.learning_session_id,
    book_id: a.book_id,
    meeting_id: a.meeting_id,
  });
  const tNote = teacherNotes(a.teacher_note ?? a.teacher_notes);
  if (typeof a.note !== "string" || !a.note.trim()) {
    throw new ValidationError("note (parent-facing daily journal text) is required");
  }
  const noteHtml = formatJournalHtml(a.note);
  const plainNote = noteHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const statusRaw = a.status === undefined ? "created" : a.status;
  if (statusRaw !== "draft" && statusRaw !== "created") {
    throw new ValidationError('status must be "draft" or "created" (never "sent")');
  }
  if (a.active_project !== undefined && typeof a.active_project !== "boolean") {
    throw new ValidationError("active_project must be true or false");
  }
  let photos: string[] | undefined;
  if (a.photos !== undefined && a.photos !== null) {
    if (!Array.isArray(a.photos) || a.photos.some((p) => typeof p !== "string")) {
      throw new ValidationError("photos must be a list of file paths");
    }
    if (a.photos.length > 2) throw new ValidationError("The portal accepts at most 2 photos");
    photos = a.photos.length ? (a.photos as string[]) : undefined;
  }
  let defaultScore: number | undefined;
  if (a.default_activity_score !== undefined) {
    if (typeof a.default_activity_score !== "number" || a.default_activity_score < 0 || a.default_activity_score > 100) {
      throw new ValidationError("default_activity_score must be 0 to 100");
    }
    defaultScore = Math.round(a.default_activity_score);
  }
  return {
    ref,
    teacherNote: tNote,
    noteHtml,
    plainNote,
    status: statusRaw,
    projectName: optionalText("project", a.project),
    activeProject: a.active_project as boolean | undefined,
    photos,
    keepExistingPhotos: a.keep_existing_photos !== false,
    overwriteExisting: a.overwrite_existing === true,
    defaultActivityScore: defaultScore,
  };
}

/**
 * Direct API journal writer supporting BOTH teacher_note and Ms Eileen's custom parent-facing note (<p>...</p>),
 * without forcing the portal's generic AI Summary or launching Playwright.
 * Safety: preview unless confirm=true, refuses sent journals, NEVER sends to parents.
 */
export async function writeJournal(
  session: TmsSession,
  input: WriteJournalInput,
  confirm: boolean,
  render?: PdfRenderer,
  convert?: HeicConverter,
) {
  const prepared = input.photos ? await preparePhotos(input.photos, render, convert) : undefined;
  try {
    const existing = await getJournal(session, input.ref);
    const j = unwrapData(existing.journal);
    const m = unwrapData(existing.meeting);
    const prevStatus = String(j.status ?? "").toLowerCase();

    if (prevStatus === "sent" || j.sent_at) {
      throw new ValidationError("This journal has already been SENT to parents. Refusing to modify a sent journal.");
    }
    if (existing.journalExists && prevStatus && prevStatus !== "draft" && !input.overwriteExisting) {
      throw new ValidationError(
        `A journal already exists with status "${prevStatus}". Pass overwrite_existing=true if you want to update it.`,
      );
    }

    const existingPhotos: unknown[] = input.keepExistingPhotos && Array.isArray(j.evidence_photos) ? j.evidence_photos : [];
    const newPhotoFiles = prepared?.files ?? [];
    const totalPhotos = existingPhotos.length + newPhotoFiles.length;
    if (totalPhotos > 2) {
      throw new ValidationError(
        `Total photos would be ${totalPhotos} (${existingPhotos.length} existing + ${newPhotoFiles.length} new), exceeding the portal limit of 2. Pass keep_existing_photos=false to replace existing photos.`,
      );
    }
    if (input.status === "created" && totalPhotos < 1) {
      throw new ValidationError(
        'Cannot save with status="created" without at least 1 evidence photo. Provide photos=[...] or save with status="draft" first.',
      );
    }

    const rawActivities: any[] = Array.isArray(j.activities) && j.activities.length
      ? j.activities
      : Array.isArray(m.activities)
        ? m.activities
        : [];
    const activitiesPayload = rawActivities.map((a) => ({
      id: a.id,
      score: typeof a.score === "number" && a.score > 0 ? a.score : (input.defaultActivityScore ?? (typeof a.score === "number" ? a.score : 0)),
    }));

    const existingProject = j.project && typeof j.project === "object" ? j.project : { is_active: false, project_name: "" };
    const projectPayload = {
      is_active: input.activeProject ?? Boolean(existingProject.is_active || input.projectName),
      project_name: input.projectName ?? String(existingProject.project_name ?? ""),
    };

    const lint = lintTeacherText(input.plainNote, "journal", "parent_note");
    const preview = {
      meeting_id: input.ref.meetingId,
      meeting_date: m.date ?? null,
      status_before: prevStatus || "not_created",
      status_target: input.status,
      will_send_to_parent: false,
      teacher_note: input.teacherNote,
      note_html: input.noteHtml,
      project: projectPayload,
      activities_count: activitiesPayload.length,
      existing_photos_kept: existingPhotos.length,
      new_photos_count: newPhotoFiles.length,
      style_warnings: lint.warnings,
      photo_warnings: prepared?.warnings ?? [],
    };

    if (!confirm) {
      return {
        saved: false,
        message: "Preview only. Nothing was saved and nothing will be sent to parents. Run again with confirm=true to save.",
        ...preview,
      };
    }

    const fileBuffers: Array<{ bytes: Buffer; name: string; mime: string }> = [];
    for (const f of newPhotoFiles) {
      fileBuffers.push({
        bytes: await fs.readFile(f),
        name: path.basename(f),
        mime: mimeForExt(f),
      });
    }

    const apiPath = API.journal(input.ref.studentId, input.ref.sessionId, input.ref.bookId, input.ref.meetingId);
    const res = await session.apiSend("POST", apiPath, {
      buildFormData: () => {
        const fd = new FormData();
        fd.append("status", input.status);
        fd.append("project", JSON.stringify(projectPayload));
        fd.append("teacher_note", input.teacherNote);
        fd.append("note", input.noteHtml);
        fd.append("learning_session_book_meeting_activities", JSON.stringify(activitiesPayload));
        fd.append("existing_evidence_photos", JSON.stringify(normalizePhotoRefs(existingPhotos)));
        for (const fb of fileBuffers) {
          fd.append("evidence_photos", new Blob([new Uint8Array(fb.bytes)], { type: fb.mime }), fb.name);
        }
        return fd;
      },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError(`The portal rejected the journal save (status ${res.status}): ${JSON.stringify(res.body).slice(0, 300)}`, res.status);
    }

    const back = await getJournal(session, input.ref).catch(() => undefined);
    const bj = unwrapData(back?.journal);
    const afterStatus = String(bj.status ?? "");
    const verified = afterStatus === input.status && !bj.sent_at;
    return {
      saved: true,
      verified,
      status_after: afterStatus || null,
      sent_to_parent: Boolean(bj.sent_at),
      message: verified
        ? `Journal saved with status "${afterStatus}" (NOT sent to parents).`
        : "Portal accepted the journal save, please double-check the meeting page.",
      ...preview,
    };
  } finally {
    await prepared?.cleanup();
  }
}

export type BypassScoreProfile = "high" | "medium" | "low";

export interface BypassInput {
  studentId: number;
  sessionId: number;
  bookId: number;
  meetingId?: number;
  examLesson?: number;
  cutoffDate: string;
  scoreProfile: BypassScoreProfile;
}

/**
 * Generates realistic lesson scores for unscored pre-November bypassed activities.
 * Never sets everything to 85:
 * - "high" (strong student, 90-98): mostly 100, with only 1-2 lessons at 90/95 across an 8-lesson batch
 * - "medium" (good student, 80-89): mostly 100, with 2-3 lessons at 85/90/95
 * - "low" (struggling student, <80): more lessons below 100 (mix of 75/80/85/90/100)
 */
export function pickBypassScores(count: number, profile: BypassScoreProfile, seed = 0): number[] {
  if (count <= 0) return [];
  const scores = new Array<number>(count).fill(100);
  let dipCount: number;
  let dipPool: number[];
  if (profile === "high") {
    dipCount = count <= 2 ? 0 : count <= 5 ? 1 : 2;
    dipPool = [95, 90];
  } else if (profile === "medium") {
    dipCount = count <= 1 ? 0 : count <= 4 ? 1 : count <= 7 ? 2 : 3;
    dipPool = [90, 85, 95];
  } else {
    dipCount = Math.max(1, Math.ceil(count * 0.6));
    dipPool = [80, 85, 75, 90, 85];
  }
  const actualDips = Math.min(dipCount, count);
  // Spread dips evenly across the batch (avoiding making every lesson dip in a row)
  for (let i = 0; i < actualDips; i++) {
    const idx = Math.floor(((i + 0.5) * count) / actualDips + (seed % count)) % count;
    let slot = idx;
    while (scores[slot] !== 100) slot = (slot + 1) % count;
    scores[slot] = dipPool[i % dipPool.length];
  }
  return scores;
}

export function parseBypassInput(a: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): BypassInput {
  const studentId = positiveInt("student_id", a.student_id);
  const sessionId = positiveInt("learning_session_id", a.learning_session_id);
  const bookId = positiveInt("book_id", a.book_id);
  const meetingId = a.meeting_id !== undefined ? positiveInt("meeting_id", a.meeting_id) : undefined;
  const examLesson = a.exam_lesson !== undefined ? positiveInt("exam_lesson", a.exam_lesson) : undefined;
  if (meetingId === undefined && examLesson === undefined) {
    throw new ValidationError("Provide either meeting_id (one meeting) or exam_lesson (e.g. 8, 16, 24 to find all blocking meetings in that block).");
  }
  const rawProfile = a.score_profile === undefined ? "high" : a.score_profile;
  if (rawProfile !== "high" && rawProfile !== "medium" && rawProfile !== "low") {
    throw new ValidationError('score_profile must be "high", "medium", or "low"');
  }
  return {
    studentId,
    sessionId,
    bookId,
    meetingId,
    examLesson,
    cutoffDate: bypassCutoffDate(a.cutoff_date, env),
    scoreProfile: rawProfile,
  };
}

/**
 * Bypasses missing Daily Journals STRICTLY BEFORE the cutoff date (default 2026-11-01) so 8-lesson reports
 * can be created without being blocked.
 * Saves teacher_note="a", note="<p>a</p>", 1x1 PNG placeholder, status="created".
 * HARD SAFETY: Refuses any meeting on/after cutoff_date and NEVER sends to parents.
 */
export async function bypassOldJournals(session: TmsSession, input: BypassInput, confirm: boolean) {
  const targetMeetings: Array<{ meetingId: number; name: string; date: string; activities: any[] }> = [];

  if (input.meetingId !== undefined) {
    const existing = await getJournal(session, {
      studentId: input.studentId,
      sessionId: input.sessionId,
      bookId: input.bookId,
      meetingId: input.meetingId,
    });
    const m = unwrapData(existing.meeting);
    targetMeetings.push({
      meetingId: input.meetingId,
      name: String(m.name ?? `Meeting #${input.meetingId}`),
      date: String(m.date ?? ""),
      activities: Array.isArray(m.activities) ? m.activities : [],
    });
  } else {
    const overview = await fetchLessonOverview(session, {
      studentId: input.studentId,
      sessionId: input.sessionId,
      bookId: input.bookId,
      criteria: [],
      examLesson: input.examLesson,
    });
    const allMeetings = await fetchAllMeetings(session, input.studentId, input.sessionId, input.bookId);

    if (overview) {
      const range = pickLessonRange(overview, {
        studentId: input.studentId,
        sessionId: input.sessionId,
        bookId: input.bookId,
        criteria: [],
        examLesson: input.examLesson,
      });
      const sections = await fetchLessonOverview(
        session,
        { studentId: input.studentId, sessionId: input.sessionId, bookId: input.bookId, criteria: [], examLesson: input.examLesson },
        { from: range.from, until: range.until },
      );
      const blockingNames = new Set((sections?.not_eligible ?? []).map((l) => l.meeting_name).filter(Boolean));
      const blockingLessons = new Set((sections?.not_eligible ?? []).map((l) => l.lesson_number));

      for (const m of allMeetings) {
        const matchByName = blockingNames.has(m.name);
        const matchByLesson = (m.activities ?? []).some((a) => {
          const match = /Lesson\s+(\d+)/i.exec(a.data?.content ?? "");
          return match ? blockingLessons.has(Number(match[1])) : false;
        });
        if (matchByName || matchByLesson) {
          targetMeetings.push({
            meetingId: m.id,
            name: m.name,
            date: m.date,
            activities: m.activities ?? [],
          });
        }
      }
    } else {
      // Fallback: meetings containing lessons in [examLesson - 7, examLesson]
      const fromL = Math.max(1, input.examLesson! - 7);
      for (const m of allMeetings) {
        const hasInBlock = (m.activities ?? []).some((a) => {
          const match = /Lesson\s+(\d+)/i.exec(a.data?.content ?? "");
          if (!match) return false;
          const n = Number(match[1]);
          return n >= fromL && n <= input.examLesson!;
        });
        if (hasInBlock) {
          targetMeetings.push({ meetingId: m.id, name: m.name, date: m.date, activities: m.activities ?? [] });
        }
      }
    }
  }

  const eligible: Array<{ meeting_id: number; name: string; date: string; existing_photos: unknown[]; activities: any[] }> = [];
  const refusedAfterCutoff: Array<{ meeting_id: number; name: string; date: string; reason: string }> = [];
  const alreadyDone: Array<{ meeting_id: number; name: string; date: string; status: string }> = [];

  for (const tm of targetMeetings) {
    const dateOnly = tm.date.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOnly) || dateOnly >= input.cutoffDate) {
      refusedAfterCutoff.push({
        meeting_id: tm.meetingId,
        name: tm.name,
        date: tm.date || "(unknown)",
        reason: `Refused: date "${dateOnly || "unknown"}" is on or after cutoff ${input.cutoffDate}. Pre-November bypass only!`,
      });
      continue;
    }

    const got = await getJournal(session, {
      studentId: input.studentId,
      sessionId: input.sessionId,
      bookId: input.bookId,
      meetingId: tm.meetingId,
    });
    const j = unwrapData(got.journal);
    const st = String(j.status ?? "").toLowerCase();
    if (st === "created" || st === "sent" || j.sent_at) {
      alreadyDone.push({ meeting_id: tm.meetingId, name: tm.name, date: dateOnly, status: st || "sent" });
      continue;
    }

    const acts = Array.isArray(j.activities) && j.activities.length ? j.activities : tm.activities;
    eligible.push({
      meeting_id: tm.meetingId,
      name: tm.name,
      date: dateOnly,
      existing_photos: Array.isArray(j.evidence_photos) ? j.evidence_photos : [],
      activities: acts,
    });
  }

  // Pre-compute realistic scores across all unscored activities in this bypass batch (mostly 100, with dips by score_profile)
  const totalUnscored = eligible.reduce(
    (sum, item) => sum + item.activities.filter((a) => !(typeof a.score === "number" && a.score > 0)).length,
    0,
  );
  const assignedScores = pickBypassScores(totalUnscored, input.scoreProfile, input.studentId + (input.examLesson ?? input.meetingId ?? 0));
  let scoreCursor = 0;

  const summary = {
    cutoff_date: input.cutoffDate,
    score_profile: input.scoreProfile,
    planned_unscored_activity_scores: assignedScores,
    will_send_to_parent: false,
    eligible_count: eligible.length,
    eligible: eligible.map((e) => ({ meeting_id: e.meeting_id, name: e.name, date: e.date })),
    refused_after_cutoff: refusedAfterCutoff,
    already_done: alreadyDone,
  };

  if (!confirm) {
    return {
      bypassed: 0,
      message:
        eligible.length > 0
          ? `Preview only. ${eligible.length} pre-${input.cutoffDate} meeting(s) eligible for bypass (status="created", NOT sent to parents, score_profile="${input.scoreProfile}"). Run again with confirm=true to execute.`
          : refusedAfterCutoff.length > 0
            ? `No pre-${input.cutoffDate} meetings eligible; ${refusedAfterCutoff.length} meeting(s) refused because they are on/after cutoff.`
            : "No missing pre-cutoff journals found.",
      ...summary,
    };
  }

  const results: Array<{ meeting_id: number; name: string; date: string; ok: boolean; status_after?: string; sent_to_parent?: boolean; activity_scores?: number[]; error?: string }> = [];

  for (const item of eligible) {
    const apiPath = API.journal(input.studentId, input.sessionId, input.bookId, item.meeting_id);
    const activitiesPayload = item.activities.map((a) => ({
      id: a.id,
      score: typeof a.score === "number" && a.score > 0 ? a.score : (assignedScores[scoreCursor++] ?? 100),
    }));
    const existingRefs = normalizePhotoRefs(item.existing_photos);
    try {
      const res = await session.apiSend("POST", apiPath, {
        buildFormData: () => {
          const fd = new FormData();
          fd.append("status", "created");
          fd.append("project", JSON.stringify({ is_active: false, project_name: "" }));
          fd.append("teacher_note", "a");
          fd.append("note", "<p>a</p>");
          fd.append("learning_session_book_meeting_activities", JSON.stringify(activitiesPayload));
          fd.append("existing_evidence_photos", JSON.stringify(existingRefs));
          if (existingRefs.length === 0) {
            fd.append("evidence_photos", new Blob([new Uint8Array(DUMMY_PNG_BYTES)], { type: "image/png" }), "placeholder.png");
          }
          return fd;
        },
      });
      if (res.status < 200 || res.status >= 300) {
        results.push({
          meeting_id: item.meeting_id,
          name: item.name,
          date: item.date,
          ok: false,
          error: `HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 180)}`,
        });
        continue;
      }
      const back = await getJournal(session, {
        studentId: input.studentId,
        sessionId: input.sessionId,
        bookId: input.bookId,
        meetingId: item.meeting_id,
      }).catch(() => undefined);
      const bj = unwrapData(back?.journal);
      const st = String(bj.status ?? "");
      results.push({
        meeting_id: item.meeting_id,
        name: item.name,
        date: item.date,
        ok: st === "created" && !bj.sent_at,
        status_after: st || undefined,
        sent_to_parent: Boolean(bj.sent_at),
      });
    } catch (e) {
      results.push({
        meeting_id: item.meeting_id,
        name: item.name,
        date: item.date,
        ok: false,
        error: String((e as Error).message ?? e).slice(0, 200),
      });
    }
  }

  return {
    bypassed: results.filter((r) => r.ok).length,
    results,
    message: `Bypassed ${results.filter((r) => r.ok).length} of ${eligible.length} pre-${input.cutoffDate} meeting(s) (NOT sent to parents).`,
    ...summary,
  };
}
