import { proto } from '@whiskeysockets/baileys';
import { extract, MESSAGE_EDIT, REVOKE, type WAMessageLike } from '../src/whatsapp/extract';
import { applyMutations, fromJsonl, localDate, mergeRaw, toJsonl, type Mutation, type RawMessage } from '../src/raw';
import { dateWindow, formatMessageLines, pickLogSource, renderLog } from '../src/window';

const GROUP = '120363404518053647@g.us';
const TZ = 'Europe/Bucharest';

// 2026-12-01T14:56:36Z = 16:56 in Bucharest (EET, UTC+2)
const T = Date.UTC(2026, 11, 1, 14, 56, 36) / 1000;

function waText(overrides: Partial<WAMessageLike> = {}, text = 'text experiment'): WAMessageLike {
  return {
    key: {
      id: 'AC8779C1',
      remoteJid: GROUP,
      fromMe: false,
      participant: '10000000000001@lid',
      participantAlt: '40700000001@s.whatsapp.net',
    },
    pushName: 'Parent One',
    messageTimestamp: T,
    // seen in the spike: the key distribution message sits next to the real content
    message: { senderKeyDistributionMessage: { groupId: GROUP }, conversation: text },
    ...overrides,
  };
}

describe('extract', () => {
  it('uses the same protocol message type numbers as Baileys', () => {
    expect(REVOKE).toBe(proto.Message.ProtocolMessage.Type.REVOKE);
    expect(MESSAGE_EDIT).toBe(proto.Message.ProtocolMessage.Type.MESSAGE_EDIT);
  });

  it('extracts a text message even when senderKeyDistributionMessage comes first', () => {
    const out = extract(waText(), GROUP);
    expect(out).toEqual({
      kind: 'message',
      message: {
        id: 'AC8779C1',
        ts: T,
        senderName: 'Parent One',
        senderJid: '40700000001@s.whatsapp.net',
        text: 'text experiment',
      },
    });
  });

  it('reads extendedTextMessage and wrapped (ephemeral) content', () => {
    const ext = extract(waText({ message: { extendedTextMessage: { text: 'hello' } } }), GROUP);
    expect(ext).toMatchObject({ kind: 'message', message: { text: 'hello' } });
    const wrapped = extract(
      waText({ message: { ephemeralMessage: { message: { conversation: 'vanishing' } } } }),
      GROUP,
    );
    expect(wrapped).toMatchObject({ kind: 'message', message: { text: 'vanishing' } });
  });

  it('accepts Long-like and string timestamps', () => {
    expect(extract(waText({ messageTimestamp: { toNumber: () => T } }), GROUP)).toMatchObject({
      message: { ts: T },
    });
    expect(extract(waText({ messageTimestamp: String(T) }), GROUP)).toMatchObject({ message: { ts: T } });
  });

  it('falls back to Unknown Sender without pushName and to the lid without participantAlt', () => {
    const out = extract(
      waText({ pushName: undefined, key: { id: 'x', remoteJid: GROUP, participant: '1@lid' } }),
      GROUP,
    );
    expect(out).toMatchObject({ message: { senderName: 'Unknown Sender', senderJid: '1@lid' } });
  });

  it('turns a delete (protocolMessage REVOKE) into a revoke mutation', () => {
    const out = extract(
      waText({ key: { id: 'DEL1', remoteJid: GROUP }, message: { protocolMessage: { type: 0, key: { id: 'AC8779C1' } } } }),
      GROUP,
    );
    expect(out).toEqual({ kind: 'mutation', mutation: { type: 'revoke', targetId: 'AC8779C1', ts: T } });
  });

  it('turns an edit (protocolMessage MESSAGE_EDIT) into an edit mutation', () => {
    const out = extract(
      waText({
        key: { id: 'EDIT1', remoteJid: GROUP },
        message: {
          protocolMessage: { type: 14, key: { id: 'AC8779C1' }, editedMessage: { conversation: 'fixed text' } },
        },
      }),
      GROUP,
    );
    expect(out).toEqual({
      kind: 'mutation',
      mutation: { type: 'edit', targetId: 'AC8779C1', text: 'fixed text', ts: T },
    });
  });

  it('ignores other chats, media, empty text, and unrelated protocol messages', () => {
    expect(extract(waText({ key: { id: 'a', remoteJid: '49946728349938@lid' } }), GROUP)).toBeNull();
    expect(extract(waText({ message: { imageMessage: { caption: 'x' } } }), GROUP)).toBeNull();
    expect(extract(waText({ message: { conversation: '   ' } }), GROUP)).toBeNull();
    expect(extract(waText({ message: { protocolMessage: { type: 5 } } }), GROUP)).toBeNull();
    expect(extract(waText({ message: null }), GROUP)).toBeNull();
    expect(extract(waText({ messageTimestamp: null }), GROUP)).toBeNull();
  });
});

const msg = (id: string, ts: number, text: string, senderName = 'Parent One'): RawMessage => ({
  id, ts, text, senderName, senderJid: '',
});

