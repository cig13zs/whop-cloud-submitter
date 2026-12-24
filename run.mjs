#!/usr/bin/env node
// Cloud twin of Whop-Clipping-Automation/tools/whop_watch.py: publishes held campaign clips on YouTube at their slot
// and submits them to Content Rewards within 30 minutes of going public, from GitHub Actions, so it works while the
// laptop is off. queue.json is written only by the laptop (whop_watch.py add); state.json only by this runner.
//
//   node run.mjs              one pass (needs WHOP_CR_COOKIE, YT_CLIENT, YT_REFRESH_TOKENS)
//   node run.mjs --dry-run    checks the secrets with read-only calls, prints what it would publish and submit
//
// Never prints a cookie or token: errors carry HTTP statuses and API error codes only.
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync, createReadStream, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, privateDecrypt } from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const WINDOW = 30 * 60e3;   // Content Rewards takes a post only within 30 min of it going public
// A TikTok still "Content under review" is unreadable to Content Rewards ("We couldn't read that from the platform"); D27
// stayed unreadable for all 30 min on 2026-10-12, so Studio-scheduled TikTok entries keep retrying for 3 h.
// Public monitor / unregistered clips are auto-submitted only inside this window (margin under WINDOW); past it they hard-fail.
export const PUBLIC_SUBMIT_WINDOW = 28 * 60e3;
// Logs are public and ids are ::add-mask::'d, so print a stable short hash next to each miss: match it locally with
// `node -e "console.log(require('crypto').createHash('sha256').update('VIDEO_ID').digest('hex').slice(0,8))"`.
// Full ids go to RECONCILE.json (encrypted with state), never plain in the public log.
export const tag = vid => 'h' + createHash('sha256').update(String(vid).replace(/^\w+:/, '')).digest('hex').slice(0, 8);
export const TT_WINDOW = 3 * 3600e3;
export const GAP = 6 * 3600e3;     // min time between two publishes on one channel; 2026-11-24: was 5 min, two overdue clips went out 10 min apart
const DEFAULTS = { UC1xCBrygVPEwmmzLxSN_zNg: '86842687-ba2b-4638-a024-995dcf3d25a3' }; // Charisma Tape -> Sartain, feed backstop
// channel-map.json {"channels": {"<UC id>": "<campaign id>"}, "videos": {"<video id>": "<campaign id>"}}.
// One campaign per channel (2026-11-11). Clips can be posted outside queue.json; every public upload on a mapped
// channel from the last 24h (including one uploaded and made public the same day, with no queue row) is submitted
// under its campaign inside the 30-min window. A videos entry wins over the channel, a monitor row, and a joint rule.
export const CHANNEL_MAP = {};
export const VIDEO_MAP = {};
export const CR_ACCOUNTS = {};
export const crAccountFor = ({ cr_account, channel, source_channel, campaign } = {}) =>
  cr_account || CR_ACCOUNTS[channel] || CR_ACCOUNTS[source_channel] || CR_ACCOUNTS[campaign] || 'ronthegoat';
// A channel-map.json value is one campaign id, or for a JOINT channel { "<regex>": "<campaign id>", ... }: the first
// regex (case-insensitive) that hits the video's title + description picks the campaign. No hit = campaign unknown.
export const campaignFor = (channel, text = '') => {
  const m = CHANNEL_MAP[channel] ?? DEFAULTS[channel];
  if (!m || typeof m === 'string') return m;
  return Object.entries(m).find(([re]) => new RegExp(re, 'i').test(text))?.[1];
};
const USED_BEFORE = { '2c65001c-d6a8-4b14-9ba6-52400794b085': 5 }; // Alpha's 5 submissions made before any watcher
const ORIGIN = 'https://b4e0vdqv6zgqeqj4pfgm.apps.whop.com';
const PAGE = campaign => `${ORIGIN}/c/exp_zeADOv9rOOKk2x/campaigns/${campaign}`;
const YT = 'https://www.googleapis.com/youtube/v3/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
export const IG_VERSION = 'v26.0'; // Meta content-publishing/reference docs, checked 2026-10-04.
const IG = `https://graph.instagram.com/${IG_VERSION}/`;
const REPO = 'cig13zs/whop-cloud-submitter';
const IG_GAP = 60 * 60e3;

export const slot = at => Date.parse(at.replace(' ', 'T') + ':00+08:00'); // queue times are Manila wall clock
const iso = t => new Date(t).toISOString().replace('.000Z', 'Z');

// ---- YouTube ------------------------------------------------------------------------------------------------------
export async function feed(channel) {
  const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channel}`, { headers: { 'user-agent': UA } });
  // 2026-11-11: YouTube answered 404 for every channel's feed. Read as "no new videos", that hid two go-lives for 22+ min.
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const xml = await r.text();
  return xml.split('<entry>').slice(1).map(e => [e.match(/<yt:videoId>([^<]+)/)?.[1], Date.parse(e.match(/<published>([^<]+)/)?.[1]),
    `${e.match(/<title>([^<]*)/)?.[1] || ''} ${e.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1] || ''}`]).filter(e => e[0] && e[1]);
}

// Social entries (queue key tt:<id> / ig:<code>, with platform and url) are TikTok / Instagram posts of a clip.
export async function isPublic(vid, q = {}, now = Date.now()) { // oEmbed answers 401/403/404 while a video is private or scheduled
  // live: true = the laptop saw the post live before queueing it (its posting script reads the post off the profile).
  if (q.platform && q.live === true) return true;
  // TikTok's oEmbed answers 200 from the laptop, but from GitHub runners it answered HTTP 400 {"message":"Something
  // went wrong","code":400} for a live public video (2026-10-04), so a runner can't confirm a scheduled post went live.
  // scheduled: true = TikTok Studio's native schedule holds the post (id known at schedule time, 2026-10-12): trust
  // TikTok's servers to publish at the slot and submit from slot + 2 min when oEmbed won't answer.
  if (q.platform === 'tiktok') {
    const ok = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(q.url)}`, { headers: { 'user-agent': UA } }).then(r => r.ok, () => false);
    // GitHub runners get HTTP 400 from TikTok oEmbed for videos that are already live (2026-10-04).
    // After slot + 2 min, submit anyway so a posted TikTok is not left off Content Rewards.
    return ok || now >= slot(q.at) + 2 * 60e3;
  }
  // Instagram has no cookieless public check (oEmbed needs a Meta app token; profile/embed pages are login
  // walls from outside). Instagram entries are queued only once the laptop has seen the Reel live, so trust that.
  if (q.platform === 'instagram') return true;
  const channel = q.channel || q.source_channel;
  if (channel) return (await videoStatus(vid, channel)).privacyStatus === 'public';
  return oembedPublic(vid);
}

// Shorts and watch URLs disagree for some public videos. Either 200 means it is public.
export async function oembedPublic(vid) {
  for (const page of [`https://www.youtube.com/watch?v=${vid}`, `https://www.youtube.com/shorts/${vid}`]) {
    try {
      if ((await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(page)}`, { headers: { 'user-agent': UA } })).ok) return true;
    } catch { /* the other URL may still answer */ }
  }
  return false;
}

// Owner channel of a public video, read off its Shorts page (no API quota, no token).
export async function videoChannel(vid) {
  const html = await (await fetch(`https://www.youtube.com/shorts/${vid}`, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en' } })).text();
  return { channel: html.match(/"(?:externalChannelId|channelId)":"(UC[\w-]{22})"/)?.[1],
    text: `${html.match(/<title>([^<]*)/)?.[1] || ''} ${html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/)?.[1] || ''}` };
}

const access = {};
const publicTimes = {};
// A revoked refresh token is invalid_grant (HTTP 400). Do not treat that as a blip.
const YT_AUTH_ERROR = /invalid_grant|invalid_client|unauthorized_client|access_denied|invalid_token|deleted_client/;
export async function ytToken(channel) {
  if (access[channel]) return access[channel];
  const client = JSON.parse(process.env.YT_CLIENT || '{}');
  const refresh = JSON.parse(process.env.YT_REFRESH_TOKENS || '{}')[channel];
  if (!refresh) throw Object.assign(new Error(`no refresh token for ${channel} in YT_REFRESH_TOKENS (run refresh-session.mjs --yt)`), { fatal: true });
  let failure;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, refresh_token: refresh, grant_type: 'refresh_token' }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.access_token) return (access[channel] = d.access_token);
    // d.error is a code such as invalid_grant: a Testing-mode OAuth app's refresh tokens lapse about 7 days after consent.
    // Google 500 internal_failure (run 40889087003) is transient. Retry once, then warn and keep the rest of the pass going.
    const code = typeof d.error === 'string' ? d.error : '';
    const transient = r.status >= 500 && r.status <= 599 && !YT_AUTH_ERROR.test(code);
    const message = `YouTube token refresh for ${channel} failed: ${r.status} ${code}`.trim();
    failure = Object.assign(new Error(transient ? `${message} (transient google 5xx)` : message), { fatal: true });
    if (!transient || attempt === 1) break;
    console.log(`${new Date().toISOString().slice(0, 19)}Z YouTube token refresh for ${channel}: ${r.status} ${code}; retrying once`);
  }
  throw failure;
}

