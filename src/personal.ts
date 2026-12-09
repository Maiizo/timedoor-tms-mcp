import { promises as fs } from "node:fs";
import path from "node:path";

export type GuideKind = "report" | "journal" | "character" | "all";

export interface StyleLintResult {
  clean: boolean;
  warnings: string[];
}

export const REPORT_STYLE_SUMMARY = {
  voice: "Short, direct, warm, conversational teacher tone. Write like a real teacher talking to a parent, never like an AI essay.",
  length: "2-3 concise sentences per technical criterion; 3-4 short sentences for Character.",
  template_rule:
    "Use the portal's starting template as the curriculum anchor, and FEEL FREE TO SOFTEN OR REWRITE it whenever it sounds rigid, stiff, grammatically awkward, or AI-like. Expand with 1 simple, natural sentence describing what the student actually built/practiced in plain everyday words.",
  character_rule:
    "Use the Hamburger Method in 3-4 short sentences: (1) Genuine positive habit, (2) Max 1 short gentle critique if any (skip if none), (3) Real progress compared to previous reports + simple closing like 'Good job, [Name]!', 'Keep it up, [Name]!', or 'Semangat terus, [Name]!'.",
  banned_cliches: [
    "No em-dashes (—)",
    "No robotic quoted LMS lesson-title lists (describe projects in plain words instead)",
    "No 'consistently earning strong scores across Lessons X-Y'",
    "No corporate/AI words: commendable, cohesive, methodical, immersive, proactive, interpersonal, solid technical logic",
    "No dramatic closings: 'making her a pleasure to teach', 'reflecting a desire to grow', 'welcomes feedback well', 'brings steady energy'",
  ],
} as const;

export const JOURNAL_STYLE_SUMMARY = {
  teacher_note: "1-2 short, casual internal sentences noting what the student worked on today (max 200 chars).",
  parent_note:
    "1 short warm paragraph of 2-3 sentences (<p>...</p>): (1) What they completed/continued/started in plain words, (2) Concrete milestone or gentle focus note if relevant, (3) Coding/digital skills practiced today.",
  language: "Match the student's language (EN or ID) consistently with their book and previous sent Daily Journal.",
  safety: "NEVER send to parents automatically. Save as draft or created so the teacher can review first.",
} as const;

const FALLBACK_GUIDES: Record<Exclude<GuideKind, "all">, string> = {
  report: [
    "# Report Writing Style (Built-in Summary)",
    "- Short (2-3 sentences per criterion), warm, direct human teacher voice.",
    "- Use the CMS template as curriculum anchor, and rewrite/soften it whenever it sounds stiff or AI-like.",
    "- Describe projects in plain words instead of quoting raw LMS lesson titles.",
    "- Character: Hamburger Method (Positive -> max 1 sentence critique if any -> Progress vs previous report + simple closing).",
    "- Never use em-dashes (—), 'consistently earning strong scores', 'commendable', 'cohesive', 'methodical', 'immersive', or 'making him/her a pleasure to teach'.",
  ].join("\n"),
  journal: [
    "# Daily Journal Style (Built-in Summary)",
    "- teacher_note: 1-2 short casual sentences (max 200 chars).",
    "- note (parent-facing <p>...</p>): 2-3 warm, factual sentences covering what the student worked on, milestone/focus, and skills demonstrated.",
    "- Match the student's EN/ID language and previous journal continuity. Never use em-dashes or formal 'Dear parents' openings.",
  ].join("\n"),
  character: [
    "# Character Hamburger Method (Built-in Summary)",
    "- EN closings: 'Good job, [Name]!' / 'Keep it up, [Name]!' / 'Keep up the good work, [Name]!'",
    "- ID closings: 'Semangat terus, [Name]!' / 'Good job, [Name]!' / 'Teruskan kerja bagusnya, [Name]!'",
    "- Keep honest, warm, specific to real classroom behavior (3-4 short sentences).",
  ].join("\n"),
};