describe('raw merge and mutations', () => {
  it('dedupes by id, keeps the existing entry and sorts by time', () => {
    const merged = mergeRaw([msg('b', 200, 'second')], [msg('a', 100, 'first'), msg('b', 200, 'redelivered')]);
    expect(merged.map((m) => [m.id, m.text])).toEqual([['a', 'first'], ['b', 'second']]);
  });

  it('applies revokes and the latest edit regardless of arrival order', () => {
    const base = [msg('a', 100, 'one'), msg('b', 200, 'two'), msg('c', 300, 'three')];
    const muts: Mutation[] = [
      { type: 'edit', targetId: 'b', text: 'two v2', ts: 500 },
      { type: 'edit', targetId: 'b', text: 'two v1', ts: 400 },
      { type: 'revoke', targetId: 'a', ts: 450 },
      { type: 'revoke', targetId: 'unknown', ts: 460 },
    ];
    const out = applyMutations(base, muts);
    expect(out.map((m) => [m.id, m.text])).toEqual([['b', 'two v2'], ['c', 'three']]);
    expect(applyMutations(base, [...muts].reverse())).toEqual(out);
  });

  it('round-trips JSONL, including empty input', () => {
    const items = [msg('a', 1, 'x\ny')];
    expect(fromJsonl<RawMessage>(toJsonl(items))).toEqual(items);
    expect(fromJsonl(null)).toEqual([]);
    expect(toJsonl([])).toBe('');
  });

  it('buckets timestamps by local date', () => {
    expect(localDate(Date.UTC(2026, 11, 1, 21, 59, 0) / 1000, TZ)).toBe('2026-12-01'); // 23:59 local
    expect(localDate(Date.UTC(2026, 11, 1, 22, 0, 0) / 1000, TZ)).toBe('2026-12-02'); // 00:00 local
  });
});

describe('dateWindow', () => {
  it('spans 19:00 the evening before to 08:00 the morning after, in local time', () => {
    const w = dateWindow('2026-12-01', TZ);
    expect(w.start).toBe(Date.UTC(2026, 10, 30, 17, 0) / 1000); // 19:00 EET
    expect(w.end).toBe(Date.UTC(2026, 11, 2, 6, 0) / 1000); // 08:00 EET
    expect(w.dates).toEqual(['2026-11-30', '2026-12-01', '2026-12-02']);
  });

  it('stays on local wall-clock times across the spring DST change (2026-03-29)', () => {
    const w = dateWindow('2026-03-29', TZ);
    expect(w.start).toBe(Date.UTC(2026, 2, 28, 17, 0) / 1000); // 19:00 EET (+2)
    expect(w.end).toBe(Date.UTC(2026, 2, 30, 5, 0) / 1000); // 08:00 EEST (+3)
  });

  it('rejects malformed dates', () => {
    expect(() => dateWindow('01/12/2026', TZ)).toThrow('Invalid date');
    expect(() => dateWindow('2026-13-45', TZ)).toThrow('Invalid date');
  });
});

describe('formatMessageLines / renderLog', () => {
  it('formats the line shape the Gemini prompt expects, keeping continuation lines raw', () => {
    expect(formatMessageLines(msg('a', T, 'papica cina 18:40-19:00\nschimbat pipi 19:03'), TZ)).toEqual([
      '01/12/2026, 16:56 - Parent One: papica cina 18:40-19:00',
      'schimbat pipi 19:03',
    ]);
  });

  it('renders only messages strictly inside the window, after deletes and edits, in order', () => {
    const w = dateWindow('2026-12-01', TZ);
    const messages = [
      msg('late', w.end + 60, 'next morning, outside'),
      msg('in2', w.start + 7200, 'two'),
      msg('edge', w.start, 'exactly on the boundary'),
      msg('in1', w.start + 60, 'one'),
      msg('gone', w.start + 120, 'deleted'),
      msg('blank', w.start + 130, '   '),
    ];
    const mutations: Mutation[] = [
      { type: 'revoke', targetId: 'gone', ts: w.start + 500 },
      { type: 'edit', targetId: 'in2', text: 'two (edited)', ts: w.start + 600 },
    ];
    expect(renderLog(messages, mutations, w, TZ)).toBe(
      '30/11/2026, 19:01 - Parent One: one\n30/11/2026, 21:00 - Parent One: two (edited)\n',
    );
  });

  it('returns an empty string when nothing is in the window', () => {
    expect(renderLog([], [], dateWindow('2026-12-01', TZ), TZ)).toBe('');
  });
});

describe('pickLogSource', () => {
  it('prefers override, then raw, then uploaded, else null', () => {
    expect(pickLogSource({ override: true, raw: true, uploaded: true })).toBe('override');
    expect(pickLogSource({ override: false, raw: true, uploaded: true })).toBe('raw');
    expect(pickLogSource({ override: false, raw: false, uploaded: true })).toBe('uploaded');
    expect(pickLogSource({ override: false, raw: false, uploaded: false })).toBeNull();
  });
});
