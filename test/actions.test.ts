import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureData, fixtureWorkspace, startService } from './server-helper.ts';

for (const fault of ['partial', 'flush']) {
  test(`an uncertain journal ${fault} failure blocks appends until reconciliation`, async (t) => {
    const preload = new URL(`./journal-fault.ts?${fault}`, import.meta.url);
    const server = await startService(t, undefined, ['--import', preload.href]);
    const actor = { caller_id: 'P001', role: 'parent' };
    const post = (tool: string, args: Record<string, string>) => server.request(`/tools/${tool}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...actor, args }),
    });
    async function startOfS001() {
      const response = await post('list_sessions', { student_id: 'ST001', status: 'upcoming' });
      assert.equal(response.status, 200);
      return (await response.json()).data.sessions[0].start;
    }

    const next = '2026-12-23T18:00:00+05:30';
    const move = { session_id: 'S001', new_datetime: next };
    assert.equal((await post('reschedule_session', move)).status, 500);
    const bytes = readFileSync(server.path, 'utf8');
    assert.ok(bytes.length > 0);
    assert.equal(bytes.endsWith('\n'), fault === 'flush');
    assert.equal(await startOfS001(), '2026-12-22T18:00:00+05:30');
    assert.equal((await post('reschedule_session', move)).status, 500);
    assert.equal((await post('escalate_to_coach', { student_id: 'ST001', reason: 'mentor_change', summary: 'Please follow up.' })).status, 500);
    const feedback = { student_id: 'ST001', text: 'Try again after reconciliation.' };
    assert.equal((await post('log_feedback', feedback)).status, 500);
    assert.equal(readFileSync(server.path, 'utf8'), bytes);

    if (fault === 'flush') {
      await server.restart();
      assert.equal(await startOfS001(), next, 'a complete record can replay even though its request returned 500');
      assert.equal((await post('log_feedback', feedback)).status, 200);
    } else {
      assert.equal((await server.request('/reset', { method: 'POST' })).status, 200);
      assert.equal(readFileSync(server.path, 'utf8'), '');
      assert.equal((await post('log_feedback', feedback)).status, 200);
    }
  });
}

test('server refuses session fixtures with invalid starts or durations', async (t) => {
  const workspace = fixtureWorkspace(t);
  const sessions = fixtureData<{ session_id: string }[]>('sessions');
  const path = join(workspace, 'assignment/data/sessions.json');
  for (const [invalid, message] of [
    [{ start: '2026-02-30T17:00:00Z' }, /Invalid session start in fixture \(S001\)/],
    [{ start: null }, /Invalid session start in fixture \(S001\)/],
    [{ duration_min: 0 }, /Invalid session duration in fixture \(S001\)/],
    [{ duration_min: '45' }, /Invalid session duration in fixture \(S001\)/],
  ] as const) {
    writeFileSync(path, JSON.stringify(sessions.map((row) => row.session_id === 'S001' ? { ...row, ...invalid } : row)));
    await assert.rejects(startService(t, workspace), message);
  }
});

test('malformed actions leave no log entry; valid multiline feedback writes exactly one record', async (t) => {
  const server = await startService(t);
  await server.request('/reset', { method: 'POST' });
  const actor = { caller_id: 'P001', role: 'parent' };
  const feedback = { student_id: 'ST001', text: 'Please follow up.' };
  const escalate = { student_id: 'ST001', reason: 'mentor_change', summary: 'Please follow up.' };
  const move = { session_id: 'S001', new_datetime: '2026-12-23T18:00:00+05:30' };
  const badInputs = [
    ['log_feedback', { ...feedback, text: ' \t\n ' }],
    ['log_feedback', { ...feedback, text: ['not a string'] }],
    ['log_feedback', { ...feedback, send_message: true }],
    ['escalate_to_coach', { ...escalate, summary: undefined }],
    ['escalate_to_coach', { ...escalate, coach_id: 'C02' }],
    ['reschedule_session', { ...move, new_datetime: '2026-12-23T24:00:00+05:30' }],
    ['reschedule_session', { ...move, new_datetime: '2026-12-23T18:00:00-00:00' }],
    ['reschedule_session', { ...move, new_datetime: '2026-12-23T18:00:00+05:99' }],
    ['reschedule_session', { ...move, force: true }],
  ] as const;
  async function post(tool: string, args: Record<string, unknown>) {
    const response = await server.request('/tools/' + tool, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...actor, args }),
    });
    return response.json();
  }
  for (const [tool, args] of badInputs) {
    const result = await post(tool, args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, 'invalid_request');
  }
  assert.equal(readFileSync(server.path, 'utf8'), '');
  const text = 'First line\nSecond line (with "quotes")';
  const result = await post('log_feedback', { ...feedback, text });
  assert.deepEqual(result.data.feedback, { feedback_id: 'FB-0001', student_id: 'ST001' });
  const [line, ...rest] = readFileSync(server.path, 'utf8').split('\n');
  assert.deepEqual(rest, ['']);
  assert.equal(JSON.parse(line).text, text);
});

test('a failed action-log write does not change the live session or consume a move', async (t) => {
  const server = await startService(t);
  const identity = { role: 'parent', caller_id: 'P001' };
  async function post(tool: string, args: Record<string, string>) {
    return server.request(`/tools/${tool}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...identity, args }),
    });
  }
  async function startOfS001() {
    const response = await post('list_sessions', { student_id: 'ST001', status: 'upcoming' });
    assert.equal(response.status, 200);
    const result = await response.json();
    return result.data.sessions.find((row: { session_id: string }) => row.session_id === 'S001').start;
  }
  const args = { session_id: 'S001', new_datetime: '2026-12-23T18:00:00+05:30' };
  mkdirSync(server.path); // A directory cannot be opened for an append, even as root.
  try {
    const failed = await post('reschedule_session', args);
    assert.equal(failed.status, 500);
    const body = await failed.json();
    assert.equal(body.ok, false);
    assert.doesNotMatch(body.error.message, /EISDIR|actions_log/);
    assert.equal(await startOfS001(), '2026-12-22T18:00:00+05:30');
  } finally {
    rmdirSync(server.path);
  }
  for (const day of ['23', '24', '25']) {
    const successful = await post('reschedule_session', {
      ...args, new_datetime: `2026-12-${day}T20:00:00+05:30`,
    });
    assert.equal(successful.status, 200);
  }
  assert.equal(readFileSync(server.path, 'utf8').trim().split('\n').length, 3);
  await server.restart();
  assert.equal(await startOfS001(), '2026-12-25T20:00:00+05:30');
});

