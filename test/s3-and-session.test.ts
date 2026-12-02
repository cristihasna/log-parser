import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { proto } from '@whiskeysockets/baileys';
import { createS3Store, PreconditionFailedError, storeFromEnv } from '../src/s3';
import { useS3AuthState } from '../src/whatsapp/auth-state';
import { acquireLease, LeaseHeldError, releaseLease } from '../src/whatsapp/lease';
import { MemoryStore } from './helpers/memory-store';

function fakeClient(handler: (cmd: unknown) => unknown) {
  const sent: unknown[] = [];
  const client = {
    send: async (cmd: unknown) => {
      sent.push(cmd);
      return handler(cmd);
    },
  } as unknown as S3Client;
  return { client, sent };
}

const awsError = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

describe('createS3Store', () => {
  it('returns null for a missing key and rethrows other errors', async () => {
    const missing = createS3Store({ bucket: 'b', client: fakeClient(() => { throw awsError('NoSuchKey', 404); }).client });
    await expect(missing.getText('nope')).resolves.toBeNull();
    const denied = createS3Store({ bucket: 'b', client: fakeClient(() => { throw awsError('AccessDenied', 403); }).client });
    await expect(denied.getText('x')).rejects.toThrow('AccessDenied');
  });

  it('reads the body and ETag', async () => {
    const { client } = fakeClient(() => ({ ETag: '"e1"', Body: { transformToString: async () => 'hello' } }));
    await expect(createS3Store({ bucket: 'b', client }).getWithEtag('k')).resolves.toEqual({ body: 'hello', etag: '"e1"' });
  });

  it('passes conditions and content type through, and maps 412/409 to PreconditionFailedError', async () => {
    const { client, sent } = fakeClient(() => ({ ETag: '"e2"' }));
    const store = createS3Store({ bucket: 'b', client });
    await expect(store.putText('a/b.json', '{}', { ifMatch: '"e1"' })).resolves.toBe('"e2"');
    const input = (sent[0] as PutObjectCommand).input;
    expect(sent[0]).toBeInstanceOf(PutObjectCommand);
    expect(input).toMatchObject({ Bucket: 'b', Key: 'a/b.json', IfMatch: '"e1"', ContentType: 'application/json' });

    for (const [name, status] of [['PreconditionFailed', 412], ['ConditionalRequestConflict', 409]] as const) {
      const failing = createS3Store({ bucket: 'b', client: fakeClient(() => { throw awsError(name, status); }).client });
      await expect(failing.putText('k', 'x', { ifNoneMatch: '*' })).rejects.toBeInstanceOf(PreconditionFailedError);
    }
  });

  it('follows list pagination', async () => {
    const pages = [
      { Contents: [{ Key: 'p/1' }], IsTruncated: true, NextContinuationToken: 't' },
      { Contents: [{ Key: 'p/2' }], IsTruncated: false },
    ];
    const { client, sent } = fakeClient(() => pages.shift());
    await expect(createS3Store({ bucket: 'b', client }).list('p/')).resolves.toEqual(['p/1', 'p/2']);
    expect((sent[1] as ListObjectsV2Command).input.ContinuationToken).toBe('t');
    expect(sent[0]).not.toBeInstanceOf(GetObjectCommand);
  });

  it('requires ARTIFACTS_BUCKET', () => {
    expect(() => storeFromEnv({})).toThrow('ARTIFACTS_BUCKET');
  });
});