const GUIDE_FILES: Record<Exclude<GuideKind, "all">, string> = {
  report: "WRITING_STYLE_GUIDE.md",
  journal: "DAILY_JOURNAL_GUIDE.md",
  character: "CHARACTER_BANK.md",
};

export function guidesDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.TMS_GUIDES_DIR?.trim();
  return raw ? path.resolve(raw) : undefined;
}

export async function readPersonalGuide(
  kind: GuideKind,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ kind: GuideKind; source: "file" | "fallback" | "mixed"; guides_dir: string | null; content: string }> {
  const dir = guidesDir(env);
  const targets: Array<Exclude<GuideKind, "all">> = kind === "all" ? ["report", "journal", "character"] : [kind];
  const parts: string[] = [];
  let fileHits = 0;

  for (const k of targets) {
    let text: string | undefined;
    if (dir) {
      try {
        text = await fs.readFile(path.join(dir, GUIDE_FILES[k]), "utf8");
        fileHits++;
      } catch {
        text = undefined;
      }
    }
    parts.push(text ?? FALLBACK_GUIDES[k]);
  }

  const source = fileHits === targets.length ? "file" : fileHits === 0 ? "fallback" : "mixed";
  return { kind, source, guides_dir: dir ?? null, content: parts.join("\n\n---\n\n") };
}

const BANNED_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /—/, label: "em-dash (—)" },
  { re: /\bconsistently earning strong scores\b/i, label: '"consistently earning strong scores"' },
  { re: /\bkept up a strong \d+%/i, label: '"kept up a strong X%"' },
  { re: /\bshowcased a clear grasp\b/i, label: '"showcased a clear grasp"' },
  { re: /\bdemonstrates commendable\b/i, label: '"demonstrates commendable"' },
  { re: /\bdeliver engaging and well-structured\b/i, label: '"deliver engaging and well-structured"' },
  { re: /\bmulti-step game logic\b/i, label: '"multi-step game logic"' },
  { re: /\bpleasure to teach\b/i, label: '"pleasure to teach"' },
  { re: /\breflecting a desire to grow\b/i, label: '"reflecting a desire to grow"' },
  { re: /\bwelcomes feedback well\b/i, label: '"welcomes feedback well"' },
  { re: /\bbrings steady energy\b/i, label: '"brings steady energy"' },
  { re: /\boverall,\s+.+\s+shows excellent character\b/i, label: '"overall, ... shows excellent character"' },
  { re: /\b(commendable|cohesive|methodical|immersive|proactive|interpersonal)\b/i, label: "AI/corporate buzzword ($1)" },
  { re: /\bsolid technical logic\b/i, label: '"solid technical logic"' },
  { re: /"Lesson\s+\d+\s*[-–—]/i, label: 'raw quoted LMS lesson title ("Lesson N - ...")' },
];

const JOURNAL_EXTRA_BANNED: Array<{ re: RegExp; label: string }> = [
  { re: /\bdear parents\b/i, label: '"Dear parents"' },
  { re: /\boverall,\s+we are very proud\b/i, label: '"Overall, we are very proud"' },
];

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function countSentences(plain: string): number {
  const parts = plain
    .split(/[.!?]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 2);
  return parts.length;
}

/**
 * Checks drafted report/journal text against natural teacher writing style rules.
 * Non-destructive: returns clear warnings so the agent/teacher can polish before submitting.
 */
export function lintTeacherText(text: string, kind: "report" | "journal", label?: string): StyleLintResult {
  const plain = stripHtml(text);
  const warnings: string[] = [];
  const prefix = label ? `[${label}] ` : "";

  const patterns = kind === "journal" ? [...BANNED_PATTERNS, ...JOURNAL_EXTRA_BANNED] : BANNED_PATTERNS;
  for (const p of patterns) {
    const m = p.re.exec(plain);
    if (m) {
      const desc = p.label.includes("$1") ? p.label.replace("$1", m[1] ?? m[0]) : p.label;
      warnings.push(`${prefix}Avoid AI-sounding phrasing: ${desc}.`);
    }
  }

  // Flag robotic quoted lists of 3+ project/lesson titles in a single criterion
  const quotedTitles = plain.match(/"[^"]{4,60}"/g) ?? [];
  if (quotedTitles.length >= 3) {
    warnings.push(`${prefix}Contains ${quotedTitles.length} quoted titles (${quotedTitles.slice(0, 3).join(", ")}). Describe projects in plain natural words instead.`);
  }

  const sentences = countSentences(plain);
  const maxSentences = kind === "journal" ? 4 : 5;
  if (sentences > maxSentences) {
    warnings.push(`${prefix}Has ${sentences} sentences (recommended: ${kind === "journal" ? "2-3, max 4" : "2-3 per criterion, max 4 for Character"}). Consider tightening.`);
  }

  return { clean: warnings.length === 0, warnings };
}

