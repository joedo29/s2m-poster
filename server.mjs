#!/usr/bin/env node
// S2M Poster — pick a video from S2M Studio/Video, write a title/caption per platform,
// and post it to Facebook (Page Reel), Instagram (Reel) and YouTube (Short) in one click.
//
//   node "tools/poster/server.mjs"      then open http://127.0.0.1:4747
//
// Runs only on this Mac (listens on 127.0.0.1). Tokens live in tools/poster/.env,
// the YouTube login in tools/poster/youtube-token.json, the post history in posts.json.
// The posting code is in platforms.mjs. "Schedule" queues the video on Cloudflare R2 and the
// cloud runner (runner.mjs on GitHub Actions, repo joedo29/s2m-poster) posts it at the set time,
// even with this Mac off. Saving Settings copies the tokens to that repo's encrypted secrets.

import { listFiles, storageReady } from './storage.mjs'
import { POSTERS, graph, ytChannel, saveSchedule, uploadScheduledVideo, listSchedules, deleteSchedule,
  tiktokAuthUrl, tiktokExchangeCode, tiktokUser, tiktokCreatorInfo, deleteTikTokLogin } from './platforms.mjs'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const STUDIO = path.resolve(HERE, '..', '..')
const VIDEO_DIR = path.join(STUDIO, 'Video')
const ENV_FILE = path.join(HERE, '.env')
const YT_TOKEN_FILE = path.join(HERE, 'youtube-token.json')
const HISTORY_FILE = path.join(HERE, 'posts.json')
const PORT = 4747
const ORIGIN = `http://127.0.0.1:${PORT}`
const GH_REPO = 'joedo29/s2m-poster'
const GH = fs.existsSync('/opt/homebrew/bin/gh') ? '/opt/homebrew/bin/gh' : 'gh'
const SITE = 'https://www.soldiertomillionaire.com'

// ---------------------------------------------------------------- settings
const SETTING_KEYS = ['META_ACCESS_TOKEN', 'META_PAGE_ID', 'META_IG_USER_ID', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
  'TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET', 'TIKTOK_TOKEN_KEY']
const SECRET_KEYS = new Set(['META_ACCESS_TOKEN', 'GOOGLE_CLIENT_SECRET', 'R2_SECRET_ACCESS_KEY', 'TIKTOK_CLIENT_SECRET', 'TIKTOK_TOKEN_KEY'])
const TT_REDIRECT = `http://127.0.0.1:${4747}/oauth/tiktok/` // must match the app's Login Kit redirect URI exactly
const DEFAULTS = { META_PAGE_ID: '1219363051260407', META_IG_USER_ID: '17841400522360515' }

function readEnv() {
  const env = { ...DEFAULTS }
  if (fs.existsSync(ENV_FILE)) {
    for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
  const yt = readJson(YT_TOKEN_FILE, null)
  if (yt?.refresh_token) env.YT_REFRESH_TOKEN = yt.refresh_token
  return env
}
function writeEnv(env) {
  const body = SETTING_KEYS.map((k) => `${k}=${env[k] ?? ''}`).join('\n') + '\n'
  fs.writeFileSync(ENV_FILE, body, { mode: 0o600 })
  fs.chmodSync(ENV_FILE, 0o600)
}
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 })

// ---------------------------------------------------------------- videos & suggested text
function listVideos() {
  if (!fs.existsSync(VIDEO_DIR)) return []
  const history = readJson(HISTORY_FILE, {})
  return fs.readdirSync(VIDEO_DIR).filter((f) => /\.(mp4|mov)$/i.test(f)).map((file) => {
    const st = fs.statSync(path.join(VIDEO_DIR, file))
    return { file, size: st.size, modified: st.mtimeMs, posted: history[file] ?? {}, suggest: suggestText(file) }
  }).sort((a, b) => (parseName(b.file).num ?? -1) - (parseName(a.file).num ?? -1) || b.modified - a.modified)
}

