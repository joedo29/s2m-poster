// Posting to Facebook (Page Reel), Instagram (Reel), YouTube (Short) and TikTok, plus the cloud
// schedule queue. Shared by server.mjs (on the Mac) and runner.mjs (GitHub Actions).
//
// Every function takes the settings as `env`: META_ACCESS_TOKEN, META_PAGE_ID, META_IG_USER_ID,
// GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, YT_REFRESH_TOKEN, BLOB_READ_WRITE_TOKEN,
// TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, TIKTOK_TOKEN_KEY.

import { put, del, list } from '@vercel/blob'
import crypto from 'node:crypto'

export const GRAPH = 'https://graph.facebook.com/v23.0'
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------- Meta (Facebook + Instagram)
export async function graph(method, p, params = {}) {
  const url = new URL(`${GRAPH}/${p}`)
  const opts = { method }
  if (method === 'GET' || method === 'DELETE') for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  else opts.body = new URLSearchParams(params)
  const res = await fetch(url, opts)
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.error) throw new Error(metaError(json.error) ?? `HTTP ${res.status}`)
  return json
}
const metaError = (e) => e && `${e.message}${e.code ? ` (code ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ''})` : ''}`

async function pageToken(env) {
  // A Page token is needed to post to the Page. Swap the user token for it; if the saved
  // token is already a Page token, Graph returns an error and we use it as-is.
  try {
    const r = await graph('GET', env.META_PAGE_ID, { fields: 'access_token,name', access_token: env.META_ACCESS_TOKEN })
    return r.access_token ?? env.META_ACCESS_TOKEN
  } catch { return env.META_ACCESS_TOKEN }
}

async function rupload(url, token, buf) {
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(buf.length) }, body: buf })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.error || json.debug_info) throw new Error(metaError(json.error) ?? json.debug_info?.message ?? `upload HTTP ${res.status}`)
  return json
}

// ctx = { env, text, log, buf, test, videoUrl? }
export async function postFacebook({ env, text, log, buf, test }) {
  if (!env.META_ACCESS_TOKEN) throw new Error('No Meta token saved. Add it in Settings.')
  const pt = await pageToken(env)
  log('Starting Reel upload')
  const start = await graph('POST', `${env.META_PAGE_ID}/video_reels`, { upload_phase: 'start', access_token: pt })
  log(`Uploading ${(buf.length / 1e6).toFixed(1)} MB`)
  await rupload(start.upload_url ?? `https://rupload.facebook.com/video-upload/v23.0/${start.video_id}`, pt, buf)
  log(test ? 'Saving as a draft (test run)' : 'Publishing')
  await graph('POST', `${env.META_PAGE_ID}/video_reels`, {
    upload_phase: 'finish', video_id: start.video_id, video_state: test ? 'DRAFT' : 'PUBLISHED',
    description: text.description ?? '', access_token: pt,
  })
  // Wait for Facebook to process it so we can report a real result.
  for (let i = 0; i < 60; i++) {
    const s = await graph('GET', start.video_id, { fields: 'status', access_token: pt }).catch(() => null)
    const st = s?.status
    if (st?.video_status === 'error' || st?.processing_phase?.status === 'error') throw new Error(st?.processing_phase?.errors?.[0]?.message ?? 'Facebook could not process the video')
    if (st && st.uploading_phase?.status === 'complete' && st.processing_phase?.status === 'complete') break
    if (i % 4 === 0) log(`Facebook is processing… (${st?.video_status ?? 'waiting'})`)
    await sleep(5000)
  }
  if (test) {
    await graph('DELETE', start.video_id, { access_token: pt }).then(() => log('Test draft deleted')).catch((e) => log(`Could not delete the test draft: ${e.message}`))
    return { id: start.video_id, url: null, note: 'Upload and processing worked. Nothing was published.' }
  }
  return { id: start.video_id, url: `https://www.facebook.com/reel/${start.video_id}` }
}

