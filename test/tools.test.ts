import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { fixtureData, startService, type TestService } from './server-helper.ts';

type App = TestService;
type Sample = { tool: string; request: unknown; response: unknown };
type Client = [id: string, role: 'teen' | 'parent' | 'coach'];
const parent: Client = ['P001', 'parent'];
const teen: Client = ['ST001', 'teen'];
const coach: Client = ['C01', 'coach'];

async function fixture(t: TestContext) {
  const app = await startService(t);
  return { app, path: app.path };
}

async function request(app: App, tool: string, body: unknown) {
  const response = await app.request(`/tools/${tool}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return response.json();
}

function call(app: App, name: string, [caller_id, role]: Client, args = {}) {
  return request(app, name, { caller_id, role, args });
}

function move(app: App, caller: Client, session_id: string, new_datetime: string) {
  return call(app, 'reschedule_session', caller, { session_id, new_datetime });
}

function reads(app: App, who: Client, student_id: string, status?: 'past' | 'upcoming') {
  return call(app, 'list_sessions', who, { student_id, status });
}

function log(path: string) {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function fails(body: unknown, code: string) {
  assert.deepEqual(body, { ok: false, error: { code, message: (body as { error: { message: string } }).error.message } });
  assert.ok((body as { error: { message: string } }).error.message.length);
}

test('every supplied sample matches exactly from a clean state', async (t) => {
  const { app } = await fixture(t);
  for (const sample of fixtureData<Sample[]>('sample_calls')) {
    await t.test(sample.tool, async () => {
      assert.equal((await app.request('/reset', { method: 'POST' })).status, 200);
      assert.deepEqual(await request(app, sample.tool, sample.request), sample.response);
    });
  }
});

test('discovery exposes schemas for all tools; schema validation rejects extra fields', async (t) => {
  const { app } = await fixture(t);
  const response = await app.request('/tools');
  assert.equal(response.status, 200);
  const specs = await response.json();
  const samples = fixtureData<Sample[]>('sample_calls');
  assert.deepEqual(specs.map((x: { name: string }) => x.name), samples.map((x) => x.tool));
  for (const spec of specs) {
    assert.ok(spec.description.length > 30);
    assert.equal(spec.parameters.type, 'object');
    assert.equal(spec.parameters.additionalProperties, false);
    assert.ok(spec.parameters.required.every((k: string) => Object.hasOwn(spec.parameters.properties, k)));
    const sample = samples.find((s) => s.tool === spec.name)!;
    const { args } = sample.request as { args: Record<string, unknown> };
    assert.ok(spec.parameters.required.every((k: string) => Object.hasOwn(args, k)));
    for (const [key, value] of Object.entries(args)) {
      const property = spec.parameters.properties[key];
      assert.ok(property?.description);
      assert.equal(typeof value, property.type);
      if (property.enum) assert.ok(property.enum.includes(value));
    }
  }
  fails(await call(app, 'get_roadmap', teen, { student_id: 'ST001', include_private: true }), 'invalid_request');
  fails(await call(app, 'list_sessions', teen, { student_id: 'ST001', status: 'scheduled' }), 'invalid_request');
  fails(await call(app, 'toString', teen), 'not_found');
  assert.equal((await app.request('/tools/search_faqs', { method: 'POST', body: '{' })).status, 400);
});

test('family and coach scoping, co-parents, siblings, and ambiguous names', async (t) => {
  const { app } = await fixture(t);
  const siblings = (await call(app, 'list_students', ['P004', 'parent'])).data.students;
  assert.deepEqual(siblings.map((s: { student_id: string }) => s.student_id), ['ST005', 'ST006']);
  assert.deepEqual(Object.keys(siblings[0]).sort(), ['coach_id', 'grade', 'name', 'status', 'student_id']);
  for (const id of ['P006', 'P007']) {
    assert.equal((await call(app, 'get_roadmap', [id, 'parent'], { student_id: 'ST008' })).ok, true);
  }
  assert.equal((await call(app, 'list_students', ['C02', 'coach'], { name: '  AARAV  KHANNA ' })).data.students[0].student_id, 'ST011');
  fails(await call(app, 'list_students', ['C02', 'coach'], { name: 'Aarav' }), 'needs_clarification');
  assert.deepEqual((await call(app, 'list_students', parent, { name: 'Aarav' })).data.students, []);
  for (const actor of [teen, parent, coach]) {
    for (const [name, args] of [
      ['get_roadmap', {}], ['list_sessions', {}], ['get_progress', {}],
      ['log_feedback', { text: 'A complaint' }], ['escalate_to_coach', { reason: 'mentor_change', summary: 'Request follow-up' }],
    ] as const) {
      fails(await call(app, name, actor, { student_id: 'ST009', ...args }), 'forbidden');
    }
  }
  assert.deepEqual(await move(app, parent, 'S048', '2026-12-28T17:30:00+05:30'),
    await move(app, parent, 'S999', '2026-12-28T17:30:00+05:30'));
});

test('family views redact session notes; the assigned coach can see them', async (t) => {
  const { app } = await fixture(t);
  for (const caller of [['ST008', 'teen'], ['P006', 'parent'], ['P007', 'parent']] as Client[]) {
    const all = await reads(app, caller, 'ST008', 'past');
    const row = all.data.sessions.find((s: { session_id: string }) => s.session_id === 'S012');
    assert.equal(row.summary, 'Worked on the peer workshop outline.');
    assert.equal(Object.hasOwn(row, 'internal_note'), false);
    assert.equal(Object.hasOwn(row, 'mentor_id'), false);
    assert.doesNotMatch(JSON.stringify(all), /arguing about the programme fees/);
  }
  const all = await reads(app, coach, 'ST008', 'past');
  assert.match(all.data.sessions.find((s: { session_id: string }) => s.session_id === 'S012').internal_note, /flag to coach/);
});

test('mixed offsets, stale scheduled rows, cancellations and duplicate sessions', async (t) => {
  const { app } = await fixture(t);
  const ids = (data: { data: { sessions: { session_id: string }[] } }) => data.data.sessions.map((s) => s.session_id);
  assert.deepEqual(ids(await reads(app, ['P008', 'parent'], 'ST007', 'upcoming')), ['S007', 'S040']);
  assert.deepEqual(ids(await reads(app, ['P002', 'parent'], 'ST002', 'upcoming')), ['S020']);
  assert.ok(ids(await reads(app, ['P002', 'parent'], 'ST002', 'past')).includes('S006'));
  assert.ok(!ids(await reads(app, ['P005', 'parent'], 'ST004', 'upcoming')).includes('S009'));
  assert.ok(ids(await reads(app, ['P005', 'parent'], 'ST004')).includes('S009'));
  assert.equal(ids(await reads(app, ['P012', 'parent'], 'ST012')).filter((id) => id === 'S057').length, 1);
});

test('progress bounds are inclusive and distinguish missing data from bad dates', async (t) => {
  const { app } = await fixture(t);
  const bounded = await call(app, 'get_progress', ['P012', 'parent'], { student_id: 'ST012', from: '2026-12-05', to: '2026-12-10' });
  assert.deepEqual(bounded.data.entries.map((e: { log_id: string }) => e.log_id), ['L046', 'L047']);
  assert.equal(Object.hasOwn(bounded.data.entries[0], 'logged_by'), false);
  for (const args of [{ from: '2026-02-30' }, { from: '2026-12-06', to: '2026-12-05' }]) {
    fails(await call(app, 'get_progress', teen, { student_id: 'ST001', ...args }), 'invalid_request');
  }
  fails(await call(app, 'get_progress', teen, { student_id: 'ST012', from: '2026-02-30' }), 'invalid_request');
  fails(await call(app, 'get_progress', teen, { student_id: 'ST012', from: '2026-02-28' }), 'forbidden');
  const neil: Client = ['ST015', 'teen'];
  fails(await call(app, 'get_roadmap', neil, { student_id: 'ST015' }), 'not_found');
  assert.deepEqual((await call(app, 'get_progress', neil, { student_id: 'ST015' })).data.entries, []);
});

test('India-local DD/MM/YYYY fixture dates sort and filter like ISO dates', async (t) => {
  const { app } = await fixture(t);
  for (const [student_id, date, log_id] of [
    ['ST002', '2026-12-17', 'L006'],
    ['ST006', '2026-12-07', 'L023'],
    ['ST011', '2026-11-09', 'L042'],
  ]) {
    const actor: Client = [student_id, 'teen'];
    const onDate = await call(app, 'get_progress', actor, { student_id, from: date, to: date });
    assert.deepEqual(onDate.data.entries.map((e: { log_id: string; date: string }) => [e.log_id, e.date]), [[log_id, date]]);
    const all = await call(app, 'get_progress', actor, { student_id });
    const dates = all.data.entries.map((e: { date: string }) => e.date);
    assert.deepEqual(dates, [...dates].sort());
  }
});

test('move rejects unsafe slots and states without logging a change', async (t) => {
  const { app, path } = await fixture(t);
  await app.request('/reset', { method: 'POST' });
  for (const [actor, session, time] of [
    [parent, 'S001', '2026-12-21T21:59:59+05:30'], // just short of notice
    [parent, 'S001', '2026-12-22T12:30:00Z'], // same instant
    [parent, 'S001', '2026-12-22T18:00:00'], // no time zone
    [parent, 'S001', '2026-02-30T18:00:00+05:30'],
    [parent, 'S001', '2026-12-29T18:15:00Z'], // already Dec 29 23:45 locally, crosses midnight into break
    [parent, 'S001', '2026-12-26T10:45:00Z'], // other student's mentor booking
    [parent, 'S013', '2026-12-28T18:00:00+05:30'], // completed
    [['P002', 'parent'], 'S006', '2026-12-28T18:00:00+05:30'], // stale
    [['P008', 'parent'], 'S007', '2026-12-28T18:00:00+05:30'], // too soon to move original
    [['P005', 'parent'], 'S009', '2026-12-28T18:00:00+05:30'], // cancelled
    [['P004', 'parent'], 'S003', '2026-12-24T16:45:00+05:30'], // student's other session
  ] as [Client, string, string][]) {
    fails(await move(app, actor, session, time), 'invalid_request');
  }
  assert.deepEqual(log(path), []);
  assert.equal((await reads(app, parent, 'ST001', 'upcoming')).data.sessions[0].start, '2026-12-22T18:00:00+05:30');
});

test('adjacent bookings and exactly 12 hours notice are allowed', async (t) => {
  const { app } = await fixture(t);
  assert.equal((await move(app, parent, 'S001', '2026-12-21T22:00:00+05:30')).ok, true);
  assert.equal((await move(app, parent, 'S001', '2026-12-26T16:45:00+05:30')).ok, true);
});

test('successful actions survive restart; quota is shared by callers; reset restores all state', async (t) => {
  const { app, path } = await fixture(t);
  assert.equal((await move(app, teen, 'S001', '2026-12-23T18:00:00+05:30')).ok, true);
  assert.equal((await move(app, parent, 'S001', '2026-12-24T18:00:00+05:30')).ok, true);
  assert.equal((await move(app, coach, 'S016', '2027-01-07T18:00:00+05:30')).ok, true);
  await app.restart();
  const restarted = app;
  assert.deepEqual((await reads(restarted, parent, 'ST001', 'upcoming')).data.sessions
    .map((s: { start: string }) => s.start), ['2026-12-24T18:00:00+05:30', '2027-01-07T18:00:00+05:30']);
  fails(await move(restarted, parent, 'S001', '2026-12-28T18:00:00+05:30'), 'invalid_request');

  const feedback = await call(restarted, 'log_feedback', teen, { student_id: 'ST001', text: 'More time for exercises' });
  const task = await call(restarted, 'escalate_to_coach', parent, { student_id: 'ST001', reason: 'mentor_change', summary: 'Please review timing' });
  assert.deepEqual(feedback.data.feedback, { feedback_id: 'FB-0001', student_id: 'ST001' });
  assert.deepEqual(task.data.task, { task_id: 'T-0001', student_id: 'ST001', coach_id: 'C01', reason: 'mentor_change' });
  assert.deepEqual(log(path).map((a) => a.tool),
    ['reschedule_session', 'reschedule_session', 'reschedule_session', 'log_feedback', 'escalate_to_coach']);
  assert.equal(log(path)[3].text, 'More time for exercises');
  assert.equal(log(path)[4].summary, 'Please review timing');
  assert.ok(log(path).every((a) => a.at === '2026-12-21T10:00:00+05:30'));

  assert.equal((await restarted.request('/reset', { method: 'POST' })).status, 200);
  assert.deepEqual(log(path), []);
  await restarted.restart();
  assert.equal((await reads(restarted, teen, 'ST001', 'upcoming')).data.sessions[0].start, '2026-12-22T18:00:00+05:30');
  assert.equal((await move(restarted, parent, 'S001', '2026-12-28T18:00:00+05:30')).ok, true);
});

test('concurrent moves cannot reserve the same mentor slot', async (t) => {
  const { app, path } = await fixture(t);
  const time = '2026-12-28T19:00:00+05:30';
  const replies = await Promise.all([
    move(app, parent, 'S001', time),
    move(app, ['P004', 'parent'], 'S002', time),
  ]);
  assert.equal(replies.filter((r) => r.ok).length, 1);
  assert.equal(replies.find((r) => !r.ok).error.message, 'The requested time is not available.');
  assert.equal(log(path).length, 1);
});
