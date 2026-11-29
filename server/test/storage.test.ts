import test from 'node:test'
import assert from 'node:assert/strict'
import { cloudinaryConfig, createCloudinaryStorage, createStorage, realCloudSdk, storageStatus, type CloudSdk } from '../src/storage.js'

test('Cloudinary settings are read from CLOUDINARY_URL or from three separate variables', () => {
  assert.deepEqual(cloudinaryConfig({ CLOUDINARY_URL: 'cloudinary://123456:abc_DEF-ghi@my-cloud' } as any), { key: '123456', secret: 'abc_DEF-ghi', cloud: 'my-cloud' })
  assert.deepEqual(cloudinaryConfig({ CLOUDINARY_CLOUD_NAME: 'c', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' } as any), { cloud: 'c', key: 'k', secret: 's' })
  assert.equal(cloudinaryConfig({ CLOUDINARY_URL: 'not-a-url' } as any), null); assert.equal(cloudinaryConfig({} as any), null)
})
test('Cloudinary is chosen when configured, and reported as durable storage', () => {
  const save = { ...process.env }; try {
    process.env.CLOUDINARY_URL = 'cloudinary://111:secret@demo'; const s = createStorage(); assert.equal(s.kind, 'cloudinary'); const st = storageStatus(s); assert.equal(st.durable, true); assert.equal(st.warning, null); assert.match(st.provider, /Cloudinary \(demo\)/)
    delete process.env.CLOUDINARY_URL; const l = createStorage(); assert.equal(l.kind, 'local'); assert.equal(storageStatus(l).durable, false); assert.match(storageStatus(l).warning!, /CLOUDINARY_URL/)
  } finally { for (const k of Object.keys(process.env)) if (!(k in save)) delete process.env[k]; Object.assign(process.env, save) }
})
test('the real Cloudinary library makes signed, private (authenticated) addresses for files, without any network call', () => {
  const urls = realCloudSdk({ cloud: 'demo', key: '123', secret: 'topsecret' }).urls('rentflow/acc/file1')
  assert.match(urls[0], /^https:\/\/res\.cloudinary\.com\/demo\/raw\/authenticated\/s--[\w-]{8}--\/.*rentflow\/acc\/file1/)   // a signature is part of the address
  assert.match(urls[1], /api\.cloudinary\.com\/v1_1\/demo\/raw\/download\?/); assert.ok(urls[1].includes('signature=')); assert.ok(!urls.join().includes('topsecret'))
})
test('storing, reading back (with a second address if the first is refused) and deleting', async () => {
  const calls: string[] = []; const files = new Map<string, Buffer>()
  const sdk: CloudSdk = { async upload(b, id) { calls.push('up ' + id); files.set(id, b) }, urls: id => ['https://one/' + id, 'https://two/' + id], async destroy(id) { calls.push('del ' + id); if (!files.delete(id)) throw new Error('not found') } }
  const fetchFn = (async (u: string) => { const id = u.replace(/^https:\/\/(one|two)\//, ''); if (u.startsWith('https://one/')) return new Response('denied', { status: 401 }); const b = files.get(id); return b ? new Response(new Uint8Array(b)) : new Response('', { status: 404 }) }) as any
  const s = createCloudinaryStorage(sdk, 'demo', fetchFn)
  await s.put('acc1/doc1', Buffer.from('hello pdf'), 'application/pdf'); assert.deepEqual(calls, ['up rentflow/acc1/doc1'])
  assert.equal((await s.get('acc1/doc1')).toString(), 'hello pdf')
  await assert.rejects(() => s.get('acc1/missing'), /404/)
  await s.del('acc1/doc1'); await s.del('acc1/doc1'); assert.equal(files.size, 0)           // deleting twice does not fail
})
