import { meta } from './domain.ts';

const localFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: meta.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
});

export function localDate(instant: number): string {
  const parts = localFormatter.formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false;
  const midnight = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(+midnight) && midnight.toISOString().slice(0, 10) === value;
}

/** The India-local progress export mixes ISO dates with DD/MM/YYYY. */
export function normalizeProgressDate(value: string): string {
  const legacy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  const iso = legacy ? `${legacy[3]}-${legacy[2]}-${legacy[1]}` : value;
  if (!isDate(iso)) throw new Error(`Invalid progress fixture date: ${value}`);
  return iso;
}

export function timestampInstant(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!parts || !isDate(parts[1]) || value.endsWith('-00:00')) return undefined;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : undefined;
}

export type SessionTime = Readonly<{ start: string; startMs: number; endMs: number }>;

export function sessionTime(start: string, startMs: number, durationMin: number): SessionTime {
  return { start, startMs, endMs: startMs + durationMin * 60_000 };
}
