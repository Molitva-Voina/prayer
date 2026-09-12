const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { recordDependencyError, recordOperationalMetric } = require('../../middleware/metrics');

const allowedKey = (key) => typeof key === 'string' && /^(?:tmp|covers)\/[a-zA-Z0-9/_-]+(?:\.webp)?$/.test(key);

function s3Client(endpoint) {
  return new S3Client({
    endpoint,
    region: settings.runtime.s3Region,
    forcePathStyle: settings.runtime.s3ForcePathStyle,
    credentials: {
      accessKeyId: settings.runtime.s3AccessKey,
      secretAccessKey: settings.runtime.s3SecretKey,
    },
  });
}

class StorageAdapter {
  constructor() {
    this.root = path.resolve(process.cwd(), settings.runtime.storageDir);
    this.internalClient = null;
    this.publicClient = null;
  }

  internal() {
    this.internalClient ??= s3Client(settings.runtime.s3InternalEndpoint);
    return this.internalClient;
  }

  public() {
    this.publicClient ??= s3Client(settings.runtime.s3PublicEndpoint);
    return this.publicClient;
  }

  temporaryKey() {
    return `tmp/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}`;
  }

  coverKey() {
    return `covers/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.webp`;
  }

  async put(buffer, mimeType, key = this.coverKey()) {
    if (!allowedKey(key)) throw new Error('Unsafe storage key');
    if (settings.runtime.storageMode === 's3') {
      try {
        await this.internal().send(
          new PutObjectCommand({
            Bucket: settings.runtime.s3Bucket,
            Key: key,
            Body: buffer,
            ContentType: mimeType,
            ContentLength: buffer.length,
            Metadata: { owner: 'prayer', purpose: key.startsWith('tmp/') ? 'cover-upload' : 'cover' },
          }),
        );
        return key;
      } catch {
        recordDependencyError('storage');
        recordOperationalMetric('upload_errors');
        throw errors.unavailable('STORAGE_UNAVAILABLE', 'Хранилище временно недоступно');
      }
    }
    if (settings.runtime.storageMode === 'http') return this.putHttp(buffer, mimeType);
    const destination = path.resolve(this.root, key);
    if (!destination.startsWith(`${this.root}${path.sep}`)) throw new Error('Unsafe storage key');
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, buffer, { flag: 'wx' });
    return key.replaceAll('\\', '/');
  }

  async putHttp(buffer, mimeType) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.integrations.timeoutMs);
    try {
      const response = await fetch(new URL('/internal/v1/objects', settings.runtime.storageUrl), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${settings.runtime.storageToken}`,
          'content-type': mimeType,
          'content-length': String(buffer.length),
          'x-object-purpose': 'prayer-cover',
        },
        body: buffer,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.data?.storageKey) throw new Error('storage upload failed');
      return payload.data.storageKey;
    } catch {
      recordDependencyError('storage');
      throw errors.unavailable('STORAGE_UNAVAILABLE', 'Хранилище временно недоступно');
    } finally {
      clearTimeout(timer);
    }
  }

  async createUploadUrl(key, mimeType, byteSize, ttlSeconds) {
    if (settings.runtime.storageMode !== 's3') {
      throw errors.unavailable('STORAGE_UPLOAD_UNAVAILABLE', 'Прямая загрузка доступна только через S3');
    }
    if (!allowedKey(key) || !key.startsWith('tmp/')) throw new Error('Unsafe temporary storage key');
    const command = new PutObjectCommand({
      Bucket: settings.runtime.s3Bucket,
      Key: key,
      ContentType: mimeType,
      ContentLength: byteSize,
    });
    const url = await getSignedUrl(this.public(), command, { expiresIn: ttlSeconds });
    return { url, expiresAt: new Date(Date.now() + ttlSeconds * 1000) };
  }

  async head(key) {
    if (!allowedKey(key)) throw new Error('Unsafe storage key');
    const value = await this.internal().send(new HeadObjectCommand({ Bucket: settings.runtime.s3Bucket, Key: key }));
    return {
      byteSize: Number(value.ContentLength ?? 0),
      mimeType: value.ContentType ?? 'application/octet-stream',
    };
  }

  async get(key) {
    if (!allowedKey(key)) throw new Error('Unsafe storage key');
    const value = await this.internal().send(new GetObjectCommand({ Bucket: settings.runtime.s3Bucket, Key: key }));
    return Buffer.from(await value.Body.transformToByteArray());
  }

  async remove(key) {
    if (!allowedKey(key)) return;
    if (settings.runtime.storageMode === 's3') {
      await this.internal().send(new DeleteObjectCommand({ Bucket: settings.runtime.s3Bucket, Key: key }));
      return;
    }
    if (settings.runtime.storageMode === 'http') {
      const response = await fetch(
        new URL(`/internal/v1/objects/${encodeURIComponent(key)}`, settings.runtime.storageUrl),
        { method: 'DELETE', headers: { authorization: `Bearer ${settings.runtime.storageToken}` } },
      );
      if (!response.ok && response.status !== 404) throw errors.unavailable('STORAGE_UNAVAILABLE');
      return;
    }
    const file = path.resolve(this.root, key);
    if (file.startsWith(`${this.root}${path.sep}`)) await fs.rm(file, { force: true });
  }

  async signedUrl(key, ttlSeconds) {
    if (!allowedKey(key)) throw errors.notFound();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    if (settings.runtime.storageMode === 's3') {
      const url = await getSignedUrl(
        this.public(),
        new GetObjectCommand({ Bucket: settings.runtime.s3Bucket, Key: key }),
        { expiresIn: ttlSeconds },
      );
      return { url, expiresAt };
    }
    if (settings.runtime.storageMode === 'local') {
      const expires = Math.floor(expiresAt.valueOf() / 1000);
      const secret = settings.callbacks.mediaSecret || 'development-storage-secret';
      const signature = crypto.createHmac('sha256', secret).update(`${key}.${expires}`).digest('hex');
      return {
        url: new URL(
          `/internal-assets?key=${encodeURIComponent(key)}&expires=${expires}&signature=${signature}`,
          settings.api.publicBaseUrl,
        ).toString(),
        expiresAt,
      };
    }
    throw errors.unavailable('STORAGE_UNAVAILABLE', 'Хранилище не настроено');
  }

  async health() {
    if (settings.runtime.storageMode === 'local') {
      try {
        await fs.mkdir(this.root, { recursive: true });
        await fs.access(this.root);
        return true;
      } catch {
        return false;
      }
    }
    if (settings.runtime.storageMode !== 's3') return false;
    try {
      await this.internal().send(new HeadBucketCommand({ Bucket: settings.runtime.s3Bucket }));
      return true;
    } catch {
      return false;
    }
  }

  async readSigned(key, expires, signature) {
    if (settings.runtime.storageMode !== 'local') throw errors.notFound();
    const expiry = Number(expires);
    if (!Number.isInteger(expiry) || expiry < Date.now() / 1000)
      throw errors.forbidden('LINK_EXPIRED', 'Ссылка истекла');
    const secret = settings.callbacks.mediaSecret || 'development-storage-secret';
    const expected = crypto.createHmac('sha256', secret).update(`${key}.${expiry}`).digest('hex');
    if (
      typeof signature !== 'string' ||
      signature.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    )
      throw errors.forbidden();
    const file = path.resolve(this.root, key);
    if (!file.startsWith(`${this.root}${path.sep}`)) throw errors.notFound();
    return fs.readFile(file);
  }

  destroy() {
    this.internalClient?.destroy();
    if (this.publicClient !== this.internalClient) this.publicClient?.destroy();
  }
}

module.exports = { StorageAdapter, storage: new StorageAdapter(), allowedKey };
