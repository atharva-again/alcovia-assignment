import { loadFixture } from './fixtures.ts';

export type Role = 'teen' | 'parent' | 'coach';
export type ErrorCode = 'invalid_request' | 'forbidden' | 'not_found' | 'needs_clarification';

export function isRole(value: unknown): value is Role {
  return value === 'teen' || value === 'parent' || value === 'coach';
}

export class ToolError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Student = Readonly<{
  student_id: string; name: string; grade: number; coach_id: string;
  parent_ids: readonly string[]; status: string;
}>;
type Parent = { parent_id: string; student_ids: string[] };
type Coach = { coach_id: string; student_ids: string[] };
type Milestone = { milestone_id: string; title: string; status: string; due_date: string };
type Goal = { goal_id: string; title: string; milestones: Milestone[] };
type Roadmap = { student_id: string; updated_at: string; goals: Goal[] };
export type Session = Readonly<{
  session_id: string; student_id: string; mentor_id: string; mentor_name: string;
  type: string; start: string; duration_min: number; status: string;
  internal_note: string; summary_for_family: string;
}>;
type Progress = { log_id: string; student_id: string; date: string; text: string };

export type Caller = { id: string; role: Role; students: ReadonlyMap<string, Student> };

export const meta = loadFixture<{ now: string; timezone: string }>('meta');
export const now = Date.parse(meta.now);
const students = loadFixture<Student[]>('students');
const studentById = new Map(students.map((s) => [s.student_id, s]));
const parents = new Map(loadFixture<Parent[]>('parents').map((p) => [p.parent_id, p]));
const coaches = new Map(loadFixture<Coach[]>('coaches').map((c) => [c.coach_id, c]));
export const roadmaps = new Map(loadFixture<Roadmap[]>('roadmaps').map((r) => [r.student_id, r]));
export const sessions = loadFixture<readonly Session[]>('sessions');
export const progress = loadFixture<Progress[]>('progress_logs');

export function resolveCaller(id: string, role: Role): Caller {
  // The envelope represents app-authenticated identity. Membership alone is
  // not authentication; deploy only behind a trusted app boundary.
  if (role === 'teen') {
    const student = studentById.get(id);
    if (!student) throw new ToolError('forbidden', 'This caller is not recognized for this role.');
    return { id, role, students: new Map([[id, student]]) };
  }

  const account = role === 'parent' ? parents.get(id) : coaches.get(id);
  if (!account) throw new ToolError('forbidden', 'This caller is not recognized for this role.');
  const linked = students.filter((student) => account.student_ids.includes(student.student_id)
    && (role === 'parent' ? student.parent_ids.includes(id) : student.coach_id === id));
  return { id, role, students: new Map(linked.map((student) => [student.student_id, student])) };
}

export function requireStudent(caller: Caller, id: string): Student {
  const student = caller.students.get(id);
  if (!student) throw new ToolError('forbidden', 'You cannot access that student.');
  return student;
}

export function assignedCoach(student: Student): string {
  if (!coaches.get(student.coach_id)?.student_ids.includes(student.student_id)) {
    throw new ToolError('not_found', 'No verified coach assignment is available.');
  }
  return student.coach_id;
}

export function studentView({ student_id, name, grade, coach_id, status }: Student) {
  return { student_id, name: name.trim(), grade, coach_id, status };
}

export function roadmapView({ student_id, updated_at, goals }: Roadmap) {
  return {
    student_id, updated_at,
    goals: goals.map(({ goal_id, title, milestones }) => ({
      goal_id, title,
      milestones: milestones.map(({ milestone_id, title, status, due_date }) => ({
        milestone_id, title, status, due_date,
      })),
    })),
  };
}

export function sessionView(session: Session, role: Role) {
  const { session_id, student_id, type, mentor_name, start, duration_min, status } = session;
  return {
    session_id, student_id, type, mentor_name, start, duration_min, status,
    summary: session.summary_for_family || null,
    ...(role === 'coach' && session.internal_note ? { internal_note: session.internal_note } : {}),
  };
}