test('restart rejects corrupt and partial journal records without modifying the file', async (t) => {
  const server = await startService(t);
  const headers = { 'content-type': 'application/json' };
  const actor = { caller_id: 'ST001', role: 'teen' };
  const move = await server.request('/tools/reschedule_session', {
    method: 'POST', headers,
    body: JSON.stringify({ ...actor, args: { session_id: 'S001', new_datetime: '2026-12-23T20:00:00+05:30' } }),
  });
  assert.equal(move.status, 200);
  const prefix = readFileSync(server.path, 'utf8');
  const next = {
    tool: 'reschedule_session', session_id: 'S001', student_id: 'ST001',
    old_datetime: '2026-12-23T20:00:00+05:30', new_datetime: '2026-12-24T20:00:00+05:30',
    ...actor, at: '2026-12-21T10:00:00+05:30',
  };
  for (const [suffix, diagnostic] of [
    [`${JSON.stringify({ ...next, new_datetime: undefined })}\n`, /line 2:.*new_datetime/],
    [`${JSON.stringify({ ...next, new_datetime: '2026-02-30T18:00:00Z' })}\n`, /line 2:.*new_datetime/],
    [`${JSON.stringify({ ...next, old_datetime: '2026-12-22T18:00:00+05:30' })}\n`, /line 2:.*does not match/],
    [`${JSON.stringify({ ...next, tool: 'log_feedback', feedback_id: 'FB-0001' })}\n`, /line 2:.*text/],
    [`${JSON.stringify({ ...next, tool: 'escalate_to_coach', task_id: 'T-0001' })}\n`, /line 2:.*coach_id/],
    ['{"tool":"reschedule_session"\n', /line 2:.*Invalid JSON/],
    ['{"tool":"reschedule_session"', /line 2:.*terminating newline/],
    [JSON.stringify(next), /line 2:.*terminating newline/],
  ] as const) {
    const corrupt = prefix + suffix;
    writeFileSync(server.path, corrupt);
    await assert.rejects(server.restart(), diagnostic);
    assert.equal(readFileSync(server.path, 'utf8'), corrupt);
  }
  writeFileSync(server.path, prefix);
  await server.restart();
  const response = await server.request('/tools/list_sessions', {
    method: 'POST', headers, body: JSON.stringify({ ...actor, args: { student_id: 'ST001', status: 'upcoming' } }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.sessions[0].start, next.old_datetime);
});

test('an invalid timestamp cannot change the refusal for an inaccessible session', async (t) => {
  const server = await startService(t);
  async function move(session_id: string) {
    const response = await server.request('/tools/reschedule_session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ caller_id: 'ST001', role: 'teen', args: { session_id, new_datetime: 'not a timestamp' } }),
    });
    return { status: response.status, body: await response.json() };
  }
  const denied = await move('S005');
  assert.equal(denied.status, 404);
  assert.equal(denied.body.error.code, 'not_found');
  assert.deepEqual(denied, await move('S999'));
  const allowed = await move('S001');
  assert.equal(allowed.status, 400);
  assert.equal(allowed.body.error.code, 'invalid_request');
});
