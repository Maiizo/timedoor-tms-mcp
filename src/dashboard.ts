import { auditOneBook, listAllBooks, listBooksForStudent, pool, type BookRef } from "./audit.js";
import { bypassCutoffDate } from "./journalwrite.js";
import { fetchLessonOverview } from "./reportcreate.js";
import { fetchAllMeetings } from "./reports.js";
import { TmsSession } from "./session.js";

export interface DashboardMissingBlock {
  range: string;
  exam_lesson: number;
  lessons_learned: number;
  can_submit_now: boolean;
  blocking_total: number;
  blocking_pre_cutoff_bypassable: number;
  blocking_post_cutoff_needs_real_journal: number;
}

export interface DashboardStudentBook {
  student_id: number;
  student_name: string;
  session_id: number;
  book_id: number;
  book_name: string;
  book_status: string;
  mode: "lesson_based" | "meeting_based";
  learned_lessons?: number;
  total_lessons?: number;
  missing_reports: DashboardMissingBlock[];
  almost_ready?: string;
  cms_create_url: string;
}

async function inspectOneBook(session: TmsSession, b: BookRef, cutoffDate: string): Promise<DashboardStudentBook | undefined> {
  const cmsCreateUrl = `${session.baseUrl}/tms/student/${b.studentId}/session/${b.sessionId}/session-history/${b.bookId}/report/create`;
  const baseInput = { studentId: b.studentId, sessionId: b.sessionId, bookId: b.bookId, criteria: [] };

  const overview = await fetchLessonOverview(session, baseInput).catch(() => undefined);
  if (overview) {
    const missing: DashboardMissingBlock[] = [];
    let almostReady: string | undefined;
    let meetingsCache: Awaited<ReturnType<typeof fetchAllMeetings>> | undefined;

    for (const rg of overview.ranges) {
      if (rg.report_id) continue;
      const expected = rg.until - rg.from + 1;
      const learned = rg.lessons_learned ?? 0;
      if (learned === expected - 1) {
        almostReady = `Lesson ${rg.from}-${rg.until} (${learned}/${expected} learned)`;
        continue;
      }
      if (learned < expected) continue;

      const sec = await fetchLessonOverview(session, baseInput, { from: rg.from, until: rg.until }).catch(() => undefined);
      const blocking = sec?.not_eligible ?? [];
      let preCutoff = 0;
      let postCutoff = 0;
      if (blocking.length > 0) {
        if (!meetingsCache) {
          meetingsCache = await fetchAllMeetings(session, b.studentId, b.sessionId, b.bookId).catch(() => []);
        }
        const byName = new Map(meetingsCache.map((m) => [m.name, m.date.slice(0, 10)]));
        for (const bl of blocking) {
          const dt = bl.meeting_name ? byName.get(bl.meeting_name) : undefined;
          if (dt && /^\d{4}-\d{2}-\d{2}$/.test(dt) && dt < cutoffDate) preCutoff++;
          else postCutoff++;
        }
      }
      missing.push({
        range: `Lesson ${rg.from} - Lesson ${rg.until}`,
        exam_lesson: rg.until,
        lessons_learned: learned,
        can_submit_now: sec?.can_submit === true && blocking.length === 0,
        blocking_total: blocking.length,
        blocking_pre_cutoff_bypassable: preCutoff,
        blocking_post_cutoff_needs_real_journal: postCutoff,
      });
    }

    const totalLearned = overview.ranges.reduce((acc, rg) => acc + (rg.lessons_learned ?? 0), 0);
    const totalLessons = overview.ranges.length ? overview.ranges[overview.ranges.length - 1].until : b.totalLessons;

    if (missing.length === 0 && !almostReady) return undefined;
    return {
      student_id: b.studentId,
      student_name: b.studentName,
      session_id: b.sessionId,
      book_id: b.bookId,
      book_name: b.bookName,
      book_status: b.bookStatus,
      mode: "lesson_based",
      learned_lessons: totalLearned,
      total_lessons: totalLessons,
      missing_reports: missing,
      ...(almostReady ? { almost_ready: almostReady } : {}),
      cms_create_url: cmsCreateUrl,
    };
  }

  // Fallback to meeting-based audit
  const audited = await auditOneBook(session, b, 8).catch(() => undefined);
  if (!audited || audited.missing.length === 0) return undefined;
  return {
    student_id: b.studentId,
    student_name: b.studentName,
    session_id: b.sessionId,
    book_id: b.bookId,
    book_name: b.bookName,
    book_status: b.bookStatus,
    mode: "meeting_based",
    learned_lessons: audited.current_lesson,
    total_lessons: audited.total_lessons,
    missing_reports: audited.missing.map((m) => ({
      range: `Lesson ${m.from_lesson} - Lesson ${m.exam_lesson}`,
      exam_lesson: m.exam_lesson,
      lessons_learned: m.exam_lesson - m.from_lesson + 1,
      can_submit_now: false,
      blocking_total: 0,
      blocking_pre_cutoff_bypassable: 0,
      blocking_post_cutoff_needs_real_journal: 0,
    })),
    cms_create_url: cmsCreateUrl,
  };
}

/**
 * Live 8-lesson report dashboard across your students: shows every completed 8-lesson block
 * still missing a report, whether blocking journals are pre-November (bypassable) or post-November
 * (need real journals), plus students almost at 8 lessons (7/8).
 */
export async function buildReportDashboard(
  session: TmsSession,
  opts: { studentId?: number; search?: string; includeCompletedBooks?: boolean; cutoffDate?: string } = {},
) {
  const cutoff = bypassCutoffDate(opts.cutoffDate);
  const includeCompleted = opts.includeCompletedBooks === true;
  let allBooks: BookRef[];
  let scanErrors: string[] = [];

  if (opts.studentId) {
    allBooks = await listBooksForStudent(session, opts.studentId);
    if (!includeCompleted) allBooks = allBooks.filter((b) => b.bookStatus !== "completed");
  } else {
    const res = await listAllBooks(session, { includeCompleted });
    allBooks = res.books;
    scanErrors = res.errors;
  }

  const needle = opts.search?.trim().toLowerCase();
  const books = needle ? allBooks.filter((b) => b.studentName.toLowerCase().includes(needle)) : allBooks;

  const inspected = await pool(books, 5, (b) => inspectOneBook(session, b, cutoff));
  const items: DashboardStudentBook[] = [];
  inspected.forEach((r, i) => {
    if (r.ok && r.value) items.push(r.value);
    else if (!r.ok) scanErrors.push(`${books[i].studentName} (${books[i].bookName}): ${r.error}`);
  });

  const withMissing = items.filter((x) => x.missing_reports.length > 0);
  const almostReady = items.filter((x) => x.missing_reports.length === 0 && x.almost_ready);

  return {
    cutoff_date: cutoff,
    books_scanned: books.length,
    students_with_missing_reports: withMissing.length,
    total_missing_reports: withMissing.reduce((sum, x) => sum + x.missing_reports.length, 0),
    missing: withMissing,
    almost_ready_7_of_8: almostReady.map((x) => ({
      student_id: x.student_id,
      student_name: x.student_name,
      book_name: x.book_name,
      almost_ready: x.almost_ready,
      cms_create_url: x.cms_create_url,
    })),
    ...(scanErrors.length ? { errors: scanErrors } : {}),
  };
}