export async function videoStatuses(ids, channel) {
  const r = await fetch(`${YT}videos?part=status,snippet&id=${encodeURIComponent(ids.join(','))}`, { headers: { authorization: `Bearer ${await ytToken(channel)}` } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`YouTube visibility: ${r.status} ${d.error?.errors?.[0]?.reason || ''}`);
  if (!Array.isArray(d.items)) throw new Error('YouTube visibility: missing items');
  for (const v of d.items) if (v.status?.privacyStatus === 'public' && v.snippet?.publishedAt) publicTimes[v.id] = v.snippet.publishedAt;
  return d.items;
}

async function videoStatus(vid, channel) {
  const status = (await videoStatuses([vid], channel)).find(v => v.id === vid)?.status;
  if (!status) throw new Error(`video ${vid} not found on ${channel}`);
  return status;
}

// YouTube Data API quota resets at midnight Pacific. Once a run sees quotaExceeded, later runs the same
// Pacific day must not wait on another 403 to decide which clips are already public.
const YT_QUOTA = /quotaExceeded|dailyLimitExceeded|rateLimitExceeded/i;
const YT_NO_TOKEN = /no refresh token/i;
// Quota and a channel missing from YT_REFRESH_TOKENS both mean no Data API. oEmbed still answers public/private.
const apiBlind = message => YT_QUOTA.test(message || '') || YT_NO_TOKEN.test(message || '');
export function ytQuotaBlocked(state, now) {
  const at = Date.parse(state?._ytquota?.at || '');
  if (!Number.isFinite(at)) return false;
  const day = t => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(t);
  return day(at) === day(now);
}
async function oembedVisibility(vid) {
  const pub = await net.oembedPublic(vid);
  return pub ? { privacyStatus: 'public', via: 'oembed' } : { privacyStatus: 'private', via: 'oembed', quotaHold: true };
}

// Advisory reads may wait 15 minutes; due publication always uses fresh authenticated reads.
// A dead quota does not: oEmbed answers without the Data API, and a public clip is submitted in this same run.
export async function readVisibility(queue, state, now, io) {
  const result = new Map(), groups = new Map();
  let cached = 0, requests = 0, exhausted;
  for (const [vid, q] of Object.entries(queue)) {
    const rec = state[vid], channel = q.channel || q.source_channel;
    if (!channel || (q.platform && q.platform !== 'youtube') || q.mode === 'api' || rec?.submitted || rec?.submission_terminal
      || (q.mode === 'monitor' && rec?.coverage_alert)
      || (rec?.published && now - Date.parse(rec.published) > WINDOW)) continue;
    const advisory = q.mode === 'monitor' || now < slot(q.at);
    const age = now - Date.parse(rec?.visibility?.checked_at || '');
    if (advisory && age >= 0 && age < 15 * 60000 && ['private', 'unlisted'].includes(rec?.visibility?.privacy_status)) {
      result.set(vid, { privacyStatus: rec.visibility.privacy_status }); cached++; continue;
    }
    if (!groups.has(channel)) groups.set(channel, []);
    groups.get(channel).push({ vid, q, advisory });
  }
  if (ytQuotaBlocked(state, now)) {
    let n = 0;
    for (const entries of groups.values()) for (const { vid } of entries) {
      const status = await oembedVisibility(vid);
      io.log(`${vid}: YouTube quota exhausted; oEmbed public=${status.privacyStatus === 'public'}`);
      result.set(vid, status);
      n++;
    }
    io.log(`YouTube visibility: 0 batch requests, ${cached} cached advisory reads, ${n} oEmbed (quota exhausted ${state._ytquota.at})`);
    return result;
  }
  for (const [channel, entries] of groups) for (let i = 0; i < entries.length; i += 50) {
    const batch = entries.slice(i, i + 50);
    try {
      if (exhausted) throw exhausted;
      requests++;
      const rows = await net.videoStatuses(batch.map(x => x.vid), channel);
      for (const { vid, q, advisory } of batch) {
        const status = rows.find(v => v.id === vid)?.status;
        if (!status) { result.set(vid, { error: new Error(`video ${vid} not found on ${channel}`) }); continue; }
        result.set(vid, status);
        if (advisory && ['private', 'unlisted'].includes(status.privacyStatus) && !io.dry) {
          (state[vid] ??= { campaign: q.campaign }).visibility = { checked_at: iso(now), privacy_status: status.privacyStatus };
        }
      }
    } catch (error) {
      const quota = YT_QUOTA.test(error.message || '');
      const noToken = YT_NO_TOKEN.test(error.message || '');
      if (quota) {
        exhausted = error;
        if (!io.dry) state._ytquota = { at: iso(now) };
      }
      for (const { vid } of batch) {
        if (!quota && !noToken) { result.set(vid, { error }); continue; }
        const status = await oembedVisibility(vid);
        io.log(`${vid}: ${noToken ? 'no refresh token' : error.message}; oEmbed public=${status.privacyStatus === 'public'}`);
        // No token cannot publish either. Do not set quotaHold, or the due path will try a flip and fatal.
        if (noToken && status.privacyStatus !== 'public') result.set(vid, { privacyStatus: 'private', via: 'oembed', noToken: true });
        else result.set(vid, status);
      }
    }
  }
  if (!io.dry && groups.size) io.save();
  io.log(`YouTube visibility: ${requests} batch requests, ${cached} cached advisory reads`);
  return result;
}

export async function publish(vid, channel) {
  const status = await videoStatus(vid, channel);
  const r = await fetch(`${YT}videos?part=status`, { method: 'PUT',
    headers: { authorization: `Bearer ${await ytToken(channel)}`, 'content-type': 'application/json' },
    // An omitted publishAt keeps a Studio schedule in place; only an explicit null drops it (ytapi, 2026-09-30).
    body: JSON.stringify({ id: vid, status: { ...status, privacyStatus: 'public', publishAt: null } }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`publish ${vid}: ${r.status} ${d.error?.errors?.[0]?.reason || ''}`);
  if (d.status?.privacyStatus === 'public') await videoStatus(vid, channel);
  return d.status?.privacyStatus === 'public'; // the PUT echo; a GET read-back lags (ytapi, 2026-09-30)
}

// ---- Content Rewards ----------------------------------------------------------------------------------------------
export async function cap(campaign) { // public API; paused or exhausted campaigns can't take a submit
  // The app origin serves the same public campaign API; contentrewards.com itself was down on 2026-10-20 while the app was up.
  const r = await fetch(`${ORIGIN}/api/campaign/campaigns/${campaign}`, { headers: { 'user-agent': UA } });
  const { data } = await r.json().catch(() => ({}));
  if (!data) throw new Error(`campaign ${campaign}: HTTP ${r.status}, no data`);
  // 2026-11-29: worm d2f9dcd2 stayed status=active after the brand closed submissions; publishing into it lost clips.
  if (data.status !== 'active' || (data.submissionsClosedAt && Date.parse(data.submissionsClosedAt) <= Date.now())) return 0;
  return data.configuration?.maxSubmissionsPerUser ?? null;
}

// "Submit clip" is a Next.js server action: a POST to the campaign page keyed by a build-specific action id. The id
// changes on every Content Rewards deploy, so it is looked up by name in the app's JS chunks on each run.
const actionIds = {};
export async function actionId(name) {
  if (actionIds[name]) return actionIds[name];
  const page = await fetch(PAGE(DEFAULTS.UC1xCBrygVPEwmmzLxSN_zNg), { headers: { 'user-agent': UA } });
  // A whole-site outage (Cloudflare 530 "Origin DNS error", 2026-10-20) read as "changed its app"; say what it is.
  if (!page.ok) throw Object.assign(new Error(`Content Rewards is down (HTTP ${page.status}); holding everything`), { fatal: true });
  const html = await page.text();
  const queue = [...html.matchAll(/\/c\/_next\/static\/chunks\/[\w.\-/]+?\.js/g)].map(m => m[0]), seen = new Set();
  while (queue.length && seen.size < 400) { // plain BFS over ~80 chunks (~10 s); cache ids if it gets slow
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    const js = await (await fetch(ORIGIN + p, { headers: { 'user-agent': UA } })).text();
    for (const m of js.matchAll(/createServerReference\)\("([0-9a-f]{40,42})",[^)]{0,120}?"(\w+)"\)/g)) actionIds[m[2]] ??= m[1];
    if (actionIds[name]) return actionIds[name];
    for (const m of js.matchAll(/static\/chunks\/[\w.\-/]+?\.js/g)) queue.push('/c/_next/' + m[0]);
  }
  throw Object.assign(new Error(`server action ${name} not found in ${seen.size} chunks (Content Rewards changed its app)`), { fatal: true });
}

// Content Rewards' REST API reads a short-lived access cookie. In the browser a 401 runs the refreshSession server
// action (SessionRecovery), which sets fresh cookies, and the call is retried once; the runner does the same with an
// in-memory copy per CR account so ronthegoat and lrnsdc cookies never mix.
// ponytail: refreshed cookies live for one run only; GitHub secrets are never rewritten.
const CR_ENV = { ronthegoat: 'WHOP_CR_COOKIE', lrnsdc: 'WHOP_CR_COOKIE_LRNSDC' };
const crCookies = {};
const cookieEnv = (account = 'ronthegoat') => CR_ENV[account] || `WHOP_CR_COOKIE_${String(account).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
const cookieFor = (account = 'ronthegoat') => {
  const envName = cookieEnv(account);
  const base = (process.env[envName] || '').trim();
  if (!base && account !== 'ronthegoat') throw new Error(`${envName} missing — refusing fallback to ronthegoat`);
  return crCookies[account]?.base === base ? crCookies[account].jar : base;
};
export const mergeCookies = (jar, setCookies) => {
  const m = new Map(jar.split(/;\s*/).filter(Boolean).map(p => [p.split('=')[0], p]));
  for (const c of setCookies) { const p = c.split(';')[0]; m.set(p.split('=')[0], p); }
  return [...m.values()].join('; ');
};
async function refreshSession(campaign, account = 'ronthegoat') {
  const current = cookieFor(account);
  const r = await fetch(PAGE(campaign), { method: 'POST', redirect: 'manual', headers: {
    cookie: current, 'user-agent': UA, accept: 'text/x-component', 'content-type': 'text/plain;charset=UTF-8',
    'next-action': await actionId('refreshSession'), origin: ORIGIN, referer: PAGE(campaign) }, body: '[]' });
  await r.text();
  const set = r.headers.getSetCookie?.() || [];
  if (set.length) {
    const base = (process.env[cookieEnv(account)] || '').trim();
    crCookies[account] = { base, jar: mergeCookies(current, set) };
  }
  return set.length > 0;
}
async function rest(path, campaign, init = {}, account = 'ronthegoat') {
  const go = () => fetch(ORIGIN + path, { redirect: 'manual', ...init, headers: { cookie: cookieFor(account), 'user-agent': UA,
    accept: 'application/json', 'content-type': 'application/json', origin: ORIGIN, referer: PAGE(campaign) } });
  const r = await go();
  if (r.status !== 401) return r;
  const refreshed = await refreshSession(campaign, account);
  console.log(`rest ${path.split('?')[0]} (${account}): 401, refreshSession ${refreshed ? 'set fresh cookies, retrying' : 'set no cookies'}`);
  return refreshed ? go() : r;
}

async function action(name, campaign, args, account = 'ronthegoat') {
  const r = await fetch(PAGE(campaign), { method: 'POST', redirect: 'manual', headers: {
    cookie: cookieFor(account), 'user-agent': UA, accept: 'text/x-component', 'content-type': 'text/plain;charset=UTF-8',
    'next-action': await actionId(name), origin: ORIGIN, referer: PAGE(campaign) }, body: JSON.stringify(args) });
  const text = await r.text();
  if (r.headers.get('cf-mitigated') || r.status === 403) return { blocked: `HTTP ${r.status} ${r.headers.get('cf-mitigated') || ''}`.trim() };
  // The body is an RSC stream: "0:{...}\n1:{...,"success":bool}". Take the line that carries the action's result.
  const res = text.split('\n').map(l => { try { return JSON.parse(l.slice(l.indexOf(':') + 1)); } catch { return null; } })
    .find(o => o && typeof o === 'object' && 'success' in o);
  return res || { blocked: `HTTP ${r.status}, no action result` };
}

// On 2026-10-11 Content Rewards dropped createSubmissionAction: the app now calls its REST API
// (submissionClient.createSubmission = POST /api/submission/submissions, body {campaignId, url}, same session cookie,
// reply {success, data} or {success:false, error:{code, message}}). A fixed REST path doesn't change per deploy.
export async function submit(vid, campaign, url = `https://www.youtube.com/watch?v=${vid}`, account = crAccountFor({ campaign })) {
  let r;
  try {
    r = await rest('/api/submission/submissions', campaign, { method: 'POST', body: JSON.stringify({ campaignId: campaign, url }) }, account);
  } catch (e) {
    if (/refusing fallback to ronthegoat/.test(e.message)) return { stage: 'unauthorized', error: e.message };
    throw e;
  }
  const res = await r.json().catch(() => null);
  if (r.headers.get('cf-mitigated') || !res) return { stage: 'blocked', error: `HTTP ${r.status} ${r.headers.get('cf-mitigated') || 'no JSON'}` };
  if (res.success) return { stage: 'submitted', ...(res.data?.id ? { receipt: { receipt_id: res.data.id,
    campaign_id: campaign, post_url: url, submitted_at: res.data.createdAt || null,
    status: res.data.status || null, review_status: res.data.reviewStatus || null } } : {}) };
  const { code, message } = res.error || {};
  if (/DUPLICATE/.test(code) || /already (?:been )?submitted/i.test(message)) return { stage: 'submitted', note: 'duplicate' }; // already in, e.g. by the laptop
  return { stage: r.status === 401 || /AUTHORIZED/.test(code) ? 'unauthorized' : 'refused', error: `${code}: ${message}` };
}

