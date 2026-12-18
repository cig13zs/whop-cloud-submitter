#!/usr/bin/env node
// Cloud uploader: uploads staged clips to YouTube as scheduled Shorts (private + publishAt), so the laptop
// can be off. The laptop only stages (stage.mjs): it encrypts the mp4 into the draft release `yt-media` and
// adds a row to uploads.json. YouTube flips the video public at publishAt; run.mjs then submits it to CR as
// for any public upload on a mapped channel.
//
// Google keeps every video uploaded by an unaudited API project private ("locked"), so this stays off
// (repo variable UPLOAD_ON) until the YouTube API audit passes. A clip still private 15 min after its
// publishAt is marked `locked` and fails the run loudly.
//
//   node upload.mjs [--dry-run]   one pass (needs YT_CLIENT, YT_REFRESH_TOKENS, DATA_KEY, GH_TOKEN)
//   node upload.mjs selftest      offline test with a fake YouTube
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, publicEncrypt } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBytes, sealBytes } from './crypt.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(DIR, 'uploads.json');
const RELEASE = 'yt-media';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const THUMB = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set?uploadType=media&videoId=';
const YT = 'https://www.googleapis.com/youtube/v3/';
// Budget: videos.insert has its own default bucket of 100 calls a day, apart from the 10,000 units the reads
// use (Google's quota guide, updated 2026-11-12). 40/day supports 10+/day across multiple Google accounts.
const PER_DAY = Number(process.env.UPLOADS_PER_DAY || 40);
const MAX_PER_RUN = Number(process.env.MAX_UPLOADS_PER_RUN || 3);
const MAX_LEAD_MS = Number(process.env.MAX_UPLOAD_LEAD_H || 3) * 3600e3; // keep >3h rows in encrypted GitHub yt-media bank; upload to YouTube on the day itself (<=3h before publishAt)
const INSTANT_EARLY_MS = Number(process.env.INSTANT_EARLY_MIN || 15) * 60e3; // instant_public rows stay in encrypted GitHub bank until <=15m before target slot
const INSTANT_LATE_MS = Number(process.env.INSTANT_LATE_H || 4) * 3600e3; // 4h grace for cron jitter before marking missed
const MIN_CHANNEL_UPLOAD_GAP_MS = Number(process.env.MIN_CHANNEL_UPLOAD_GAP_H || 4) * 3600e3;
const MIN_LEAD_MS = 20 * 60e3; // YouTube rejects a publishAt in the past; don't race one that is minutes away
const LOCK_AFTER_MS = 15 * 60e3;
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

export const assetName = slug => `${slug}.mp4.enc`;
export const thumbAssetName = slug => `${slug}.thumb.enc`;
const normTitle = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const pacificDay = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

