import type { ActionStore } from './action-store.ts';
import { isDate, normalizeProgressDate } from './dates.ts';
import {
  assignedCoach, now, progress, requireStudent, roadmaps, roadmapView,
  sessionView, studentView, ToolError, type Caller,
} from './domain.ts';
import { searchFaqs } from './faq-search.ts';
import { reschedule } from './scheduling.ts';

type Field = {
  type: 'string'; minLength: 1; description: string;
  enum?: readonly string[]; format?: 'date' | 'date-time';
  validate?: (value: string) => boolean;
};
type FieldValue<F> = F extends { enum: readonly (infer Value extends string)[] } ? Value : string;
type Args<P, R extends keyof P> = { [K in R]: FieldValue<P[K]> }
  & { [K in Exclude<keyof P, R>]?: FieldValue<P[K]> };

const field = (description: string) => ({ type: 'string', minLength: 1, description }) as const;
const studentId = field('Exact authorized student ID from list_students, not a name.');
const date = (description: string) => ({ ...field(description), format: 'date', validate: isDate }) as const;

function define<const P extends Record<string, Field>, const R extends keyof P & string>(
  description: string,
  properties: P,
  required: readonly R[],
  run: (caller: Caller, args: Args<P, R>, store: ActionStore) => unknown,
) {
  const fields: Record<string, Field> = properties;
  const schema = Object.fromEntries(Object.entries(fields).map(([key, { validate, ...property }]) => [key, property]));
  return {
    description,
    parameters: { type: 'object', properties: schema, required, additionalProperties: false },
    call(caller: Caller, args: Record<string, unknown>, store: ActionStore) {
      for (const key of required) {
        if (!Object.hasOwn(args, key)) {
          throw new ToolError('invalid_request', `Missing required argument: ${key}.`);
        }
      }
      const values: Record<string, string> = Object.create(null);
      for (const [key, value] of Object.entries(args)) {
        if (!Object.hasOwn(fields, key)) throw new ToolError('invalid_request', 'Unexpected tool argument.');
        const spec = fields[key];
        if (typeof value !== 'string' || !value.trim()
          || (spec.enum && !spec.enum.includes(value))
          || (spec.validate && !spec.validate(value))) {
          throw new ToolError('invalid_request', `Invalid value for ${key}. ${spec.description}`);
        }
        values[key] = value;
      }
      // The schema checks establish the required and optional keys for this handler.
      return run(caller, values as Args<P, R>, store);
    },
  };
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const nameKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');
const datedProgress = progress
  .map(({ log_id, student_id, date, text }) => ({
    log_id, student_id, date: normalizeProgressDate(date), text,
  }))
  .sort((a, b) => compareText(a.date, b.date) || compareText(a.log_id, b.log_id));

const tools = new Map(Object.entries({
  list_students: define(
    'Find students this caller can act for. Omit name to list all; provide a full or partial name to look up one student. If multiple names match, ask the user which one before calling student-specific tools.',
    { name: field('Optional case-insensitive full or partial student name.') }, [],
    (caller, { name }) => {
      const allowed = [...caller.students.values()];
      const query = name === undefined ? undefined : nameKey(name);
      const matches = query === undefined ? allowed : allowed.filter((s) => nameKey(s.name).includes(query));
      if (name !== undefined && matches.length > 1) {
        throw new ToolError('needs_clarification', `Multiple authorized students match: ${matches.map((s) => s.name.trim()).join(', ')}. Ask for the full name.`);
      }
      return { students: matches.map(studentView) };
    },
  ),
  get_roadmap: define(
    'Read one authorized student’s goals and milestone statuses. If no roadmap is on file, report that it is unavailable; do not infer one.',
    { student_id: studentId }, ['student_id'],
    (caller, { student_id }) => {
      const student = requireStudent(caller, student_id);
      const roadmap = roadmaps.get(student.student_id);
      if (!roadmap) throw new ToolError('not_found', 'No roadmap is on file for this student.');
      return roadmapView(roadmap);
    },
  ),
  list_sessions: define(
    'Read sessions for one authorized student, earliest first. Use upcoming for future scheduled sessions, past for elapsed start times, or omit status to see all records including cancellations. Use the exact session ID for a later move.',
    {
      student_id: studentId,
      status: {
        ...field('Optional filter; omit to include every recorded status.'),
        enum: ['upcoming', 'past'],
      },
    }, ['student_id'],
    (caller, { student_id, status }, store) => {
      const student = requireStudent(caller, student_id);
      const sessions = [...store.sessions()]
        .filter((s) => s.student_id === student.student_id)
        .filter((s) => status === 'upcoming' ? s.startMs > now && s.status === 'scheduled'
          : status === 'past' ? s.startMs <= now : true)
        .sort((a, b) => a.startMs - b.startMs || compareText(a.session_id, b.session_id));
      return { sessions: sessions.map((s) => sessionView(s, caller.role)) };
    },
  ),
  get_progress: define(
    'Read dated progress entries for one authorized student in chronological order. Date bounds are inclusive and optional. An empty result means no entries in the requested range, not no progress.',
    { student_id: studentId, from: date('Inclusive first date (YYYY-MM-DD).'), to: date('Inclusive last date (YYYY-MM-DD).') },
    ['student_id'],
    (caller, { student_id, from, to }) => {
      const student = requireStudent(caller, student_id);
      if (from && to && from > to) {
        throw new ToolError('invalid_request', 'The from date cannot be after the to date.');
      }
      return {
        entries: datedProgress.filter((e) => e.student_id === student.student_id
          && (!from || e.date >= from) && (!to || e.date <= to)),
      };
    },
  ),
  search_faqs: define(
    'Look up current public program policy using one English question or phrase. Return the saved answer; if results are empty, say no matching FAQ was found instead of guessing.',
    { query: field('One English question or a short, specific search phrase.') }, ['query'],
    (_caller, { query }) => ({ results: searchFaqs(query) }),
  ),
  reschedule_session: define(
    'Move an authorized student’s future scheduled session. First confirm the exact session and requested date, time, and time zone with the user. Moves take effect on success; a refusal leaves the session unchanged.',
    {
      session_id: field('Exact session ID returned by list_sessions.'),
      // Scheduling checks this format only after access and session eligibility.
      new_datetime: {
        ...field('New start with seconds and an explicit offset, e.g. 2026-12-28T17:30:00+05:30.'),
        format: 'date-time',
      },
    },
    ['session_id', 'new_datetime'],
    (caller, { session_id, new_datetime }, store) => reschedule(store, caller, session_id, new_datetime),
  ),
  escalate_to_coach: define(
    'Create a task for the authorized student’s assigned coach when the user requests follow-up or a decision the assistant cannot make. Record only necessary details; this does not send a message.',
    { student_id: studentId, reason: field('Short reason such as mentor_change.'), summary: field('Factual summary of the requested follow-up.') },
    ['student_id', 'reason', 'summary'],
    (caller, { student_id, reason, summary }, store) => {
      const student = requireStudent(caller, student_id);
      const task = { task_id: store.nextId('escalate_to_coach'), student_id: student.student_id, coach_id: assignedCoach(student), reason };
      store.record(caller, { tool: 'escalate_to_coach', ...task, summary });
      return { task };
    },
  ),
  log_feedback: define(
    'Record the user’s feedback or complaint for an authorized student. Use their wording and do not invent details. This records the feedback without sending a message or opening a coach task.',
    { student_id: studentId, text: field('The feedback or complaint to record.') },
    ['student_id', 'text'],
    (caller, { student_id, text }, store) => {
      const student = requireStudent(caller, student_id);
      const feedback = { feedback_id: store.nextId('log_feedback'), student_id: student.student_id };
      store.record(caller, { tool: 'log_feedback', ...feedback, text });
      return { feedback };
    },
  ),
}));

export function listTools() {
  return Array.from(tools, ([name, { description, parameters }]) => ({
    name, description, parameters,
  }));
}

export function callTool(name: string, caller: Caller, args: Record<string, unknown>, store: ActionStore) {
  const tool = tools.get(name);
  if (!tool) throw new ToolError('not_found', 'That tool does not exist.');
  return tool.call(caller, args, store);
}