function parseName(file) {
  const name = path.parse(file).name
  const m = name.match(/^SHORT\s*#?(\d+)\s*[—–-]\s*(.+)$/i)
  return m ? { num: +m[1], title: m[2].trim() } : { num: null, title: name.trim() }
}

function findScript(num) {
  if (num == null) return null
  for (const d of [path.join(STUDIO, 'Script'), path.join(STUDIO, 'Script', 'Done')]) {
    if (!fs.existsSync(d)) continue
    const f = fs.readdirSync(d).find((x) => new RegExp(`^short-0*${num}\\b.*\\.txt$`, 'i').test(x))
    if (f) return path.join(d, f)
  }
  return null
}

// Pre-fills built from Joe's own script so the wording stays his. Every field is editable in the UI.
function suggestText(file) {
  const { num, title } = parseName(file)
  const script = findScript(num)
  const paras = script
    ? fs.readFileSync(script, 'utf8').split(/\r?\n\s*\r?\n|\r?\n/).map((p) => p.trim()).filter(Boolean)
        .filter((p) => !/^SHORT\s*#?\d+/i.test(p) && !/^VOICE MEMO SCRIPT$/i.test(p))
        .map((p) => p.replace(/soldier ?to ?millionaire dot com\.?/gi, 'soldiertomillionaire.com'))
        .filter((p) => !/^soldiertomillionaire\.com\.?$/i.test(p))
    : []
  const lead = paras.slice(0, 2).join('\n\n')
  const ytTitle = `${title} #Shorts`.slice(0, 100)
  return {
    script: script ? path.relative(STUDIO, script) : null,
    youtube: {
      title: ytTitle,
      description: [lead, `Free tools and my real numbers: ${SITE}`, '#Shorts #MilitaryFinance #Army #Veterans #PersonalFinance'].filter(Boolean).join('\n\n'),
    },
    facebook: { description: [lead, SITE].filter(Boolean).join('\n\n') },
    instagram: {
      caption: [lead, 'Free tools at soldiertomillionaire.com (link in bio)', '#militaryfinance #army #veterans #personalfinance #financialfreedom #tsp'].filter(Boolean).join('\n\n'),
    },
  }
}

// ---------------------------------------------------------------- jobs
const jobs = new Map()

function startJob({ file, platforms, test }) {
  const full = path.join(VIDEO_DIR, path.basename(file))
  if (!fs.existsSync(full)) throw new Error('Video not found')
  const id = crypto.randomUUID()
  const job = { id, file, test: !!test, started: Date.now(), platforms: {} }
  jobs.set(id, job)
  const buf = fs.readFileSync(full)
  for (const [name, text] of Object.entries(platforms)) {
    if (!POSTERS[name]) continue
    const entry = job.platforms[name] = { state: 'running', log: [], result: null, error: null }
    const logFn = (msg) => entry.log.push({ t: Date.now(), msg })
    POSTERS[name]({ env: readEnv(), text, log: logFn, buf, test: job.test })
      .then((result) => {
        entry.state = 'done'; entry.result = result; logFn(test ? 'Test passed' : 'Posted')
        if (!job.test) recordPosted(file, name, { at: new Date().toISOString(), ...result })
      })
      .catch((e) => { entry.state = 'error'; entry.error = e.message; logFn(`Failed: ${e.message}`) })
  }
  return job
}

function recordPosted(file, name, r) {
  const h = readJson(HISTORY_FILE, {})
  h[file] = { ...(h[file] ?? {}), [name]: { at: r.at, id: r.id ?? null, url: r.url ?? null, note: r.note ?? null } }
  writeJson(HISTORY_FILE, h)
}

// ---------------------------------------------------------------- TikTok hand-off
// TikTok doesn't approve apps that only post to their owner's accounts, so public TikToks are
// finished by hand: copy the caption, open TikTok's upload page, and show the file in Finder.
const TT_UPLOAD = 'https://www.tiktok.com/tiktokstudio/upload'
const run = (cmd, args, input) => new Promise((ok, bad) => {
  // The UTF-8 locale keeps accents and emoji intact in pbcopy.
  const p = execFile(cmd, args, { timeout: 10_000, env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }, (e) => e ? bad(e) : ok())
  p.stdin.end(input ?? '')
})
function videoPath(file) {
  const full = path.join(VIDEO_DIR, path.basename(String(file ?? '')))
  if (!/\.(mp4|mov)$/i.test(full) || !fs.existsSync(full)) throw new Error('Video not found')
  return full
}
async function tiktokHandoff({ file, caption }) {
  const full = videoPath(file)
  await run('pbcopy', [], String(caption ?? ''))
  await run('open', [TT_UPLOAD])
  await run('open', ['-R', full]) // last, so Finder sits on top, ready to drag from
}
function markTikTok({ file, posted }) {
  const name = path.basename(videoPath(file))
  if (posted) return recordPosted(name, 'tiktok', { at: new Date().toISOString(), note: 'Posted by hand' })
  const h = readJson(HISTORY_FILE, {})
  if (h[name]?.tiktok?.note === 'Posted by hand') { delete h[name].tiktok; writeJson(HISTORY_FILE, h) }
}

// ---------------------------------------------------------------- cloud schedule
async function schedule({ file, platforms, at, test }) {
  const env = readEnv()
  if (!storageReady(env)) throw new Error('Save the Cloudflare R2 keys in Settings first.')
  const full = path.join(VIDEO_DIR, path.basename(file))
  if (!fs.existsSync(full)) throw new Error('Video not found')
  const when = new Date(at)
  if (isNaN(when)) throw new Error('Pick a date and time.')
  if (!test && when < Date.now() - 60_000) throw new Error('That time has already passed.')
  const id = crypto.randomUUID()
  const job = {
    id, file, at: when.toISOString(), test: !!test, state: 'scheduled', created: new Date().toISOString(),
    platforms: Object.fromEntries(Object.entries(platforms).filter(([n]) => POSTERS[n]).map(([n, text]) => [n, { text, state: 'pending' }])),
  }
  job.videoKey = await uploadScheduledVideo(env, id, fs.readFileSync(full))
  await saveSchedule(env, job)
  const { videoKey, ...pub } = job
  return pub
}

// Results the cloud runner finished are copied into posts.json so the video list shows them.
async function scheduleList() {
  const env = readEnv()
  if (!storageReady(env)) return []
  const q = await listSchedules(env)
  for (const job of q) {
    if (job.test) continue
    for (const [name, p] of Object.entries(job.platforms)) {
      const h = readJson(HISTORY_FILE, {})[job.file]?.[name]
      if (p.state === 'done' && p.result && h?.id !== p.result.id) recordPosted(job.file, name, { at: p.at ?? job.finishedAt, ...p.result })
    }
  }
  return q.map(({ videoKey, ...j }) => j)
}

async function unschedule(id) {
  const env = readEnv()
  const job = (await listSchedules(env)).find((j) => j.id === id)
  if (!job) throw new Error('Not in the queue any more')
  if (job.state === 'running') throw new Error('The cloud is posting it right now, so it can no longer be cancelled.')
  await deleteSchedule(env, job)
}

// ---------------------------------------------------------------- GitHub (cloud runner)
const gh = (args, input) => new Promise((ok, bad) => {
  const p = execFile(GH, args, { timeout: 30_000 }, (e, out, err) => e ? bad(new Error((err || e.message).trim())) : ok(out))
  if (input != null) { p.stdin.write(input); p.stdin.end() } else p.stdin.end()
})

// Copy tokens to the repo's encrypted Actions secrets. Values go through stdin, never argv or logs.
async function syncSecrets(keys) {
  const env = readEnv(), done = []
  for (const k of keys) if (env[k]) { await gh(['secret', 'set', k, '-R', GH_REPO], env[k]); done.push(k) }
  return done
}

async function cloudStatus() {
  try {
    const runs = JSON.parse(await gh(['run', 'list', '-R', GH_REPO, '--workflow', 'scheduler.yml', '--limit', '1', '--json', 'conclusion,status,createdAt,url']))
    const wf = JSON.parse(await gh(['api', `repos/${GH_REPO}/actions/workflows/scheduler.yml`]))
    if (wf.state !== 'active') return { ok: false, msg: `Cloud scheduler is ${wf.state.replace(/_/g, ' ')}. Enable it at github.com/${GH_REPO}/actions` }
    const r = runs[0]
    if (!r) return { ok: true, msg: 'Cloud scheduler is on (no runs yet)' }
    const mins = Math.round((Date.now() - Date.parse(r.createdAt)) / 60000)
    return { ok: r.conclusion !== 'failure', msg: `Cloud scheduler is on · last check ${mins} min ago${r.conclusion === 'failure' ? ' failed (see GitHub → Actions)' : ''}` }
  } catch (e) { return { ok: false, msg: `Can't reach the cloud scheduler: ${e.message.split('\n')[0]}` } }
}

// ---------------------------------------------------------------- status checks
async function checkStatus() {
  const env = readEnv(), out = {}
  if (!env.META_ACCESS_TOKEN) out.meta = { ok: false, msg: 'No Meta token saved yet' }
  else {
    try {
      const me = await graph('GET', 'me', { fields: 'name', access_token: env.META_ACCESS_TOKEN })
      const page = await graph('GET', env.META_PAGE_ID, { fields: 'name', access_token: env.META_ACCESS_TOKEN })
      const ig = await graph('GET', env.META_IG_USER_ID, { fields: 'username', access_token: env.META_ACCESS_TOKEN })
      let expires = null
      const dbg = await graph('GET', 'debug_token', { input_token: env.META_ACCESS_TOKEN, access_token: env.META_ACCESS_TOKEN }).catch(() => null)
      if (dbg?.data?.expires_at) expires = new Date(dbg.data.expires_at * 1000).toISOString().slice(0, 10)
      out.meta = { ok: true, msg: `Signed in as ${me.name} · Page "${page.name}" · Instagram @${ig.username}${expires ? ` · token expires ${expires}` : ''}` }
    } catch (e) { out.meta = { ok: false, msg: e.message } }
  }
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) out.youtube = { ok: false, msg: 'Google client ID and secret not saved yet' }
  else if (!readJson(YT_TOKEN_FILE, null)?.refresh_token) out.youtube = { ok: false, msg: 'Not connected yet. Click "Connect YouTube".' }
  else { try { out.youtube = { ok: true, msg: `Connected to channel "${await ytChannel(env)}"` } } catch (e) { out.youtube = { ok: false, msg: e.message } } }
  if (!storageReady(env)) out.storage = { ok: false, msg: 'R2 keys not saved yet (needed for scheduling, Instagram and TikTok)' }
  else {
    try { const n = (await listFiles(env, 'instagram/')).length; out.storage = { ok: true, msg: `Storage reachable${n ? ` · ${n} leftover Instagram file(s) to delete` : ''}` } }
    catch (e) { out.storage = { ok: false, msg: e.message } }
  }
  if (!env.TIKTOK_CLIENT_KEY || !env.TIKTOK_CLIENT_SECRET) out.tiktok = { ok: false, msg: 'TikTok client key and secret not saved yet' }
  else if (!env.TIKTOK_TOKEN_KEY) out.tiktok = { ok: false, msg: 'Not connected yet. Click "Connect TikTok".' }
  else { try { const u = await tiktokUser(env); out.tiktok = { ok: true, msg: `Connected as "${u.display_name}"`, avatar: u.avatar_url } } catch (e) { out.tiktok = { ok: false, msg: e.message } } }
  out.cloud = await cloudStatus()
  return out
}

// ---------------------------------------------------------------- http
const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  res.end(type === 'application/json' ? JSON.stringify(body) : body)
}
const body = (req) => new Promise((ok, bad) => {
  let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy() }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}) } catch (e) { bad(e) } })
})