// A CR 5xx or network blip on the receipt read used to abort the whole run (exit 1, nothing published or submitted):
// 7 runs in a row did nothing on 2026-11-18 17:40-18:10Z. Retry with backoff; only a 4xx (dead session) still aborts.
export async function readReceiptsRetry(wait = ms => new Promise(r => setTimeout(r, ms)), read = readReceipts) {
  let last;
  for (const delay of [0, 4000, 10000, 20000]) {
    if (delay) await wait(delay);
    try { return await read(); } catch (e) { last = e; if (!/HTTP 5\d\d|fetch failed|ETIMEDOUT|ECONNRESET|ENOTFOUND/i.test(e.message)) throw e; }
  }
  throw Object.assign(last, { transient: true });
}

export async function readReceipts(account = 'ronthegoat') {
  const rows = [], seen = new Set();
  let cursor;
  for (let page = 0; page < 20; page++) {
    const r = await rest('/api/submission/submissions?limit=100&creatorView=true' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), DEFAULTS.UC1xCBrygVPEwmmzLxSN_zNg, {}, account);
    const data = await r.json().catch(() => null);
    if (!r.ok || data?.success !== true || !Array.isArray(data.data)) throw new Error(`receipt read failed: HTTP ${r.status}`);
    rows.push(...data.data);
    cursor = data.pagination?.nextCursor;
    if (!cursor) return rows;
    if (seen.has(cursor)) throw new Error('receipt pagination repeated a cursor');
    seen.add(cursor);
  }
  throw new Error('receipt pagination exceeded 20 pages');
}

export function reconcileReceipts(queue, state, rows, { pruneAccounts = [] } = {}) {
  let changed = 0;
  const liveReceiptIds = new Set();
  const liveVids = new Set();
  for (const r of rows) {
    if (r.id) liveReceiptIds.add(r.id);
    const post = r.socialMediaPost;
    const vid = post?.platform && post.platform !== 'youtube' ? socialEntry(post.postUrl || '')?.key : post?.postId;
    if (vid) liveVids.add(vid);
    if (!vid || !r.campaignId || !r.id || !r.createdAt) continue;
    const q = queue[vid];
    const channel = q?.channel || q?.source_channel || state[vid]?.source_channel;
    if ((q && r.campaignId !== q.campaign) || (channel && post.authorId !== channel)
      || (!q && state[vid]?.campaign && state[vid].campaign !== r.campaignId)) continue;
    const rec = state[vid] ??= { campaign: r.campaignId, ...(!q ? { receipt_only: true } : {}) };
    rec.campaign ??= r.campaignId;
    const wasDeleted = Boolean(rec.deleted_on_cr);
    if (wasDeleted) delete rec.deleted_on_cr;
    if (!wasDeleted && rec.whop_receipt?.receipt_id === r.id && rec.whop_receipt?.status === r.status && rec.whop_receipt?.review_status === r.reviewStatus
      && rec.whop_receipt?.author_channel_id === post.authorId && !rec.error) continue;
    if (rec.error) rec.previous_error = rec.error;
    delete rec.error;
    delete rec.submission_terminal;
    rec.submitted = r.createdAt;
    rec.whop_receipt = { receipt_id: r.id, campaign_id: r.campaignId, post_url: r.socialMediaPost.postUrl,
      author_channel_id: r.socialMediaPost.authorId, submitted_at: r.createdAt, status: r.status, review_status: r.reviewStatus };
    changed++;
  }
  if (pruneAccounts.length && rows.length >= 10) {
    const pruneSet = new Set(pruneAccounts);
    const cutoff = Date.now() - 10 * 60e3;
    for (const [vid, rec] of Object.entries(state)) {
      if (vid.startsWith('_') || !rec || typeof rec !== 'object' || !rec.submitted || rec.deleted_on_cr) continue;
      const q = queue[vid];
      const acct = crAccountFor({
        cr_account: q?.cr_account || rec.cr_account,
        channel: q?.channel || q?.source_channel || rec.source_channel,
        campaign: rec.campaign || q?.campaign,
      });
      if (!pruneSet.has(acct)) continue;
      const subMs = Date.parse(rec.submitted);
      if (Number.isFinite(subMs) && subMs > cutoff) continue;
      const stillLive = (rec.whop_receipt?.receipt_id && liveReceiptIds.has(rec.whop_receipt.receipt_id)) || liveVids.has(vid);
      if (!stillLive) {
        rec.deleted_on_cr = iso(Date.now());
        changed++;
      }
    }
  }
  return changed;
}

// Registration (11-11): whop-submit's video_ids input is "VIDEOID" or "VIDEOID=CAMPAIGN-UUID", comma separated.
// Grok sends it when a clip is SCHEDULED (and again at go-live; repeats are no-ops). A given campaign beats
// channel-map.json, so a joint channel or a brand-new channel needs no map entry. A video that isn't public yet is
// watched (checkWatched) and submitted the run it turns public: nothing waits on the RSS feed.
export const parseHints = s => String(s || '').split(/[\s,]+/).filter(Boolean)
  .map(t => t.match(/^([\w-]{11})(?:=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))?$/i)?.slice(1, 3) || t);
export async function registerHints(ids, queue, state, now, io) {
  let n = 0;
  for (const entry of ids) {
    const [vid, given] = Array.isArray(entry) ? [entry[0], entry[1]?.toLowerCase()] : [entry];
    const rec = state[vid];
    if (queue[vid] || rec?.submitted || rec?.unmapped_public_at) { io.log(`hint ${tag(vid)}: already tracked`); continue; }
    try {
      // Check a given campaign now, while a typo can still be fixed. Only a real "no such campaign" answer (404/400)
      // rejects; a network blip, a 5xx, a rate limit or a Cloudflare 403 keeps the registration.
      if (given) {
        const bad = await net.cap(given).then(() => '', e => /HTTP 40[04]/.test(e.message) ? e.message : '');
        if (bad) { io.fatal.push(`REGISTER-REJECTED ${tag(vid)}: Content Rewards does not know that campaign id`); continue; }
      }
      if (!await net.oembedPublic(vid)) {
        if (rec?.watch && (!given || rec.campaign === given)) { io.log(`hint ${tag(vid)}: already watched`); continue; }
        io.log(`hint ${tag(vid)}: not public yet; watching, ${given ? 'campaign given' : 'campaign from the channel map at go-live'}`);
        if (io.dry) continue;
        state[vid] = { ...rec, watch: rec?.watch || iso(now), ...(given ? { campaign: given } : {}) };
        n++;
        continue;
      }
      let channel, text = '';
      try { ({ channel, text } = await net.videoChannel(vid)); } catch (e) { if (!given) throw e; } // the channel is only needed to pick a campaign
      const campaign = given || (rec?.watch && rec.campaign) || VIDEO_MAP[vid] || (CHANNEL_MAP[channel] && campaignFor(channel, text));
      if (!campaign) {
        io.log(`hint ${tag(vid)}: channel ${channel ? tag(channel) : 'unknown'} is not in channel-map.json, or no joint rule matched; skipped`);
        io.fatal.push(`REGISTER-REJECTED ${tag(vid)}: public, no campaign given and its channel has no map rule; send VIDEOID=CAMPAIGN-UUID`);
        continue;
      }
      io.log(`hint ${tag(vid)}: public, ${given ? 'campaign given' : 'campaign from the channel map'}; submitting this run`);
      if (io.dry) continue;
      state[vid] = { ...rec, source_channel: channel, unmapped_public_at: iso(now), campaign, hinted: iso(now) };
      n++;
    } catch (e) { io.log(`hint ${tag(vid)} failed: ${e.message}`); }
  }
  if (n) io.save();
  return n;
}

