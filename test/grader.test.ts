import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fixtureData, startService } from './server-helper.ts';

type Role = 'teen' | 'parent' | 'coach';
type Person = { caller_id: string; role: Role };
type Student = { student_id: string; coach_id: string; parent_ids: string[]; status: string };
type Session = {
  session_id: string; student_id: string; mentor_id: string;
  start: string; duration_min: number; status: string;
};
type ResponseBody = { ok: boolean; data?: { sessions: Session[] }; error?: { code: string } };
const baseline = fixtureData<Session[]>('sessions');
const students = new Map(fixtureData<Student[]>('students').map((student) => [student.student_id, student]));
const now = Date.parse(fixtureData<{ now: string }>('meta').now);
const closedFrom = Date.parse('2026-12-30T00:00:00+05:30');
const closedUntil = Date.parse('2027-01-04T00:00:00+05:30');
const hours = 3_600_000;
const minutes = 60_000;

function randomizer(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  };
}

function accessPeople(student: Student): Person[] {
  return [
    { caller_id: student.student_id, role: 'teen' },
    { caller_id: student.coach_id, role: 'coach' },
    ...student.parent_ids.map((caller_id): Person => ({ caller_id, role: 'parent' })),
  ];
}

function timestamp(at: number, offsetMinutes: number) {
  if (offsetMinutes === 0) return new Date(at).toISOString();
  const [head] = new Date(at + offsetMinutes * minutes).toISOString().split('Z');
  const sign = offsetMinutes < 0 ? '-' : '+';
  const offset = Math.abs(offsetMinutes);
  return `${head}${sign}${String(Math.floor(offset / 60)).padStart(2, '0')}:${String(offset % 60).padStart(2, '0')}`;
}

// Independent, deliberately small scheduling oracle. Builds occupied
// intervals from the fixture plus expected history, not from API responses.
function oracle(bookings: Map<string, Session>, moved: Map<string, number>, id: string, next: number) {
  const target = bookings.get(id)!;
  const student = students.get(target.student_id)!;
  const previous = Date.parse(target.start);
  if (student.status !== 'active') return 'forbidden';
  if (target.status !== 'scheduled' || previous < now + 12 * hours
    || next < now + 12 * hours || previous === next || (moved.get(student.student_id) ?? 0) >= 3) {
    return 'invalid_request';
  }
  const length = target.duration_min * minutes;
  if (Math.max(next, closedFrom) < Math.min(next + length, closedUntil)) return 'invalid_request';
  const occupied = [...bookings.values()]
    .filter((row) => row.session_id !== id && row.status === 'scheduled'
      && (row.mentor_id === target.mentor_id || row.student_id === student.student_id))
    .map((row) => [Date.parse(row.start), Date.parse(row.start) + row.duration_min * minutes]);
  return occupied.some(([start, end]) => Math.max(start, next) < Math.min(end, next + length))
    ? 'invalid_request' : null;
}

