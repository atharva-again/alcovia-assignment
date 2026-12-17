import { readFileSync } from 'node:fs';

/** Only call with application-owned fixture names, never request input. */
export function loadFixture<T>(name: string): T {
  const file = new URL(`../assignment/data/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}
