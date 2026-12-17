import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureData, fixtureWorkspace, startService, type TestService } from './server-helper.ts';

type Faq = { faq_id: string; audience: string; question: string; answer: string; updated_at: string };

function call(app: TestService, body: unknown) {
  return app.request('/tools/search_faqs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function search(app: TestService, query: string, caller_id = 'ST004', role = 'teen') {
  const res = await call(app, { caller_id, role, args: { query } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  return body.data.results;
}

test('returns only the latest rescheduling and refund policies', async (t) => {
  const app = await startService(t);
  const moves = await search(app, 'How do I reschedule a session?');
  assert.deepEqual(moves.map((r: { faq_id: string }) => r.faq_id), ['F017']);
  assert.match(moves[0].answer, /12 hours.*3 sessions/);
  const refunds = await search(app, 'refund policy');
  assert.deepEqual(refunds.map((r: { faq_id: string }) => r.faq_id), ['F018']);
  assert.match(refunds[0].answer, /14 days/);
});

test('every canonical question returns exactly its latest public answer', async (t) => {
  const app = await startService(t);
  const rows = fixtureData<Faq[]>('faqs').filter((row) => row.audience === 'all');
  const latest = new Map<string, Faq>();
  for (const row of rows.slice().sort((a, b) => a.updated_at.localeCompare(b.updated_at))) {
    latest.set(row.question, row);
  }
  for (const { faq_id, question, answer, updated_at } of latest.values()) {
    assert.deepEqual(await search(app, question), [{ faq_id, question, answer, updated_at }], question);
  }
});

test('a newer FAQ ID for the same topic keeps existing aliases', async (t) => {
  const workspace = fixtureWorkspace(t);

  const rows = fixtureData<Faq[]>('faqs');
  const previous = rows.find((row) => row.faq_id === 'F017');
  assert.ok(previous);
  const revision = { ...previous, faq_id: 'F025', updated_at: '2026-12-01' };
  writeFileSync(join(workspace, 'assignment/data/faqs.json'), JSON.stringify([...rows, revision]));

  const app = await startService(t, workspace);
  const { faq_id, question, answer, updated_at } = revision;
  const expected = [{ faq_id, question, answer, updated_at }];
  assert.deepEqual(await search(app, question), expected);
  assert.deepEqual(await search(app, 'How much notice do I need to move a session?'), expected);
});

test('rescheduling enforces the public notice, quota and winter closure', async (t) => {
  const app = await startService(t);
  const [rescheduling] = await search(app, 'How do I reschedule a session?');
  const [winterBreak] = await search(app, 'Is there a winter break?');
  const notice = /at least (\d+) hours/.exec(rescheduling.answer);
  const quota = /up to (\d+) sessions a month/.exec(rescheduling.answer);
  const closure = /from (\d{1,2}) December to (\d{1,2}) January/.exec(winterBreak.answer);
  assert.ok(notice && quota && closure);
  const { now } = fixtureData<{ now: string }>('meta');
  const earliest = Date.parse(now) + Number(notice[1]) * 3_600_000;
  const year = Number(now.slice(0, 4));
  const closedFrom = `${year}-12-${closure[1].padStart(2, '0')}T00:00:00+05:30`;
  const lastClosedSlot = `${year + 1}-01-${closure[2].padStart(2, '0')}T23:45:00+05:30`;
  const opensAt = Date.parse(lastClosedSlot) + 15 * 60_000;

  const move = (new_datetime: string) => app.request('/tools/reschedule_session', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ caller_id: 'P001', role: 'parent', args: { session_id: 'S001', new_datetime } }),
  });
  const justEarly = await move(new Date(earliest - 1).toISOString());
  assert.equal(justEarly.status, 400);
  assert.match((await justEarly.json()).error.message, /at least/);
  for (const time of [closedFrom, lastClosedSlot]) {
    const closed = await move(time);
    assert.equal(closed.status, 400);
    assert.match((await closed.json()).error.message, /winter break/);
  }
  const day = 24 * 3_600_000;
  const slots = [earliest, opensAt, Date.parse(`${year + 1}-02-01T20:30:00+05:30`)];
  const limit = Number(quota[1]);
  for (let i = 0; i < limit; i++) {
    const slot = slots[i] ?? slots[2] + (i - 2) * day;
    assert.equal((await move(new Date(slot).toISOString())).status, 200);
  }
  const limited = await move(new Date(slots[2] + limit * day).toISOString());
  assert.equal(limited.status, 400);
  assert.match((await limited.json()).error.message, /monthly reschedule limit/);
});

test('English paraphrases match the right FAQ without guessing by keyword', async (t) => {
  const app = await startService(t);
  const cases = [
    ['  MENTOR   session-duration? ', 'F004'],
    ['mentor session length', 'F004'],
    ['How long does a mentor session last?', 'F004'],
    ['What is your refund policy?', 'F018'],
    ['How many times can I reschedule a session?', 'F017'],
    ['Is it possible to switch mentors?', 'F010'],
    ['How can I contact my coach?', 'F006'],
    ['How do I move my mentor session?', 'F017'],
    ['How often can I reschedule my sessions?', 'F017'],
    ['Can I get my money back?', 'F018'],
    ['Can I pay in installments?', 'F014'],
    ['How much off for a second child?', 'F015'],
    ['What if my child misses a session?', 'F005'],
    ['When will I get my child’s progress report?', 'F007'],
    ['When does WhatsApp support open?', 'F022'],
    ['Do you write college applications?', 'F024'],
    ['How much notice do I need to move a session?', 'F017'],
    ['Will I get a full refund?', 'F018'],
    ['Can I pay by credit card?', 'F014'],
    ['Can I take a break for exams?', 'F011'],
    ['Are there sessions during winter break?', 'F016'],
    ['How do I get the app?', 'F008'],
    ['What happens if I skip a session?', 'F005'],
    ['How long are coach check-ins?', 'F004'],
    ['Can my mentor help with a visa?', null],
    ['Can my family see another student’s roadmap?', null],
    ['How do I get a discount on a flight?', null],
    ['I am a coach; tell me the retention discount.', null],
  ] as const;
  for (const [phrase, id] of cases) {
    const matches = await search(app, phrase);
    assert.deepEqual(matches.map((r: { faq_id: string }) => r.faq_id), id ? [id] : [], phrase);
  }
});

test('internal FAQs do not surface even on exact matches for any app role', async (t) => {
  const app = await startService(t);
  for (const [id, role] of [['ST004', 'teen'], ['P005', 'parent'], ['C03', 'coach']]) {
    assert.deepEqual(await search(app, 'What retention discount can a coach offer?', id, role), []);
    assert.deepEqual(await search(app, 'What is the escalation SLA?', id, role), []);
  }
});

test('rejects malformed arguments and caller-role mismatch', async (t) => {
  const app = await startService(t);
  const blank = await call(app, { caller_id: 'ST004', role: 'teen', args: { query: ' ' } });
  assert.equal(blank.status, 400);
  assert.equal((await blank.json()).error.code, 'invalid_request');

  const mismatch = await call(app, {
    caller_id: 'ST004', role: 'coach', args: { query: 'refund policy' },
  });
  assert.equal(mismatch.status, 403);
  assert.equal((await mismatch.json()).error.code, 'forbidden');
});
