import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));

export function fixtureData<T>(name: string): T {
  return JSON.parse(readFileSync(join(root, 'assignment', 'data', `${name}.json`), 'utf8')) as T;
}

export function fixtureWorkspace(t: TestContext) {
  const workspace = mkdtempSync(join(tmpdir(), 'alcovia-fixture-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  cpSync(join(root, 'src'), join(workspace, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(workspace, 'package.json'));
  mkdirSync(join(workspace, 'assignment'));
  cpSync(join(root, 'assignment/data'), join(workspace, 'assignment/data'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(workspace, 'node_modules'), 'junction');
  return workspace;
}

async function start(logPath: string, workspace: string, nodeArgs: readonly string[]) {
  const child = spawn(process.execPath, [...nodeArgs, 'src/server.ts'], {
    cwd: workspace,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ACTION_LOG_PATH: logPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  const closed = once(child, 'close');
  async function stop() {
    child.kill();
    await closed;
  }
  try {
    for (let attempts = 0; attempts < 200; attempts++) {
      const port = /Listening on port (\d+)/.exec(output)?.[1];
      if (port) return { url: `http://127.0.0.1:${port}`, stop };
      if (child.exitCode !== null) break;
      await delay(25);
    }
    throw new Error(`Server did not start: ${output}`);
  } catch (err) {
    await stop();
    throw err;
  }
}

export async function startService(t: TestContext, workspace = root, nodeArgs: readonly string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'alcovia-e2e-'));
  const path = join(dir, 'actions_log.jsonl');
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => {
    try {
      await server?.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  server = await start(path, workspace, nodeArgs);
  return {
    path,
    request(route: string, init?: RequestInit) {
      return fetch(new URL(route, server!.url), init);
    },
    async restart() {
      await server!.stop();
      server = await start(path, workspace, nodeArgs);
    },
  };
}

export type TestService = Awaited<ReturnType<typeof startService>>;