describe('useS3AuthState', () => {
  const PREFIX = 'auth/log-parser';

  it('starts with fresh, unregistered creds and persists them with Buffers intact', async () => {
    const store = new MemoryStore();
    const first = await useS3AuthState(store, PREFIX);
    expect(first.state.creds.registered).toBe(false);
    await first.saveCreds();

    const reloaded = await useS3AuthState(store, PREFIX);
    expect(Buffer.isBuffer(reloaded.state.creds.noiseKey.private)).toBe(true);
    expect(Buffer.from(reloaded.state.creds.noiseKey.private)).toEqual(Buffer.from(first.state.creds.noiseKey.private));
    expect(reloaded.state.creds.registrationId).toBe(first.state.creds.registrationId);
  });

  it('persists keys before set() resolves, round-trips binary values and deletes on null', async () => {
    const store = new MemoryStore();
    const { state } = await useS3AuthState(store, PREFIX);
    const preKey = { private: Buffer.from([1, 2, 3]), public: Buffer.from([4, 5, 6]) };
    const session = new Uint8Array([9, 8, 7]);

    await state.keys.set({ 'pre-key': { '1': preKey, '2': preKey }, session: { 'abc.0': session } });
    expect(await store.getText(`${PREFIX}/keys.json`)).not.toBeNull(); // durable on resolve

    await state.keys.set({ 'pre-key': { '2': null } });
    const reloaded = await useS3AuthState(store, PREFIX);
    const preKeys = await reloaded.state.keys.get('pre-key', ['1', '2', 'missing']);
    expect(Object.keys(preKeys)).toEqual(['1']);
    expect(Buffer.from(preKeys['1'].private)).toEqual(preKey.private);
    const sessions = await reloaded.state.keys.get('session', ['abc.0']);
    expect(Buffer.from(sessions['abc.0'])).toEqual(Buffer.from(session));
  });

  it('returns app-state-sync-key as a proto object, like the reference implementation', async () => {
    const store = new MemoryStore();
    const { state } = await useS3AuthState(store, PREFIX);
    await state.keys.set({ 'app-state-sync-key': { k1: { keyData: Buffer.from([1, 2]) } } });
    const reloaded = await useS3AuthState(store, PREFIX);
    const { k1 } = await reloaded.state.keys.get('app-state-sync-key', ['k1']);
    expect(k1).toBeInstanceOf(proto.Message.AppStateSyncKeyData);
  });

  it('never lets an older snapshot overwrite a newer one under concurrent sets', async () => {
    const store = new MemoryStore();
    const { state, flush } = await useS3AuthState(store, PREFIX);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => state.keys.set({ 'lid-mapping': { [`id${i}`]: `lid${i}` } })),
    );
    await flush();
    const reloaded = await useS3AuthState(store, PREFIX);
    const ids = Array.from({ length: 20 }, (_, i) => `id${i}`);
    expect(Object.keys(await reloaded.state.keys.get('lid-mapping', ids))).toHaveLength(20);
  });
});

describe('session lease', () => {
  const KEY = 'auth/log-parser/session.lease';
  const TTL = 16 * 60_000;

  it('is exclusive until released', async () => {
    const store = new MemoryStore();
    const lease = await acquireLease(store, KEY, 'collect-1', TTL);
    await expect(acquireLease(store, KEY, 'send-1', TTL)).rejects.toBeInstanceOf(LeaseHeldError);
    await releaseLease(store, lease);
    await expect(acquireLease(store, KEY, 'send-1', TTL)).resolves.toMatchObject({ owner: 'send-1' });
  });

  it('can be taken over once expired, and a stale release does not free the new holder', async () => {
    const store = new MemoryStore();
    let clock = 1_000;
    const now = () => clock;
    const stale = await acquireLease(store, KEY, 'crashed-run', TTL, now);
    clock += TTL + 1;
    const fresh = await acquireLease(store, KEY, 'next-run', TTL, now);
    await releaseLease(store, stale); // the crashed run's late release must be ignored
    await expect(acquireLease(store, KEY, 'third', TTL, now)).rejects.toBeInstanceOf(LeaseHeldError);
    await releaseLease(store, fresh);
    await expect(acquireLease(store, KEY, 'third', TTL, now)).resolves.toBeTruthy();
  });

  it('lets exactly one of several simultaneous runs win', async () => {
    const store = new MemoryStore();
    const results = await Promise.allSettled(
      ['a', 'b', 'c', 'd'].map((owner) => acquireLease(store, KEY, owner, TTL)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(LeaseHeldError);
  });
});
