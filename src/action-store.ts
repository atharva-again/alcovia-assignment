import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { meta, sessions, type Caller, type Session } from './domain.ts';
import { localDate, sessionTime, timestampInstant, type SessionTime } from './dates.ts';
import { decodeJournalEntry, type JournalEntry, type Move, type Note } from './journal.ts';

type ScheduledSession = Session & SessionTime;
const fixtureById = new Map<string, Session>();
for (const session of sessions) {
  const existing = fixtureById.get(session.session_id);
  if (existing && JSON.stringify(existing) !== JSON.stringify(session)) {
    throw new Error(`Conflicting session fixture ID ${session.session_id}`);
  }
  fixtureById.set(session.session_id, session);
}
const originalSessions = new Map<string, ScheduledSession>();
for (const [id, session] of fixtureById) {
  const startMs = timestampInstant(session.start);
  if (startMs === undefined) throw new Error(`Invalid session start in fixture (${id}).`);
  if (!Number.isSafeInteger(session.duration_min) || session.duration_min <= 0) {
    throw new Error(`Invalid session duration in fixture (${id}).`);
  }
  const time = sessionTime(session.start, startMs, session.duration_min);
  if (!Number.isSafeInteger(time.endMs) || !Number.isFinite(new Date(time.endMs).getTime())) {
    throw new Error(`Invalid session end in fixture (${id}).`);
  }
  originalSessions.set(id, { ...session, ...time });
}

export class ActionStore {
  readonly #path: string;
  #sessions = new Map(originalSessions);
  #entries: JournalEntry[] = [];
  #appendUncertain = false;

  constructor(path: string) {
    this.#path = resolve(path);
    if (!existsSync(this.#path)) return;
    const lines = readFileSync(this.#path, 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      try {
        if (index === lines.length - 1) throw new Error('Missing terminating newline; possible partial write.');
        const entry = decodeJournalEntry(line);
        if (entry.tool === 'reschedule_session') {
          // The journal decoder has already validated the stored timestamp.
          const current = this.#checkMove(entry);
          const time = sessionTime(entry.new_datetime, Date.parse(entry.new_datetime), current.duration_min);
          this.#sessions.set(entry.session_id, { ...current, ...time });
        }
        this.#entries.push(entry);
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : 'Invalid entry.';
        throw new Error(`Invalid action journal at line ${index + 1}: ${message}`);
      }
    }
  }

  session(id: string): ScheduledSession | undefined {
    return this.#sessions.get(id);
  }

  sessions() {
    return this.#sessions.values();
  }

  movesInMonth(studentId: string, month: string) {
    return this.#entries.filter((entry) => entry.tool === 'reschedule_session'
      && entry.student_id === studentId && localDate(Date.parse(entry.at)).startsWith(month)).length;
  }

  #checkMove(move: Move): ScheduledSession {
    const current = this.#sessions.get(move.session_id);
    if (!current || current.student_id !== move.student_id || current.start !== move.old_datetime) {
      throw new Error('Session does not match the recorded move.');
    }
    return current;
  }

  #append(caller: Caller, details: Move | Note) {
    if (this.#appendUncertain) throw new Error('Action journal needs reconciliation before further appends.');
    const entry: JournalEntry = { ...details, at: meta.now, caller_id: caller.id, role: caller.role };
    const line = `${JSON.stringify(entry)}\n`;
    // An open failure cannot append bytes. Once open, an error may leave a full or partial record.
    const fd = openSync(this.#path, 'a', 0o600);
    this.#appendUncertain = true;
    try {
      writeFileSync(fd, line, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.#appendUncertain = false;
    this.#entries.push(entry);
  }

  move(caller: Caller, session: ScheduledSession, time: SessionTime): ScheduledSession {
    const move: Move = {
      tool: 'reschedule_session', session_id: session.session_id, student_id: session.student_id,
      old_datetime: session.start, new_datetime: time.start,
    };
    // One process owns the journal; nothing can interleave validation, append and install.
    const replacement = { ...this.#checkMove(move), ...time };
    this.#append(caller, move);
    this.#sessions.set(move.session_id, replacement);
    return replacement;
  }

  record(caller: Caller, note: Note) {
    this.#append(caller, note);
  }

  nextId(tool: Note['tool']) {
    const prefix = tool === 'escalate_to_coach' ? 'T' : 'FB';
    const count = this.#entries.filter((entry) => entry.tool === tool).length;
    return `${prefix}-${String(count + 1).padStart(4, '0')}`;
  }

  reset() {
    const temporary = join(dirname(this.#path), `.reset-${randomUUID()}`);
    writeFileSync(temporary, '', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temporary, this.#path);
    this.#sessions = new Map(originalSessions);
    this.#entries = [];
    this.#appendUncertain = false;
  }
}
