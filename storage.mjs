// File storage for the schedule queue, on Cloudflare R2 (S3-compatible). The bucket is private:
// every request is signed, and Instagram gets a temporary signed link to fetch a video.
//
// Settings: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET (default s2m-poster).
// R2_ENDPOINT overrides the address (used for local testing).
//
// Free tier per month: 1 million writes/lists, 10 million reads, 10 GB. The scheduler lists the
// queue every 10 minutes, about 4,500 lists a month.

import { AwsClient } from 'aws4fetch'

export const R2_KEYS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']
export const storageReady = (env) => R2_KEYS.every((k) => env[k])

function client(env) {
  if (!storageReady(env)) throw new Error('Cloudflare R2 is not set up. Add the R2 keys in Settings.')
  const endpoint = env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
  return {
    aws: new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto', retries: 3 }),
    base: `${endpoint}/${env.R2_BUCKET || 's2m-poster'}`,
  }
}

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m && unescape(m[1]) }

async function fail(res, what) {
  const xml = await res.text().catch(() => '')
  throw new Error(`Cloudflare R2 could not ${what}: ${tag(xml, 'Message') ?? 'no details'} (HTTP ${res.status})`)
}

export async function putFile(env, key, body, contentType) {
  const { aws, base } = client(env)
  const res = await aws.fetch(`${base}/${key}`, { method: 'PUT', body, headers: { 'Content-Type': contentType } })
  if (!res.ok) await fail(res, `save ${key}`)
}

// Returns null only when the file doesn't exist. Any other problem is an error.
export async function getFile(env, key) {
  const { aws, base } = client(env)
  const res = await aws.fetch(`${base}/${key}`, { cache: 'no-store' })
  if (res.status === 404 && !(await res.clone().text()).includes('NoSuchBucket')) return null
  if (!res.ok) await fail(res, `read ${key}`)
  return Buffer.from(await res.arrayBuffer())
}

export async function deleteFile(env, key) {
  const { aws, base } = client(env)
  const res = await aws.fetch(`${base}/${key}`, { method: 'DELETE' })
  if (!res.ok && res.status !== 404) await fail(res, `delete ${key}`)
}

export async function listFiles(env, prefix) {
  const { aws, base } = client(env), keys = []
  let token
  do {
    const u = new URL(base)
    u.searchParams.set('list-type', '2'); u.searchParams.set('prefix', prefix)
    if (token) u.searchParams.set('continuation-token', token)
    const res = await aws.fetch(u.toString(), { cache: 'no-store' })
    if (!res.ok) await fail(res, 'list the queue')
    const xml = await res.text()
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) keys.push(tag(m[1], 'Key'))
    token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : null
  } while (token)
  return keys
}

// A link that lets anyone who has it download one file until it expires.
export async function temporaryLink(env, key, seconds = 3600) {
  const { aws, base } = client(env)
  const u = new URL(`${base}/${key}`); u.searchParams.set('X-Amz-Expires', String(seconds))
  return (await aws.sign(u.toString(), { aws: { signQuery: true } })).url
}
