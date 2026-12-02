import { PreconditionFailedError, type Store } from '../s3';

/**
 * Single-session guard. Two sockets on the same credentials kick each other off and
 * can corrupt the Signal keys, so every Lambda that connects to WhatsApp first takes
 * this lease. Implemented with S3 conditional writes; no DynamoDB needed.
 * Reserved concurrency = 1 on the functions is the first guard; this is the second
 * (it also covers different functions, e.g. login vs. collect).
 */
export interface Lease {
  key: string;
  owner: string;
  etag: string;
}

interface LeaseBody {
  owner: string;
  /** Epoch ms. 0 = released. */
  expiresAt: number;
}

export class LeaseHeldError extends Error {
  constructor(
    readonly holder: string,
    readonly expiresAt: number,
  ) {
    super(`WhatsApp session is in use by ${holder} until ${new Date(expiresAt).toISOString()}`);
    this.name = 'LeaseHeldError';
  }
}

export async function acquireLease(
  store: Store,
  key: string,
  owner: string,
  ttlMs: number,
  now: () => number = Date.now,
): Promise<Lease> {
  const body = (): string => JSON.stringify({ owner, expiresAt: now() + ttlMs } satisfies LeaseBody);

  try {
    return { key, owner, etag: await store.putText(key, body(), { ifNoneMatch: '*' }) };
  } catch (err) {
    if (!(err instanceof PreconditionFailedError)) throw err;
  }

  // A lease object exists: take it over only if it was released or has expired.
  const current = await store.getWithEtag(key);
  if (current) {
    const held = JSON.parse(current.body) as LeaseBody;
    if (held.expiresAt > now()) throw new LeaseHeldError(held.owner, held.expiresAt);
  }
  try {
    const etag = current
      ? await store.putText(key, body(), { ifMatch: current.etag })
      : await store.putText(key, body(), { ifNoneMatch: '*' });
    return { key, owner, etag };
  } catch (err) {
    // Someone else took it between our read and write.
    if (err instanceof PreconditionFailedError) throw new LeaseHeldError('another run', now() + ttlMs);
    throw err;
  }
}

/** Marks the lease released. A no-op if it expired and someone else already owns it. */
export async function releaseLease(store: Store, lease: Lease): Promise<void> {
  try {
    await store.putText(lease.key, JSON.stringify({ owner: lease.owner, expiresAt: 0 } satisfies LeaseBody), {
      ifMatch: lease.etag,
    });
  } catch (err) {
    if (!(err instanceof PreconditionFailedError)) throw err;
  }
}
