#!/usr/bin/env node
// Cloud scheduler for S2M Poster. GitHub Actions runs this every 10 minutes
// (.github/workflows/scheduler.yml). It posts every queued video whose time has come,
// records the results in the queue, and deletes the video copy once it's posted.
//
// Settings come from the repo's encrypted Actions secrets (same names as tools/poster/.env,
// plus YT_REFRESH_TOKEN). Nothing here prints a token.

import { getFile, deleteFile } from './storage.mjs'
import { POSTERS, listSchedules, saveSchedule, deleteSchedule } from './platforms.mjs'

const env = process.env
const STALE_MS = 45 * 60_000           // a "running" job older than this was cut off mid-way
const KEEP_MS = 30 * 24 * 3600_000     // finished entries are removed from the queue after 30 days

const now = Date.now()
// If the queue can't be read this throws, and the run shows red in GitHub.
const queue = await listSchedules(env)
const due = queue.filter((j) => j.state === 'scheduled' && Date.parse(j.at) <= now)
console.log(`${queue.length} item(s) in the queue, ${due.length} due now`)

for (const job of queue) {
  if (job.state === 'running' && now - Date.parse(job.startedAt) > STALE_MS) {
    job.state = 'failed'; job.finishedAt = new Date().toISOString()
    for (const p of Object.values(job.platforms)) if (p.state === 'pending' || p.state === 'running') { p.state = 'error'; p.error = 'The cloud run stopped before this finished. Check the platform before posting again.' }
    await saveSchedule(env, job)
    console.log(`${job.id}: marked failed (cut off mid-way)`)
  }
  if (['done', 'partial', 'failed'].includes(job.state) && now - Date.parse(job.finishedAt ?? job.updated) > KEEP_MS) {
    await deleteSchedule(env, job); console.log(`${job.id}: removed old entry`)
  }
}

for (const job of due) {
  console.log(`${job.id}: posting "${job.file}"${job.test ? ' (test run)' : ''} to ${Object.keys(job.platforms).join(', ')}`)
  job.state = 'running'; job.startedAt = new Date().toISOString()
  await saveSchedule(env, job)
  let buf
  try {
    buf = await getFile(env, job.videoKey)
    if (!buf) throw new Error('The queued video is missing from storage.')
  } catch (e) {
    job.state = 'failed'; job.finishedAt = new Date().toISOString()
    for (const p of Object.values(job.platforms)) { p.state = 'error'; p.error = e.message }
    await saveSchedule(env, job); console.log(`  failed: ${e.message}`); process.exitCode = 1; continue
  }
  await Promise.all(Object.entries(job.platforms).map(async ([name, p]) => {
    if (p.state !== 'pending') return
    p.state = 'running'; p.log = []
    const log = (msg) => { p.log.push({ t: Date.now(), msg }); console.log(`  [${name}] ${msg}`) }
    try {
      p.result = await POSTERS[name]({ env, text: p.text, log, buf, test: job.test, videoKey: job.videoKey })
      p.state = 'done'; p.at = new Date().toISOString(); log(job.test ? 'Test passed' : 'Posted')
    } catch (e) { p.state = 'error'; p.error = e.message; log(`Failed: ${e.message}`) }
  }))
  const states = Object.values(job.platforms).map((p) => p.state)
  job.state = states.every((s) => s === 'done') ? 'done' : states.some((s) => s === 'done') ? 'partial' : 'failed'
  job.finishedAt = new Date().toISOString()
  await deleteFile(env, job.videoKey).then(() => { job.videoKey = null }).catch(() => {}) // kept for deleteSchedule if this fails
  await saveSchedule(env, job)
  console.log(`  ${job.state}`)
  if (job.state !== 'done') process.exitCode = 1 // makes the run show red in GitHub
}
