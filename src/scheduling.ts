import type { ActionStore } from './action-store.ts';
import { localDate, sessionTime, timestampInstant } from './dates.ts';
import { now, sessionView, ToolError, type Caller } from './domain.ts';

// The E2E suite checks these rules against the latest public FAQ answers.
const policy = {
  noticeHours: 12,
  movesPerMonth: 3,
  winterBreak: { start: '2026-12-30', end: '2027-01-03' },
};
const earliestStart = now + policy.noticeHours * 3_600_000;
const actionMonth = localDate(now).slice(0, 7);

export function reschedule(store: ActionStore, caller: Caller, id: string, newStart: string) {
  const session = store.session(id);
  const student = session && caller.students.get(session.student_id);
  if (!session || !student) {
    throw new ToolError('not_found', 'No accessible session has that ID.');
  }
  if (student.status !== 'active') {
    throw new ToolError('forbidden', 'Only active students can reschedule sessions.');
  }
  const currentStart = session.startMs;
  if (session.status !== 'scheduled' || currentStart <= now) {
    throw new ToolError('invalid_request', 'Only future scheduled sessions can be moved.');
  }

  const start = timestampInstant(newStart);
  if (start === undefined) {
    throw new ToolError('invalid_request', 'Use a real date and time with an explicit UTC offset, including seconds.');
  }
  const time = sessionTime(newStart, start, session.duration_min);
  if (start === currentStart) {
    throw new ToolError('invalid_request', 'Choose a time different from the current start.');
  }
  if (currentStart < earliestStart || start < earliestStart) {
    throw new ToolError('invalid_request', `Both times must be at least ${policy.noticeHours} hours from now.`);
  }
  if (localDate(time.startMs) <= policy.winterBreak.end && localDate(time.endMs - 1) >= policy.winterBreak.start) {
    throw new ToolError('invalid_request', 'The new time overlaps the published winter break.');
  }
  if (store.movesInMonth(student.student_id, actionMonth) >= policy.movesPerMonth) {
    throw new ToolError('invalid_request', 'This student has reached the monthly reschedule limit.');
  }

  for (const other of store.sessions()) {
    if (other.session_id === id || other.status !== 'scheduled') continue;
    if (other.student_id !== student.student_id && other.mentor_id !== session.mentor_id) continue;
    if (time.startMs < other.endMs && other.startMs < time.endMs) {
      throw new ToolError('invalid_request', 'The requested time is not available.');
    }
  }

  const committed = store.move(caller, session, time);
  return { session: sessionView(committed, caller.role) };
}
