import { PreconditionFailedError, type PutOptions, type Store } from '../../src/s3';

/** In-memory Store with S3's conditional-write semantics (ETag changes on every write). */
export class MemoryStore implements Store {
  readonly objects = new Map<string, { body: string; etag: string }>();
  readonly puts: string[] = [];
  private counter = 0;

  async getText(key: string) {
    return this.objects.get(key)?.body ?? null;
  }

  async getWithEtag(key: string) {
    const o = this.objects.get(key);
    return o ? { ...o } : null;
  }

  async putText(key: string, body: string, opts: PutOptions = {}) {
    // Yield first so concurrent callers interleave like real network calls.
    await new Promise((r) => setImmediate(r));
    const current = this.objects.get(key);
    if (opts.ifNoneMatch === '*' && current) throw new PreconditionFailedError(key);
    if (opts.ifMatch !== undefined && current?.etag !== opts.ifMatch) throw new PreconditionFailedError(key);
    const etag = `"etag-${++this.counter}"`;
    this.objects.set(key, { body, etag });
    this.puts.push(key);
    return etag;
  }

  async list(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}
