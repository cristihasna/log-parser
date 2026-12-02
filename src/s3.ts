import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

/**
 * The handful of S3 operations the pipeline needs. Production always uses
 * `createS3Store`; the type exists so tests can pass an in-memory fake.
 */
export interface Store {
  /** Object body as UTF-8, or null if the key does not exist. */
  getText(key: string): Promise<string | null>;
  /** Like getText, plus the ETag for a later conditional put. */
  getWithEtag(key: string): Promise<{ body: string; etag: string } | null>;
  /** Writes the object and returns its new ETag. Throws PreconditionFailedError on a failed condition. */
  putText(key: string, body: string, opts?: PutOptions): Promise<string>;
  /** All keys under a prefix (handles pagination). */
  list(prefix: string): Promise<string[]>;
}

export interface PutOptions {
  /** Only write if the current object has this ETag (optimistic concurrency). */
  ifMatch?: string;
  /** '*' = only write if the key does not exist yet. */
  ifNoneMatch?: '*';
  contentType?: string;
}

export class PreconditionFailedError extends Error {
  constructor(key: string) {
    super(`Conditional write failed for ${key}`);
    this.name = 'PreconditionFailedError';
  }
}

type AwsError = { name?: string; $metadata?: { httpStatusCode?: number } };

function isNotFound(err: unknown): boolean {
  const e = err as AwsError;
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
}

function isPreconditionFailed(err: unknown): boolean {
  const e = err as AwsError;
  // 412: condition not met. 409: a concurrent conditional write to the same key won the race.
  return (
    e?.name === 'PreconditionFailed' ||
    e?.name === 'ConditionalRequestConflict' ||
    e?.$metadata?.httpStatusCode === 412 ||
    e?.$metadata?.httpStatusCode === 409
  );
}

export function createS3Store(opts: { bucket: string; client?: S3Client }): Store {
  const { bucket } = opts;
  const client = opts.client ?? new S3Client({});

  async function getWithEtag(key: string) {
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const body = (await res.Body?.transformToString('utf-8')) ?? '';
      return { body, etag: res.ETag ?? '' };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  return {
    getWithEtag,
    async getText(key) {
      return (await getWithEtag(key))?.body ?? null;
    },
    async putText(key, body, putOpts = {}) {
      try {
        const res = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: putOpts.contentType ?? contentTypeFor(key),
            IfMatch: putOpts.ifMatch,
            IfNoneMatch: putOpts.ifNoneMatch,
          }),
        );
        return res.ETag ?? '';
      } catch (err) {
        if (isPreconditionFailed(err)) throw new PreconditionFailedError(key);
        throw err;
      }
    },
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const res = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const obj of res.Contents ?? []) if (obj.Key) keys.push(obj.Key);
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },
  };
}

/** Store for the bucket named by ARTIFACTS_BUCKET (set by the CloudFormation template). */
export function storeFromEnv(env: NodeJS.ProcessEnv = process.env): Store {
  const bucket = env.ARTIFACTS_BUCKET;
  if (!bucket) throw new Error('ARTIFACTS_BUCKET is not set');
  return createS3Store({ bucket });
}

function contentTypeFor(key: string): string {
  if (key.endsWith('.json')) return 'application/json';
  if (key.endsWith('.jsonl')) return 'application/x-ndjson';
  return 'text/plain; charset=utf-8';
}
