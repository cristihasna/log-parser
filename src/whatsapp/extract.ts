import type { Mutation, RawMessage } from '../raw';

/**
 * Structural subset of Baileys' WAMessage. Deliberately NOT imported from Baileys at
 * runtime: it is ESM-only and this module must stay unit-testable under jest.
 */
export interface WAMessageLike {
  key: {
    id?: string | null;
    remoteJid?: string | null;
    fromMe?: boolean | null;
    participant?: string | null;
    participantAlt?: string | null;
  };
  pushName?: string | null;
  messageTimestamp?: number | string | { toNumber(): number } | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  message?: Record<string, any> | null;
}

export type Extracted =
  | { kind: 'message'; message: RawMessage }
  | { kind: 'mutation'; mutation: Mutation };

// proto.Message.ProtocolMessage.Type (asserted against Baileys' proto in tests)
export const REVOKE = 0;
export const MESSAGE_EDIT = 14;

// Wrappers whose payload lives in `.message`; the real content is inside.
const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Content = Record<string, any>;

function unwrap(content: Content | null | undefined): Content | null {
  let current = content ?? null;
  for (let i = 0; i < 5 && current; i++) {
    const wrapper = WRAPPERS.find((w) => current![w]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current;
}

function textOf(content: Content | null): string | null {
  if (!content) return null;
  return content.conversation ?? content.extendedTextMessage?.text ?? null;
}

function toSeconds(ts: WAMessageLike['messageTimestamp']): number | null {
  if (ts === null || ts === undefined) return null;
  const n = typeof ts === 'object' ? ts.toNumber() : Number(ts);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function protocolType(t: unknown): number | null {
  if (typeof t === 'number') return t;
  if (t === 'REVOKE') return REVOKE;
  if (t === 'MESSAGE_EDIT') return MESSAGE_EDIT;
  return null;
}

/**
 * Turn one Baileys message into a stored text message or a delete/edit mutation.
 * Returns null for anything else: other chats, media, stickers, reactions, history
 * notifications and the many protocol messages WhatsApp sends on connect.
 */
export function extract(msg: WAMessageLike, groupJid: string): Extracted | null {
  if (msg.key.remoteJid !== groupJid || !msg.key.id) return null;
  const ts = toSeconds(msg.messageTimestamp);
  if (ts === null) return null;

  // Content keys are looked up by name, never "the first key": the spike showed
  // senderKeyDistributionMessage sitting next to `conversation`.
  const content = unwrap(msg.message);
  if (!content) return null;

  const protocol = content.protocolMessage;
  if (protocol) {
    const targetId: string | undefined = protocol.key?.id;
    const type = protocolType(protocol.type);
    if (!targetId) return null;
    if (type === REVOKE) return { kind: 'mutation', mutation: { type: 'revoke', targetId, ts } };
    if (type === MESSAGE_EDIT) {
      const text = textOf(unwrap(protocol.editedMessage));
      if (text === null) return null;
      return { kind: 'mutation', mutation: { type: 'edit', targetId, text, ts } };
    }
    return null;
  }

  const text = textOf(content);
  if (text === null || text.trim() === '') return null;

  const senderJid = msg.key.participantAlt || msg.key.participant || '';
  return {
    kind: 'message',
    message: {
      id: msg.key.id,
      ts,
      senderName: msg.pushName || 'Unknown Sender',
      senderJid,
      text,
    },
  };
}