// File registrations (11-11): Grok's box cannot dispatch a workflow, but it can commit files. Every non-comment line
// of register/*.txt is one registration, encrypted to register.pub (RSA-OAEP-SHA256, base64) because this repo is
// public; it decrypts to the same "VIDEOID" or "VIDEOID=CAMPAIGN-UUID" entry video_ids takes. A line already in
// state costs nothing. A refused line fails one run and is then skipped: the fix is a new line, not an edit.
// Returns rows [line hash, entry | null, fixed status] for ackText.
export async function registerFromFiles(text, prevAck, pem, queue, state, now, io) {
  const prev = new Map(prevAck.split('\n').filter(l => /^[0-9a-f]{12} /.test(l)).map(l => [l.slice(0, 12), l.slice(13)]));
  const rows = [];
  for (const line of new Set(text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')))) {
    const h = createHash('sha256').update(line).digest('hex').slice(0, 12);
    if (prev.get(h)?.startsWith('REJECTED')) { rows.push([h, null, prev.get(h)]); continue; }
    let entry;
    try { entry = parseHints(privateDecrypt({ key: pem, oaepHash: 'sha256' }, Buffer.from(line, 'base64')).toString('utf8'))[0]; } catch { /* not ours, or damaged */ }
    if (!Array.isArray(entry)) {
      rows.push([h, null, 'REJECTED unreadable: encrypt VIDEOID=CAMPAIGN-UUID to register.pub, one per line']);
      io.fatal.push(`REGISTER-REJECTED: register/ line ${h} is unreadable`);
      continue;
    }
    if (process.env.GITHUB_ACTIONS) for (const v of entry) if (v) console.log(`::add-mask::${v}`);
    rows.push([h, entry]);
  }
  const known = ([vid, given]) => { const r = state[vid]; return queue[vid] || r?.submitted || r?.unmapped_public_at || (r?.watch && (!given || r.campaign === given.toLowerCase())); };
  const fresh = rows.filter(r => r[1] && !known(r[1]));
  if (fresh.length) await registerHints(fresh.map(r => r[1]), queue, state, now, io);
  for (const r of fresh) {
    const why = !state[r[1][0]]?.watch && !state[r[1][0]]?.unmapped_public_at && io.fatal.find(f => f.includes(`REGISTER-REJECTED ${tag(r[1][0])}:`));
    if (why) r[2] = `REJECTED ${why.split(': ').slice(1).join(': ')}`;
  }
  return rows;
}
// registrations.ack (public, no ids): one "<line hash> <status>" per registration, rewritten when it changes.
export const ackText = (rows, queue, state) => '# sha256 of each register/ line (first 12 hex), then what the runner did with it\n' + rows.map(([h, entry, fixed]) => {
  const r = (entry && state[entry[0]]) || {};
  return `${h} ${fixed || (r.submitted ? 'submitted' : r.submission_terminal ? 'refused by Content Rewards' : r.public_unsubmitted_alert ? 'MISSED: public past 28 min without a submit'
    : r.unmapped_public_at ? 'public, submitting' : r.watch ? 'watching' : queue[entry[0]] ? 'queued' : 'pending, retried next run')}`;
}).join('\n') + '\n';

// Registered videos that were still private: one oEmbed read each per run. The run that first sees one public stamps
// it, and candidates() submits it in the same run under its registered campaign (else the channel map's).
// ponytail: every watched id is read every run; add a go-live time to the entry if the list ever passes a few hundred.
export const WATCH_DAYS = 21;
export async function checkWatched(queue, state, now, io) {
  let n = 0, waiting = 0;
  await Promise.all(Object.entries(state).map(async ([vid, rec]) => {
    if (!rec.watch || rec.unmapped_public_at || rec.submitted || queue[vid]) return;
    if (now - Date.parse(rec.watch) > WATCH_DAYS * 864e5) { delete rec.watch; n++; io.log(`watched ${tag(vid)}: still not public after ${WATCH_DAYS} days; dropped`); return; }
    try {
      if (!await net.oembedPublic(vid)) { waiting++; return; }
      let channel, text = '';
      try { ({ channel, text } = await net.videoChannel(vid)); } catch (e) { if (!rec.campaign) throw e; }
      const campaign = rec.campaign || VIDEO_MAP[vid] || (CHANNEL_MAP[channel] && campaignFor(channel, text));
      if (!campaign) { // stays watched: re-registering it as VIDEOID=CAMPAIGN inside the window still submits it
        if (!rec.watch_alert) { rec.watch_alert = iso(now); n++; io.fatal.push(`PUBLIC-UNSUBMITTED ${vid} [${tag(vid)}]: registered without a campaign and its channel has no map rule; re-register it as VIDEOID=CAMPAIGN-UUID`); }
        return;
      }
      Object.assign(rec, { source_channel: channel, unmapped_public_at: iso(now), campaign, hinted: iso(now) });
      n++;
      io.log(`watched ${tag(vid)}: now public; submitting this run`);
    } catch (e) { io.log(`watched ${tag(vid)} check failed: ${e.message}`); }
  }));
  if (waiting) io.log(`watching ${waiting} registered videos that are not public yet`);
  if (n) io.save();
  return n;
}

export async function discoverUnregistered(queue, state, now, io) {
  const channels = [...new Set([...Object.values(queue).map(q => q.channel || q.source_channel), ...Object.keys(CHANNEL_MAP)].filter(Boolean))];
  let added = 0, sole = 0, down = 0;
  await Promise.all(channels.map(async channel => {
    try {
      for (const [vid, at, text] of await net.feed(channel)) {
        // A watched (registered, still private per oEmbed) video belongs to checkWatched and its registered campaign.
        if (queue[vid] || state[vid]?.submitted || state[vid]?.unmapped_public_at || state[vid]?.watch || now < at || now - at > 24 * 3600e3) continue;
        // A per-video override wins. Otherwise exactly one campaign on this channel -> submit under it.
        // Zero or several: ambiguous, soft. Same-day public uploads are inside the 24h window above.
        const campaigns = VIDEO_MAP[vid] ? [VIDEO_MAP[vid]]
          : CHANNEL_MAP[channel] ? [campaignFor(channel, text)].filter(Boolean)
          : [...new Set([...Object.values(queue).filter(q => (q.channel || q.source_channel) === channel).map(q => q.campaign), DEFAULTS[channel]].filter(Boolean))];
        if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${vid}`); // public log: ids found after the start-up mask
        state[vid] = { ...state[vid], source_channel: channel, unmapped_public_at: iso(at), coverage_alert: iso(now), ...(campaigns.length === 1 ? { campaign: campaigns[0] } : {}) };
        if (campaigns.length === 1) { sole++; continue; }
        added++;
      }
    } catch (e) { if (!down++) io.log(`upload coverage feed read failed: ${e.message}`); }
  }));
  // One line, not one per channel. Registered videos don't need the feed; unregistered ones are invisible while it is down.
  if (down) io.log(`WARNING: YouTube channel feed unreadable for ${down} of ${channels.length} channels; only registered videos (video_ids) are seen this run`);
  if (sole) { io.save(); io.log(`detected ${sole} public uploads outside the queue on single-campaign channels; submitting inside ${PUBLIC_SUBMIT_WINDOW / 60e3} min, else PUBLIC-UNSUBMITTED`); }
  if (added) {
    io.save();
    io.log(`WARNING: detected ${added} public uploads outside the submission queue with an ambiguous/unknown campaign; left unregistered; continuing queued submits`);
    // Soft: ambiguous or unknown campaign, nothing to submit under. Laptop-closed runs must still submit every queued public clip.
    io.fatal.push('Unregistered public uploads need exact campaign/source/review records; no publish or submit permission inferred');
  }
  return added + sole;
}

// Content Rewards dropped listMySubmissionsAction (~10-21), which held every clip as "session dead". The session check
// now goes through the same REST API submit() uses, so it can only fail when submitting would fail too.
export async function whopCheck(account = 'ronthegoat') { // read-only: does the account's CR cookie still open the app?
  const r = await restCheck(DEFAULTS.UC1xCBrygVPEwmmzLxSN_zNg, account);
  return r.startsWith('ok') ? 'ok' : r;
}
export async function restCheck(campaign = DEFAULTS.UC1xCBrygVPEwmmzLxSN_zNg, account = 'ronthegoat') { // read-only: does the REST API that submit() uses accept the session (after a refresh)?
  let r;
  try { r = await rest('/api/submission/appeals/standing', campaign, {}, account); }
  catch (e) { return e.message; }
  // No query params, so an accepted session answers 422 VALIDATION; only 401/403 mean the auth failed.
  if (r.headers.get('cf-mitigated')) return `blocked (HTTP ${r.status} ${r.headers.get('cf-mitigated')})`;
  return r.status === 401 || r.status === 403 ? `HTTP ${r.status} ${(await r.json().catch(() => ({}))).error?.code || ''}`.trim() : `ok (HTTP ${r.status})`;
}
async function checkWhopAccount(io, account = 'ronthegoat') {
  if (account === 'ronthegoat' && io.whop !== undefined) return io.whop;
  io.whopByAccount ??= {};
  if (!(account in io.whopByAccount)) {
    const res = await net.whopCheck(account).catch(e => e.message);
    io.whopByAccount[account] = res;
    if (account === 'ronthegoat') io.whop = res;
  }
  return io.whopByAccount[account];
}

// ---- Instagram Login ----------------------------------------------------------------------------------------------
const redactIG = value => String(value).split(process.env.IG_TOKEN || '\0').join('[redacted]')
  .split(encodeURIComponent(process.env.IG_TOKEN || '\0')).join('[redacted]');

async function igRequest(url, options = {}) {
  let r;
  try { r = await fetch(url, { signal: AbortSignal.timeout(120_000), ...options }); }
  catch { throw new Error('instagram HTTP unavailable'); } // never echo a URL, header, token or fetch cause
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw Object.assign(new Error(`instagram HTTP ${r.status}: ${d.error?.code ?? ''}/${d.error?.error_subcode ?? ''} ${redactIG(d.error?.message || '')}`.trim()), { fatal: true });
  return d;
}

const igGet = (edge, fields) => igRequest(IG + edge + (fields ? `?fields=${encodeURIComponent(fields)}` : ''),
  { headers: { authorization: `Bearer ${process.env.IG_TOKEN}` } });
const igPost = (edge, fields) => igRequest(IG + edge, { method: 'POST',
  headers: { authorization: `Bearer ${process.env.IG_TOKEN}`, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
function igAsset(asset) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\.mp4$/.test(asset)) throw new Error('invalid Instagram asset name');
  return asset;
}
function igRelease(args) {
  try { return execFileSync('gh', ['release', ...args, '--repo', REPO], { env: process.env, windowsHide: true, stdio: 'pipe', timeout: 120_000 }); }
  catch (e) { throw new Error(`gh release ${args[0]} failed (exit ${e.status ?? 'timeout'})`); }
}

export const net = { feed, isPublic, oembedPublic, videoChannel, videoStatuses, cap, publish, submit, whopCheck, ig: {
  me: () => igGet('me', 'user_id,username'),
  // Instagram Login takes Reels only by video_url: upload_type=resumable answered "The parameter video_url is
  // required" (probe run 37201477081, 2026-10-04). Meta fetches the file itself from link() below.
  create: (id, caption, videoUrl) => igPost(`${id}/media`, { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: 'true' }),
  // A short-lived signed download URL for a private ig-media asset (the API's octet-stream redirect), never stored.
  // the signed URL lives ~5 min and Meta fetches on create; host the files publicly if fetches start failing.
  link: async asset => {
    let rel;
    try { rel = JSON.parse(execFileSync('gh', ['api', `repos/${REPO}/releases/tags/ig-media`], { env: process.env, windowsHide: true, stdio: 'pipe', timeout: 60_000 })); }
    catch (e) { throw new Error(`gh api ig-media failed (exit ${e.status ?? 'timeout'})`); }
    const a = rel.assets?.find(x => x.name === igAsset(asset));
    if (!a) throw new Error(`asset ${asset} is not in ig-media`);
    const r = await fetch(a.url, { redirect: 'manual', headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: 'application/octet-stream' } });
    const loc = r.headers.get('location');
    if (!loc) throw new Error(`asset link for ${asset}: HTTP ${r.status}`);
    return loc;
  },
  status: id => igGet(id, 'status_code'),
  publish: (id, container) => igPost(`${id}/media_publish`, { creation_id: container }),
  permalink: id => igGet(id, 'permalink,shortcode'),
  limit: id => igGet(`${id}/content_publishing_limit`, 'quota_usage,config'),
  refresh: () => igRequest(`https://graph.instagram.com/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: process.env.IG_TOKEN })}`),
  download: (asset, tmp) => { igRelease(['download', 'ig-media', '--pattern', igAsset(asset), '--dir', tmp]); return path.join(tmp, asset); },
  deleteAsset: asset => igRelease(['delete-asset', 'ig-media', igAsset(asset), '-y']),
} };

// Queue key and fields for a TikTok / Instagram post URL (the laptop's cross_post.py writes the same shape).
export function socialEntry(url) {
  let m = url.match(/tiktok\.com\/@[^/]+\/video\/(\d+)/);
  if (m) return { key: `tt:${m[1]}`, platform: 'tiktok', url: url.split('?')[0] };
  m = url.match(/instagram\.com\/(?:[^/]+\/)?(reel|p)\/([\w-]+)/);
  if (m) return { key: `ig:${m[2]}`, platform: 'instagram', url: `https://www.instagram.com/${m[1]}/${m[2]}/` };
  return null;
}

// ---- planning (same rules as whop_watch.py) -------------------------------------------------------------------
// Can this campaign take one more submit? Looked up once per campaign per run. A failed lookup counts as closed:
// holding costs one 15-minute run, while publishing into a paused campaign loses the clip (AftPinWeR88, TV Pilot #3
// paused, one bad lookup on 2026-10-14 12:15Z published it after 12 days held).
const recordAccount = (vid, r, queue = {}) => crAccountFor({
  cr_account: queue[vid]?.cr_account || r?.cr_account,
  channel: queue[vid]?.channel || queue[vid]?.source_channel || r?.source_channel || r?.whop_receipt?.author_channel_id,
  campaign: r?.campaign || queue[vid]?.campaign,
});

async function open(campaign, state, io, account = 'ronthegoat', queue = {}) {
  io.caps ??= {};
  const capKey = `${account}:${campaign}`;
  if (!(capKey in io.caps)) {
    let limit;
    try { limit = await net.cap(campaign); } catch (e) { io.log(`cap lookup ${campaign} failed (${e.message}): holding its clips, retry next run`); return io.caps[capKey] = false; }
    const used = (account === 'ronthegoat' ? (USED_BEFORE[campaign] || 0) : 0)
      + Object.entries(state).filter(([vid, r]) => !vid.startsWith('_') && r && r.campaign === campaign && r.submitted && !r.deleted_on_cr && recordAccount(vid, r, queue) === account).length;
    io.caps[capKey] = limit == null || used < limit;
    if (!io.caps[capKey]) io.log(`holding ${campaign} (${account}) clips private: campaign paused or at its cap (${used}/${limit})`);
  }
  return io.caps[capKey];
}

// Is this campaign dead (paused / out of budget / refunded / per-user cap reached)? A public clip on a dead campaign can
// never be submitted, so a miss there is a soft warning, not a CI failure (7 dead-campaign publics burned CI after PR #7,
// run 41015646131). A failed lookup is NOT dead: unknown stays a hard fail. Looked up once per campaign per run.
async function dead(campaign, state, io, account = 'ronthegoat', queue = {}) {
  if (!campaign) return false;
  io.dead ??= {};
  const deadKey = `${account}:${campaign}`;
  if (!(deadKey in io.dead)) {
    try {
      const limit = await net.cap(campaign);
      const used = (account === 'ronthegoat' ? (USED_BEFORE[campaign] || 0) : 0)
        + Object.entries(state).filter(([vid, r]) => !vid.startsWith('_') && r && r.campaign === campaign && r.submitted && !r.deleted_on_cr && recordAccount(vid, r, queue) === account).length;
      io.dead[deadKey] = limit === 0 || (limit != null && used >= limit);
    } catch (e) { io.log(`dead-campaign lookup ${campaign} failed (${e.message}): treating as live`); io.dead[deadKey] = false; }
  }
  return io.dead[deadKey];
}
const deadWarn = (io, vid, campaign, what) => { const m = `dead campaign: ${what} ${tag(vid)} on paused/out-of-budget campaign ${campaign}; cannot be submitted (warning only)`; io.log(`WARNING: ${m}`); io.fatal.push(m); };

// A public clip with no receipt that we can no longer auto-submit (past 28 min, no campaign, or submit failed).
// Never republish. This is a HARD failure (exit 1, GitHub email): see FOREVER-SUBMIT-RULE.md. The pass keeps going so every other due clip still submits.
function noteReconcile(io, vid, q, now, isDead = false) {
  const row = {
    vid,
    campaign: q.campaign || null,
    channel: q.channel || q.source_channel || null,
    url: q.url || `https://www.youtube.com/watch?v=${vid}`,
    detected_at: iso(now),
    reason: isDead ? 'PUBLIC-UNSUBMITTED-DEAD-CAMPAIGN' : 'PUBLIC-UNSUBMITTED',
    action: 'never republish',
  };
  (io.reconcile ??= []).push(row);
  if (isDead) { deadWarn(io, vid, q.campaign, 'public monitored clip'); return; }
  const msg = `PUBLIC-UNSUBMITTED ${vid}: public monitored clip is past ${PUBLIC_SUBMIT_WINDOW / 60e3} min or has no campaign; never republish`;
  io.log(`WARNING: ${msg}`);
  io.fatal.push(msg);
  if (io.reconcileFile === false || io.dry) return;
  const file = io.reconcileFile || path.join(DIR, 'RECONCILE.json');
  try { writeFileSync(file, JSON.stringify(io.reconcile, null, 1) + '\n'); }
  catch (e) { io.log(`RECONCILE.json write failed: ${e.message}`); }
}

export async function candidates(queue, state, now, io) {
  const out = new Map(); // vid -> [campaign, public since]
  const visibility = await readVisibility(queue, state, now, io);
  const visibleNow = async (vid, q) => {
    const status = visibility.get(vid);
    if (!status) return net.isPublic(vid, q, now);
    if (status.error) throw status.error;
    return status.privacyStatus === 'public';
  };
  for (const channel of Object.keys({ ...DEFAULTS, ...CHANNEL_MAP })) {
    // A registered video keeps the campaign it was registered with; the map only decides for the rest.
    const registered = vid => (state[vid]?.watch || state[vid]?.unmapped_public_at) && state[vid].campaign;
    try { for (const [vid, t, text] of await net.feed(channel)) { const campaign = registered(vid) || VIDEO_MAP[vid] || campaignFor(channel, text); if (campaign && now - t <= WINDOW) out.set(vid, [campaign, t]); } }
    catch { /* discoverUnregistered already logged the feed outage once; a feed hiccup mustn't stop the queued videos */ }
  }
  const pub = vid => state[vid]?.published || queue[vid].published;
  const last = {}; // latest publish per channel, for GAP: after a long outage held clips go out one per channel per GAP
  for (const [vid, q] of Object.entries(queue)) if (q.channel && pub(vid)) last[q.channel] = Math.max(last[q.channel] || 0, Date.parse(pub(vid)));
  const rules = Object.fromEntries(Object.values(queue).filter(q => q.channel && (q.min_gap_minutes || q.max_posts_per_manila_day)).map(q => [q.channel, q]));
  const postingTime = r => Date.parse(r.released_at || r.published || r.whop_receipt?.submitted_at || '');
  const author = (vid, r) => queue[vid]?.channel || queue[vid]?.source_channel || r.whop_receipt?.author_channel_id;
  const manilaDay = t => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
  for (const [vid, r] of Object.entries(state)) if (rules[author(vid, r)] && Number.isFinite(postingTime(r))) { const ch = author(vid, r); last[ch] = Math.max(last[ch] || 0, postingTime(r)); }
  for (const [vid, q] of Object.entries(queue).sort((a, b) => a[1].at.localeCompare(b[1].at))) {
    if (state[vid]?.submitted || state[vid]?.submission_terminal) { out.delete(vid); continue; }
    if (q.mode === 'monitor') {
      out.delete(vid);
      if (state[vid]?.coverage_alert) continue;
      let visible = false, oembedOnly = false;
      const status = visibility.get(vid);
      try { visible = await visibleNow(vid, q); }
      catch (e) {
        io.log(`monitored clip ${vid} visibility: ${e.message}`);
        // Quota or a missing refresh token: oEmbed is the public check. A public clip still submits below.
        if (apiBlind(e.message)) {
          try { visible = (!q.platform || q.platform === 'youtube') && await net.oembedPublic(vid); } catch { /* still unknown */ }
          io.log(`monitored clip ${vid}: oEmbed public=${!!visible}; Data API unavailable`);
          if (!visible) { io.holds = (io.holds || 0) + 1; continue; }
          oembedOnly = true;
        } else if (!state[vid]?.coverage_error) { (state[vid] ??= { campaign: q.campaign }).coverage_error = iso(now); io.save(); io.fatal.push(`monitored clip ${vid} cannot verify visibility: ${e.message}`); }
      }
      if (status?.via === 'oembed') oembedOnly = true;
      if (!visible) continue;
      const at = slot(q.at);
      // oEmbed is not public for a private or scheduled clip. A public oEmbed before the queue slot
      // is not submitted: without an authenticated privacy read, the slot is the early-submit guard.
      if (oembedOnly && Number.isFinite(at) && now < at) {
        io.holds = (io.holds || 0) + 1;
        io.log(`monitored clip ${vid}: oEmbed public before slot ${q.at}; holding`);
        continue;
      }
      if (visible && !state[vid]?.coverage_alert) {
        const rec = state[vid] ??= { campaign: q.campaign };
        const recorded = Date.parse(rec.published || '');
        // No Data API publishedAt (no refresh token, or quota). The slot is when this clip was scheduled
        // to go public; the 28-minute submit window is measured from that time.
        const since = publicTimes[vid] ? Date.parse(publicTimes[vid])
          : (Number.isFinite(recorded) ? recorded : (oembedOnly && Number.isFinite(at) ? at : now));
        if (q.campaign && now - since <= PUBLIC_SUBMIT_WINDOW && !rec.submission_terminal) {
          // Already public with a campaign and still inside the window: submit it (never republish). A failed attempt
          // is retried next run until the window closes, then hard-fails below.
          const campaign = VIDEO_MAP[vid] || q.campaign;
          rec.campaign = campaign;
          rec.published ??= iso(since);
          io.save();
          io.log(`monitored clip ${vid} is public (${Math.floor((now - since) / 60e3)} min); submitting, never republishing`);
          out.set(vid, [campaign, since]);
          continue;
        }
        rec.coverage_alert = iso(now);
        io.save();
        // Past the window (or no campaign): hard fail so the miss is emailed. Never republish.
        noteReconcile(io, vid, q, now, await dead(q.campaign, state, io));
      }
      continue;
    }
    if (q.mode === 'api') { out.delete(vid); continue; }
    if (out.has(vid)) continue;
    const at = slot(q.at);
    // A held clip can be made public manually before its slot. Detect its actual public time and submit.
    let visible = false;
    if (q.channel && !pub(vid)) {
      try { visible = await visibleNow(vid, q); }
      catch (e) {
        io.log(`visibility read ${vid} failed: ${e.message}`);
        // Quota or no refresh token: oEmbed decides. A still-private clip is not published blind.
        if (apiBlind(e.message) && (!q.platform || q.platform === 'youtube')) {
          if (await net.oembedPublic(vid)) visible = true;
          else { io.holds = (io.holds || 0) + 1; continue; }
        } else { io.fatal.push(`${vid}: ${e.message}`); continue; }
      }
    }
    if (q.channel && !pub(vid) && visible) {
      const since = publicTimes[vid] ? Date.parse(publicTimes[vid]) : now;
      (state[vid] ??= { campaign: q.campaign }).published = iso(since);
      io.save();
      io.log(`detected existing public video ${vid} (slot ${q.at})`);
      last[q.channel] = since;
      if (now - since <= WINDOW) out.set(vid, [q.campaign, since]);
      continue;
    }
    if (q.channel && !pub(vid) && now >= at) {
      // When the Data API cannot flip privacy (quota dead, or this channel has no refresh token), the clip
      // must already have publishAt from upload time. Cloud only detects public via oEmbed and submits.
      if (visibility.get(vid)?.noToken) {
        io.holds = (io.holds || 0) + 1;
        io.log(`${vid}: no refresh token; oEmbed not public; holding for publishAt`);
        continue;
      }
      // oEmbed said not public. Still try the Data API publish: a quota latch must not leave a due clip private
      // for the rest of the day. A 403 is logged and retried next run; it is not an email.
      if (visibility.get(vid)?.quotaHold) io.log(`${vid}: oEmbed not public under YouTube quota; trying publish`);
      const rule = rules[q.channel] || {};
      const gap = rule.min_gap_minutes ? rule.min_gap_minutes * 60000 : GAP;
      if (last[q.channel] && now - last[q.channel] < gap) continue;
      if (rule.max_posts_per_manila_day && Object.entries(state).filter(([id, r]) => author(id, r) === q.channel
        && Number.isFinite(postingTime(r)) && manilaDay(postingTime(r)) === manilaDay(now)).length >= rule.max_posts_per_manila_day) continue;
      // A paused or capped campaign can't take the submit, so publishing would burn the clip's 30-minute window for
      // nothing (TIyZahZmFZE, TV Pilot #1 paused, 2026-10-02). Keep it private until the campaign reopens.
      const account = crAccountFor({ ...q, channel: q.channel || q.source_channel, campaign: q.campaign });
      if (!(await open(q.campaign, state, io, account, queue))) continue;
      // Never make a clip public that can't be submitted: check the Whop session once per account per run before publishing.
      const whop = await checkWhopAccount(io, account);
      if (whop !== 'ok') {
        const prefix = account === 'ronthegoat' ? 'whop session:' : `whop session (${account}):`;
        if (!io.fatal.some(f => f.startsWith(prefix))) { io.fatal.push(`${prefix} ${whop}; nothing published`); io.log(`${prefix} ${whop}: holding ${vid}`); }
        continue;
      }
      let ok = false;
      try { ok = await net.publish(vid, q.channel); }
      catch (e) { io.log(`publish ${vid} failed: ${e.message}`); if (e.fatal && !YT_NO_TOKEN.test(e.message || '')) io.fatal.push(e.message); }
      if (ok) {
        // We flipped it public in this run. Submit now, from this pass — a lagged snippet.publishedAt must not
        // push the clip out of the 30-minute window or into the next cron.
        const since = now;
        last[q.channel] = since;
        const rec = state[vid] ??= { campaign: q.campaign };
        rec.published = iso(since);
        rec.released_at = iso(now);
        io.save(); // before the submit, so a crash can't lead to a second publish with a fresh window
        io.log(`published ${vid} (slot ${q.at})`);
        out.set(vid, [q.campaign, since]);
      }
      continue;
    }
    const since = pub(vid) ? Date.parse(pub(vid)) : at;
    if (now - since >= -2 * 60e3 && now - since <= (q.platform === 'tiktok' && q.scheduled === true ? TT_WINDOW : WINDOW) && !state[vid]?.submitted && !state[vid]?.submission_terminal) {
      // One unreadable clip must not kill the pass for every other clip (TikTok/IG entries included).
      // Quota misses are normally oEmbed'd in readVisibility. This covers a clip that never entered that batch:
      // any YouTube clip, not only ones we already marked published, so a Studio publishAt can still be submitted.
      try {
        let vis;
        try { vis = await visibleNow(vid, q); }
        catch (e) {
          if ((!q.platform || q.platform === 'youtube') && apiBlind(e.message)) {
            vis = await net.oembedPublic(vid);
            io.log(`${vid}: ${e.message}; oEmbed public=${vis}`);
            if (!vis) io.holds = (io.holds || 0) + 1;
          } else throw e;
        }
        // A publish stamp (this runner or the laptop fallback) means the clip was already made public.
        // A false oEmbed answer must not drop it out of the 30-minute window.
        if (vis || pub(vid)) {
          if (!vis && pub(vid)) io.log(`${vid}: oEmbed did not confirm; submitting from recorded publish time`);
          out.set(vid, [q.campaign, since]);
        }
      }
      catch (e) { io.log(`visibility read ${vid} failed: ${e.message}`); io.fatal.push(`${vid}: ${e.message}`); }
    }
  }
  // Unregistered public uploads on a single-campaign channel (discoverUnregistered stamped state[vid].campaign).
  for (const [vid, rec] of Object.entries(state)) {
    if (queue[vid] || !rec.unmapped_public_at || !rec.campaign || rec.submitted || rec.submission_terminal || rec.public_unsubmitted_alert) continue;
    const since = Date.parse(rec.unmapped_public_at);
    // A CR receipt for this video under ANY campaign/author (reconcileReceipts skips mismatches) counts as submitted:
    // Pending/Approved/Rejected on CR is the truth (FOREVER-SUBMIT-RULE). Do not burn CI on it; flag the mismatch instead.
    const any = io.receiptByVid?.get(vid.replace(/^\w+:/, ''));
    if (any) { rec.submitted ??= any.createdAt; rec.receipt_mismatch = { receipt_id: any.id, campaign_id: any.campaignId, author_channel_id: any.socialMediaPost?.authorId, status: any.status, review_status: any.reviewStatus }; io.save(); io.log(`unregistered public ${tag(vid)}: CR receipt exists (${any.reviewStatus || any.status}) under another campaign/author; counted submitted`); continue; }
    if (now - since <= PUBLIC_SUBMIT_WINDOW) { io.log(`unregistered public ${vid} (${Math.floor((now - since) / 60e3)} min): submitting under its channel's only campaign`); out.set(vid, [rec.campaign, since]); continue; }
    rec.public_unsubmitted_alert = iso(now);
    io.save();
    const recAcct = recordAccount(vid, rec, queue);
    if (await dead(rec.campaign, state, io, recAcct, queue)) { deadWarn(io, vid, rec.campaign, 'unregistered public'); continue; }
    io.log(`WARNING: unregistered public ${vid} is past ${PUBLIC_SUBMIT_WINDOW / 60e3} min without a receipt`);
    io.fatal.push(`PUBLIC-UNSUBMITTED ${vid} [${tag(vid)}]: unregistered public upload past ${PUBLIC_SUBMIT_WINDOW / 60e3} min without a submission receipt`);
  }
  return out;
}

export async function plan(queue, state, now, io) {
  const used = {}, todo = [];
  for (const [vid, r] of Object.entries(state)) {
    if (vid.startsWith('_') || !r || !r.submitted || r.deleted_on_cr) continue;
    const k = `${recordAccount(vid, r, queue)}:${r.campaign}`;
    used[k] = (used[k] || 0) + 1;
  }
  const found = [...(await candidates(queue, state, now, io))].sort((a, b) => a[1][1] - b[1][1]);
  for (const [vid, [campaign, since]] of found) {
    if (state[vid]?.submitted || state[vid]?.submission_terminal) continue;
    let limit;
    try { limit = await net.cap(campaign); } catch (e) { io.log(`skip ${vid}: cap lookup failed (${e.message}), retry next run`); continue; }
    const q = queue[vid], s = state[vid];
    const acct = crAccountFor({
      cr_account: q?.cr_account || s?.cr_account,
      channel: q?.channel || q?.source_channel || s?.source_channel,
      campaign,
    });
    const k = `${acct}:${campaign}`;
    const n = (acct === 'ronthegoat' ? (USED_BEFORE[campaign] || 0) : 0) + (used[k] || 0);
    if (limit != null && n >= limit) { io.log(`skip ${vid}: ${campaign} (${acct}) is at its cap (${n}/${limit})`); continue; }
    used[k] = (used[k] || 0) + 1;
    todo.push([vid, campaign, since]);
  }
  return todo;
}

async function submitClip(queue, state, now, io, vid, campaign, since) {
  const age = Math.floor((now - since) / 60e3);
  const q = queue[vid], s = state[vid];
  const account = crAccountFor({
    cr_account: q?.cr_account || s?.cr_account,
    channel: q?.channel || q?.source_channel || s?.source_channel,
    campaign,
  });
  let res;
  // One attempt. A "publish time not visible" refusal used to sleep 60s inside the run; the 5-minute
  // loop retries it. Sleeping here stalls every other clip under volume.
  try { res = await net.submit(vid, campaign, q?.url, account); }
  catch (e) { res = { stage: 'error', error: e.message }; if (e.fatal) io.fatal.push(e.message); }
  io.log(`${vid} -> ${campaign}: ${res.stage}${res.note ? ` (${res.note})` : ''}${res.error ? ` ${res.error}` : ''} (public ${age} min)`);
  const rec = (state[vid] ??= { campaign });
  if (res.stage === 'submitted') { rec.submitted = iso(Date.now()); delete rec.error; if (res.note) rec.note = res.note; if (res.receipt) rec.whop_receipt = res.receipt; }
  else { rec.error = `${res.stage}: ${res.error || ''}`.trim(); if (['unauthorized', 'blocked'].includes(res.stage)) io.fatal.push(`${vid}: ${rec.error}`); }
  // Brand closed submissions or creator hit campaign post limit: no retry can succeed, so stop retrying and stop failing the run.
  if (res.stage === 'refused' && /SUBMISSIONS_ON_HOLD|reached this campaign.?s post limit/i.test(res.error || '')) { rec.submission_terminal = /SUBMISSIONS_ON_HOLD/.test(res.error || '') ? 'campaign closed submissions' : 'campaign creator post limit reached'; io.log(`${vid}: ${rec.submission_terminal}; not retried`); }
  // Auto-submit of a public monitor / unregistered clip failed: hard fail (exit 1) so it is emailed while there is time.
  else if (res.stage !== 'submitted' && (queue[vid]?.mode === 'monitor' || (!queue[vid] && rec.unmapped_public_at))) {
    if (await dead(campaign, state, io, account, queue)) deadWarn(io, vid, campaign, 'auto-submit failed for public clip');
    else io.fatal.push(`PUBLIC-UNSUBMITTED ${vid}: auto-submit failed (${res.stage})`);
  }
  if (res.stage === 'refused' && /within 30 minutes|past (?:that |the )?window/i.test(res.error || '')) {
    rec.submission_terminal = 'Whop refused the posting-time window';
    io.fatal.push(`${vid}: Whop refused the posting-time window; preserve the public video and reconcile its first-public time`);
  }
  // D27 (10-12) and heje3041 (10-20): a TikTok CR can't read at 30 min stayed unreadable for the whole 3-h window while
  // oEmbed said public. Fail the run once so GitHub emails while there is still time to repost it directly.
  if (queue[vid]?.platform === 'tiktok' && /couldn't read/i.test(res.error || '') && age >= 30 && !rec.alerted) {
    rec.alerted = iso(Date.now());
    io.fatal.push(`${vid}: Content Rewards still can't read this TikTok after ${age} min; repost it directly (${queue[vid].url})`);
  }
  io.save(); // sync write of the shared state object; each clip finishes before the next resume
}

export async function pass(queue, state, now, io) {
  const todo = await plan(queue, state, now, io);
  // ponytail: 5-wide matches a 5-minute tick. Raise the slice if Content Rewards accepts more concurrent posts.
  for (let i = 0; i < todo.length; i += 5)
    await Promise.all(todo.slice(i, i + 5).map(([vid, campaign, since]) => submitClip(queue, state, now, io, vid, campaign, since)));
}

export async function igPass(queue, state, now, io) {
  const entries = Object.entries(queue).filter(([key, q]) => key.startsWith('igs:') && q.mode === 'api')
    .sort((a, b) => a[1].at.localeCompare(b[1].at));
  if (!process.env.IG_TOKEN) { io.log(`instagram api: IG_TOKEN not set, skipping ${entries.length} entries`); return; }
  io.igUser ??= await net.ig.me();
  const igUser = process.env.IG_USER;
  if (igUser && io.igUser.username !== igUser) throw new Error(`IG_TOKEN is for ${redactIG(io.igUser.username)}, not the configured IG_USER`);
  const id = io.igUser.user_id;
  if (!id) throw new Error('instagram: user_id missing');
  if (io.dry) {
    const limit = (await net.ig.limit(id)).data?.[0];
    io.log(`instagram api: user ${io.igUser.username}, publishing limit ${limit?.quota_usage ?? 'unknown'}/${limit?.config?.quota_total ?? 'unknown'}`);
  }
  // Token age: a refresh returns a *new* token (the old one keeps its own 60-day expiry), so comparing it to IG_TOKEN
  // always failed (2026-10-04). Track when this token (by hash, never the value) was first seen and warn from day 50.
  // the runner can't rewrite its own secret; upgrade path is a PAT secret plus the secrets API.
  const hash = createHash('sha256').update(process.env.IG_TOKEN).digest('hex').slice(0, 12);
  if (state._igtoken?.hash !== hash && !io.dry) { state._igtoken = { hash, since: iso(now) }; io.save(); }
  const age = (now - Date.parse(state._igtoken?.since || iso(now))) / 864e5;
  if (age >= 50) io.fatal.push(`IG token is ${Math.floor(age)} days old (Instagram tokens last 60): rerun \`gh secret set IG_TOKEN\` with a fresh one`);
  let last = Math.max(0, ...Object.entries(state).filter(([key, r]) => key.startsWith('igs:') && r.published).map(([, r]) => Date.parse(r.published)));
  for (const [key, q] of entries) {
    const rec = io.dry ? { ...(state[key] || { campaign: q.campaign }) } : (state[key] ??= { campaign: q.campaign });
    if (rec.submitted || rec.failed) continue;
    const at = slot(q.at);
    if (!Number.isFinite(at)) { io.fatal.push(`${key}: invalid slot`); continue; }
    try {
      const igAcct = crAccountFor({ ...q, campaign: q.campaign });
      if (!rec.container && !rec.published && now >= at - 40 * 60e3 && now <= at + 6 * 60 * 60e3 && await open(q.campaign, state, io, igAcct, queue)) {
        if (io.dry) io.log(`would stage ${key} (${q.asset}, slot ${q.at})`);
        else {
          const container = await net.ig.create(id, q.caption, await net.ig.link(q.asset));
          if (!container.id) throw new Error('instagram: create returned no id');
          rec.container = container.id;
          rec.staged = iso(now);
          io.save();
          io.log(`staged ${key}: container ${rec.container}`);
        }
      }
      if (!rec.published && (rec.container || io.dry && now <= at + 6 * 60 * 60e3) && now >= at) {
        if (!(await open(q.campaign, state, io, igAcct, queue))) continue;
        const account = igAcct;
        const whop = await checkWhopAccount(io, account);
        if (whop !== 'ok') {
          const prefix = account === 'ronthegoat' ? 'whop session:' : `whop session (${account}):`;
          if (!io.fatal.some(f => f.startsWith(prefix))) io.fatal.push(`${prefix} ${whop}; nothing published`);
          io.log(`${prefix} ${whop}: holding ${key}`);
          continue;
        }
        if (now - last < IG_GAP) { io.log(`instagram gap: holding ${key}`); continue; }
        if (io.dry) { io.log(`would publish ${key} (slot ${q.at})`); last = now; continue; }
        const { status_code: status } = await net.ig.status(rec.container);
        if (status === 'IN_PROGRESS') { io.log(`${key}: IN_PROGRESS; wait for next run`); continue; }
        if (rec.publishing || status === 'PUBLISHED') {
          io.fatal.push(`${key}: publish outcome needs reconciliation; container ${rec.container}; refusing another publish`);
          continue;
        }
        if (status === 'ERROR' || status === 'EXPIRED') {
          delete rec.container;
          rec.tries = (rec.tries || 0) + 1;
          if (rec.tries >= 3) { rec.failed = status; io.fatal.push(`${key}: ${status} after ${rec.tries} tries`); }
          io.save(); io.log(`${key}: ${status}, try ${rec.tries}/3`); continue;
        }
        if (status !== 'FINISHED') throw new Error(`instagram: unknown container status ${status}`);
        rec.publishing = iso(now);
        io.save(); // a lost publish response must never trigger a blind second publish
        const media = await net.ig.publish(id, rec.container);
        if (!media.id) throw new Error('instagram: publish returned no id; reconciliation required');
        rec.media_id = media.id;
        rec.published = iso(now);
        delete rec.publishing;
        last = now;
        io.save(); // keep media id even if permalink lookup fails
      }
      if (rec.published && !rec.submitted && now - Date.parse(rec.published) >= 0 && now - Date.parse(rec.published) <= WINDOW) {
        if (io.dry) { io.log(`would submit ${key}: ${rec.url || `media ${rec.media_id}`}`); continue; }
        if (!rec.url) {
          const media = await net.ig.permalink(rec.media_id);
          if (!/^https:\/\/(?:www\.)?instagram\.com\/(?:reel|p)\/[\w-]+\/?$/.test(media.permalink || '')) throw new Error('instagram: missing or invalid permalink');
          rec.url = media.permalink;
          io.save(); // URL is durable BEFORE the submit
          io.log(`published ${key}: ${rec.url} (slot ${q.at})`);
        }
        let res;
        const account = crAccountFor({ ...q, campaign: q.campaign });
        try { res = await net.submit(key, q.campaign, rec.url, account); }
        catch (e) { res = { stage: 'error', error: e.message }; if (e.fatal) io.fatal.push(redactIG(e.message)); }
        io.log(`${key} -> ${q.campaign}: ${res.stage}${res.note ? ` (${res.note})` : ''}${res.error ? ` ${redactIG(res.error)}` : ''}`);
        if (res.stage === 'submitted') { rec.submitted = iso(now); delete rec.error; if (res.note) rec.note = res.note; }
        else { rec.error = redactIG(`${res.stage}: ${res.error || ''}`.trim()); if (['unauthorized', 'blocked'].includes(res.stage)) io.fatal.push(`${key}: ${rec.error}`); }
        delete io.caps?.[`${account}:${q.campaign}`]; // subsequent entries must see this run's new submission count
        io.save();
        if (!rec.asset_deleted) {
          try { await net.ig.deleteAsset(q.asset); rec.asset_deleted = true; io.save(); }
          catch (e) { io.log(`${key}: asset cleanup failed: ${redactIG(e.message)}`); }
        }
      }
    } catch (e) { rec.error = redactIG(e.message); if (!io.dry) io.save(); io.log(`${key}: ${rec.error}`); io.fatal.push(`${key}: ${rec.error}`); }
  }
}

// GitHub emails when the job exits non-zero. Quota, a channel with no refresh token, a clip still waiting on
// publishAt, an empty TikTok queue, public uploads with an ambiguous/unknown campaign, and a transient Google 5xx on YouTube token refresh (after one retry)
// are expected. A revoked refresh token (invalid_grant) and a real Content Rewards / Whop failure still exit 1.
// A public monitor / unregistered clip that is past 28 min or failed auto-submit is `PUBLIC-UNSUBMITTED <id>`: always exit 1.
export const EXPECTED_FAILURE = /dead campaign|quotaExceeded|quota|rateLimitExceeded|publishAt|private hold|still private|not public yet|queue is empty|no tiktok|unregistered public uploads|no refresh token|transient google 5xx/i;
export function splitFatals(fatals) {
  const soft = [], hard = [];
  // PUBLIC-UNSUBMITTED is always hard, even if its text mentions an expected phrase.
  for (const f of fatals) (!/^PUBLIC-UNSUBMITTED\b/.test(f) && EXPECTED_FAILURE.test(f) ? soft : hard).push(f);
  return { soft, hard };
}

const load = f => JSON.parse(readFileSync(path.join(DIR, f), 'utf8'));

// laptop-state.json: clips the laptop published/submitted itself when a cloud run failed (whop_watch.py fallback).
// Only the laptop writes it; merged here so this runner skips them. Saved state.json then carries them too.
export function mergeLaptop(state, laptop) {
  for (const [vid, rec] of Object.entries(laptop)) state[vid] = { ...rec, ...state[vid] };
  return state;
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const queue = load('queue.json'), state = mergeLaptop(load('state.json'), existsSync(path.join(DIR, 'laptop-state.json')) ? load('laptop-state.json') : {});
  if (existsSync(path.join(DIR, 'channel-map.json'))) {
    const map = load('channel-map.json');
    Object.assign(CHANNEL_MAP, map.channels || {});
    Object.assign(VIDEO_MAP, map.videos || {});
    Object.assign(CR_ACCOUNTS, map.cr_accounts || {});
  }
  // Public repo: Actions logs are public too, so mask every clip, campaign, channel and post id before anything prints.
  if (process.env.GITHUB_ACTIONS) {
    const mask = k => { if (k && String(k).length > 5) console.log(`::add-mask::${k}`); };
    for (const [c, v] of Object.entries(CHANNEL_MAP)) { mask(c); for (const x of (typeof v === 'string' ? [v] : Object.values(v))) mask(x); }
    for (const [vid, camp] of Object.entries(VIDEO_MAP)) { mask(vid); mask(camp); }
    for (const k of Object.keys(CR_ACCOUNTS)) mask(k);
  }
  if (process.env.GITHUB_ACTIONS)
    for (const [vid, q] of [...Object.entries(queue), ...Object.entries(state)])
      for (const v of [vid, vid.replace(/^\w+:/, ''), q.campaign, q.channel, q.source_channel, q.url, q.permalink]) if (v && String(v).length > 5) console.log(`::add-mask::${v}`);
  // video_ids is read from the dispatch event file, not from the step's env: Actions prints a step's env block in this
  // public log before any mask exists. VIDEO_IDS stays as the local/test way in.
  let dispatched = process.env.VIDEO_IDS || '';
  try { dispatched ||= JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).inputs?.video_ids || ''; } catch { /* not a dispatch */ }
  if (process.env.GITHUB_ACTIONS) for (const v of dispatched.split(/[\s,=]+/)) if (v.length > 5) console.log(`::add-mask::${v}`);
  // STATE_OUT: a laptop run (refresh-session.mjs --local) saves to laptop-state.json, so each file keeps one writer.
  const io = { dry, log: m => console.log(`${new Date().toISOString().slice(0, 19)}Z ${m}`), fatal: [],
    save: () => dry || writeFileSync(path.join(DIR, process.env.STATE_OUT || 'state.json'), JSON.stringify(state, null, 1) + '\n') };
  try {
    let rows;
    try { rows = await readReceiptsRetry(); } catch (e) {
      if (!e.transient) throw e;
      // Still 5xx after retries: submit anyway. Receipts only dedupe; CR answers a repeat with CONFLICT duplicate-post.
      io.log(`${e.message}: receipts unreadable after retries; continuing without reconciliation (a duplicate submit is refused by CR)`);
      rows = []; io.receiptsDegraded = true;
    }
    for (const acct of Object.keys(CR_ENV).filter(a => a !== 'ronthegoat' && (process.env[CR_ENV[a]] || '').trim())) {
      try { rows.push(...await readReceiptsRetry(undefined, () => readReceipts(acct))); }
      catch (e) {
        io.log(`receipt read (${acct}): ${e.message}`);
        if (!e.transient) {
          io.whopByAccount ??= {};
          io.whopByAccount[acct] = `receipt reconciliation unavailable (${e.message})`;
          io.fatal.push(`receipt reconciliation (${acct}) unavailable; holding ${acct} publications`);
        }
      }
    }
    io.receiptByVid = new Map(rows.filter(r => r.socialMediaPost?.postId).map(r => [r.socialMediaPost.postId, r]));
    if (!dry && !io.receiptsDegraded) {
      const prunedAccounts = ['ronthegoat', ...Object.keys(CR_ENV).filter(a => a !== 'ronthegoat' && (process.env[CR_ENV[a]] || '').trim() && !io.whopByAccount?.[a])];
      const n = reconcileReceipts(queue, state, rows, { pruneAccounts: prunedAccounts });
      if (n) { io.save(); io.log(`reconciled ${n} existing submission receipts`); }
    }
    else if (!io.receiptsDegraded) io.log(`receipt reconciliation readable: ${rows.length} records`);
  } catch (e) {
    io.log(e.message);
    io.fatal.push('receipt reconciliation unavailable; holding new publications');
    io.whop = 'receipt reconciliation unavailable';
    if (!dry) { process.exitCode = 1; return; }
  }
  const parsed = parseHints(dispatched), hints = parsed.filter(Array.isArray);
  // A malformed entry fails the run (red, emailed): a silently dropped registration is a missed submit later.
  if (parsed.length > hints.length) io.fatal.push(`REGISTER-REJECTED: ${parsed.length - hints.length} malformed video_ids entries (want VIDEOID or VIDEOID=CAMPAIGN-UUID)`);
  if (hints.length) await registerHints(hints, queue, state, Date.now(), io);
  const regDir = path.join(DIR, 'register'), ackFile = path.join(DIR, 'registrations.ack');
  let regRows = [];
  if (!dry && existsSync(regDir) && existsSync(path.join(DIR, 'register-key.json'))) {
    const text = readdirSync(regDir).filter(f => f.endsWith('.txt')).sort().map(f => readFileSync(path.join(regDir, f), 'utf8')).join('\n');
    regRows = await registerFromFiles(text, existsSync(ackFile) ? readFileSync(ackFile, 'utf8') : '', load('register-key.json').pem, queue, state, Date.now(), io);
  }
  if (!dry) await checkWatched(queue, state, Date.now(), io);
  if (!dry) await discoverUnregistered(queue, state, Date.now(), io);
  if (dry) {
    io.log(`whop session: ${await whopCheck()}`);
    io.log(`whop rest api: ${await restCheck()}`);
    if ((process.env.WHOP_CR_COOKIE_LRNSDC || '').trim() || Object.values(CR_ACCOUNTS).includes('lrnsdc')) {
      io.log(`whop session (lrnsdc): ${await whopCheck('lrnsdc')}`);
      io.log(`whop rest api (lrnsdc): ${await restCheck(DEFAULTS.UC1xCBrygVPEwmmzLxSN_zNg, 'lrnsdc')}`);
    }
    // Submit path for every campaign with a clip due in the next 26 h: campaign open + REST auth, i.e. everything a
    // real submit needs short of the POST itself.
    const soon = Object.entries(queue).filter(([vid, q]) => !state[vid]?.submitted && slot(q.at) > Date.now() - WINDOW && slot(q.at) < Date.now() + 26 * 3600e3);
    for (const c of new Set(soon.map(([, q]) => q.campaign))) {
      const acct = crAccountFor({ campaign: c, ...(soon.find(([, q]) => q.campaign === c)?.[1] || {}) });
      io.log(`submit ready ${c} (${soon.filter(([, q]) => q.campaign === c).map(([v, q]) => `${v}@${q.at}`).join(', ')}): cap ${await cap(c).catch(e => e.message)}, rest (${acct}) ${await restCheck(c, acct)}`);
    }
    for (const ch of new Set(Object.values(queue).map(q => q.channel).filter(Boolean)))
      try { await ytToken(ch); io.log(`youtube ${ch}: ok`); } catch (e) { io.log(`youtube ${ch}: ${e.message}`); }
    net.publish = async (vid, ch) => { io.log(`would publish ${vid} on ${ch}`); return false; };
    net.submit = async (vid, campaign, url) => ({ stage: 'dry-run', error: `would submit ${url || vid}` });
    // PROBE (workflow input): comma-separated post URLs, checked from this runner as social queue entries would be.
    for (const url of (process.env.PROBE || '').split(',').map(s => s.trim()).filter(Boolean)) {
      const q = socialEntry(url);
      if (!q) { io.log(`probe ${url}: not a TikTok or Instagram post URL`); continue; }
      let pub; try { pub = await net.isPublic(q.key, q); } catch (e) { pub = `error ${e.message}`; }
      if (q.platform === 'tiktok' && pub !== true) { // say why: status and the start of the body (no secrets involved)
        const r = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(q.url)}`, { headers: { 'user-agent': UA } }).catch(e => ({ status: e.message, text: async () => '' }));
        io.log(`probe ${q.key}: tiktok oembed HTTP ${r.status} ${(await r.text()).replace(/\s+/g, ' ').slice(0, 160)}`);
      }
      io.log(`probe ${q.key}: public=${pub}; ${pub === true ? (await net.submit(q.key, 'ad06c6d9-d46f-4b03-9bf8-58bf8a09cf5b', q.url)).error : 'would wait'}`);
    }
    // IG_PROBE (workflow input): an ig-media asset name. Creates and uploads a Reel container, polls its status,
    // and never publishes (an unpublished container expires in 24 h). Proves the upload path end to end.
    if (process.env.IG_PROBE) try {
      const me = await net.ig.me(), c = await net.ig.create(me.user_id, 'probe (never published)', await net.ig.link(process.env.IG_PROBE));
      io.log(`ig probe: container ${c.id ? 'created' : 'missing'}`);
      let s; for (let i = 0; i < 18 && !['FINISHED', 'ERROR', 'EXPIRED'].includes(s); i++) { await new Promise(r => setTimeout(r, 10e3)); s = (await net.ig.status(c.id)).status_code; }
      io.log(`ig probe: status ${s} (not published)`);
    } catch (e) { io.log(`ig probe failed: ${redactIG(e.message)}`); }
  }
  // A laptop run (refresh-session.mjs --local) has no IG_TOKEN (it lives only in Actions secrets): leave IG to the cloud.
  if (!process.env.IG_TOKEN) io.log('no IG_TOKEN: instagram pass skipped');
  else try { await igPass(queue, state, Date.now(), io); }
  catch (e) { io.fatal.push(redactIG(e.message)); }
  await pass(queue, state, Date.now(), io);
  if (regRows.length) { const ack = ackText(regRows, queue, state); if (!existsSync(ackFile) || readFileSync(ackFile, 'utf8') !== ack) writeFileSync(ackFile, ack); }
  const { soft, hard } = splitFatals(io.fatal);
  if (soft.length) console.log(`::warning::SOFT (expected, no failure): ${soft.join(' | ')}`);
  if (hard.length) { console.error(`FAILED: ${hard.join(' | ')}`); process.exitCode = 1; } // real failure -> GitHub emails
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e.message); process.exitCode = 1; });