// Instagram rejects direct uploads longer than ~30 s, but accepts a public video_url. Scheduled
// posts already have one (the queued copy on Vercel Blob); "Post now" hosts a temporary copy.
export async function postInstagram({ env, text, log, buf, test, videoUrl }) {
  if (!env.META_ACCESS_TOKEN) throw new Error('No Meta token saved. Add it in Settings.')
  if (!env.BLOB_READ_WRITE_TOKEN) throw new Error('No Vercel Blob token saved. Add it in Settings (Instagram needs it to fetch videos longer than ~30 s).')
  const ut = env.META_ACCESS_TOKEN
  let temp = null
  if (!videoUrl) {
    log(`Hosting ${(buf.length / 1e6).toFixed(1)} MB on Vercel Blob for Instagram to fetch`)
    temp = await put(`instagram/${crypto.randomUUID()}.mp4`, buf, {
      access: 'public', contentType: 'video/mp4', token: env.BLOB_READ_WRITE_TOKEN, multipart: buf.length > 8e6,
    })
    videoUrl = temp.url
  }
  try {
    log('Creating Reel container')
    const c = await graph('POST', `${env.META_IG_USER_ID}/media`, {
      media_type: 'REELS', video_url: videoUrl, caption: text.caption ?? '', share_to_feed: 'true', access_token: ut,
    })
    for (let i = 0; ; i++) {
      const s = await graph('GET', c.id, { fields: 'status_code,status', access_token: ut })
      if (s.status_code === 'FINISHED') break
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram processing failed: ${s.status ?? s.status_code}`)
      if (i >= 72) throw new Error('Instagram is still processing after 6 minutes. Try again later.')
      if (i % 3 === 0) log(`Instagram is processing… (${s.status_code})`)
      await sleep(5000)
    }
    if (test) return { id: c.id, url: null, note: 'Fetch and processing worked. Not published (Instagram discards it after 24 hours).' }
    log('Publishing')
    const pub = await graph('POST', `${env.META_IG_USER_ID}/media_publish`, { creation_id: c.id, access_token: ut })
    const link = await graph('GET', pub.id, { fields: 'permalink', access_token: ut }).catch(() => ({}))
    return { id: pub.id, url: link.permalink ?? null }
  } finally {
    if (temp) await del(temp.url, { token: env.BLOB_READ_WRITE_TOKEN }).then(() => log('Temporary hosted copy deleted'))
      .catch((e) => log(`Could not delete the hosted copy (${e.message}); remove it in Vercel → Storage → s2m-poster`))
  }
}

// ---------------------------------------------------------------- YouTube
const ytCache = { token: null, exp: 0, for: null }
export async function ytAccessToken(env) {
  if (!env.YT_REFRESH_TOKEN) throw new Error('YouTube is not connected. Use "Connect YouTube" in Settings.')
  if (ytCache.for === env.YT_REFRESH_TOKEN && ytCache.exp > Date.now() + 60_000) return ytCache.token
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: env.YT_REFRESH_TOKEN, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
  })
  const j = await res.json()
  if (!res.ok) throw new Error(`YouTube login expired (${j.error_description ?? j.error}). Reconnect YouTube in Settings.`)
  Object.assign(ytCache, { token: j.access_token, exp: Date.now() + j.expires_in * 1000, for: env.YT_REFRESH_TOKEN })
  return j.access_token
}

export async function ytChannel(env) {
  const at = await ytAccessToken(env)
  const r = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: `Bearer ${at}` } })
  const j = await r.json()
  if (!r.ok) throw new Error(j.error?.message ?? `HTTP ${r.status}`)
  return j.items?.[0]?.snippet?.title ?? '(no channel)'
}

export async function postYouTube({ env, text, log, buf, test }) {
  if (test) {
    log('Checking the YouTube login (test run uploads nothing)')
    const ch = await ytChannel(env)
    return { id: null, url: null, note: `Connected to "${ch}". Nothing was uploaded.` }
  }
  const at = await ytAccessToken(env)
  const meta = {
    snippet: { title: text.title, description: text.description ?? '', categoryId: '22' },
    status: { privacyStatus: text.privacy ?? 'private', selfDeclaredMadeForKids: false },
  }
  log('Starting upload')
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(buf.length) },
    body: JSON.stringify(meta),
  })
  if (!init.ok) throw new Error((await init.json().catch(() => ({}))).error?.message ?? `HTTP ${init.status}`)
  log(`Uploading ${(buf.length / 1e6).toFixed(1)} MB`)
  const up = await fetch(init.headers.get('location'), { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: buf })
  const v = await up.json().catch(() => ({}))
  if (!up.ok) throw new Error(v.error?.message ?? `HTTP ${up.status}`)
  const privacy = v.status?.privacyStatus
  const note = privacy !== meta.status.privacyStatus
    ? `YouTube set it to ${privacy}. Until Google verifies the app, uploads stay private: switch it in YouTube Studio.`
    : `Uploaded as ${privacy}.`
  return { id: v.id, url: `https://youtube.com/shorts/${v.id}`, note }
}

// ---------------------------------------------------------------- TikTok
// Login: Login Kit for Desktop (PKCE, 127.0.0.1 redirect). TikTok replaces the refresh token on
// every refresh, and both this Mac and the cloud runner need the current one, so the login is
// kept AES-256-GCM encrypted in the Blob store (tokens/tiktok.enc). The key (TIKTOK_TOKEN_KEY)
// lives only in tools/poster/.env and the repo's encrypted secrets.
const TT_API = 'https://open.tiktokapis.com/v2'
const TT_TOKEN_PATH = 'tokens/tiktok.enc'

function ttKey(env) {
  if (!env.TIKTOK_TOKEN_KEY) throw new Error('TikTok is not connected. Use "Connect TikTok" in Settings.')
  return Buffer.from(env.TIKTOK_TOKEN_KEY, 'hex')
}
export async function saveTikTokLogin(env, login) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', ttKey(env), iv)
  const body = Buffer.concat([iv, c.update(JSON.stringify(login), 'utf8'), c.final(), c.getAuthTag()])
  await put(TT_TOKEN_PATH, body, { ...blobOpts(env, 'application/octet-stream') })
}
export async function loadTikTokLogin(env) {
  const key = ttKey(env)
  const r = await list({ token: env.BLOB_READ_WRITE_TOKEN, prefix: TT_TOKEN_PATH, limit: 1 })
  if (!r.blobs.length) throw new Error('TikTok is not connected. Use "Connect TikTok" in Settings.')
  const res = await fetch(r.blobs[0].url + '?v=' + Date.now(), { cache: 'no-store' })
  const buf = Buffer.from(await res.arrayBuffer())
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
  d.setAuthTag(buf.subarray(buf.length - 16))
  return JSON.parse(Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8'))
}
export async function deleteTikTokLogin(env) {
  const r = await list({ token: env.BLOB_READ_WRITE_TOKEN, prefix: TT_TOKEN_PATH, limit: 1 })
  if (r.blobs.length) await del(r.blobs[0].url, { token: env.BLOB_READ_WRITE_TOKEN })
}

async function ttToken(env, form) {
  const res = await fetch(TT_API + '/oauth/token/', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: env.TIKTOK_CLIENT_KEY, client_secret: env.TIKTOK_CLIENT_SECRET, ...form }),
  })
  const j = await res.json().catch(() => ({}))
  if (!res.ok || j.error || !j.access_token) throw new Error(j.error_description || j.error || 'TikTok token request failed (HTTP ' + res.status + ')')
  return {
    open_id: j.open_id, scope: j.scope, access_token: j.access_token, refresh_token: j.refresh_token,
    expires_at: Date.now() + j.expires_in * 1000, refresh_expires_at: Date.now() + j.refresh_expires_in * 1000,
  }
}
// PKCE: TikTok's desktop flow uses the hex-encoded SHA-256 of the verifier as the challenge.
export function tiktokAuthUrl(env, redirectUri, state, verifier) {
  const u = new URL('https://www.tiktok.com/v2/auth/authorize/')
  Object.entries({
    client_key: env.TIKTOK_CLIENT_KEY, scope: 'user.info.basic,video.publish', response_type: 'code', redirect_uri: redirectUri, state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('hex'), code_challenge_method: 'S256',
  }).forEach(([k, v]) => u.searchParams.set(k, v))
  return u.toString()
}
export async function tiktokExchangeCode(env, code, redirectUri, verifier) {
  const login = await ttToken(env, { code, grant_type: 'authorization_code', redirect_uri: redirectUri, code_verifier: verifier })
  await saveTikTokLogin(env, login)
  return login
}
async function ttAccessToken(env) {
  const login = await loadTikTokLogin(env)
  if (login.expires_at > Date.now() + 5 * 60_000) return login.access_token
  if (login.refresh_expires_at < Date.now()) throw new Error('TikTok login expired. Reconnect TikTok in Settings.')
  const fresh = await ttToken(env, { grant_type: 'refresh_token', refresh_token: login.refresh_token })
  await saveTikTokLogin(env, fresh)
  return fresh.access_token
}
async function tt(env, path, body, method = 'POST') {
  const at = await ttAccessToken(env)
  const res = await fetch(TT_API + path, {
    method, headers: { Authorization: 'Bearer ' + at, 'Content-Type': 'application/json; charset=UTF-8' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  })
  const j = await res.json().catch(() => ({}))
  if (j.error && j.error.code !== 'ok') throw new Error(TT_ERRORS[j.error.code] ?? (j.error.message || j.error.code))
  if (!res.ok) throw new Error('TikTok HTTP ' + res.status)
  return j.data
}
const TT_ERRORS = {
  unaudited_client_can_only_post_to_private_accounts: 'Until TikTok approves the app, your TikTok account must be set to Private to post.',
  spam_risk_too_many_posts: 'TikTok says this account has hit its daily posting limit. Try again tomorrow.',
  spam_risk_user_banned_from_posting: 'TikTok has blocked this account from posting through apps right now.',
  reached_active_user_cap: "TikTok's daily limit for this app's users was reached. Try again tomorrow.",
  access_token_invalid: 'TikTok login expired. Reconnect TikTok in Settings.',
  scope_not_authorized: 'TikTok did not grant posting permission. Reconnect TikTok in Settings and allow posting.',
  privacy_level_option_mismatch: 'That privacy choice is not allowed for this account. Pick another one.',
}

// Login Kit (user.info.basic): who is connected.
export async function tiktokUser(env) {
  const d = await tt(env, '/user/info/?fields=open_id,avatar_url,display_name', null, 'GET')
  return d.user
}
// Must be called each time the posting panel is shown (TikTok's content-sharing rules).
export async function tiktokCreatorInfo(env) {
  return tt(env, '/post/publish/creator_info/query/', {})
}

// Direct Post with FILE_UPLOAD. text = { caption, privacy_level, allow_comment, allow_duet,
// allow_stitch, brand_organic, brand_content }, all chosen by the creator in the panel.
export async function postTikTok({ env, text, log, buf, test }) {
  log('Checking the TikTok account')
  const info = await tiktokCreatorInfo(env)
  if (!info.privacy_level_options?.includes(text.privacy_level)) throw new Error('Pick who can see the video (TikTok privacy). The choices come from your account.')
  if (text.brand_content && text.privacy_level === 'SELF_ONLY') throw new Error('Branded content cannot be posted as "Only me".')
  if (test) return { id: null, url: null, note: 'Connected to @' + info.creator_username + '. Nothing was uploaded.' }
  const MB = 1024 * 1024
  const chunk = buf.length <= 64 * MB ? buf.length : 10 * MB // one piece up to 64 MB (TikTok max per piece)
  const count = Math.max(1, Math.floor(buf.length / chunk))
  log('Starting the upload')
  const init = await tt(env, '/post/publish/video/init/', {
    post_info: {
      title: text.caption ?? '', privacy_level: text.privacy_level,
      disable_comment: !text.allow_comment || !!info.comment_disabled,
      disable_duet: !text.allow_duet || !!info.duet_disabled,
      disable_stitch: !text.allow_stitch || !!info.stitch_disabled,
      brand_organic_toggle: !!text.brand_organic, brand_content_toggle: !!text.brand_content,
      video_cover_timestamp_ms: 1000,
    },
    source_info: { source: 'FILE_UPLOAD', video_size: buf.length, chunk_size: chunk, total_chunk_count: count },
  })
  for (let i = 0; i < count; i++) {
    const start = i * chunk, end = i === count - 1 ? buf.length : start + chunk
    log('Uploading ' + (count > 1 ? 'part ' + (i + 1) + ' of ' + count + ', ' : '') + ((end - start) / 1e6).toFixed(1) + ' MB')
    const r = await fetch(init.upload_url, {
      method: 'PUT', body: buf.subarray(start, end),
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(end - start), 'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + buf.length },
    })
    if (!r.ok) throw new Error('TikTok upload failed (HTTP ' + r.status + ')')
  }
  for (let i = 0; ; i++) {
    const s = await tt(env, '/post/publish/status/fetch/', { publish_id: init.publish_id })
    if (s.status === 'PUBLISH_COMPLETE') {
      const id = s.publicaly_available_post_id?.[0]
      const priv = text.privacy_level === 'SELF_ONLY'
      return {
        id: id ? String(id) : init.publish_id,
        url: id ? 'https://www.tiktok.com/@' + info.creator_username + '/video/' + id : null,
        note: priv ? 'Posted as "Only me". It is on your TikTok profile, visible only to you.' : 'Posted. TikTok can take a few minutes before it shows on your profile.',
      }
    }
    if (s.status === 'FAILED') throw new Error('TikTok could not post it: ' + (s.fail_reason ?? 'unknown reason'))
    if (i >= 72) throw new Error('TikTok is still processing after 6 minutes. Check your TikTok profile before posting again.')
    if (i % 3 === 0) log('TikTok is processing… (' + s.status + ')')
    await sleep(5000)
  }
}

export const POSTERS = { facebook: postFacebook, instagram: postInstagram, youtube: postYouTube, tiktok: postTikTok }

// ---------------------------------------------------------------- cloud schedule queue
// Each scheduled post is two files in the Blob store: schedule/<id>.mp4 (the video, deleted after
// posting) and schedule/<id>.json (captions, time, state, results). The id is a random UUID, so the
// public URLs can't be guessed; listing the store needs the token.
const blobOpts = (env, contentType) => ({
  access: 'public', token: env.BLOB_READ_WRITE_TOKEN, contentType, addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60,
})

export async function saveSchedule(env, job) {
  job.updated = new Date().toISOString()
  const r = await put(`schedule/${job.id}.json`, JSON.stringify(job, null, 2), blobOpts(env, 'application/json'))
  return r.url
}

export async function uploadScheduledVideo(env, id, buf) {
  const r = await put(`schedule/${id}.mp4`, buf, { ...blobOpts(env, 'video/mp4'), multipart: buf.length > 8e6 })
  return r.url
}

export async function listSchedules(env) {
  const out = []
  let cursor
  do {
    const r = await list({ token: env.BLOB_READ_WRITE_TOKEN, prefix: 'schedule/', cursor, limit: 1000 })
    for (const b of r.blobs.filter((b) => b.pathname.endsWith('.json'))) {
      // Skip the CDN cache so a just-updated state is seen.
      const res = await fetch(`${b.url}?v=${Date.now()}`, { cache: 'no-store' })
      if (res.ok) out.push({ ...(await res.json()), jsonUrl: b.url })
    }
    cursor = r.hasMore ? r.cursor : undefined
  } while (cursor)
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

export async function deleteSchedule(env, job) {
  await del([job.videoUrl, job.jsonUrl].filter(Boolean), { token: env.BLOB_READ_WRITE_TOKEN })
}