function serveVideo(req, res, name) {
  const f = path.join(VIDEO_DIR, path.basename(decodeURIComponent(name)))
  if (!fs.existsSync(f)) return send(res, 404, { error: 'not found' })
  const size = fs.statSync(f).size
  const m = (req.headers.range ?? '').match(/bytes=(\d*)-(\d*)/)
  if (!m) { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': size, 'Accept-Ranges': 'bytes' }); return fs.createReadStream(f).pipe(res) }
  const start = m[1] ? +m[1] : 0, end = m[2] ? +m[2] : size - 1
  res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' })
  fs.createReadStream(f, { start, end }).pipe(res)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, ORIGIN)
  // Only accept requests made from this app's own page (blocks other websites from calling it).
  if (req.method !== 'GET' && req.headers.origin && req.headers.origin !== ORIGIN && req.headers.origin !== `http://localhost:${PORT}`)
    return send(res, 403, { error: 'forbidden' })
  try {
    if (url.pathname === '/') return send(res, 200, fs.readFileSync(path.join(HERE, 'index.html')), 'text/html; charset=utf-8')
    if (url.pathname === '/api/videos') return send(res, 200, listVideos())
    if (url.pathname.startsWith('/video/')) return serveVideo(req, res, url.pathname.slice(7))
    if (url.pathname === '/api/settings' && req.method === 'GET') {
      const env = readEnv()
      return send(res, 200, Object.fromEntries(SETTING_KEYS.map((k) => [k, SECRET_KEYS.has(k) ? (env[k] ? '••••' + env[k].slice(-4) : '') : (env[k] ?? '')])))
    }
    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const incoming = await body(req), env = readEnv()
      // The account ID box also accepts the whole endpoint address.
      const acct = (incoming.R2_ACCOUNT_ID ?? '').match(/([0-9a-f]{32})\.r2\.cloudflarestorage\.com/i)
      if (acct) incoming.R2_ACCOUNT_ID = acct[1]
      for (const k of SETTING_KEYS) {
        const v = (incoming[k] ?? '').trim()
        if (SECRET_KEYS.has(k) && (v === '' || v.startsWith('••••'))) continue // unchanged
        if (v !== '' || !SECRET_KEYS.has(k)) env[k] = v
      }
      writeEnv(env)
      const changed = SETTING_KEYS.filter((k) => (incoming[k] ?? '').trim() && !(incoming[k] ?? '').startsWith('••••'))
      const synced = await syncSecrets(changed).catch((e) => ({ error: e.message }))
      return send(res, 200, { ok: true, synced })
    }
    if (url.pathname === '/api/status') return send(res, 200, await checkStatus())
    if (url.pathname === '/api/post' && req.method === 'POST') {
      const b = await body(req)
      const job = startJob(b)
      return send(res, 200, { id: job.id })
    }
    if (url.pathname === '/api/schedule' && req.method === 'GET') return send(res, 200, await scheduleList())
    if (url.pathname === '/api/schedule' && req.method === 'POST') return send(res, 200, await schedule(await body(req)))
    if (url.pathname.startsWith('/api/schedule/') && req.method === 'DELETE') { await unschedule(url.pathname.split('/').pop()); return send(res, 200, { ok: true }) }
    if (url.pathname === '/api/cloud/run' && req.method === 'POST') { await gh(['workflow', 'run', 'scheduler.yml', '-R', GH_REPO]); return send(res, 200, { ok: true }) }
    if (url.pathname.startsWith('/api/jobs/')) {
      const job = jobs.get(url.pathname.split('/').pop())
      return job ? send(res, 200, job) : send(res, 404, { error: 'unknown job' })
    }
    if (url.pathname === '/api/tiktok/creator') {
      try { return send(res, 200, await tiktokCreatorInfo(readEnv())) } catch (e) { return send(res, 400, { error: e.message }) }
    }
    if (url.pathname === '/api/tiktok/handoff' && req.method === 'POST') { await tiktokHandoff(await body(req)); return send(res, 200, { ok: true }) }
    if (url.pathname === '/api/tiktok/posted' && req.method === 'POST') { markTikTok(await body(req)); return send(res, 200, { ok: true }) }
    if (url.pathname === '/api/tiktok/disconnect' && req.method === 'POST') { await deleteTikTokLogin(readEnv()); return send(res, 200, { ok: true }) }
    if (url.pathname === '/oauth/tiktok/start') {
      const env = readEnv()
      if (!env.TIKTOK_CLIENT_KEY || !env.TIKTOK_CLIENT_SECRET) return send(res, 400, 'Save the TikTok client key and secret first.', 'text/plain')
      if (!storageReady(env)) return send(res, 400, 'Save the Cloudflare R2 keys first (the TikTok login is stored there, encrypted).', 'text/plain')
      if (!env.TIKTOK_TOKEN_KEY) { env.TIKTOK_TOKEN_KEY = crypto.randomBytes(32).toString('hex'); writeEnv(env); await syncSecrets(['TIKTOK_TOKEN_KEY']).catch(() => {}) }
      ttOauth = { state: crypto.randomBytes(16).toString('hex'), verifier: crypto.randomBytes(48).toString('base64url') }
      res.writeHead(302, { Location: tiktokAuthUrl(env, TT_REDIRECT, ttOauth.state, ttOauth.verifier) }); return res.end()
    }
    if (url.pathname === '/oauth/tiktok/' || url.pathname === '/oauth/tiktok') {
      if (!ttOauth || url.searchParams.get('state') !== ttOauth.state) return send(res, 400, 'Login link expired. Go back and click Connect TikTok again.', 'text/plain')
      const { verifier } = ttOauth; ttOauth = null
      if (url.searchParams.get('error')) return send(res, 400, `TikTok login cancelled: ${url.searchParams.get('error_description') || url.searchParams.get('error')}`, 'text/plain')
      const login = await tiktokExchangeCode(readEnv(), url.searchParams.get('code'), TT_REDIRECT, verifier)
      if (!String(login.scope).includes('video.publish')) return send(res, 400, 'Connected, but TikTok did not grant posting permission. Click Connect TikTok again and allow posting.', 'text/plain')
      res.writeHead(302, { Location: '/#settings' }); return res.end()
    }
    if (url.pathname === '/oauth/youtube/start') {
      const env = readEnv()
      if (!env.GOOGLE_CLIENT_ID) return send(res, 400, 'Save the Google client ID and secret first.', 'text/plain')
      const state = crypto.randomBytes(16).toString('hex'); oauthState = state
      const u = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      Object.entries({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: YT_REDIRECT, response_type: 'code', scope: YT_SCOPES, access_type: 'offline', prompt: 'consent', state })
        .forEach(([k, v]) => u.searchParams.set(k, v))
      res.writeHead(302, { Location: u.toString() }); return res.end()
    }
    if (url.pathname === '/oauth/youtube') {
      if (!oauthState || url.searchParams.get('state') !== oauthState) return send(res, 400, 'Login link expired. Go back and click Connect YouTube again.', 'text/plain')
      oauthState = null
      if (url.searchParams.get('error')) return send(res, 400, `YouTube login cancelled: ${url.searchParams.get('error')}`, 'text/plain')
      const env = readEnv()
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: YT_REDIRECT, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
      })
      const j = await r.json()
      if (!r.ok || !j.refresh_token) return send(res, 400, `YouTube login failed: ${j.error_description ?? j.error ?? 'no refresh token returned'}`, 'text/plain')
      writeJson(YT_TOKEN_FILE, { refresh_token: j.refresh_token })
      await syncSecrets(['YT_REFRESH_TOKEN']).catch((e) => console.error('Could not copy the YouTube login to GitHub:', e.message))
      res.writeHead(302, { Location: '/#settings' }); return res.end()
    }
    send(res, 404, { error: 'not found' })
  } catch (e) { send(res, 500, { error: e.message }) }
})
let oauthState = null, ttOauth = null

server.listen(PORT, '127.0.0.1', () => {
  console.log(`S2M Poster running at ${ORIGIN}  (Ctrl+C to stop)`)
  if (process.argv.includes('--open')) execFile('open', [ORIGIN])
})
