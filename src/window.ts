import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { applyMutations, DEFAULT_TIMEZONE, type Mutation, type RawMessage } from './raw';

dayjs.extend(utc);
dayjs.extend(timezone);

// Same overlap the old fetch-date.ts used, so sessions crossing midnight stay whole.
export const OVERLAP_HOURS_BEFORE = 5; // window starts 19:00 the evening before
export const OVERLAP_HOURS_AFTER = 8; // window ends 08:00 the morning after

export interface DateWindow {
  /** Unix seconds, exclusive. */
  start: number;
  /** Unix seconds, exclusive. */
  end: number;
  /** Local calendar dates (YYYY-MM-DD) whose raw files can contain messages in the window. */
  dates: string[];
}

/**
 * The message window for a target date, built from local wall-clock times so it stays
 * correct across DST changes (the old code added absolute hours).
 */
export function dateWindow(date: string, tz: string = DEFAULT_TIMEZONE): DateWindow {
  // Round-trip check: dayjs silently rolls impossible dates over (2026-13-45 -> 2027-02-14).
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || dayjs.utc(date).format('YYYY-MM-DD') !== date) {
    throw new Error(`Invalid date: ${date}. Use YYYY-MM-DD`);
  }
  const day = dayjs.tz(`${date} 00:00`, tz);
  const prev = day.subtract(1, 'day').format('YYYY-MM-DD');
  const next = day.add(1, 'day').format('YYYY-MM-DD');
  const hh = (h: number) => String(h).padStart(2, '0');
  const start = dayjs.tz(`${prev} ${hh(24 - OVERLAP_HOURS_BEFORE)}:00`, tz);
  const end = dayjs.tz(`${next} ${hh(OVERLAP_HOURS_AFTER)}:00`, tz);
  return { start: start.unix(), end: end.unix(), dates: [prev, date, next] };
}

/** `DD/MM/YYYY, HH:mm - Sender: first line` followed by raw continuation lines. */
export function formatMessageLines(m: RawMessage, tz: string = DEFAULT_TIMEZONE): string[] {
  const prefix = `${dayjs.unix(m.ts).tz(tz).format('DD/MM/YYYY, HH:mm')} - ${m.senderName}: `;
  const [first, ...rest] = m.text.split(/\r?\n/);
  return [`${prefix}${first}`, ...rest];
}

/**
 * Build the text log the Gemini parser consumes: applies deletes/edits, keeps messages
 * strictly inside the window, drops empty ones, sorts by time.
 */
export function renderLog(
  messages: RawMessage[],
  mutations: Mutation[],
  window: Pick<DateWindow, 'start' | 'end'>,
  tz: string = DEFAULT_TIMEZONE,
): string {
  const lines = applyMutations(messages, mutations)
    .filter((m) => m.ts > window.start && m.ts < window.end && m.text.trim() !== '')
    .sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))
    .flatMap((m) => formatMessageLines(m, tz));
  return lines.length ? lines.join('\n') + '\n' : '';
}

export type LogSource = 'override' | 'raw' | 'uploaded';

/** Precedence: manual override > collected raw messages > previously uploaded log. */
export function pickLogSource(has: { override: boolean; raw: boolean; uploaded: boolean }): LogSource | null {
  if (has.override) return 'override';
  if (has.raw) return 'raw';
  if (has.uploaded) return 'uploaded';
  return null;
}
