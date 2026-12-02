import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from '@whiskeysockets/baileys';
import type { Store } from '../s3';

type KeyMap = { [category: string]: { [id: string]: unknown } };

/**
 * Baileys auth state persisted in S3 as two objects:
 *   <prefix>/creds.json  - written on every `creds.update`
 *   <prefix>/keys.json   - all Signal keys in one snapshot, written on every `keys.set`
 *
 * A session is ~220 KB in ~1,750 tiny keys, so one snapshot (1 GET per run, 1 PUT per
 * change) is far cheaper and faster than one object per key. `keys.set` resolves only
 * after the snapshot is durably written, as Baileys requires.
 *
 * There must be a single writer at a time; callers hold the session lease (lease.ts).
 */
export async function useS3AuthState(store: Store, prefix: string) {
  const credsKey = `${prefix}/creds.json`;
  const keysKey = `${prefix}/keys.json`;

  const parse = <T>(body: string | null): T | null =>
    body === null ? null : (JSON.parse(body, BufferJSON.reviver) as T);
  const serialize = (value: unknown) => JSON.stringify(value, BufferJSON.replacer);

  const [credsBody, keysBody] = await Promise.all([store.getText(credsKey), store.getText(keysKey)]);
  const creds: AuthenticationCreds = parse<AuthenticationCreds>(credsBody) ?? initAuthCreds();
  const keys: KeyMap = parse<KeyMap>(keysBody) ?? {};

  // Writes are serialised so an older snapshot can never land after a newer one.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (write: () => Promise<unknown>) => {
    const next = queue.then(write);
    queue = next.catch(() => undefined);
    return next;
  };

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          let value = keys[type]?.[id] as SignalDataTypeMap[T] | undefined;
          if (value === undefined || value === null) continue;
          if (type === 'app-state-sync-key') {
            value = proto.Message.AppStateSyncKeyData.fromObject(
              value as object,
            ) as unknown as SignalDataTypeMap[T];
          }
          result[id] = value;
        }
        return result;
      },
      set: async (data: SignalDataSet) => {
        for (const category of Object.keys(data) as (keyof SignalDataSet)[]) {
          const entries = data[category] ?? {};
          keys[category] ??= {};
          for (const [id, value] of Object.entries(entries)) {
            if (value === null || value === undefined) delete keys[category][id];
            else keys[category][id] = value;
          }
        }
        // Snapshot taken at enqueue time, so the write reflects this call's changes.
        const body = serialize(keys);
        await enqueue(() => store.putText(keysKey, body));
      },
    },
  };

  return {
    state,
    /** Hook to `sock.ev.on('creds.update', saveCreds)`. */
    saveCreds: () => {
      const body = serialize(creds);
      return enqueue(() => store.putText(credsKey, body)).then(() => undefined);
    },
    /** Resolves once every queued write has finished. Await before the Lambda returns. */
    flush: () => queue.then(() => undefined),
  };
}
