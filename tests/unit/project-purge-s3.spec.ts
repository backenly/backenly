/**
 * Project deletion removes every stored object, whichever route wrote it
 * (lib/projects/purge.ts, issue #593).
 *
 * The storage driver keeps files under `<projectId>/`, but signed upload and
 * multipart upload write straight to S3 under `projects/<projectId>/`. A purge
 * of `<projectId>/` alone left those files in the bucket after the project was
 * gone. This runs the real SDK against a small in-process S3-compatible server,
 * path style, as tests/unit/snapshot-store.spec.ts does, so the listing and the
 * DeleteObjects calls are the ones a bucket would receive.
 */
import type { IncomingMessage, Server, ServerResponse } from 'http'
import { Agent, createServer } from 'https'
import { S3Client } from '@aws-sdk/client-s3'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { AddressInfo } from 'net'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const BUCKET = 'files-test'
const PROJECT = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555555555555'

/** Keys as `/<bucket>/<key>`, the path-style request path. */
const objects = new Set<string>()
let server: Server
let s3: S3Client

function handle(req: IncomingMessage, res: ServerResponse, body: Buffer) {
  const [rawPath, query = ''] = (req.url ?? '').split('?')
  const params = new URLSearchParams(query)
  const bucketPath = `/${decodeURIComponent(rawPath).split('/')[1]}/`
  if (req.method === 'GET' && params.get('list-type') === '2') {
    const prefix = params.get('prefix') ?? ''
    const keys = [...objects]
      .filter((k) => k.startsWith(bucketPath + prefix))
      .map((k) => k.slice(bucketPath.length))
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    res.end(
      `<ListBucketResult><Name>${BUCKET}</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount>` +
        `<IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`
    )
    return
  }
  if (req.method === 'POST' && params.has('delete')) {
    for (const m of body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)) objects.delete(bucketPath + m[1])
    res.writeHead(200, { 'Content-Type': 'application/xml' }).end('<DeleteResult></DeleteResult>')
    return
  }
  res.writeHead(400).end()
}

jest.mock('@/lib/services/s3-config', () => ({
  isS3Configured: () => true,
  s3LocationFor: () => ({ client: s3, bucket: BUCKET, local: true }),
}))

let purge: typeof import('@/lib/projects/purge')
const dir = mkdtempSync(join(tmpdir(), 'purge-s3-'))

beforeAll(async () => {
  // HTTPS for the same reason as snapshot-store.spec.ts: for an http: endpoint
  // the SDK loads node:http with a dynamic import() that Jest cannot perform.
  const key = join(dir, 'k.pem')
  const cert = join(dir, 'c.pem')
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
    { stdio: 'ignore' }
  )
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => handle(req, res, Buffer.concat(chunks)))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  s3 = new S3Client({
    endpoint: `https://127.0.0.1:${port}`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test-secret' },
    requestHandler: new NodeHttpHandler({ httpsAgent: new Agent({ ca: readFileSync(cert) }) }),
  })
  process.env.BACKUP_DIR = join(dir, 'backups')
  process.env.STORAGE_DIR = join(dir, 'storage')
  delete process.env.BACKUP_S3_BUCKET
  purge = require('@/lib/projects/purge')
})

afterAll(async () => {
  s3?.destroy()
  await new Promise<void>((r) => server.close(() => r()))
})

beforeEach(() => objects.clear())

const put = (key: string) => objects.add(`/${BUCKET}/${key}`)

describe('purgeProjectExternals on S3', () => {
  it('removes driver files, signed uploads and multipart uploads, and nothing of another project', async () => {
    put(`${PROJECT}/bucket-1/file-1-abc.jpg`)
    put(`projects/${PROJECT}/buckets/videos/up_1/clip.mp4`)
    put(`projects/${PROJECT}/buckets/videos/up_2/part.mov`)
    put(`${OTHER}/bucket-1/keep.jpg`)
    put(`projects/${OTHER}/buckets/videos/up_3/keep.mp4`)

    const report = await purge.purgeProjectExternals(PROJECT, { storageDriver: 's3' })

    expect(report.storage).toBe('purged')
    expect(report.objectsDeleted).toBe(3)
    expect([...objects].sort()).toEqual([
      `/${BUCKET}/${OTHER}/bucket-1/keep.jpg`,
      `/${BUCKET}/projects/${OTHER}/buckets/videos/up_3/keep.mp4`,
    ])
  })

  it('counts a project whose only files came through a direct upload as purged', async () => {
    put(`projects/${PROJECT}/buckets/videos/up_1/clip.mp4`)

    const report = await purge.purgeProjectExternals(PROJECT, { storageDriver: 's3' })

    expect(report.storage).toBe('purged')
    expect(report.objectsDeleted).toBe(1)
    expect(objects.size).toBe(0)
  })

  it('reports an already empty project as alreadyAbsent on a second run', async () => {
    put(`projects/${PROJECT}/buckets/videos/up_1/clip.mp4`)
    await purge.purgeProjectExternals(PROJECT, { storageDriver: 's3' })

    await expect(purge.purgeProjectExternals(PROJECT, { storageDriver: 's3' })).resolves.toMatchObject({
      storage: 'alreadyAbsent',
      objectsDeleted: 0,
    })
    expect(objects.size).toBe(0)
  })
})