// Resolve both native schedules and the separate private-to-public queue before an insert.
export function paceReason(row,rows,flips){
  const at=Date.parse(row.publishAt),ch=row.channel;
  const day=ms=>Math.floor((ms+28800000)/86400000);
  if(!Number.isFinite(at)||!ch||row.pace_hold)return 'invalid or held slot';
  const key=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const scene=row.scene_review;
  if(scene&&(!key(scene.scene)||!key(scene.payoff)))return 'incomplete scene review';
  if(scene&&rows.some(o=>o!==row&&o.scene_review&&key(o.scene_review.scene)===key(scene.scene)&&
    key(o.scene_review.payoff)===key(scene.payoff)))return 'same scene and payoff';
  const times=new Set();
  for(const o of rows){
    if(o===row||o.channel!==ch||o.pace_hold||['withdrawn','cancelled','missed','failed'].includes(o.state))continue;
    const t=Date.parse(o.publishAt);
    if(Number.isFinite(t))times.add(t);
    else if(['uploaded','staged'].includes(o.state))return 'incomplete schedule';
  }
  for(const o of Object.values(flips)){
    if(o.channel!==ch)continue;
    const t=Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(o.at)?o.at.replace(' ','T')+':00+08:00':o.at);
    if(!Number.isFinite(t))return 'unreadable private schedule';
    times.add(t);
  }
  const limit=row.daily_ceiling===1?1:row.daily_ceiling===3?3:2;
  if([...times].filter(t=>day(t)===day(at)).length>=limit)return 'channel day full';
  if([...times].some(t=>Math.abs(t-at)<(limit===1?20:limit===3?6.5:11.5)*3600000))return 'channel spacing';
  return null;
}
// One pass over uploads.json rows: { slug, channel, title, description, publishAt, categoryId?, state, ... }
// states: staged -> uploaded (video_id) -> live, or failed / locked / missed.
export async function pass(rows, { now = Date.now(), io, flips, dry = false, sleep = sleepMs, maxPerRun = MAX_PER_RUN, maxLeadMs = MAX_LEAD_MS, minChGapMs = MIN_CHANNEL_UPLOAD_GAP_MS } = {}) {
  const log = [], fatal = [];
  const today = pacificDay(now);
  let used = rows.filter(r => r.uploaded_at && pacificDay(Date.parse(r.uploaded_at)) === today).length;
  let runUploaded = 0;
  const chUploadedThisRun = new Set();

  // 1) Readback: did YouTube make the uploaded ones public? Still private after publishAt = the audit lock.
  for (const r of rows.filter(r => r.state === 'uploaded' && Date.parse(r.publishAt) + LOCK_AFTER_MS < now)) {
    const s = await io.status(r.channel, r.video_id);
    if (s?.privacyStatus === 'public') { r.state = 'live'; log.push(`${r.slug} ${r.video_id} is public`); }
    else { r.state = 'locked'; fatal.push(`${r.slug} ${r.video_id} still ${s?.privacyStatus || 'missing'} 15 min after publishAt: API audit lock? Set it public in Studio and turn UPLOAD_ON off`); }
  }

  // 2) Upload staged rows, earliest slot first — anti-burst paced (<24h lead, max 1/channel/run, max 3/run, >=4h channel gap).
  for (const r of rows.filter(r => r.state === 'staged').sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt))) {
    // A prior acknowledgement outranks a stale queue label. Preserve media for reconciliation.
    if(r.video_id || r.uploaded_at){
      r.state='locked';r.error='Prior upload evidence on a staged row. Verify the native video before retry.';
      fatal.push(r.slug+': '+r.error);continue;
    }
    const sameMedia=r.sha256&&rows.find(x=>x!==r&&x.sha256===r.sha256&&
      (x.pace_hold||x.video_id||x.uploaded_at||!['failed','withdrawn','cancelled','missed'].includes(x.state)));
    if(sameMedia){
      fatal.push(r.slug+': repeated media with '+sameMedia.slug+'; reconcile before upload');
      continue;
    }
    const at = Date.parse(r.publishAt);
    const instant = Boolean(r.instant_public);
    if (instant) {
      if (now - at > INSTANT_LATE_MS) { r.state = 'missed'; fatal.push(`${r.slug}: instant slot ${r.publishAt} passed >${Math.round(INSTANT_LATE_MS / 3600e3)}h ago; restage it on a later slot`); continue; }
      if (at - now > INSTANT_EARLY_MS) { log.push(`${r.slug}: holding privately in GitHub bank (${Math.round((at - now) / 60e3)}m until instant-public slot)`); continue; }
    } else {
      if (!(at > now + MIN_LEAD_MS)) { r.state = 'missed'; fatal.push(`${r.slug}: publishAt ${r.publishAt} passed before upload; restage it on a later slot`); continue; }
      if (at - now > maxLeadMs) { log.push(`${r.slug}: waiting (${Math.round((at - now) / 3600e3)}h ahead > ${Math.round(maxLeadMs / 3600e3)}h lead window)`); continue; }
    }
    if (used >= PER_DAY) { log.push(`${r.slug}: daily upload budget ${PER_DAY} used; next Pacific day`); continue; }
    if (runUploaded >= maxPerRun) { log.push(`${r.slug}: per-run anti-burst cap (${maxPerRun}) reached; next 30m tick`); continue; }
    if (chUploadedThisRun.has(r.channel)) { log.push(`${r.slug}: 1/channel/run cap on ${r.channel}; next tick`); continue; }
    const lastChUp = rows.filter(x => x.channel === r.channel && x.uploaded_at).reduce((m, x) => Math.max(m, Date.parse(x.uploaded_at) || 0), 0);
    if (lastChUp && now - lastChUp < minChGapMs) { log.push(`${r.slug}: channel ${r.channel} uploaded ${Math.round((now - lastChUp) / 60e3)}m ago (<${Math.round(minChGapMs / 3600e3)}h gap); waiting`); continue; }
    const dupRow = rows.find(x => x !== r && x.video_id && x.channel === r.channel && (x.slug === r.slug || normTitle(x.title) === normTitle(r.title)));
    if (dupRow) { r.state = 'withdrawn'; r.error = `dedup: already uploaded as ${dupRow.video_id} (${dupRow.slug})`; log.push(`${r.slug}: skipped duplicate row of ${dupRow.video_id}`); continue; }
    const reason=flips!==undefined?paceReason(r,rows,flips):null;
    if(reason||r.pace_hold){fatal.push(r.slug+': '+(reason||'held'));continue}
    if (dry) { log.push(`DRY ${r.slug} -> ${r.channel} at ${r.publishAt}`); runUploaded++; chUploadedThisRun.add(r.channel); continue; }
    if (io.findExisting) {
      try {
        const existingId = await io.findExisting(r.channel, r.title);
        if (existingId) {
          Object.assign(r,{state:'locked',candidate_video_id:existingId,error:'Title match requires native identity and time reconciliation'});
          fatal.push(r.slug+': '+r.error);
          continue;
        }
      } catch (e) { fatal.push(r.slug+': native duplicate check unavailable, no insert attempted'); continue; }
    }
    try {
      if (runUploaded > 0 && sleep) await sleep(20_000 + Math.floor(Math.random() * 25_000));
      const bytes = openBytes(io.download(assetName(r.slug)));
      if(r.sha256&&createHash('sha256').update(bytes).digest('hex')!==r.sha256){
        r.state='locked';r.error='The media does not match the staged hash';
        fatal.push(r.slug+': '+r.error);continue;
      }
      const statusBody = instant
        ? { privacyStatus: 'public', selfDeclaredMadeForKids: false, containsSyntheticMedia: false }
        : { privacyStatus: 'private', publishAt: new Date(at).toISOString(), selfDeclaredMadeForKids: false, containsSyntheticMedia: false };
      const video = await io.insert(r.channel, {
        snippet: {
          title: r.title,
          description: r.description || '',
          categoryId: r.categoryId || '24',
          defaultLanguage: r.defaultLanguage || 'en',
          defaultAudioLanguage: r.defaultAudioLanguage || 'en',
        },
        status: statusBody,
      }, bytes);
      if (!video?.id) throw Object.assign(new Error('no video id in the upload response'),{uncertainInsert:true});
      if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${video.id}`); // public log, like run.mjs
      if (instant) {
        if (video.status?.privacyStatus && video.status.privacyStatus !== 'public') {
          Object.assign(r,{video_id:video.id,uploaded_at:new Date(now).toISOString(),state:'locked',
            error:`Direct instant-public upload read back as ${video.status.privacyStatus}. Reconcile the returned ID.`});
          used++;runUploaded++;chUploadedThisRun.add(r.channel);fatal.push(r.slug+': '+r.error);continue;
        }
        Object.assign(r, { state: 'live', video_id: video.id, uploaded_at: new Date(now).toISOString(), error: null });
        used++;
        runUploaded++;
        chUploadedThisRun.add(r.channel);
        log.push(`${r.slug} published INSTANT PUBLIC ${video.id} on ${r.channel} (zero publishAt)`);
      } else {
        if (Date.parse(video.status?.publishAt) !== at) {
          Object.assign(r,{video_id:video.id,uploaded_at:new Date(now).toISOString(),state:'locked',
            error:'publishAt read back did not match the requested slot. Reconcile the returned ID.'});
          used++;runUploaded++;chUploadedThisRun.add(r.channel);fatal.push(r.slug+': '+r.error);continue;
        }
        Object.assign(r, { state: 'uploaded', video_id: video.id, uploaded_at: new Date(now).toISOString(), error: null });
        used++;
        runUploaded++;
        chUploadedThisRun.add(r.channel);
        log.push(`${r.slug} uploaded ${video.id} on ${r.channel}, public at ${r.publishAt}`);
      }
      if (r.thumbnail && io.setThumbnail) {
        try {
          const tBytes = openBytes(io.download(thumbAssetName(r.slug)));
          await io.setThumbnail(r.channel, video.id, tBytes, r.thumbnail);
          r.thumbnail_applied = true;
          log.push(`${r.slug}: custom thumbnail applied`);
          try { io.deleteAsset(thumbAssetName(r.slug)); } catch { /* harmless */ }
        } catch (e) {
          r.thumbnail_error = e.message;
          log.push(`${r.slug}: custom thumbnail skipped (${e.message})`);
        }
      }
      try { io.deleteAsset(assetName(r.slug)); } catch (e) { log.push(`${r.slug}: asset delete failed (${e.message}); harmless`); }
    } catch (e) {
      if(e.uncertainInsert){
        r.state='locked';r.error='Upload outcome unknown. Reconcile native ID before retry.';
        fatal.push(r.slug+': '+r.error);continue;
      }
      r.attempts = (r.attempts || 0) + 1;
      r.error = e.message;
      if (/quotaExceeded|dailyLimitExceeded|uploadLimitExceeded/i.test(e.message)) { log.push(`${r.slug}: ${e.message}; stopping this pass`); break; }
      if (r.attempts >= 3) { r.state = 'failed'; fatal.push(`${r.slug} failed 3 times: ${e.message}`); }
      else log.push(`${r.slug} attempt ${r.attempts} failed: ${e.message}`);
    }
  }

  // 3) Register VIDEOID=CAMPAIGN (register/*.txt) so the runner watches the private video and submits it the run it
  // goes public. 11-23: without this a cloud upload on a channel with no map rule went public and was never submitted.
  for (const r of rows.filter(r => r.video_id && r.campaign && !r.registered && !['locked','withdrawn','cancelled','failed','missed'].includes(r.state))) {
    if (dry) { log.push(`DRY register ${r.slug}`); continue; }
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(r.campaign)) { fatal.push(`${r.slug}: campaign "${r.campaign}" is not a full CR campaign UUID; register it by hand`); continue; }
    try { io.register(r.video_id, r.campaign); r.registered = new Date(now).toISOString(); log.push(`${r.slug} registered for submit at go-live`); }
    catch (e) { fatal.push(`${r.slug}: registration failed (${e.message}); it will NOT be submitted unless registered`); }
  }
  return { log, fatal };
}

// --- real I/O (GitHub Actions) ---
async function ytFetch(channel, url, init) {
  const { ytToken } = await import('./run.mjs');
  const r = await fetch(url, { ...init, headers: { ...init?.headers, authorization: `Bearer ${await ytToken(channel)}` } });
  return r;
}
async function apiError(r) {
  const d = await r.json().catch(() => ({}));
  return new Error(`${r.status} ${d.error?.errors?.[0]?.reason || ''} ${d.error?.message || ''}`.trim());
}
const gh = args => execFileSync('gh', ['release', ...args, '-R', 'cig13zs/whop-cloud-submitter'], { stdio: 'pipe', timeout: 300_000 });
export const realIO = {
  download(asset) {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'ytm-'));
    try { gh(['download', RELEASE, '--pattern', asset, '--dir', tmp]); return readFileSync(path.join(tmp, asset)); }
    finally { rmSync(tmp, { recursive: true, force: true }); }
  },
  deleteAsset: asset => gh(['delete-asset', RELEASE, asset, '-y']),
  // One new register/ file per pass (README: add files, never edit old ones); upload.yml commits it.
  register(vid, campaign) {
    const line = publicEncrypt({ key: readFileSync(path.join(DIR, 'register.pub')), oaepHash: 'sha256' }, Buffer.from(`${vid}=${campaign}`)).toString('base64');
    this.regFile ||= path.join(DIR, 'register', `cloud-upload-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
    appendFileSync(this.regFile, line + '\n');
  },
  async insert(channel, body, bytes) {
    const init = await ytFetch(channel, UPLOAD, { method: 'POST', body: JSON.stringify(body), headers: {
      'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(bytes.length) } });
    if (!init.ok) throw await apiError(init);
    try{
      const put = await ytFetch(channel, init.headers.get('location'), { method: 'PUT', body: bytes, headers: { 'content-type': 'video/mp4' } });
      if (!put.ok) throw await apiError(put);
      const reply=await put.json();
      if(!reply?.id)throw Error('Missing receipt');
      return reply;
    }catch(e){throw Object.assign(new Error('Cannot confirm media receipt'),{uncertainInsert:true});}
  },
  async setThumbnail(channel, videoId, bytes, mime = 'image/png') {
    const r = await ytFetch(channel, `${THUMB}${encodeURIComponent(videoId)}`, {
      method: 'POST', body: bytes, headers: { 'content-type': mime },
    });
    if (!r.ok) throw await apiError(r);
    return r.json();
  },
  async status(channel, id) {
    const r = await ytFetch(channel, `${YT}videos?part=status&id=${encodeURIComponent(id)}`);
    if (!r.ok) throw await apiError(r);
    return (await r.json()).items?.[0]?.status;
  },
  async findExisting(channel, title) {
    if (!/^UC[\w-]{20,}$/.test(channel || '')) throw Error('Invalid target channel');
    const uploadsPl = 'UU' + channel.slice(2);
    const r = await ytFetch(channel, `${YT}playlistItems?part=snippet&playlistId=${encodeURIComponent(uploadsPl)}&maxResults=25`);
    if (!r.ok) throw Error('Could not verify uploads playlist: '+r.status);
    const want = normTitle(title);
    const body=await r.json();
    if (!Array.isArray(body.items)) throw Error('Unverified uploads playlist response');
    const hits=body.items.filter(it=>normTitle(it?.snippet?.title)===want);
    if(hits.length>1 || (hits.length&&!hits[0]?.snippet?.resourceId?.videoId))throw Error('Ambiguous existing upload');
    const hit=hits[0];
    return hit?.snippet?.resourceId?.videoId || null;
  },
};

async function main(argv) {
  if (argv[0] === 'selftest') return selftest();
  if (!existsSync(FILE)) return console.log('no uploads.json; nothing staged');
  const rows = JSON.parse(readFileSync(FILE, 'utf8'));
  const flips=JSON.parse(readFileSync(path.join(DIR,'queue.json'),'utf8'));
  if(!flips||typeof flips!=='object'||Array.isArray(flips))throw Error('Missing private schedule');
  const { log, fatal } = await pass(rows, { io: realIO, flips, dry: argv.includes('--dry-run') });
  for (const l of log) console.log(l);
  if (!argv.includes('--dry-run')) writeFileSync(FILE, JSON.stringify(rows, null, 1) + '\n');
  for (const f of fatal) console.log(`FATAL ${f}`);
  if (fatal.length) process.exitCode = 2;
}

async function selftest() {
  const assert = (c, m) => { if (!c) throw new Error(`selftest: ${m}`); };
  const { randomBytes } = await import('node:crypto');
  process.env.DATA_KEY = randomBytes(32).toString('base64');
  const now = Date.parse('2026-11-14T10:00:00Z');
  const mp4 = Buffer.from('fake mp4 bytes');
  const assets = { [assetName('a')]: sealBytes(mp4), [assetName('b')]: sealBytes(mp4), [assetName('c')]: sealBytes(mp4) };
  const sent = [], deleted = [];
  const io = {
    download: n => { if (!assets[n]) throw new Error('no asset'); return assets[n]; },
    deleteAsset: n => deleted.push(n),
    insert: async (ch, body, bytes) => { sent.push({ ch, body, bytes }); return { id: `vid${sent.length}`, status: { privacyStatus: body.status.privacyStatus, publishAt: body.status.publishAt } }; },
    status: async (ch, id) => ({ privacyStatus: id === 'old1' ? 'public' : 'private' }),
    register: (vid, campaign) => regs.push(`${vid}=${campaign}`),
  };
  const regs = [];
  const CAMP = 'de2b2ee3-bb22-453e-ae1a-c07bf89c5ef4';
  const iso = h => new Date(now + h * 3600e3).toISOString();
  const rows = [
    { slug: 'b', channel: 'UC2', title: 'B', publishAt: iso(2), state: 'staged' },
    { slug: 'a', channel: 'UC1', title: 'A', publishAt: iso(1), state: 'staged', campaign: CAMP },
    { slug: 'a2', channel: 'UC1', title: 'A2 same ch', publishAt: iso(2.5), state: 'staged' },
    { slug: 'far', channel: 'UC3', title: 'Far 8h', publishAt: iso(8), state: 'staged' },
    { slug: 'pre', channel: 'UC1', state: 'uploaded', video_id: 'pre1', publishAt: iso(1.5), campaign: 'de2b2ee3' },
    { slug: 'late', channel: 'UC1', title: 'L', publishAt: iso(0.1), state: 'staged' },
    { slug: 'old', channel: 'UC1', state: 'uploaded', video_id: 'old1', publishAt: iso(-1) },
    { slug: 'stuck', channel: 'UC1', state: 'uploaded', video_id: 'stuck1', publishAt: iso(-1) },
    { slug: 'soon', channel: 'UC1', state: 'uploaded', video_id: 'soon1', publishAt: iso(-0.1) },
  ];
  const { fatal } = await pass(rows, { now, io, sleep: null });
  const by = s => rows.find(r => r.slug === s);
  assert(sent.length === 2 && sent[0].body.snippet.title === 'A' && sent[1].body.snippet.title === 'B', 'uploads earliest slot first across channels');
  assert(by('a2').state === 'staged', 'enforces max 1 upload per channel per run');
  assert(by('far').state === 'staged', 'holds >3h lead rows staged in GitHub bank until day-of window');
  assert(sent[0].bytes.equals(mp4), 'decrypts the asset before upload');
  assert(sent[0].body.status.privacyStatus === 'private' && sent[0].body.status.publishAt === iso(1), 'scheduled private with publishAt');
  assert(sent[0].body.status.containsSyntheticMedia === false && sent[0].body.status.selfDeclaredMadeForKids === false, 'altered + kids off');
  assert(sent[0].body.snippet.defaultLanguage === 'en' && sent[0].body.snippet.defaultAudioLanguage === 'en', 'defaults to English language/audio tags');
  assert(by('a').state === 'uploaded' && by('a').video_id === 'vid1', 'records the video id');
  assert(deleted.includes(assetName('a')), 'deletes the uploaded asset');
  assert(by('late').state === 'missed', 'a slot under 20 min away is missed, not raced');
  assert(by('old').state === 'live', 'public after publishAt -> live');
  assert(by('stuck').state === 'locked' && fatal.some(f => /audit lock/.test(f)), 'still private after publishAt -> locked + fatal');
  assert(by('soon').state === 'uploaded', 'inside the 15 min grace it is left alone');
  assert(regs.length === 1 && regs[0] === `vid1=${CAMP}` && by('a').registered, 'an upload with a campaign registers VIDEOID=CAMPAIGN');
  assert(!by('pre').registered && fatal.some(f => /pre: campaign "de2b2ee3" is not a full/.test(f)), 'a campaign prefix is refused loudly, never registered');
  await pass(rows, { now, io, sleep: null });
  assert(regs.length === 1, 'a registered row is not registered again');
  assert(by('a2').state === 'staged', 'enforces 4h channel upload gap on immediate retry');

  // per-run anti-burst cap & daily budget, quota stop, retries
  const burst = Array.from({ length: 5 }, (_, i) => ({ slug: 'c', channel: `UCB${i}`, title: `B${i}`, publishAt: iso(1 + i * 0.25), state: 'staged' }));
  sent.length = 0;
  await pass(burst, { now, io, sleep: null });
  assert(sent.length === 3, 'stops at 3 uploads per run by default');
  const many = Array.from({ length: PER_DAY + 2 }, (_, i) => ({ slug: 'c', channel: `UCD${i}`, title: `C${i}`, publishAt: iso(1 + (i % 8) * 0.2), state: 'staged' }));
  sent.length = 0;
  await pass(many, { now, io, sleep: null, maxPerRun: PER_DAY + 5 });
  assert(sent.length === PER_DAY, `stops at ${PER_DAY} uploads per Pacific day`);
  const q = [{ slug: 'a', channel: 'UC1', title: 'Q1', publishAt: iso(1), state: 'staged' }, { slug: 'b', channel: 'UC2', title: 'Q2', publishAt: iso(2), state: 'staged' }];
  let calls = 0;
  await pass(q, { now, io: { ...io, insert: async () => { calls++; throw new Error('403 quotaExceeded'); } }, sleep: null });
  assert(calls === 1 && q[0].state === 'staged', 'quotaExceeded stops the pass and keeps the row staged');
  const f = [{ slug: 'a', channel: 'UC1', title: 'F', publishAt: iso(1), state: 'staged', attempts: 2 }];
  const r3 = await pass(f, { now, io: { ...io, insert: async () => { throw new Error('500 backendError'); } }, sleep: null });
  assert(f[0].state === 'failed' && r3.fatal.length === 1, 'third failure -> failed + fatal');
  const bad = [{ slug: 'a', channel: 'UC1', title: 'P', publishAt: iso(1), state: 'staged' }];
  await pass(bad, { now, io: { ...io, insert: async () => ({ id: 'x', status: { privacyStatus: 'private' } }) }, sleep: null });
  assert(bad[0].state === 'locked' && bad[0].video_id==='x' && /publishAt read back/.test(bad[0].error), 'an ambiguous schedule preserves its ID and cannot upload twice');
  let tries=0;
  const guarded={...io,insert:async()=>{tries++;throw Error('unexpected insert')}};
  const make=()=>({slug:'a',channel:'UC1',title:'test',publishAt:iso(1),state:'staged'});
  await pass(bad,{now,io:guarded,sleep:null});
  await pass([make()],{now,io:{...guarded,findExisting:async()=>{throw Error('offline')}},sleep:null});
  const corrupt={...make(),sha256:'a'.repeat(64)};
  await pass([corrupt],{now,io:guarded,sleep:null});
  const repeated=[{...make(),sha256:'b'.repeat(64)},{...make(),slug:'b',channel:'UC2',sha256:'b'.repeat(64)}];
  await pass(repeated,{now,io:guarded,sleep:null});
  assert(!tries&&corrupt.state==='locked','ambiguous responses, mismatched assets and repeated media never insert');
  const dry = [{ slug: 'a', channel: 'UC1', title: 'D', publishAt: iso(1), state: 'staged' }];
  sent.length = 0;
  await pass(dry, { now, io, dry: true, sleep: null });
  assert(sent.length === 0 && dry[0].state === 'staged', 'dry run uploads nothing');
  // custom thumbnail upload + non-fatal fallback
  const thumbBytes = Buffer.from('fake png bytes');
  assets[thumbAssetName('a')] = sealBytes(thumbBytes);
  const thumbs = [];
  const tRow = [{ slug: 'a', channel: 'UC1', title: 'T', publishAt: iso(1), state: 'staged', thumbnail: 'image/png' }];
  await pass(tRow, { now, io: { ...io, setThumbnail: async (ch, id, b, m) => thumbs.push({ ch, id, b, m }) }, sleep: null });
  assert(tRow[0].state === 'uploaded' && tRow[0].thumbnail_applied === true && thumbs.length === 1 && thumbs[0].b.equals(thumbBytes) && deleted.includes(thumbAssetName('a')), 'applies custom thumbnail and deletes thumb asset');
  assets[thumbAssetName('b')] = sealBytes(thumbBytes);
  const tFail = [{ slug: 'b', channel: 'UC2', title: 'T2', publishAt: iso(1), state: 'staged', thumbnail: 'image/png' }];
  await pass(tFail, { now, io: { ...io, setThumbnail: async () => { throw new Error('403 forbidden phone verify'); } }, sleep: null });
  assert(tFail[0].state === 'uploaded' && /403 forbidden/.test(tFail[0].thumbnail_error), 'thumbnail 403 is non-fatal so video still schedules');
  // idempotency guards: duplicate staged row + already-on-YouTube title check
  sent.length = 0;
  const dupRows = [
    { slug: 'dup1', channel: 'UC1', title: 'Same Clip', publishAt: iso(1), state: 'uploaded', video_id: 'exist1' },
    { slug: 'dup1', channel: 'UC1', title: 'Same Clip', publishAt: iso(1), state: 'staged' },
    { slug: 'dup2', channel: 'UC2', title: 'Already Live', publishAt: iso(2), state: 'staged', campaign: CAMP },
  ];
  assets[assetName('dup2')] = sealBytes(mp4);
  regs.length = 0;
  await pass(dupRows, { now, io: { ...io, findExisting: async (ch, t) => (ch === 'UC2' && t === 'Already Live' ? 'ytExist99' : null) }, sleep: null });
  assert(sent.length === 0, 'neither duplicate row nor existing YouTube title invokes insert');
  assert(dupRows[1].state === 'withdrawn' && /exist1/.test(dupRows[1].error), 'duplicate row withdrawn');
  assert(dupRows[2].state === 'locked' && dupRows[2].candidate_video_id === 'ytExist99' && !regs.length, 'never register a title-only match');
  const example={channel:'Z',publishAt:'2026-12-14T02:12:00Z'};
  const sceneExample={...example,scene_review:{scene:'Street interview',payoff:'Missed high five'}};
  assert(paceReason(sceneExample,[{...sceneExample,channel:'Y'}],{})==='same scene and payoff','cross-channel repeats are held');
  assert(paceReason(example,[],{x:{channel:'Z',at:'2026-12-14 22:12'}})===null,'12 h spacing');
  assert(paceReason(example,[],{x:{channel:'Z',at:'2026-12-14 21:30'}})==='channel spacing','private scheduler overlaps');
  assert(paceReason(example,[{...example,publishAt:'2026-12-13T20:12:00Z'}],{x:{channel:'Z',at:'2026-12-14 22:12'}})==='channel day full','all schedules count');
  assert(paceReason({...example,daily_ceiling:1},[],{x:{channel:'Z',at:'2026-12-14 22:12'}})==='channel day full','one per day stays tighter');
  assert(paceReason({...example,daily_ceiling:3},[{...example,publishAt:'2026-12-13T19:00:00Z'}],{x:{channel:'Z',at:'2026-12-14 22:12'}})===null,'three per day exception allows 3rd slot with >=6.5h spacing');
  const pending=make();
  await pass([pending],{now,io:{...io,insert:async()=>{throw Object.assign(new Error('transport'),{uncertainInsert:true})}},sleep:null});
  assert(pending.state==='locked','transport ambiguity prevents automatic retry');
  // instant_public mode: holds privately in GitHub bank until <=15m before target slot, then uploads straight as public with zero publishAt
  sent.length = 0;
  regs.length = 0;
  assets[assetName('inst-now')] = sealBytes(mp4);
  assets[assetName('inst-wait')] = sealBytes(mp4);
  assets[assetName('inst-late')] = sealBytes(mp4);
  const instRows = [
    { slug: 'inst-wait', channel: 'UC1', title: 'Wait', publishAt: iso(1), state: 'staged', instant_public: true, campaign: CAMP },
    { slug: 'inst-now', channel: 'UC2', title: 'Now', publishAt: iso(0.1), state: 'staged', instant_public: true, campaign: CAMP },
    { slug: 'inst-late', channel: 'UC3', title: 'Late', publishAt: iso(-5), state: 'staged', instant_public: true, campaign: CAMP },
  ];
  await pass(instRows, { now, io, sleep: null });
  assert(instRows[0].state === 'staged', 'instant_public holds row privately >15m before slot');
  assert(instRows[1].state === 'live' && sent.length === 1 && sent[0].body.status.privacyStatus === 'public' && !('publishAt' in sent[0].body.status), 'instant_public uploads direct public with zero publishAt');
  assert(regs.length === 1 && instRows[1].registered, 'instant_public immediately registers VIDEOID=CAMPAIGN');
  assert(instRows[2].state === 'missed', 'instant_public marks >4h overdue slot as missed');
  console.log('upload selftest ok');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
}
