/**
 * THROWAWAY spike: answers the open questions in the migration plan.
 *
 *   1. Does pairing-code login work on Baileys 7.0.0-rc14 (no QR)?
 *   2. What do group messages look like (JIDs / @lid, pushName, types)?
 *   3. What does WhatsApp deliver when we reconnect after being offline?
 *
 * Usage (first run, pairs the account):
 *   SPIKE_PHONE=40712345678 npx tsx spike/baileys-spike.mts --listen-seconds 120
 * Later runs reuse .spike-auth and need no phone number:
 *   npx tsx spike/baileys-spike.mts --listen-seconds 60
 *
 * Offline-queue experiment: run once, let it exit, send a few messages to the
 * group (note the times), wait N minutes/hours, run again and compare
 * `receivedAt` vs `msgTime` in spike-events.jsonl.
 *
 * Env: SPIKE_PHONE (digits only, country code, no +), SPIKE_GROUP_NAME
 *      (optional, only used to highlight the group), SPIKE_AUTH_DIR.
 */
import 'dotenv/config';
import fs from 'node:fs';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  DisconnectReason,
  type WASocket,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';

const AUTH_DIR = process.env.SPIKE_AUTH_DIR ?? '.spike-auth';
const PHONE = process.env.SPIKE_PHONE?.replace(/\D/g, '');
const GROUP_NAME = process.env.SPIKE_GROUP_NAME;
const EVENTS_FILE = 'spike-events.jsonl';
// Companion identity shown on the phone. Pairing codes are most reliable as a
// plain Chrome companion (platform id 1); 'Desktop' maps to Electron (id 7).
const BROWSER =
  process.env.SPIKE_BROWSER === 'desktop'
    ? Browsers.macOS('Desktop')
    : Browsers.ubuntu('Chrome');

function argNumber(flag: string, fallback: number): number {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}
const LISTEN_SECONDS = argNumber('--listen-seconds', 60);

const logger = pino({ level: 'warn' });
const startedAt = Date.now();
const record = (kind: string, data: Record<string, unknown>) => {
  const line = { kind, receivedAt: new Date().toISOString(), ...data };
  fs.appendFileSync(EVENTS_FILE, JSON.stringify(line) + '\n');
  console.log(`[${kind}]`, JSON.stringify(data));
};

let counts = { upsertNotify: 0, upsertAppend: 0, history: 0 };
let finishing = false;

async function finish(sock: WASocket | null, code = 0) {
  if (finishing) return;
  finishing = true;
  console.log('\nSummary:', counts, `elapsed ${(Date.now() - startedAt) / 1000}s`);
  // end() flushes nothing by itself; creds were saved on creds.update.
  sock?.end(undefined);
  setTimeout(() => process.exit(code), 500);
}

async function connect(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  console.log('WA web version', version.join('.'), '| registered:', !!state.creds.registered);

  const sock = makeWASocket({
    version,
    logger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: BROWSER,
    syncFullHistory: false, // plan: forward-only, no backfill
    markOnlineOnConnect: false, // do not steal notifications from the phone
  });

  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered) {
    if (!PHONE) {
      console.error('Not paired yet: set SPIKE_PHONE=<digits> to request a pairing code.');
      return finish(sock, 1);
    }
    // Request a code once the WS handshake has started, then refresh it
    // periodically: a code is only valid for a short time and is tied to THIS
    // socket, so a stale or orphaned code shows up as "invalid" on the phone.
    let requested = false;
    const requestCode = async () => {
      if (sock.authState.creds.registered || finishing) return;
      try {
        const raw = await sock.requestPairingCode(PHONE);
        const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
        console.log(
          `\n>>> [${new Date().toLocaleTimeString()}] PAIRING CODE: ${code}` +
            `  (valid ~1 min; enter it NOW: Linked devices > Link with phone number)\n`,
        );
        record('pairing-code', { code: raw });
      } catch (err) {
        console.error('requestPairingCode failed:', err);
      }
    };
    sock.ev.on('connection.update', (u) => {
      if (!requested && (u.qr || u.connection === 'connecting')) {
        requested = true;
        setTimeout(requestCode, 2000);
        const timer = setInterval(() => {
          if (sock.authState.creds.registered || finishing) return clearInterval(timer);
          void requestCode();
        }, 40_000);
      }
    });
  }

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, receivedPendingNotifications } = u;
    record('connection.update', { connection, receivedPendingNotifications, hasQr: !!u.qr });

    if (connection === 'open') {
      const groups = await sock.groupFetchAllParticipating();
      for (const g of Object.values(groups)) {
        const mark = GROUP_NAME && g.subject === GROUP_NAME ? '  <== target' : '';
        console.log(`group: "${g.subject}"  ${g.id}  addressingMode=${(g as any).addressingMode}${mark}`);
      }
      console.log(`Listening for ${LISTEN_SECONDS}s... send messages to the group now.`);
      setTimeout(() => finish(sock), LISTEN_SECONDS * 1000);
    }

    if (connection === 'close') {
      const status = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      record('connection.close', { status, reason: DisconnectReason[status as number] });
      if (status === DisconnectReason.restartRequired) {
        console.log('restartRequired (expected right after pairing) -> reconnecting');
        return void connect();
      }
      if (status === DisconnectReason.loggedOut) {
        console.error('Logged out. Delete', AUTH_DIR, 'and pair again.');
        return finish(null, 1);
      }
      if (!finishing) return void connect(); // transient drop
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type === 'notify') counts.upsertNotify += messages.length;
    else counts.upsertAppend += messages.length;
    for (const m of messages) {
      const text =
        m.message?.conversation ??
        m.message?.extendedTextMessage?.text ??
        null;
      const msgTime = Number(m.messageTimestamp) * 1000;
      record('messages.upsert', {
        upsertType: type,
        id: m.key.id,
        remoteJid: m.key.remoteJid,
        participant: m.key.participant,
        participantAlt: (m.key as any).participantAlt,
        fromMe: m.key.fromMe,
        pushName: m.pushName,
        contentType: m.message ? Object.keys(m.message)[0] : null,
        text,
        msgTime: new Date(msgTime).toISOString(),
        delayMs: Date.now() - msgTime, // large => delivered from offline queue
      });
    }
  });

  sock.ev.on('messaging-history.set', ({ messages, chats, contacts, syncType, isLatest }) => {
    counts.history += messages.length;
    record('messaging-history.set', {
      syncType, isLatest, messages: messages.length, chats: chats.length, contacts: contacts.length,
    });
  });
}

process.on('SIGINT', () => finish(null));
connect().catch((e) => {
  console.error(e);
  process.exit(1);
});