test('128 seeded grader scenarios over real HTTP', { timeout: 40_000 }, async (t) => {
  const service = await startService(t);
  let calls = 0;
  async function post(route: string, body: unknown) {
    calls++;
    const res = await service.request(route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as ResponseBody };
  }
  const invoke = (tool: string, who: Person, args: Record<string, unknown>) =>
    post(`/tools/${tool}`, { ...who, args });
  const logText = () => readFileSync(service.path, 'utf8');
  const coverage = { accepted: 0, denied: 0, malformed: 0, invisible: 0, reloads: 0 };
  const fixtureSessions = [...new Map(baseline.map((session) => [session.session_id, session])).values()];
  const future = fixtureSessions.filter((row) => row.status === 'scheduled' && Date.parse(row.start) > now + 12 * hours);

  for (let seed = 1; seed <= 128; seed++) {
    const int = randomizer(seed * 104729);
    assert.equal((await post('/reset', {})).body.ok, true, `seed ${seed}: reset`);
    const bookings = new Map(fixtureSessions.map((row) => [row.session_id, { ...row }]));
    const moved = new Map<string, number>();
    const anchor = future[int(future.length)];
    const noAccess: Person = { role: 'teen', caller_id: [...students.keys()].find((id) => id !== anchor.student_id)! };
    let expectedEntries = 0;

    for (let step = 0; step < 12; step++) {
      const target = step < 7 || step === 11 ? anchor : fixtureSessions[int(fixtureSessions.length)];
      const student = students.get(target.student_id)!;
      const authorized = accessPeople(student);
      const who = authorized[int(authorized.length)];
      const args = (new_datetime: unknown) => ({ session_id: target.session_id, new_datetime });
      const label = `seed ${seed}, step ${step}, ${target.session_id}`;
      const previous = logText();

      if (step === 0) {
        const outside = await invoke('reschedule_session', noAccess, args('2026-12-28T18:00:00+05:30'));
        const missing = await invoke('reschedule_session', noAccess, { ...args('2026-12-28T18:00:00+05:30'), session_id: 'S000' });
        assert.deepEqual(outside, missing, label);
        assert.equal(outside.body.error?.code, 'not_found', label);
        assert.equal(logText(), previous, label);
        coverage.invisible++;
        continue;
      }
      if (step === 11) {
        const bad = [null, {}, 0, [], true, 'yesterday', '2026-02-29T00:00:00Z'][int(7)];
        const result = await invoke('reschedule_session', who, args(bad));
        assert.equal(result.body.error?.code, 'invalid_request', label);
        assert.equal(logText(), previous, label);
        coverage.malformed++;
        continue;
      }

      const current = Date.parse(bookings.get(target.session_id)!.start);
      const sameMentor = fixtureSessions.filter((s) => s.session_id !== target.session_id
        && s.mentor_id === target.mentor_id && s.status === 'scheduled');
      const occupied = sameMentor[int(sameMentor.length)] ?? anchor;
      const occupiedAt = Date.parse(bookings.get(occupied.session_id)!.start);
      const slots = [
        now + (12 * 60 + int(3) - 1) * minutes,
        current,
        occupiedAt + [-(target.duration_min * minutes), -minutes, 0, (occupied.duration_min - 1) * minutes, occupied.duration_min * minutes][int(5)],
        closedFrom + (int(121) - 60) * minutes,
        closedUntil + (int(121) - 60) * minutes,
        Date.parse('2027-01-11T00:00:00+05:30') + int(10 * 24 * 12) * 5 * minutes,
      ];
      // Four different suitable dates put sustained pressure on the shared
      // monthly quota, even when different family members make the requests.
      const at = step >= 2 && step <= 5 ? Date.parse(`2027-02-0${step}T19:00:00+05:30`) : slots[int(slots.length)];
      const newValue = timestamp(at, [0, 330, -300, 540][int(4)]);
      const expected = oracle(bookings, moved, target.session_id, at);
      const result = await invoke('reschedule_session', who, args(newValue));
      if (expected) {
        assert.equal(result.body.error?.code, expected, label);
        assert.equal(logText(), previous, label);
        coverage.denied++;
      } else {
        assert.equal(result.body.ok, true, label);
        bookings.get(target.session_id)!.start = newValue;
        moved.set(target.student_id, (moved.get(target.student_id) ?? 0) + 1);
        expectedEntries++;
        coverage.accepted++;
      }
      assert.equal(logText().split('\n').filter(Boolean).length, expectedEntries, label);
      const view = await invoke('list_sessions', { role: 'teen', caller_id: student.student_id },
        { student_id: student.student_id, status: 'upcoming' });
      assert.deepEqual(view.body.data?.sessions.map(({ session_id, start }) => [session_id, start]),
        [...bookings.values()]
          .filter((s) => s.student_id === student.student_id && s.status === 'scheduled' && Date.parse(s.start) > now)
          .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.session_id.localeCompare(b.session_id))
          .map(({ session_id, start }) => [session_id, start]), label);
      if (step === 6 && seed % 16 === 0) {
        await service.restart();
        coverage.reloads++;
      }
    }
  }

  assert.ok(coverage.accepted > 350 && coverage.denied > 400);
  assert.equal(calls, 128 * 24);
  t.diagnostic(`${calls} HTTP calls; ${JSON.stringify(coverage)}`);
});
