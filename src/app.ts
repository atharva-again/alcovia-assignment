import { Hono } from 'hono';
import { ActionStore } from './action-store.ts';
import { isRole, resolveCaller, ToolError, type ErrorCode } from './domain.ts';
import { callTool, listTools } from './tools.ts';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failure(code: ErrorCode, message: string) {
  return { ok: false as const, error: { code, message } };
}

const statuses = { invalid_request: 400, forbidden: 403, not_found: 404, needs_clarification: 400 } as const;

export function createApp(logPath = 'actions_log.jsonl') {
  const store = new ActionStore(logPath);
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ToolError) return c.json(failure(err.code, err.message), statuses[err.code]);
    console.error('Tool service failed:', err.name);
    return c.json(failure('invalid_request', 'The service could not complete this request.'), 500);
  });
  app.notFound((c) => c.json(failure('not_found', 'No such endpoint.'), 404));

  app.get('/tools', (c) => c.json(listTools()));
  app.post('/reset', (c) => {
    store.reset();
    return c.json({ ok: true, data: {} });
  });
  app.post('/tools/:name', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new ToolError('invalid_request', 'Expected a JSON request body.');
    }
    if (!isObject(body)) throw new ToolError('invalid_request', 'Expected a request object.');
    const { caller_id, role, args } = body;
    if (typeof caller_id !== 'string' || !caller_id.trim() || !isRole(role)) {
      throw new ToolError('invalid_request', 'Provide caller_id and a valid role.');
    }
    const caller = resolveCaller(caller_id, role);
    if (!isObject(args)) throw new ToolError('invalid_request', 'Provide an args object.');
    const data = callTool(c.req.param('name'), caller, args, store);
    return c.json({ ok: true, data });
  });
  return app;
}
