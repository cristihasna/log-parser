import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

export const DEFAULT_TIMEZONE = 'Europe/Bucharest';

/** One chat message as captured by the collector (append-only, deduped by id). */
export interface RawMessage {
  id: string;
  /** Unix seconds. */
  ts: number;
  senderName: string;
  senderJid: string;
  text: string;
}

/**
 * Deletes and edits arrive as separate WhatsApp events, possibly out of order and
 * possibly for messages stored days ago. They are stored on their own and applied
 * when a log is built, so no stored raw file is ever rewritten.
 */
export interface Mutation {
  type: 'revoke' | 'edit';
  targetId: string;
  /** New text, for edits. */
  text?: string;
  /** Unix seconds when the mutation happened (latest edit wins). */
  ts: number;
}

/** Local (chat timezone) calendar date, YYYY-MM-DD, of a unix-seconds timestamp. */
export function localDate(ts: number, tz: string = DEFAULT_TIMEZONE): string {
  return dayjs.unix(ts).tz(tz).format('YYYY-MM-DD');
}

export function rawKey(groupJid: string, date: string): string {
  return `raw/${groupJid}/${date}.jsonl`;
}

export function mutationKey(groupJid: string, date: string): string {
  return `mutations/${groupJid}/${date}.jsonl`;
}

function byTimeThenId(a: RawMessage, b: RawMessage): number {
  return a.ts - b.ts || a.id.localeCompare(b.id);
}

/** Union by message id (existing entries win, redelivery is harmless), sorted. */
export function mergeRaw(existing: RawMessage[], incoming: RawMessage[]): RawMessage[] {
  const byId = new Map<string, RawMessage>();
  for (const m of existing) byId.set(m.id, m);
  for (const m of incoming) if (!byId.has(m.id)) byId.set(m.id, m);
  return [...byId.values()].sort(byTimeThenId);
}

/**
 * Apply mutations independent of arrival order: a revoke always wins, otherwise the
 * most recent edit wins. Mutations whose target is not in `messages` are ignored.
 */
export function applyMutations(messages: RawMessage[], mutations: Mutation[]): RawMessage[] {
  const revoked = new Set<string>();
  const latestEdit = new Map<string, Mutation>();
  for (const mut of mutations) {
    if (mut.type === 'revoke') {
      revoked.add(mut.targetId);
    } else if (mut.text !== undefined) {
      const prev = latestEdit.get(mut.targetId);
      if (!prev || mut.ts >= prev.ts) latestEdit.set(mut.targetId, mut);
    }
  }
  return messages
    .filter((m) => !revoked.has(m.id))
    .map((m) => {
      const edit = latestEdit.get(m.id);
      return edit ? { ...m, text: edit.text as string } : m;
    });
}

export function toJsonl(items: object[]): string {
  return items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : '');
}

export function fromJsonl<T>(body: string | null): T[] {
  if (!body) return [];
  return body
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T);
}