export interface LocalReportEntry {
  studentId: number;
  sessionId: number;
  bookId: number;
  reportId: number | string;
  reportName: string;
  status: string;
  teacherName?: string;
  criterias: Array<{ id: number; name: string; score: number; note: string }>;
}

/**
 * Best-effort sync of a newly created report into local students_cms_dump.json & STUDENTS_DB.md
 * inside TMS_GUIDES_DIR (kept strictly outside the public git repo). Never throws.
 */
export async function appendReportToLocalDb(
  entry: LocalReportEntry,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ synced: boolean; files_updated: string[]; note?: string }> {
  const dir = guidesDir(env);
  if (!dir) return { synced: false, files_updated: [], note: "TMS_GUIDES_DIR is not set; local DB sync skipped." };

  const updated: string[] = [];
  const nowIso = new Date().toISOString();

  // 1. Update students_cms_dump.json if present
  const dumpPath = path.join(dir, "students_cms_dump.json");
  try {
    const raw = await fs.readFile(dumpPath, "utf8");
    const data = JSON.parse(raw);
    if (Array.isArray(data)) {
      const student = data.find((s: any) => Number(s?.student_id) === entry.studentId);
      const sess = student?.sessions?.find((se: any) => Number(se?.session_id) === entry.sessionId);
      const book = sess?.books?.find((b: any) => Number(b?.session_history_id) === entry.bookId);
      if (book) {
        if (!Array.isArray(book.reports)) book.reports = [];
        const exists = book.reports.some((r: any) => String(r?.id) === String(entry.reportId) || r?.name === entry.reportName);
        if (!exists) {
          book.reports.unshift({
            id: entry.reportId,
            name: entry.reportName,
            status: entry.status,
            created_at: nowIso,
            updated_at: nowIso,
            teacher: entry.teacherName ?? (env.TMS_TEACHER_NAME?.trim() || "Teacher"),
            criterias: entry.criterias.map((c) => ({
              id: c.id,
              criteria_id: c.id,
              name: c.name,
              score: c.score,
              note: c.note,
            })),
            objectives: [],
          });
          await fs.writeFile(dumpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
          updated.push("students_cms_dump.json");
        }
      }
    }
  } catch {
    /* file missing or unreadable: ignore */
  }

  // 2. Append concise record to STUDENTS_DB.md if present
  const mdPath = path.join(dir, "STUDENTS_DB.md");
  try {
    const md = await fs.readFile(mdPath, "utf8");
    const marker = `<!-- report:${entry.studentId}:${entry.bookId}:${entry.reportName} -->`;
    if (!md.includes(marker)) {
      const dateStr = nowIso.slice(0, 10);
      const block = [
        "",
        `### Synced Report Log — Student ID \`${entry.studentId}\` / Book \`${entry.bookId}\` — ${entry.reportName} (${dateStr})`,
        marker,
        ...entry.criterias.map((c) => `- **${c.name} (${c.score})**: ${c.note}`),
        "",
      ].join("\n");
      await fs.appendFile(mdPath, block, "utf8");
      updated.push("STUDENTS_DB.md");
    }
  } catch {
    /* file missing or unreadable: ignore */
  }

  return {
    synced: updated.length > 0,
    files_updated: updated,
    note: updated.length ? `Updated ${updated.join(", ")} in ${dir}.` : "No local DB files matched this student/book or report already recorded.",
  };
}
