import fs from 'node:fs'
import path from 'node:path'
import { v2 as cloudinary } from 'cloudinary'
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'

export type Storage = { kind: 'local' | 's3' | 'cloudinary'; put(key: string, body: Buffer, mime: string): Promise<void>; get(key: string): Promise<Buffer>; del(key: string): Promise<void>; label?: string }

// ---------------- Cloudinary ----------------
/** Cloudinary credentials from CLOUDINARY_URL (cloudinary://KEY:SECRET@CLOUD) or from the three separate variables. */
export function cloudinaryConfig(env: NodeJS.ProcessEnv = process.env): { cloud: string; key: string; secret: string } | null {
  const u = env.CLOUDINARY_URL?.trim()
  if (u) { const m = u.match(/^cloudinary:\/\/([^:@\s]+):([^@\s]+)@([^/\s]+)/); if (m) return { key: m[1], secret: m[2], cloud: m[3] } }
  if (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET) return { cloud: env.CLOUDINARY_CLOUD_NAME.trim(), key: env.CLOUDINARY_API_KEY.trim(), secret: env.CLOUDINARY_API_SECRET.trim() }
  return null
}
/** The few Cloudinary calls RentFlow needs, so they can be replaced in tests. */
export type CloudSdk = { upload(body: Buffer, publicId: string): Promise<void>; urls(publicId: string): string[]; destroy(publicId: string): Promise<void> }
export function realCloudSdk(c: { cloud: string; key: string; secret: string }): CloudSdk {
  cloudinary.config({ cloud_name: c.cloud, api_key: c.key, api_secret: c.secret, secure: true })
  const opts = { resource_type: 'raw' as const, type: 'authenticated' as const }
  return {
    // "authenticated" means nobody can open the file from its address alone: every download needs a signature made with the API secret, which only this server has.
    upload: (body, publicId) => new Promise((resolve, reject) => { cloudinary.uploader.upload_stream({ ...opts, public_id: publicId, overwrite: false, use_filename: false, unique_filename: false }, err => (err ? reject(new Error(err.message ?? String(err))) : resolve())).end(body) }),
    urls: publicId => [cloudinary.url(publicId, { ...opts, sign_url: true, secure: true }), cloudinary.utils.private_download_url(publicId, '', { ...opts, expires_at: Math.floor(Date.now() / 1000) + 300 })],
    destroy: async publicId => { await cloudinary.uploader.destroy(publicId, { ...opts, invalidate: true }) },
  }
}
/** Files go to Cloudinary as private ("authenticated") raw files and are read back by this server, which first checks the person is allowed to see them. */
export function createCloudinaryStorage(sdk: CloudSdk, cloud: string, fetchFn: typeof fetch = fetch): Storage {
  const id = (k: string) => `rentflow/${k}`
  return {
    kind: 'cloudinary', label: cloud,
    async put(key, body) { await sdk.upload(body, id(key)) },
    async get(key) {
      let last = 'no address to try'
      for (const url of sdk.urls(id(key))) {
        try { const r = await fetchFn(url, { signal: AbortSignal.timeout(20000) }); if (r.ok) return Buffer.from(await r.arrayBuffer()); last = `Cloudinary answered ${r.status}` } catch (e) { last = (e as Error).message }
      }
      throw new Error(last)
    },
    async del(key) { await sdk.destroy(id(key)).catch(() => undefined) },
  }
}

// ---------------- choose where files go ----------------
/** Cloudinary if configured, otherwise S3-compatible storage if configured, otherwise a local folder.
 *  A local folder is NOT durable on hosts such as Render's free tier: files vanish when the service restarts. */
export function createStorage(): Storage {
  const e = process.env, cl = cloudinaryConfig(e)
  if (cl) return createCloudinaryStorage(realCloudSdk(cl), cl.cloud)
  if (e.S3_BUCKET && e.S3_ACCESS_KEY_ID && e.S3_SECRET_ACCESS_KEY) {
    const c = new S3Client({ region: e.S3_REGION || 'auto', endpoint: e.S3_ENDPOINT || undefined, forcePathStyle: true, credentials: { accessKeyId: e.S3_ACCESS_KEY_ID, secretAccessKey: e.S3_SECRET_ACCESS_KEY } })
    const Bucket = e.S3_BUCKET
    return {
      kind: 's3',
      async put(Key, Body, ContentType) { await c.send(new PutObjectCommand({ Bucket, Key, Body, ContentType })) },
      async get(Key) { const r = await c.send(new GetObjectCommand({ Bucket, Key })); return Buffer.from(await r.Body!.transformToByteArray()) },
      async del(Key) { await c.send(new DeleteObjectCommand({ Bucket, Key })) },
    }
  }
  const dir = path.resolve(e.UPLOAD_DIR ?? 'uploads')
  const file = (k: string) => { const p = path.resolve(dir, k); if (!p.startsWith(dir + path.sep)) throw new Error('Bad file key'); return p }
  return {
    kind: 'local',
    async put(key, body) { const p = file(key); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body) },
    async get(key) { return fs.readFileSync(file(key)) },
    async del(key) { fs.rmSync(file(key), { force: true }) },
  }
}
export const storageStatus = (s: Storage) => ({ kind: s.kind, durable: s.kind !== 'local', provider: s.kind === 'cloudinary' ? `Cloudinary (${s.label})` : s.kind === 's3' ? 'S3-compatible storage' : 'this server\'s disk',
  warning: s.kind === 'local' ? 'Files are stored on this server\'s own disk. On free hosting that disk is wiped when the service restarts. Set CLOUDINARY_URL (see the setup guide) before relying on documents.' : null })
