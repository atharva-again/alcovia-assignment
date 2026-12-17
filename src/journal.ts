import { timestampInstant } from './dates.ts';
import { isRole, type Role } from './domain.ts';

type StudentAction = { student_id: string };

export type Move = StudentAction & {
  tool: 'reschedule_session'; session_id: string;
  old_datetime: string; new_datetime: string;
};

export type Note = StudentAction & (
  | { tool: 'escalate_to_coach'; task_id: string; coach_id: string; reason: string; summary: string }
  | { tool: 'log_feedback'; feedback_id: string; text: string }
);

export type JournalEntry = (Move | Note) & { at: string; caller_id: string; role: Role };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeJournalEntry(line: string): JournalEntry {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error('Invalid JSON.');
  }
  if (!isObject(value)) throw new Error('Expected an action object.');
  const row = value;

  function text(key: string): string {
    const field = row[key];
    if (typeof field !== 'string' || !field.trim()) throw new Error(`Expected a non-empty ${key}.`);
    return field;
  }

  function timestamp(key: string): string {
    const field = text(key);
    if (timestampInstant(field) === undefined) throw new Error(`Invalid timestamp in ${key}.`);
    return field;
  }

  const { tool, role } = row;
  if (!isRole(role)) throw new Error('Invalid caller role.');
  const common = { at: timestamp('at'), caller_id: text('caller_id'), role, student_id: text('student_id') };
  switch (tool) {
    case 'reschedule_session':
      return { ...common, tool, session_id: text('session_id'), old_datetime: timestamp('old_datetime'), new_datetime: timestamp('new_datetime') };
    case 'escalate_to_coach':
      return { ...common, tool, task_id: text('task_id'), coach_id: text('coach_id'), reason: text('reason'), summary: text('summary') };
    case 'log_feedback':
      return { ...common, tool, feedback_id: text('feedback_id'), text: text('text') };
    default:
      throw new Error('Unknown action type.');
  }
}
