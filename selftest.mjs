// Offline selftest for run.mjs: every HTTP call goes to a fake fetch, so the real request/parse code runs.
// Cases: due, not-due, gap, 30-minute-expired, API-refused (YouTube and Content Rewards), duplicate, feed, cap, auth.
import assert from 'node:assert/strict';
import { mergeCookies, pass, slot, GAP, mergeLaptop, socialEntry, igPass, net, IG_VERSION, reconcileReceipts, discoverUnregistered, registerHints, checkWatched, parseHints, registerFromFiles, ackText, readVisibility, splitFatals, readReceiptsRetry, CHANNEL_MAP, VIDEO_MAP, CR_ACCOUNTS, crAccountFor, whopCheck } from './run.mjs';
import { mergeMap, lookup, formatValue } from './map-edit.mjs';
import { scan, missesToAlert } from './guard/watchdog.mjs';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { generateKeyPairSync, publicEncrypt } from 'node:crypto';
import path from 'node:path';

const CAMP = 'camp-1', SARTAIN = '86842687-ba2b-4638-a024-995dcf3d25a3';
const now = slot('2026-10-01 12:00');
const calls = [];
let session = 'ok', checks = 0, feedXml = '', publicVids = new Set(), crResult = {}, ytPutFail = new Set(), campaignStatus = {};
const publishedDates = new Map();
let videoReads = 0, quotaFailed = false, missingVideos = new Set(), feedStatus = 200;
const tokenCalls = {}, tokenScript = {};
process.env.WHOP_CR_COOKIE = '__Host-cr-session=fake; __Host-cr-whop-id=fake';
process.env.YT_CLIENT = JSON.stringify({ client_id: 'id', client_secret: 'sec' });
process.env.YT_REFRESH_TOKENS = JSON.stringify({ UCx: 'rt-x', UCx2: 'rt-x', UCy: 'rt-y', UCpodcast: 'rt-x' });

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
globalThis.fetch = async (url, opt = {}) => {
  url = String(url);
  const method = opt.method || 'GET';
  if (url.includes('/feeds/videos.xml')) return new Response(feedXml, { status: feedStatus });
  if (url.includes('tiktok.com/oembed')) return new Response('{}', { status: publicVids.has('tt:' + decodeURIComponent(url).split('/video/')[1]) ? 200 : 400 });
  if (url.includes('/oembed')) {
    const page = decodeURIComponent(url.split('url=')[1] || '');
    const id = page.split('/shorts/')[1] || page.split('v=')[1];
    return new Response('{}', { status: publicVids.has(id) ? 200 : 401 });
  }
  if (url.includes('/api/campaign/campaigns/')) {
    const id = url.split('/').pop();
    if (campaignStatus[id]?.missing) return json({ success: false }, 404);
    if (campaignStatus[id]?.broken) return json({ success: false });
    return json({ data: { status: campaignStatus[id]?.status || 'active', submissionsClosedAt: campaignStatus[id]?.closed, configuration: campaignStatus[id]?.cap ? { maxSubmissionsPerUser: campaignStatus[id].cap } : {} } });
  }
  if (url.includes('oauth2.googleapis.com/token')) {
    const rt = new URLSearchParams(opt.body).get('refresh_token');
    tokenCalls[rt] = (tokenCalls[rt] || 0) + 1;
    const step = tokenScript[rt]?.shift();
    if (step) return step.error ? json({ error: step.error }, step.status || 500) : json({ access_token: step.access_token || 'at-x', expires_in: 3600 });
    return rt === 'rt-x' ? json({ access_token: 'at-x', expires_in: 3600 }) : json({ error: 'invalid_grant' }, 400);
  }
  if (url.includes('youtube/v3/videos') && method === 'GET') {
    videoReads++;
    if (quotaFailed) return json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403);
    const ids = new URL(url).searchParams.get('id').split(',');
    assert.ok(ids.length <= 50);
    return json({ items: ids.filter(id => !missingVideos.has(id)).map(id => ({ id, status: { privacyStatus: publicVids.has(id) ? 'public' : 'private', madeForKids: false }, snippet: { publishedAt: new Date(publishedDates.get(id) ?? now - 60000).toISOString() } })) });
  }
  if (url.includes('youtube/v3/videos') && method === 'PUT') {
    const body = JSON.parse(opt.body);
    calls.push(`publish ${body.id}`);
    assert.equal(body.status.publishAt, null); // the Studio schedule must be dropped explicitly
    assert.equal(body.status.madeForKids, false); // existing status fields are kept
    return ytPutFail.has(body.id) ? json({ error: { errors: [{ reason: 'forbidden' }] } }, 403) : json({ id: body.id, status: { privacyStatus: 'public' } });
  }
  if (url.includes('apps.whop.com/c/_next/static/chunks/a.js')) return new Response('x;"static/chunks/b.js";');
  if (url.includes('apps.whop.com/c/_next/static/chunks/b.js')) return new Response(
    'l=(0,n.createServerReference)("40ad8b5c2c00000000000000000000000000000000",n.callServer,void 0,n.findSourceMapURL,"listMySubmissionsAction");' +
    'r=(0,t.createServerReference)("00a318a0184953d9eea4b343164f65435b33950cc4",t.callServer,void 0,t.findSourceMapURL,"refreshSession");');
  if (url.includes('apps.whop.com/c/exp_') && method === 'GET') return new Response('<script src="/c/_next/static/chunks/a.js"></script>');
  if (url.includes('apps.whop.com/c/exp_') && method === 'POST' && opt.headers['next-action'].startsWith('00a318a0')) {
    calls.push('refresh');
    return new Response('0:{}\n1:{"success":true}\n', { headers: [['set-cookie', '__Host-cr-session=fresh; Path=/; HttpOnly'], ['set-cookie', '__Host-cr-access=a2; Path=/']] });
  }
  if (url.endsWith('apps.whop.com/api/submission/appeals/standing') && method === 'GET') { // whopCheck -> restCheck
    if (calls.at(-1) !== 'refresh') checks++; // the retry right after a refresh is the same check
    if (session === 'cf') return new Response('<html>challenge</html>', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    return session === 'ok' ? json({ error: { code: 'VALIDATION' }, success: false }, 422) : json({ error: { code: 'NOT_AUTHORIZED' }, success: false }, 401);
  }
  if (url.endsWith('apps.whop.com/api/submission/submissions') && method === 'POST') {
    assert.match(opt.headers.cookie, /__Host-cr-session=/);
    const { campaignId, url: post } = JSON.parse(opt.body);
    assert.ok(campaignId);
    const vid = socialEntry(post)?.key || post.split('v=')[1];
    if (vid.startsWith('tt:') || vid.startsWith('ig:')) calls.push(`url ${post}`);
    calls.push(`submit ${vid}`);
    const r = crResult[vid]?.stale && !calls.includes('refresh') // stale until this run refreshes (the cookie stays fresh across tests)
      ? { code: 'NOT_AUTHORIZED', error: 'Authentication required', success: false }
      : crResult[vid]?.stale ? { success: true } : crResult[vid]?.times === 0 ? { data: { id: 'sub_1' }, success: true } : crResult[vid] || { data: { id: 'sub_1' }, success: true };
    if (crResult[vid]?.times) crResult[vid].times--;
    if (r.cf) return new Response('<html>challenge</html>', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    if (r.success) return json(r, 201);
    return json({ error: { code: r.code, message: r.error }, success: false }, r.code === 'NOT_AUTHORIZED' ? 401 : r.code === 'CONFLICT' ? 409 : 400);
  }
  throw new Error(`unmocked ${method} ${url}`);
};

async function run(queue, state, t = now, options = {}) {
  calls.length = 0; checks = 0;
  const io = { log: m => console.log('   ', m), fatal: [], save() {}, wait: async () => calls.push('wait'), reconcileFile: false, ...options };
  await pass(queue, state, t, io);
  return { calls: [...calls], fatal: io.fatal, checks, reconcile: io.reconcile || [] };
}
let cases = 0;
const test = async (name, fn) => { console.log(`- ${name}`); await fn(); cases++; console.log('  ok'); };

await test('visibility batches 101 videos into three reads and caches only advisory checks for 15 minutes', async () => {
  const queue = Object.fromEntries(Array.from({ length: 101 }, (_, i) => ['batch' + i,
    { campaign: CAMP, at: '2026-10-02 12:00', source_channel: 'UCx', mode: 'monitor' }]));
  const state = {}, io = { dry: false, log() {}, save() {} };
  videoReads = 0;
  assert.equal((await readVisibility(queue, state, now, io)).size, 101);
  assert.equal(videoReads, 3);
  await readVisibility(queue, state, now + 5 * 60000, io);
  assert.equal(videoReads, 3, 'cached private monitors made extra API calls');
  await readVisibility(queue, state, now + 15 * 60000, io);
  assert.equal(videoReads, 6);
  assert.ok(Object.values(state).every(r => !r.published && !r.submitted));
});

await test('a due clip ignores cached privacy and detects manual publication without a second PUT', async () => {
  publicVids = new Set(['dueCached']);
  const queue = { dueCached: { campaign: CAMP, at: '2026-10-01 12:00', channel: 'UCx' } };
  const state = { dueCached: { campaign: CAMP, visibility: { privacy_status: 'private', checked_at: new Date(now - 60000).toISOString() } } };
  videoReads = 0;
  assert.deepEqual((await run(queue, state)).calls, ['submit dueCached']);
  assert.equal(videoReads, 1);
  publicVids = new Set();
});

await test('quota exhaustion stops remaining batch reads and holds every due clip private', async () => {
  const queue = { quotaA: { campaign: CAMP, at: '2026-10-01 12:00', channel: 'UCx' },
    quotaB: { campaign: CAMP, at: '2026-10-01 12:00', channel: 'UCx2' } };
  quotaFailed = true; videoReads = 0;
  try {
    const r = await run(queue, {});
    assert.deepEqual(r.calls, []); assert.equal(videoReads, 3); // one visibility read, then one publish attempt per due clip
    assert.deepEqual(r.fatal, []); // quota is an expected hold: no failure email
  } finally { quotaFailed = false; }
});

await test('quota exhaustion oEmbeds a public clip and submits it in the same run without publishing', async () => {
  publicVids = new Set(['quotaLive']);
  quotaFailed = true; videoReads = 0;
  try {
    const state = {};
    const r = await run({
      quotaLive: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' },
      quotaWait: { campaign: CAMP, at: '2026-10-01 12:00', channel: 'UCx' },
    }, state);
    assert.equal(videoReads, 1); // the still-private clip is inside the channel gap, so it is not published this pass
    assert.deepEqual(r.calls, ['submit quotaLive']);
    assert.ok(state.quotaLive.submitted);
    assert.ok(!state.quotaWait?.published);
    assert.deepEqual(r.fatal, []);
  } finally { quotaFailed = false; publicVids = new Set(); }
});

await test('known-dead quota skips the Data API and still submits an oEmbed-public clip', async () => {
  publicVids = new Set(['liveQ']);
  quotaFailed = true; videoReads = 0;
  try {
    const state = { _ytquota: { at: new Date(now).toISOString() } };
    const r = await run({ liveQ: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' },
      waitQ: { campaign: CAMP, at: '2026-10-01 12:00', channel: 'UCx' } }, state);
    assert.equal(videoReads, 0); // visibility is oEmbed-only; the second due clip waits for the channel gap
    assert.deepEqual(r.calls, ['submit liveQ']);
    assert.deepEqual(r.fatal, []);
  } finally { quotaFailed = false; publicVids = new Set(); }
});

await test('a clip already marked published is submitted during quota even if oEmbed says private', async () => {
  quotaFailed = true;
  publicVids = new Set();
  videoReads = 0;
  try {
    const state = { stamped: { campaign: CAMP, published: new Date(now - 5 * 60e3).toISOString() } };
    const r = await run({ stamped: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' } }, state);
    assert.deepEqual(r.calls, ['submit stamped']);
  } finally { quotaFailed = false; }
});

await test('expected quota and private holds soft-succeed; Whop, window, and unreadable TikTok still fail', async () => {
  assert.equal(splitFatals([
    'a: YouTube visibility: 403 quotaExceeded',
    'b: YouTube quotaExceeded; private hold until publishAt (oEmbed not public yet)',
    'still private',
    'queue is empty',
    'no tiktok posts due',
    'userRateLimitExceeded',
    'Unregistered public uploads need exact campaign/source/review records; no publish or submit permission inferred',
    'monitored clip x cannot verify visibility: no refresh token for UCx in YT_REFRESH_TOKENS',
  ]).hard.length, 0);
  assert.equal(splitFatals(['PUBLIC-UNSUBMITTED abc: public monitored clip is past 28 min; never republish', 'PUBLIC-UNSUBMITTED x: quota']).hard.length, 2);
  const hard = splitFatals([
    'a: YouTube visibility: 403 quotaExceeded',
    'whop session: HTTP 401 NOT_AUTHORIZED; nothing published',
    'v: Whop refused the posting-time window; preserve the public video and reconcile its first-public time',
    'tt:1: Content Rewards still can\'t read this TikTok after 31 min; repost it directly (https://www.tiktok.com/x)',
    'v: unauthorized: NOT_AUTHORIZED Authentication required',
    'receipt reconciliation unavailable; holding new publications',
    'igs:one: publish outcome needs reconciliation; container c1; refusing another publish',
  ]);
  assert.equal(hard.soft.length, 1);
  assert.equal(hard.hard.length, 6);
  assert.equal(splitFatals(['YouTube token refresh for UCy failed: 400 invalid_grant']).hard.length, 1);
  assert.equal(splitFatals(['YouTube token refresh for UCy failed: 500 invalid_grant']).hard.length, 1);
  assert.equal(splitFatals(['down: YouTube token refresh for UCdown failed: 500 internal_failure (transient google 5xx)']).hard.length, 0);
  assert.equal(splitFatals(['down: YouTube token refresh for UCdown failed: 503 backendError (transient google 5xx)']).soft.length, 1);
});

await test('quota oEmbed public on a monitor clip does not fail the run or submit it', async () => {
  publicVids = new Set(['watchQ']);
  quotaFailed = true;
  try {
    const state = {};
    const r = await run({ watchQ: { campaign: CAMP, at: '2026-10-01 13:00', source_channel: 'UCx', mode: 'monitor' } }, state);
    assert.deepEqual(r.calls, []);
    assert.deepEqual(r.fatal, []);
    assert.ok(!state.watchQ?.coverage_alert);
  } finally { quotaFailed = false; publicVids = new Set(); }
});

await test('a missing video in a successful batch is held, never treated as private and published', async () => {
  missingVideos = new Set(['missingBatch']);
  try {
    const r = await run({ missingBatch: { campaign: CAMP, at: '2026-10-01 12:00', channel: 'UCx' } }, {});
    assert.deepEqual(r.calls, []); assert.match(r.fatal.join(), /not found/);
  } finally { missingVideos = new Set(); }
});

await test('visibility batches stay separated by channel and dry runs do not persist cached status', async () => {
  videoReads = 0;
  const queue = { chA: { campaign: CAMP, at: '2026-10-02 12:00', channel: 'UCx' },
    chB: { campaign: CAMP, at: '2026-10-02 12:00', channel: 'UCx2' } }, state = {};
  await readVisibility(queue, state, now, { dry: true, log() {}, save() { throw new Error('dry run wrote'); } });
  assert.equal(videoReads, 2); assert.deepEqual(state, {});
});

await test('channel feed discovers an unregistered public upload without guessing its campaign or submitting', async () => {
  feedXml = `<feed><entry><yt:videoId>externalNew</yt:videoId><published>${new Date(now - 60000).toISOString()}</published></entry></feed>`;
  const state = {}, queue = { known: { campaign: CAMP, channel: 'UCx' }, other: { campaign: 'camp-2', channel: 'UCx' } }, io = { fatal: [], log() {}, save() {} };
  assert.equal(await discoverUnregistered(queue, state, now, io), 1);
  assert.equal(state.externalNew.source_channel, 'UCx'); assert.equal(state.externalNew.campaign, undefined);
  assert.equal(queue.externalNew, undefined); assert.equal(io.fatal.length, 1);
  assert.equal(splitFatals(io.fatal).hard.length, 0, 'unregistered publics must not exit 1');
  assert.equal(splitFatals(io.fatal).soft.length, 1);
  assert.equal(await discoverUnregistered(queue, state, now, io), 0);
  feedXml = '';
});

await test('channel-map.json beats queue-history ambiguity: a mapped channel submits under its mapped campaign', async () => {
  feedXml = `<feed><entry><yt:videoId>mappedNew</yt:videoId><published>${new Date(now - 60000).toISOString()}</published></entry></feed>`;
  publicVids = new Set(['mappedNew']);
  CHANNEL_MAP.UCx = 'camp-mapped';
  try {
    const state = {}, queue = { known: { campaign: CAMP, at: '2026-10-01 20:00', channel: 'UCx' }, other: { campaign: 'camp-2', at: '2026-10-01 21:00', channel: 'UCx' } };
    const io = { fatal: [], log() {}, save() {} };
    assert.equal(await discoverUnregistered(queue, state, now, io), 1);
    assert.equal(state.mappedNew.campaign, 'camp-mapped'); assert.deepEqual(io.fatal, []);
    const r = await run(queue, state);
    assert.ok(r.calls.includes('submit mappedNew')); assert.ok(state.mappedNew.submitted);
  } finally { delete CHANNEL_MAP.UCx; feedXml = ''; }
});

await test('joint channel: the title/description rule picks the campaign; no rule hit stays unregistered', async () => {
  const e = (id, title, desc = '') => `<entry><yt:videoId>${id}</yt:videoId><title>${title}</title><published>${new Date(now - 60000).toISOString()}</published><media:description>${desc}</media:description></entry>`;
  feedXml = `<feed><title>Joint</title>${e('jointPet', 'Keep ONE: 1 or 2? | Pet Sim 99')}${e('jointRosb', 'Tsunami test', 'made in #RoSandBox')}${e('jointNone', 'random upload')}</feed>`;
  publicVids = new Set(['jointPet', 'jointRosb', 'jointNone']);
  // The mocked feed answers for every channel, so use the DEFAULTS channel: a joint map must also beat its Sartain default.
  const JOINT = 'UC1xCBrygVPEwmmzLxSN_zNg';
  CHANNEL_MAP[JOINT] = { 'pet ?sim': 'camp-pet', rosandbox: 'camp-rosb' };
  try {
    const state = {}, queue = {}, io = { fatal: [], log() {}, save() {} };
    await discoverUnregistered(queue, state, now, io);
    assert.equal(state.jointPet.campaign, 'camp-pet'); assert.equal(state.jointRosb.campaign, 'camp-rosb'); assert.equal(state.jointNone.campaign, undefined);
    assert.equal(splitFatals(io.fatal).hard.length, 0, 'an unmatched joint upload is a soft warning');
    const r = await run(queue, state);
    assert.ok(r.calls.includes('submit jointPet') && r.calls.includes('submit jointRosb')); assert.ok(!r.calls.includes('submit jointNone'));
  } finally { delete CHANNEL_MAP[JOINT]; feedXml = ''; publicVids = new Set(); }
});

await test('a per-video override beats the channel default and a monitor row, even when the title does not name it', async () => {
  feedXml = `<feed><entry><yt:videoId>overrideVid</yt:videoId><title>He stole the Phoenix Egg</title><published>${new Date(now - 60000).toISOString()}</published></entry></feed>`;
  publicVids = new Set(['overrideVid']);
  CHANNEL_MAP.UCx = 'camp-pet';
  VIDEO_MAP.overrideVid = 'camp-rosb';
  const realSubmit = net.submit, sent = {};
  net.submit = async (vid, campaign, url) => { sent[vid] = campaign; return realSubmit(vid, campaign, url); };
  try {
    const state = {}, queue = {}, io = { fatal: [], log() {}, save() {} };
    await discoverUnregistered(queue, state, now, io);
    assert.equal(state.overrideVid.campaign, 'camp-rosb');
    const monitored = { overrideVid: { campaign: 'camp-pet', at: '2026-10-01 11:50', source_channel: 'UCx', mode: 'monitor' } };
    const monState = {};
    await run(monitored, monState);
    assert.equal(sent.overrideVid, 'camp-rosb');
    assert.equal(monState.overrideVid.campaign, 'camp-rosb');
  } finally { delete CHANNEL_MAP.UCx; delete VIDEO_MAP.overrideVid; net.submit = realSubmit; feedXml = ''; publicVids = new Set(); }
});

await test('same-day public upload on a tokenless mapped channel is submitted without a pre-scheduled queue row', async () => {
  const recent = new Date(now - 60000).toISOString();
  const old = new Date(now - 3 * 864e5).toISOString();
  feedXml = `<feed><entry><yt:videoId>sameDay1111</yt:videoId><published>${recent}</published></entry><entry><yt:videoId>oldUpload11</yt:videoId><published>${old}</published></entry></feed>`;
  publicVids = new Set(['sameDay1111', 'oldUpload11']);
  CHANNEL_MAP.UCmissing = 'camp-mapped';
  try {
    const state = {}, queue = {}, io = { fatal: [], log() {}, save() {} };
    await discoverUnregistered(queue, state, now, io);
    assert.equal(state.sameDay1111.campaign, 'camp-mapped');
    assert.equal(state.sameDay1111.source_channel, 'UCmissing');
    assert.equal(state.oldUpload11, undefined);
    const r = await run(queue, state);
    assert.ok(r.calls.includes('submit sameDay1111'));
    assert.ok(!r.calls.includes('submit oldUpload11'));
    assert.ok(!r.calls.some(c => c.startsWith('publish')));
    assert.equal(splitFatals(r.fatal).hard.length, 0, r.fatal.join(' | '));
  } finally { delete CHANNEL_MAP.UCmissing; feedXml = ''; publicVids = new Set(); }
});

await test('instant-submit hint: public video on a mapped channel submits this run; unmapped is refused; private is watched', async () => {
  publicVids = new Set(['hintMapped', 'hintOther']);
  CHANNEL_MAP.UCx = 'camp-mapped';
  const realChannel = net.videoChannel;
  net.videoChannel = async vid => ({ channel: vid === 'hintOther' ? 'UCstranger' : 'UCx', text: '' });
  try {
    const state = {}, queue = {}, io = { fatal: [], log() {}, save() {} };
    assert.equal(await registerHints(['hintMapped', 'hintOther', 'hintPrivat'], queue, state, now, io), 2);
    assert.equal(state.hintMapped.campaign, 'camp-mapped'); assert.equal(state.hintOther, undefined);
    assert.ok(state.hintPrivat.watch); assert.equal(state.hintPrivat.unmapped_public_at, undefined);
    assert.match(io.fatal.join(' | '), /REGISTER-REJECTED/, 'a public video with no campaign is refused out loud');
    assert.equal(await registerHints(['hintMapped'], queue, state, now, io), 0, 'a second hint for the same id is a no-op');
    const dryState = {};
    assert.equal(await registerHints(['hintMapped'], queue, dryState, now, { ...io, dry: true }), 0, 'dry runs only log');
    const r = await run(queue, state);
    assert.ok(r.calls.includes('submit hintMapped')); assert.ok(state.hintMapped.submitted);
  } finally { delete CHANNEL_MAP.UCx; net.videoChannel = realChannel; publicVids = new Set(); }
});

await test('registered at schedule time: a private VIDEOID=CAMPAIGN is watched, submits the run it goes public, and beats the channel map', async () => {
  const GIVEN = '11111111-2222-3333-4444-555555555555', BAD = '99999999-2222-3333-4444-555555555555';
  assert.deepEqual(parseHints(`regPrivate1=${GIVEN.toUpperCase()}, regNoCamp11 regBad=x short`), [['regPrivate1', GIVEN.toUpperCase()], ['regNoCamp11', undefined], 'regBad=x', 'short']);
  CHANNEL_MAP.UCx = 'camp-mapped';
  campaignStatus[BAD] = { missing: true };
  const realChannel = net.videoChannel, realSubmit = net.submit, sent = {};
  net.videoChannel = async vid => ({ channel: vid === 'regOrphan11' ? 'UCstranger' : 'UCx', text: '' });
  net.submit = async (vid, campaign, url) => { sent[vid] = campaign; return realSubmit(vid, campaign, url); };
  const later = now + 5 * 60000;
  try {
    const state = {}, queue = {}, io = { fatal: [], log() {}, save() {} };
    assert.equal(await registerHints([['regPrivate1', GIVEN.toUpperCase()], ['regBadCamp1', BAD], ['regNoCamp11'], ['regOrphan11'], ['regLater111', GIVEN]], queue, state, now, io), 4);
    assert.equal(state.regPrivate1.campaign, GIVEN); assert.ok(state.regPrivate1.watch); assert.equal(state.regNoCamp11.campaign, undefined);
    assert.equal(state.regBadCamp1, undefined, 'an unknown campaign id is refused at registration');
    assert.match(io.fatal.join(' | '), /REGISTER-REJECTED/); assert.equal(splitFatals(io.fatal).hard.length, 1, 'a refused registration turns the run red');
    assert.equal(await registerHints([['regPrivate1', GIVEN]], queue, state, now, io), 0, 'registering again is a no-op');
    assert.equal(await checkWatched(queue, state, now, io), 0, 'nothing is public yet');
    assert.equal((await run(queue, state)).calls.length, 0);
    // The feed lists a watched video while oEmbed still says private: the feed path leaves it to checkWatched.
    feedXml = `<feed><entry><yt:videoId>regLater111</yt:videoId><published>${new Date(now - 60000).toISOString()}</published></entry></feed>`;
    await discoverUnregistered(queue, state, now, io);
    assert.equal(state.regLater111.unmapped_public_at, undefined);
    // Go-live. The feed also shows regPrivate1 on a mapped channel, where the map says camp-mapped.
    publicVids = new Set(['regPrivate1', 'regNoCamp11', 'regOrphan11']);
    feedXml = `<feed><entry><yt:videoId>regPrivate1</yt:videoId><published>${new Date(later - 60000).toISOString()}</published></entry></feed>`;
    io.fatal.length = 0;
    assert.equal(await checkWatched(queue, state, later, io), 3);
    assert.equal(state.regNoCamp11.campaign, 'camp-mapped', 'no campaign given: the channel map decides at go-live');
    assert.match(io.fatal.join(' | '), /PUBLIC-UNSUBMITTED regOrphan11/); assert.equal(state.regOrphan11.unmapped_public_at, undefined);
    assert.equal(await checkWatched(queue, state, later, io), 0, 'the no-campaign alert fires once');
    assert.equal(await registerHints([['regOrphan11', GIVEN]], queue, state, later, io), 1, 're-registering with a campaign rescues it');
    const r = await run(queue, state, later);
    for (const v of ['regPrivate1', 'regNoCamp11', 'regOrphan11']) { assert.ok(r.calls.includes(`submit ${v}`), v); assert.ok(state[v].submitted); }
    assert.equal(sent.regPrivate1, GIVEN, 'the registered campaign beats the channel map'); assert.equal(sent.regNoCamp11, 'camp-mapped'); assert.equal(sent.regOrphan11, GIVEN);
    assert.ok(!r.calls.includes('submit regLater111')); assert.deepEqual(r.fatal, []);
    // 21 days without going public: the watch is dropped, nothing is submitted.
    assert.equal(await checkWatched(queue, state, now + 22 * 864e5, io), 1); assert.equal(state.regLater111.watch, undefined);
  } finally { delete CHANNEL_MAP.UCx; delete campaignStatus[BAD]; net.videoChannel = realChannel; net.submit = realSubmit; feedXml = ''; publicVids = new Set(); }
});

await test('register/ lines: an encrypted entry registers once, a refused line fails one run and is then skipped, the ack carries no ids', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const enc = s => publicEncrypt({ key: publicKey, oaepHash: 'sha256' }, Buffer.from(s)).toString('base64');
  const GIVEN = '11111111-2222-3333-4444-555555555555', BAD = '99999999-2222-3333-4444-555555555555';
  campaignStatus[BAD] = { missing: true };
  const good = enc(`fileWatch11=${GIVEN}`);
  const text = ['# a comment', good, good, enc(`fileBadCmp1=${BAD}`), 'not-a-cipher-line', ''].join('\r\n');
  const realChannel = net.videoChannel;
  net.videoChannel = async () => ({ channel: 'UCstranger', text: '' });
  try {
    const state = {}, queue = {}, io = { fatal: [], log() {}, save() {} };
    let rows = await registerFromFiles(text, '', privateKey, queue, state, now, io);
    const ack = ackText(rows, queue, state);
    assert.equal(rows.length, 3, 'a repeated line counts once');
    assert.ok(state.fileWatch11.watch); assert.equal(state.fileWatch11.campaign, GIVEN); assert.equal(state.fileBadCmp1, undefined);
    assert.equal(splitFatals(io.fatal).hard.length, 2, 'the unknown campaign and the unreadable line each fail this run');
    assert.match(ack, /^[0-9a-f]{12} watching$/m); assert.equal(ack.match(/REJECTED/g).length, 2);
    for (const secret of ['fileWatch11', 'fileBadCmp1', GIVEN, BAD]) assert.ok(!ack.includes(secret), 'the public ack must not carry ids');
    io.fatal.length = 0;
    rows = await registerFromFiles(text, ack, privateKey, queue, state, now, io);
    assert.deepEqual(io.fatal, [], 'refused lines alert once'); assert.equal(ackText(rows, queue, state), ack);
    publicVids = new Set(['fileWatch11']);
    assert.equal(await checkWatched(queue, state, now + 60000, io), 1);
    const r = await run(queue, state, now + 60000);
    assert.ok(r.calls.includes('submit fileWatch11'));
    assert.match(ackText(rows, queue, state), /^[0-9a-f]{12} submitted$/m);
  } finally { delete campaignStatus[BAD]; net.videoChannel = realChannel; publicVids = new Set(); }
});

await test('a dead YouTube feed (HTTP 404) is one warning, not silence, and queued clips still submit', async () => {
  feedStatus = 404; CHANNEL_MAP.UCx = 'camp-mapped'; publicVids = new Set(['feedDownQ']);
  try {
    const logs = [], state = {}, queue = { feedDownQ: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' } };
    assert.equal(await discoverUnregistered(queue, state, now, { fatal: [], log: m => logs.push(m), save() {} }), 0);
    assert.equal(logs.filter(l => /feed unreadable/.test(l)).length, 1);
    const r = await run(queue, state);
    assert.ok(r.calls.includes('submit feedDownQ')); assert.deepEqual(r.fatal, []);
  } finally { feedStatus = 200; delete CHANNEL_MAP.UCx; publicVids = new Set(); }
});

await test('unregistered public on a single-campaign channel is submitted inside 28 min, hard-fails past it', async () => {
  feedXml = `<feed><entry><yt:videoId>soleNew</yt:videoId><published>${new Date(now - 60000).toISOString()}</published></entry></feed>`;
  publicVids = new Set(['soleNew']);
  const state = {}, queue = { known: { campaign: CAMP, at: '2026-10-01 20:00', channel: 'UCx' } };
  const io = { fatal: [], log() {}, save() {} };
  assert.equal(await discoverUnregistered(queue, state, now, io), 1);
  assert.equal(state.soleNew.campaign, CAMP); assert.equal(io.fatal.length, 0);
  const r = await run(queue, state);
  assert.ok(r.calls.includes('submit soleNew')); assert.ok(state.soleNew.submitted); assert.deepEqual(r.fatal, []);
  const old = { soleOld: { source_channel: 'UCx', campaign: CAMP, unmapped_public_at: new Date(now - 40 * 60000).toISOString() } };
  const r2 = await run(queue, old);
  assert.ok(!r2.calls.includes('submit soleOld'));
  assert.match(r2.fatal.join(' | '), /PUBLIC-UNSUBMITTED soleOld/); assert.equal(splitFatals(r2.fatal).hard.length, 1);
  assert.equal((await run(queue, old)).fatal.length, 0, 'alerts once');
  feedXml = ''; publicVids = new Set();
});

await test('unregistered public with a CR receipt under any campaign/author counts submitted (receipt_mismatch), no fatal', async () => {
  const old = { mism: { source_channel: 'UCx', campaign: CAMP, unmapped_public_at: new Date(now - 40 * 60000).toISOString() } };
  const rec = { id: 'r-other', campaignId: 'other', createdAt: '2026-10-01T03:58:00Z', status: 'pending', reviewStatus: 'pending', socialMediaPost: { postId: 'mism', authorId: 'someoneElse' } };
  const r = await run({}, old, now, { receiptByVid: new Map([['mism', rec]]) });
  assert.deepEqual(r.fatal, []); assert.ok(!r.calls.includes('submit mism'));
  assert.ok(old.mism.submitted); assert.equal(old.mism.receipt_mismatch.receipt_id, 'r-other'); assert.equal(old.mism.receipt_mismatch.campaign_id, 'other');
});

await test('unregistered public past 28 min on a PAUSED/capped campaign is a soft warning; on a live campaign it still hard-fails', async () => {
  campaignStatus = { pausedC: { status: 'paused' }, cappedC: { cap: 1 } };
  const mk = c => ({ deadVid: { source_channel: 'UCx', campaign: c, unmapped_public_at: new Date(now - 40 * 60000).toISOString() } });
  for (const c of ['pausedC', 'cappedC']) {
    const st = mk(c); if (c === 'cappedC') st.prev = { campaign: c, submitted: '2026-10-01T00:00:00Z' };
    const r = await run({}, st);
    assert.equal(splitFatals(r.fatal).hard.length, 0, c); assert.equal(splitFatals(r.fatal).soft.length, 1, c);
    assert.match(r.fatal.join(' '), /dead campaign/); assert.ok(!r.fatal.join(' ').includes('deadVid'), 'no raw id in log');
    assert.ok(st.deadVid.public_unsubmitted_alert); assert.ok(!r.calls.includes('submit deadVid'));
  }
  const live = await run({}, mk(CAMP));
  assert.equal(splitFatals(live.fatal).hard.length, 1); assert.match(live.fatal.join(' '), /PUBLIC-UNSUBMITTED deadVid/);
  campaignStatus = { brokenC: { broken: true } };
  assert.equal(splitFatals((await run({}, mk('brokenC'))).fatal).hard.length, 1, 'failed lookup is not dead');
  campaignStatus = {};
});

await test('public monitor clip past 28 min on a paused campaign is soft; reconcile row still recorded', async () => {
  campaignStatus = { pausedM: { status: 'paused' } };
  publishedDates.set('monDead', now - 40 * 60000); publicVids = new Set(['monDead']);
  try {
    const r = await run({ monDead: { campaign: 'pausedM', at: '2026-10-01 11:00', source_channel: 'UCx', mode: 'monitor' } }, {});
    assert.equal(splitFatals(r.fatal).hard.length, 0); assert.equal(splitFatals(r.fatal).soft.length, 1);
    assert.equal(r.reconcile[0].reason, 'PUBLIC-UNSUBMITTED-DEAD-CAMPAIGN'); assert.deepEqual(r.calls, []);
  } finally { publishedDates.delete('monDead'); publicVids = new Set(); campaignStatus = {}; }
});

await test('unregistered publics do not block a queued public clip in the same pass', async () => {
  publicVids = new Set(['queuedLive']);
  const state = { externalNew: { source_channel: 'UCx', unmapped_public_at: new Date(now - 60000).toISOString(), coverage_alert: new Date(now).toISOString() } };
  const r = await run({ queuedLive: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, ['submit queuedLive']);
  assert.ok(state.queuedLive.submitted);
  assert.equal(state.externalNew.campaign, undefined);
  assert.equal(splitFatals(['Unregistered public uploads need exact campaign/source/review records; no publish or submit permission inferred', ...r.fatal]).hard.length, 0);
  publicVids = new Set();
});

await test('missing refresh token uses oEmbed, does not fail, and does not block a channel that has a token', async () => {
  publicVids = new Set(['hasToken', 'tokenLive', 'tokenMon']);
  videoReads = 0;
  const queue = {
    hasToken: { campaign: CAMP, at: '2026-10-01 11:40', channel: 'UCx' },
    tokenLive: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCmissing' },
    tokenHold: { campaign: CAMP, at: '2026-10-01 11:55', channel: 'UCmissing' },
    tokenMon: { campaign: CAMP, at: '2026-10-01 13:00', source_channel: 'UCmissing', mode: 'monitor' },
  };
  const state = {};
  const r = await run(queue, state);
  assert.ok(videoReads >= 1, 'the channel with a token still uses the Data API');
  assert.deepEqual(r.calls.filter(c => c.startsWith('submit')).sort(), ['submit hasToken', 'submit tokenLive']);
  assert.ok(!r.calls.some(c => c.startsWith('publish')));
  assert.ok(state.hasToken.submitted && state.tokenLive.submitted);
  assert.ok(!state.tokenHold?.published);
  assert.ok(!state.tokenMon?.coverage_alert);
  assert.equal(splitFatals(r.fatal).hard.length, 0, r.fatal.join(' | '));
  publicVids = new Set();
});

await test('a public monitor clip with no refresh token is submitted after its slot, held before it, and hard-fails past 28 min', async () => {
  publicVids = new Set(['noTokDue', 'noTokEarly', 'noTokOld']);
  const queue = {
    noTokDue: { campaign: CAMP, at: '2026-10-01 11:50', source_channel: 'UCmissing', mode: 'monitor' },
    noTokEarly: { campaign: CAMP, at: '2026-10-01 13:00', source_channel: 'UCmissing', mode: 'monitor' },
    noTokPriv: { campaign: CAMP, at: '2026-10-01 11:40', source_channel: 'UCmissing', mode: 'monitor' },
    noTokOld: { campaign: CAMP, at: '2026-10-01 11:00', source_channel: 'UCmissing', mode: 'monitor' },
  };
  const state = {};
  try {
    const r = await run(queue, state);
    assert.deepEqual(r.calls, ['submit noTokDue']);
    assert.ok(state.noTokDue.submitted);
    assert.ok(!r.calls.some(c => c.startsWith('publish')));
    assert.ok(!state.noTokEarly?.submitted && !state.noTokEarly?.coverage_alert);
    assert.ok(!state.noTokPriv?.submitted && !state.noTokPriv?.coverage_alert);
    assert.ok(!state.noTokOld.submitted && state.noTokOld.coverage_alert);
    assert.match(r.fatal.join(' | '), /PUBLIC-UNSUBMITTED noTokOld/);
    assert.equal(splitFatals(r.fatal).hard.length, 1, r.fatal.join(' | '));
  } finally { publicVids = new Set(); }
});

await test('a public monitor clip with a campaign inside 28 min is submitted, never republished', async () => {
  const queue = { watch: { campaign: CAMP, at: '2026-10-01 13:00', source_channel: 'UCx', mode: 'monitor' } }, state = {};
  assert.deepEqual((await run(queue, state)).calls, []);
  publicVids = new Set(['watch']);
  const r = await run(queue, state, now + 15 * 60000);
  assert.deepEqual(r.calls, ['submit watch']); assert.equal(r.fatal.length, 0);
  assert.ok(state.watch.submitted); assert.ok(!r.calls.some(c => c.startsWith('publish')));
  publicVids = new Set();
});

await test('a public monitor clip past 28 min hard-fails PUBLIC-UNSUBMITTED once and is never submitted or republished', async () => {
  publishedDates.set('watchOld', now - 40 * 60000);
  publicVids = new Set(['watchOld']);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reconcile-'));
  const file = path.join(dir, 'RECONCILE.json');
  try {
    const queue = { watchOld: { campaign: CAMP, at: '2026-10-01 11:00', source_channel: 'UCx', mode: 'monitor' } }, state = {};
    const r = await run(queue, state, now, { reconcileFile: file });
    assert.deepEqual(r.calls, []);
    assert.match(r.fatal.join(' | '), /^PUBLIC-UNSUBMITTED watchOld/);
    assert.equal(splitFatals(r.fatal).hard.length, 1);
    assert.ok(state.watchOld.coverage_alert);
    assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].vid, 'watchOld');
    assert.equal((await run(queue, state, now + 60000, { reconcileFile: file })).fatal.length, 0);
  } finally { publishedDates.delete('watchOld'); publicVids = new Set(); rmSync(dir, { recursive: true, force: true }); }
});

await test('a failed auto-submit of a public monitor clip hard-fails PUBLIC-UNSUBMITTED', async () => {
  publicVids = new Set(['watchFail']);
  crResult.watchFail = { stage: 'refused', error: 'nope' };
  try {
    const r = await run({ watchFail: { campaign: CAMP, at: '2026-10-01 13:00', source_channel: 'UCx', mode: 'monitor' } }, {}, now + 15 * 60000);
    assert.match(r.fatal.join(' | '), /PUBLIC-UNSUBMITTED watchFail: auto-submit failed/);
    assert.equal(splitFatals(r.fatal).hard.length >= 1, true);
  } finally { delete crResult.watchFail; publicVids = new Set(); }
});

await test('actual receipts bind campaign and author, clear duplicate errors, and keep rejection distinct', async () => {
  const q = { got: { campaign: CAMP, source_channel: 'UCx', mode: 'monitor' } }, s = { got: { error: 'duplicate failure' } };
  const receipt = { id: 'r-real', campaignId: CAMP, createdAt: '2026-10-01T03:58:00Z', status: 'rejected', reviewStatus: 'reviewed', socialMediaPost: { postId: 'got', authorId: 'UCx', postUrl: 'https://youtube.com/watch?v=got' } };
  assert.equal(reconcileReceipts(q, s, [{ ...receipt, campaignId: 'other' }]), 0);
  assert.equal(reconcileReceipts(q, s, [{ ...receipt, socialMediaPost: { ...receipt.socialMediaPost, authorId: 'other' } }]), 0);
  assert.equal(reconcileReceipts(q, s, [receipt]), 1);
  assert.equal(s.got.whop_receipt.receipt_id, 'r-real'); assert.equal(s.got.whop_receipt.status, 'rejected'); assert.ok(!s.got.error);
  assert.equal(reconcileReceipts(q, s, [receipt]), 0);
  delete s.got.whop_receipt.author_channel_id;
  assert.equal(reconcileReceipts(q, s, [receipt]), 1);
  assert.equal(s.got.whop_receipt.author_channel_id, 'UCx');
  const external = { ...receipt, id: 'r-outside', socialMediaPost: { ...receipt.socialMediaPost, postId: 'outsideQueue', platform: 'youtube' } };
  assert.equal(reconcileReceipts(q, s, [external]), 1);
  assert.equal(s.outsideQueue.receipt_only, true);
  assert.equal(s.outsideQueue.whop_receipt.receipt_id, 'r-outside');
  assert.ok(!q.outsideQueue);
});

await test('due: a held clip past its slot is published, then submitted in the same pass', async () => {
  const state = {};
  const r = await run({ due: { campaign: CAMP, at: '2026-10-01 11:55', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, ['publish due', 'submit due']);
  assert.ok(state.due.published && state.due.submitted && !state.due.error);
  assert.equal(state.due.whop_receipt.receipt_id, 'sub_1');
  assert.equal(state.due.whop_receipt.campaign_id, CAMP);
  assert.equal(state.due.whop_receipt.post_url, 'https://www.youtube.com/watch?v=due');
});

await test('not due: a held clip before its slot is left alone', async () => {
  const state = {};
  const r = await run({ later: { campaign: CAMP, at: '2026-10-01 12:30', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, []);
  assert.equal(state.later.visibility.privacy_status, 'private');
  assert.ok(!state.later.published && !state.later.submitted);
});

await test('Podcast channel honors six-hour gaps and three daily posts across campaigns', async () => {
  const channel = 'UCpodcast', queue = { podcastNext: { campaign: CAMP, at: '2026-10-01 11:00', channel, min_gap_minutes: 360, max_posts_per_manila_day: 3 } };
  const recent = { old: { campaign: 'another-campaign', published: new Date(now - 5 * 3600e3).toISOString(), whop_receipt: { author_channel_id: channel } } };
  assert.deepEqual((await run(queue, recent)).calls, []);
  const full = Object.fromEntries([0, 1, 2].map((h, i) => ['old' + i, { campaign: 'different-' + i, published: new Date(slot('2026-10-01 00:00') + h * 3600e3).toISOString(), whop_receipt: { author_channel_id: channel } }]));
  assert.deepEqual((await run(queue, full)).calls, []);
  assert.deepEqual((await run(queue, full, now + 24 * 3600e3)).calls, ['publish podcastNext', 'submit podcastNext']);
});

await test('early: a held clip made public before its slot is submitted without another publish', async () => {
  publicVids = new Set(['early']);
  const state = {};
  const r = await run({ early: { campaign: CAMP, at: '2026-10-02 18:00', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, ['submit early']);
  assert.ok(state.early.published && state.early.submitted);
  publicVids = new Set();
});

await test('existing public clips keep the actual time even after the saved slot, never another publish', async () => {
  publicVids = new Set(['manualDue', 'expiredManual']);
  publishedDates.set('expiredManual', now - 31 * 60000);
  const state = {};
  const r = await run({ manualDue: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' }, expiredManual: { campaign: CAMP, at: '2026-10-02 12:00', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, ['submit manualDue']);
  assert.equal(Date.parse(state.manualDue.published), now - 60000);
  assert.equal(Date.parse(state.expiredManual.published), now - 31 * 60000);
  assert.ok(!state.expiredManual.submitted);
  publicVids = new Set(); publishedDates.clear();
});

await test('gap: two due clips on one channel go out GAP apart, not together', async () => {
  const queue = { p1: { campaign: CAMP, at: '2026-10-01 08:00', channel: 'UCx' }, p2: { campaign: CAMP, at: '2026-10-01 09:00', channel: 'UCx' } };
  const state = {};
  let r = await run(queue, state);
  assert.deepEqual(r.calls, ['publish p1', 'submit p1']);
  assert.ok(!state.p2);
  r = await run(queue, state, now + GAP - 60e3);
  assert.deepEqual(r.calls, [], 'still inside GAP');
  r = await run(queue, state, now + GAP);
  assert.deepEqual(r.calls, ['publish p2', 'submit p2']);
});

await test('30-minute rule: public for over 30 min is never submitted', async () => {
  publicVids = new Set(['old', 'stale']);
  const state = { stale: { campaign: CAMP, published: new Date(now - 40 * 60e3).toISOString() } }; // published, submit failed back then
  const r = await run({ old: { campaign: CAMP, at: '2026-10-01 11:15' },                              // Studio-scheduled, 45 min ago
                        stale: { campaign: CAMP, at: '2026-10-01 11:20', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, []);
});

await test('in window: a Studio-scheduled clip that went public 10 min ago is submitted', async () => {
  publicVids = new Set(['sched']);
  const state = {};
  const r = await run({ sched: { campaign: CAMP, at: '2026-10-01 11:50' } }, state);
  assert.deepEqual(r.calls, ['submit sched']);
});

await test('API refused (YouTube): publish 403 -> not published, not submitted, retried next pass', async () => {
  ytPutFail = new Set(['nope']);
  const state = {};
  const r = await run({ nope: { campaign: CAMP, at: '2026-10-01 11:00', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, ['publish nope']);
  assert.ok(!state.nope?.published);
  ytPutFail = new Set();
  assert.deepEqual((await run({ nope: { campaign: CAMP, at: '2026-10-01 11:00', channel: 'UCx' } }, state)).calls, ['publish nope', 'submit nope']);
});

await test('API refused (YouTube token revoked): run fails loudly', async () => {
  const before = tokenCalls['rt-y'] || 0;
  const r = await run({ y: { campaign: CAMP, at: '2026-10-01 11:00', channel: 'UCy' } }, {});
  assert.deepEqual(r.calls, []);
  assert.match(r.fatal.join(), /UCy failed: 400 invalid_grant/);
  assert.doesNotMatch(r.fatal.join(), /transient google 5xx/);
  assert.equal(tokenCalls['rt-y'], before + 1, 'a revoked token is not retried');
  assert.equal(splitFatals(r.fatal).hard.length, 1);
  assert.equal(splitFatals(r.fatal).soft.length, 0);
});

await test('Google 5xx on token refresh retries once, then warns and still publishes the rest of the pass', async () => {
  const tokens = JSON.parse(process.env.YT_REFRESH_TOKENS);
  tokens.UCdown = 'rt-down';
  process.env.YT_REFRESH_TOKENS = JSON.stringify(tokens);
  tokenScript['rt-down'] = [
    { status: 500, error: 'internal_failure' },
    { status: 500, error: 'internal_failure' },
  ];
  publicVids = new Set(['otherLive']);
  try {
    const state = {};
    const r = await run({
      down: { campaign: CAMP, at: '2026-10-01 11:00', channel: 'UCdown' },
      otherDue: { campaign: CAMP, at: '2026-10-01 11:40', channel: 'UCx' },
      otherLive: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' },
    }, state);
    assert.equal(tokenCalls['rt-down'], 2, 'one retry then stop');
    assert.match(r.fatal.join(), /UCdown failed: 500 internal_failure \(transient google 5xx\)/);
    assert.equal(splitFatals(r.fatal).hard.length, 0, r.fatal.join(' | '));
    assert.equal(splitFatals(r.fatal).soft.length, 1);
    assert.deepEqual(r.calls.filter(c => c.startsWith('publish')), ['publish otherDue']);
    assert.deepEqual(r.calls.filter(c => c.startsWith('submit')).sort(), ['submit otherDue', 'submit otherLive']);
    assert.ok(state.otherDue.submitted && state.otherLive.submitted);
    assert.ok(!state.down?.published && !state.down?.submitted);
  } finally {
    publicVids = new Set();
    delete tokenScript['rt-down'];
  }
});

await test('Google 5xx on token refresh succeeds on the one retry and the clip still publishes', async () => {
  const tokens = JSON.parse(process.env.YT_REFRESH_TOKENS);
  tokens.UCretry = 'rt-retry';
  process.env.YT_REFRESH_TOKENS = JSON.stringify(tokens);
  tokenScript['rt-retry'] = [
    { status: 503, error: 'backendError' },
    { access_token: 'at-retry' },
  ];
  try {
    const state = {};
    const r = await run({ flake: { campaign: CAMP, at: '2026-10-01 11:00', channel: 'UCretry' } }, state);
    assert.equal(tokenCalls['rt-retry'], 2);
    assert.deepEqual(r.calls, ['publish flake', 'submit flake']);
    assert.deepEqual(r.fatal, []);
    assert.ok(state.flake.submitted);
  } finally { delete tokenScript['rt-retry']; }
});

await test('invalid_grant on a Google 500 is a real revoke: no retry, still a hard failure, other clips continue', async () => {
  const tokens = JSON.parse(process.env.YT_REFRESH_TOKENS);
  tokens.UCrevoked = 'rt-revoked';
  process.env.YT_REFRESH_TOKENS = JSON.stringify(tokens);
  tokenScript['rt-revoked'] = [
    { status: 500, error: 'invalid_grant' },
    { status: 500, error: 'invalid_grant' },
  ];
  publicVids = new Set();
  try {
    const r = await run({
      revoked: { campaign: CAMP, at: '2026-10-01 11:00', channel: 'UCrevoked' },
      stillDue: { campaign: CAMP, at: '2026-10-01 11:40', channel: 'UCx' },
    }, {});
    assert.equal(tokenCalls['rt-revoked'], 1, 'auth revoke is not retried');
    assert.match(r.fatal.join(), /invalid_grant/);
    assert.doesNotMatch(r.fatal.join(), /transient google 5xx/);
    assert.equal(splitFatals(r.fatal).hard.length, 1);
    assert.deepEqual(r.calls.filter(c => c.startsWith('publish')), ['publish stillDue']);
    assert.ok(r.calls.includes('submit stillDue'));
  } finally { delete tokenScript['rt-revoked']; }
});

await test('API refused (Content Rewards): refusal kept as error, not marked submitted', async () => {
  crResult = { ref: { code: 'BAD_REQUEST', error: 'Posts have to be submitted within 30 minutes', success: false } };
  const state = {};
  const r = await run({ ref: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, ['publish ref', 'submit ref']);
  assert.ok(!state.ref.submitted);
  assert.match(state.ref.error, /refused: BAD_REQUEST/);
  assert.match(r.fatal.join(), /Whop refused the posting-time window/);
  assert.ok(state.ref.submission_terminal);
  assert.deepEqual((await run({ ref: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' } }, state)).calls, []);
});

await test('dead Whop session or Cloudflare challenge: nothing is published, run fails loudly', async () => {
  for (session of ['unauth', 'cf']) {
    const state = {};
    const r = await run({ h1: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' }, h2: { campaign: CAMP, at: '2026-10-01 11:55', channel: 'UCx2' } }, state);
    // A 401 on the REST session check tries one refreshSession first; nothing may be published or submitted.
    assert.deepEqual(r.calls.filter(c => c !== 'refresh'), [], 'a clip went public that could not be submitted');
    assert.equal(r.checks, 1, 'the session is checked once per run');
    assert.deepEqual(state, {});
    assert.match(r.fatal.join(), session === 'cf' ? /whop session: blocked \(HTTP 403 challenge\)/ : /whop session: HTTP 401 NOT_AUTHORIZED/);
  }
  session = 'ok';
});

await test('stale REST access cookie: 401 -> refreshSession -> retried once with the fresh cookie -> submitted', async () => {
  assert.equal(mergeCookies('a=1; __Host-cr-session=old', ['__Host-cr-session=new; Path=/', 'b=2; HttpOnly']), 'a=1; __Host-cr-session=new; b=2');
  crResult = { st: { stale: true } };
  const state = {};
  const r = await run({ st: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, ['publish st', 'submit st', 'refresh', 'submit st']);
  assert.ok(state.st.submitted && !state.st.error, JSON.stringify(state.st));
  assert.deepEqual(r.fatal, []);
});

await test('session dies between the check and the submit: run fails loudly', async () => {
  crResult = { un: { code: 'NOT_AUTHORIZED', error: 'Authentication required', success: false }, cf: { cf: true } };
  const state = {};
  const r = await run({ un: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' }, cf: { campaign: CAMP, at: '2026-10-01 11:58', channel: 'UCx2' } }, state);
  assert.match(state.un.error, /unauthorized/);
  assert.equal(r.fatal.length >= 2, true, r.fatal.join());
  assert.match(r.fatal.join(), /blocked: HTTP 403 challenge/);
});

await test('duplicate: Content Rewards says already submitted -> recorded as submitted, never retried', async () => {
  crResult = { dup: { code: 'CONFLICT', error: 'This post is already submitted to this campaign. Pick a different post.', kind: 'duplicate-post', success: false } };
  const state = {};
  await run({ dup: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' } }, state);
  assert.ok(state.dup.submitted);
  assert.equal(state.dup.note, 'duplicate');
  publicVids = new Set(['dup']);
  assert.deepEqual((await run({ dup: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' } }, state)).calls, []);
  crResult = {};
});

await test('duplicate: current already been submitted wording clears the stale failure', async () => {
  crResult = { dupBeen: { code: 'CONFLICT', error: 'This post has already been submitted to the campaign', success: false } };
  publicVids = new Set(['dupBeen']);
  const state = { dupBeen: { campaign: CAMP, published: new Date(now - 60000).toISOString(), error: 'old failure' } };
  const queue = { dupBeen: { campaign: CAMP, at: '2026-10-01 11:59' } };
  await run(queue, state);
  assert.ok(state.dupBeen.submitted);
  assert.equal(state.dupBeen.note, 'duplicate');
  assert.ok(!state.dupBeen.error);
  assert.deepEqual((await run(queue, state)).calls, []);
  crResult = {}; publicVids = new Set();
});

await test('publish time not confirmed yet: one attempt, no in-run wait, next run submits', async () => {
  const msg = "Unable to confirm the post's publish time";
  crResult = { pt: { code: 'CONFLICT', error: msg, success: false, times: 1 } };
  const queue = { pt: { campaign: CAMP, at: '2026-10-01 11:59', channel: 'UCx' } };
  const state = {};
  const r = await run(queue, state);
  assert.deepEqual(r.calls, ['publish pt', 'submit pt']);
  assert.ok(!r.calls.includes('wait'));
  assert.ok(!state.pt.submitted);
  assert.match(state.pt.error, /refused: CONFLICT/);
  const r2 = await run(queue, state);
  assert.deepEqual(r2.calls, ['submit pt']);
  assert.ok(state.pt.submitted && !state.pt.error);
  crResult = {};
});

await test('queued public clips submit five at a time', async () => {
  publicVids = new Set(['s0', 's1', 's2', 's3', 's4', 's5']);
  const queue = Object.fromEntries(['s0', 's1', 's2', 's3', 's4', 's5'].map(id => [id, { campaign: CAMP, at: '2026-10-01 11:50' }]));
  const orig = net.submit;
  let active = 0, max = 0;
  net.submit = async (...args) => {
    active++; max = Math.max(max, active);
    try { return await orig(...args); }
    finally { active--; }
  };
  try {
    const state = {};
    const r = await run(queue, state);
    assert.equal(max, 5);
    assert.deepEqual(r.calls.filter(c => c.startsWith('submit')).sort(), ['s0', 's1', 's2', 's3', 's4', 's5'].map(id => `submit ${id}`));
    assert.ok(!r.calls.includes('wait'));
    for (const id of Object.keys(queue)) assert.ok(state[id].submitted);
  } finally { net.submit = orig; publicVids = new Set(); }
});

await test('feed backstop: an unqueued Charisma Tape upload public 5 min ago is submitted to Sartain', async () => {
  feedXml = `<feed><entry><yt:videoId>fresh</yt:videoId><published>${new Date(now - 5 * 60e3).toISOString()}</published></entry>
             <entry><yt:videoId>older</yt:videoId><published>${new Date(now - 45 * 60e3).toISOString()}</published></entry></feed>`;
  const r = await run({}, {});
  assert.deepEqual(r.calls, ['submit fresh']);
  feedXml = '';
});

await test('cap: a campaign at maxSubmissionsPerUser, or paused, keeps its clips private', async () => {
  campaignStatus = { capped: { cap: 1 }, paused: { status: 'paused' }, closed: { closed: '2026-01-01T00:00:00Z' } };
  const state = { a: { campaign: 'capped', submitted: '2026-10-01T00:00:00Z' } };
  const r = await run({ b: { campaign: 'capped', at: '2026-10-01 11:59', channel: 'UCx' }, c: { campaign: 'paused', at: '2026-10-01 11:58', channel: 'UCx2' }, d: { campaign: 'closed', at: '2026-10-01 11:58', channel: 'UCx3' } }, state);
  assert.deepEqual(r.calls, []); // never published: publishing would burn the 30-minute window (TIyZahZmFZE, 2026-10-02)
  assert.ok(!state.b?.published && !state.c?.published);
});

await test('cap: a failed campaign lookup holds the clip private (AftPinWeR88, 2026-10-14)', async () => {
  campaignStatus = { broken: { broken: true } };
  const state = {};
  const r = await run({ d: { campaign: 'broken', at: '2026-10-01 11:57', channel: 'UCx' } }, state);
  assert.deepEqual(r.calls, []);
  assert.ok(!state.d?.published);
  campaignStatus = {};
});

await test('laptop fallback did it: a clip in laptop-state.json is not published or submitted again', async () => {
  publicVids = new Set(['lap', 'lap2']);
  const queue = { lap: { campaign: CAMP, at: '2026-10-01 11:40', channel: 'UCx' }, lap2: { campaign: CAMP, at: '2026-10-01 11:45', channel: 'UCx2' } };
  const state = mergeLaptop({ lap2: { campaign: CAMP, error: 'blocked: HTTP 403 challenge' } }, {
    lap: { campaign: CAMP, published: new Date(now - 5 * 60e3).toISOString(), submitted: new Date(now - 4 * 60e3).toISOString() },
    lap2: { campaign: CAMP, published: new Date(now - 60e3).toISOString(), submitted: new Date(now - 30e3).toISOString() } });
  const r = await run(queue, state);
  assert.deepEqual(r.calls, []);
  assert.ok(state.lap2.submitted && state.lap2.error, 'merge keeps both the cloud error and the laptop submit');
});

await test('social: TikTok and Instagram posts are submitted with their own URL inside 30 min; TikTok waits until live', async () => {
  const TT = 'https://www.tiktok.com/@offmicmma/video/111', IG = 'https://www.instagram.com/reel/AbC-1/';
  assert.deepEqual(socialEntry('https://www.instagram.com/iguser/reel/AbC-1/?x=1'), { key: 'ig:AbC-1', platform: 'instagram', url: IG });
  assert.equal(socialEntry(TT).key, 'tt:111');
  const queue = { 'tt:111': { campaign: CAMP, at: '2026-10-01 11:50', platform: 'tiktok', url: TT, clip: 'yt1' },
                  'ig:AbC-1': { campaign: CAMP, at: '2026-10-01 11:55', platform: 'instagram', url: IG, clip: 'yt1' },
                  'tt:222': { campaign: CAMP, at: '2026-10-01 11:20', platform: 'tiktok', url: 'https://www.tiktok.com/@offmicmma/video/222' } };
  publicVids = new Set(['tt:222']); // 222 is live but 40 min old; 111's oEmbed is blocked, which is what GitHub runners do
  const state = {};
  let r = await run(queue, state);
  assert.deepEqual(r.calls, [`url ${TT}`, 'submit tt:111', `url ${IG}`, 'submit ig:AbC-1']);
  assert.ok(state['tt:111'].submitted && state['ig:AbC-1'].submitted && !state['tt:222']);
  assert.deepEqual((await run(queue, state)).calls, [], 'never submitted twice');
  publicVids = new Set(); // TikTok oEmbed blocked from the runner: a laptop-queued live post still goes in
  const live = { 'tt:333': { campaign: CAMP, at: '2026-10-01 11:58', platform: 'tiktok', url: 'https://www.tiktok.com/@offmicmma/video/333', live: true } };
  assert.deepEqual((await run(live, {})).calls, ['url https://www.tiktok.com/@offmicmma/video/333', 'submit tt:333']);
});

await test('tiktok native schedule: submit-only entry goes in from slot + 2 min even with oEmbed blocked, never early or late', async () => {
  const U = 'https://www.tiktok.com/@112skuba/video/444';
  const q = () => ({ 'tt:444': { campaign: CAMP, at: '2026-10-01 11:58', platform: 'tiktok', url: U, scheduled: true } });
  publicVids = new Set();
  assert.deepEqual((await run(q(), {}, now - 60e3)).calls, [], 'before slot + 2 min: waits');
  const state = {};
  assert.deepEqual((await run(q(), state, now + 60e3)).calls, [`url ${U}`, 'submit tt:444']);
  assert.ok(state['tt:444'].submitted, 'state recorded like YouTube items');
  assert.deepEqual((await run(q(), state, now + 120e3)).calls, [], 'never twice');
  assert.deepEqual((await run(q(), {}, slot('2026-10-01 11:58') + 31 * 60e3)).calls, [`url ${U}`, 'submit tt:444'], 'still under review at 31 min: keeps trying');
  assert.deepEqual((await run(q(), {}, slot('2026-10-01 11:58') + 181 * 60e3)).calls, [], 'past the 3-h TikTok window: skipped');
  publicVids = new Set(['tt:444']); // oEmbed answers: go in at the slot itself
  assert.deepEqual((await run(q(), {}, slot('2026-10-01 11:58'))).calls, [`url ${U}`, 'submit tt:444']);
  publicVids = new Set();
  crResult['tt:444'] = { code: 'VALIDATION', error: "We couldn't read that from the platform.", success: false };
  const unread = {};
  assert.deepEqual((await run(q(), unread, slot('2026-10-01 11:58') + 20 * 60e3)).fatal, [], 'unreadable at 20 min: no alert yet');
  assert.match((await run(q(), unread, slot('2026-10-01 11:58') + 31 * 60e3)).fatal.join(), /can't read this TikTok after 31 min; repost/);
  assert.deepEqual((await run(q(), unread, slot('2026-10-01 11:58') + 46 * 60e3)).fatal, [], 'alerts once');
  delete crResult['tt:444'];
});

await test('API queue entries never enter the legacy social/YouTube pass', async () => {
  const r = await run({ 'igs:one': { mode: 'api', platform: 'instagram', campaign: CAMP, at: '2026-10-01 11:55' } }, {});
  assert.deepEqual(r.calls, []);
});

const realIG = { ...net.ig }, realSubmit = net.submit, realWhop = net.whopCheck, realCap = net.cap;
const igQueue = { 'igs:one': { platform: 'instagram', mode: 'api', campaign: CAMP, at: '2026-10-01 12:00', asset: 'one.mp4', caption: 'Which one?', slug: 'one', yt: 'yt1' } };
const igURL = 'https://www.instagram.com/reel/AbC-1/';
let igCalls, igStatus, igSubmit, igSession, igOpen, username, refreshed, snapshots, tmpFiles;
function resetIG() {
  process.env.IG_TOKEN = 'offline-ig-token';
  igCalls = []; igStatus = 'FINISHED'; igSubmit = { stage: 'submitted' }; igSession = 'ok'; igOpen = true;
  username = 'iguser'; refreshed = { access_token: process.env.IG_TOKEN, expires_in: 60 * 86400 }; snapshots = []; tmpFiles = [];
  net.cap = async () => igOpen ? null : 0;
  net.whopCheck = async () => { igCalls.push('whop'); return igSession; };
  net.submit = async (key, campaign, url) => {
    igCalls.push('submit');
    assert.equal(key, 'igs:one'); assert.equal(campaign, CAMP); assert.equal(url, igURL);
    assert.ok(snapshots.some(s => s[key]?.published && s[key]?.url === url), 'save permalink before submit');
    return igSubmit;
  };
  net.ig = {
    me: async () => { igCalls.push('me'); return { user_id: 'u1', username }; },
    refresh: async () => { igCalls.push('refresh'); return refreshed; },
    limit: async () => { igCalls.push('limit'); return { data: [{ quota_usage: 2, config: { quota_total: 100 } }] }; },
    link: async asset => { igCalls.push('link'); assert.equal(asset, 'one.mp4'); return 'https://signed.example/one.mp4'; },
    create: async (id, caption, url) => { igCalls.push('create'); assert.equal(id, 'u1'); assert.equal(caption, 'Which one?'); assert.equal(url, 'https://signed.example/one.mp4'); return { id: 'c1' }; },
    status: async () => { igCalls.push('status'); return { status_code: igStatus }; },
    publish: async (id, container) => { igCalls.push('publish'); assert.equal(id, 'u1'); assert.equal(container, 'c1'); return { id: 'm1' }; },
    permalink: async () => { igCalls.push('permalink'); return { permalink: igURL }; },
    deleteAsset: async () => { igCalls.push('delete'); },
  };
}
async function runIG(state = {}, t = now, options = {}, queue = igQueue) {
  const logs = [];
  const io = { log: m => logs.push(m), fatal: [], save: () => snapshots.push(structuredClone(state)), ...options };
  await igPass(queue, state, t, io);
  return { state, logs, io };
}
const containerState = () => ({ 'igs:one': { campaign: CAMP, container: 'c1' } });

await test('IG stages at -40 minutes, not -41; deletes its temporary file', async () => {
  resetIG(); const state = {};
  await runIG(state, now - 41 * 60e3);
  assert.deepEqual(igCalls, ['me']);
  igCalls = [];
  await runIG(state, now - 40 * 60e3);
  assert.deepEqual(igCalls, ['me', 'link', 'create']);
  assert.equal(state['igs:one'].container, 'c1'); assert.ok(state['igs:one'].staged);
  assert.ok(tmpFiles.every(f => !existsSync(f)));
});
await test('IG FINISHED publishes at the slot, saves then submits the permalink', async () => {
  resetIG(); const state = containerState();
  await runIG(state, now - 1); assert.ok(!igCalls.includes('publish'));
  igCalls = [];
  await runIG(state);
  assert.deepEqual(igCalls, ['me', 'whop', 'status', 'publish', 'permalink', 'submit', 'delete']);
  assert.equal(state['igs:one'].url, igURL); assert.ok(state['igs:one'].submitted);
});
await test('IG IN_PROGRESS waits', async () => {
  resetIG(); igStatus = 'IN_PROGRESS';
  const r = await runIG(containerState());
  assert.ok(!igCalls.includes('publish')); assert.ok(r.logs.some(l => l.includes('IN_PROGRESS')));
});
await test('IG ERROR retries; third failure sets failed and fatal; EXPIRED follows the same path', async () => {
  for (const status of ['ERROR', 'EXPIRED']) {
    resetIG(); igStatus = status; const state = containerState();
    for (let i = 1; i <= 3; i++) {
      const r = await runIG(state);
      assert.equal(state['igs:one'].tries, i); assert.ok(!state['igs:one'].container);
      assert.equal(r.io.fatal.length, i === 3 ? 1 : 0);
    }
    assert.equal(state['igs:one'].failed, status);
    igCalls = []; await runIG(state); assert.deepEqual(igCalls, ['me']);
  }
});
await test('IG respects a 60-minute gap across all igs state records', async () => {
  resetIG(); const state = { ...containerState(), 'igs:previous': { published: new Date(now - 59 * 60e3).toISOString() } };
  await runIG(state); assert.ok(!igCalls.includes('publish'));
  await runIG(state, now + 60e3); assert.ok(igCalls.includes('publish'));
});
await test('IG closed campaign never stages or publishes an existing container', async () => {
  resetIG(); igOpen = false;
  await runIG(); await runIG(containerState());
  assert.ok(!igCalls.includes('create') && !igCalls.includes('publish'));
});
await test('IG bad Whop session prevents publication; session cache is shared', async () => {
  resetIG(); igSession = 'UNAUTHORIZED';
  let r = await runIG(containerState());
  assert.ok(!igCalls.includes('publish')); assert.match(r.io.fatal.join(), /whop session/);
  igCalls = []; r = await runIG(containerState(), now, { whop: 'blocked' });
  assert.ok(!igCalls.includes('whop') && !igCalls.includes('publish'));
});
await test('IG no token makes no calls and logs once', async () => {
  resetIG(); delete process.env.IG_TOKEN;
  const state = {}, r = await runIG(state);
  assert.deepEqual(igCalls, []); assert.deepEqual(state, {});
  assert.deepEqual(r.logs, ['instagram api: IG_TOKEN not set, skipping 1 entries']);
});
await test('IG dry run reads identity/quota, prints both plans and never mutates', async () => {
  resetIG(); const state = {}, r = await runIG(state, now, { dry: true });
  assert.deepEqual(igCalls, ['me', 'limit', 'whop']); assert.deepEqual(state, {}); assert.deepEqual(snapshots, []);
  assert.ok(r.logs.includes('instagram api: user iguser, publishing limit 2/100'));
  assert.ok(r.logs.some(l => l.startsWith('would stage')) && r.logs.some(l => l.startsWith('would publish')));
});
await test('IG wrong account fails before upload or refresh', async () => {
  resetIG(); username = 'someoneelse'; process.env.IG_USER = 'iguser';
  await assert.rejects(runIG(), /IG_TOKEN is for someoneelse, not the configured IG_USER/);
  assert.deepEqual(igCalls, ['me']);
});
await test('IG token age warns from day 50 by hash, never leaking the token; a new token resets the clock', async () => {
  resetIG(); const state = {};
  let r = await runIG(state, now - 41 * 60e3);
  assert.equal(r.io.fatal.length, 0); assert.equal(state._igtoken.since, new Date(now - 41 * 60e3).toISOString().replace('.000Z', 'Z'));
  assert.doesNotMatch(JSON.stringify(state), /offline-ig-token/);
  r = await runIG(state, now - 41 * 60e3 + 50 * 864e5);
  assert.match(r.io.fatal.join(), /50 days old.*gh secret set IG_TOKEN/); assert.doesNotMatch(r.io.fatal.join(), /offline-ig-token/);
  process.env.IG_TOKEN = 'rotated-secret';
  r = await runIG(state, now - 41 * 60e3 + 51 * 864e5);
  assert.equal(r.io.fatal.length, 0); assert.doesNotMatch(JSON.stringify(state), /rotated-secret/);
});
await test('IG refused submit retries once per run through 30 min; no duplicate publish', async () => {
  resetIG(); igSubmit = { stage: 'refused', error: 'reader lag' }; const state = containerState();
  await runIG(state); assert.ok(!state['igs:one'].submitted);
  igCalls = []; await runIG(state, now + 20 * 60e3);
  assert.equal(igCalls.filter(x => x === 'submit').length, 1); assert.ok(!igCalls.includes('publish'));
  igCalls = []; await runIG(state, now + 31 * 60e3); assert.ok(!igCalls.includes('submit'));
  igSubmit = { stage: 'submitted', note: 'duplicate' }; await runIG(state, now + 30 * 60e3);
  assert.equal(state['igs:one'].note, 'duplicate'); assert.ok(!state['igs:one'].error);
});
await test('IG unauthorized/blocked submit is fatal; asset deletion failure is only logged', async () => {
  for (const stage of ['unauthorized', 'blocked']) {
    resetIG(); igSubmit = { stage, error: 'session' }; net.ig.deleteAsset = async () => { throw new Error('cleanup refused'); };
    const r = await runIG(containerState());
    assert.equal(r.io.fatal.length, 1); assert.match(r.io.fatal[0], new RegExp(stage));
    assert.ok(r.logs.some(l => l.includes('asset cleanup failed')));
  }
});
await test('IG missing permalink recovers media id without another publish; uncertain publish holds', async () => {
  resetIG(); const state = containerState(), link = net.ig.permalink;
  net.ig.permalink = async () => { throw new Error('lookup unavailable'); };
  await runIG(state); assert.equal(state['igs:one'].media_id, 'm1'); assert.ok(state['igs:one'].published);
  igCalls = []; net.ig.permalink = link; await runIG(state, now + 20 * 60e3);
  assert.ok(!igCalls.includes('publish')); assert.ok(state['igs:one'].submitted);
  resetIG(); net.ig.publish = async () => { throw new Error('connection lost'); };
  const uncertain = containerState(); await runIG(uncertain); assert.ok(uncertain['igs:one'].publishing);
  igCalls = []; const r = await runIG(uncertain); assert.ok(!igCalls.includes('publish'));
  assert.match(r.io.fatal.join(), /reconciliation/);
  resetIG(); igStatus = 'PUBLISHED'; const already = await runIG(containerState());
  assert.ok(!igCalls.includes('publish')); assert.match(already.io.fatal.join(), /reconciliation/);
});
await test('IG stage deadline and create failure', async () => {
  resetIG(); await runIG({}, now + 6 * 3600e3 + 1); assert.ok(!igCalls.includes('create'));
  resetIG(); net.ig.create = async () => ({});
  const r = await runIG(); assert.ok(!r.state['igs:one'].container && r.io.fatal.length);
});
await test('IG HTTP adapters use v26 Instagram Login paths, form fields and safe errors', async () => {
  const previousFetch = globalThis.fetch;
  process.env.IG_TOKEN = 'offline-ig-token';
  const requests = [];
  globalThis.fetch = async (url, opt = {}) => { requests.push([String(url), opt]); return json({ id: 'x', success: true }); };
  try {
    await realIG.me(); await realIG.create('u1', 'hello & world', 'https://signed.example/v.mp4'); await realIG.status('c1');
    await realIG.publish('u1', 'c1'); await realIG.permalink('m1'); await realIG.limit('u1'); await realIG.refresh();
    assert.equal(IG_VERSION, 'v26.0'); assert.match(requests[0][0], /graph.instagram.com\/v26.0\/me\?fields=user_id%2Cusername/);
    const create = requests[1]; assert.equal(create[1].body.get('video_url'), 'https://signed.example/v.mp4'); assert.equal(create[1].body.get('upload_type'), null); assert.equal(create[1].body.get('caption'), 'hello & world');
    assert.equal(create[1].body.get('media_type'), 'REELS'); assert.equal(create[1].body.get('share_to_feed'), 'true');
    assert.equal(requests[3][1].body.get('creation_id'), 'c1'); assert.match(requests[6][0], /refresh_access_token\?grant_type=ig_refresh_token/);
    globalThis.fetch = async () => json({ error: { code: 190, error_subcode: 1, message: 'expired offline-ig-token' } }, 400);
    await assert.rejects(realIG.me(), e => /HTTP 400: 190\/1 expired \[redacted\]/.test(e.message) && !e.message.includes(process.env.IG_TOKEN));
    globalThis.fetch = async () => { throw new Error('url contains offline-ig-token'); };
    await assert.rejects(realIG.refresh(), /instagram HTTP unavailable/);
  } finally { globalThis.fetch = previousFetch; }
});
net.ig = realIG; net.submit = realSubmit; net.whopCheck = realWhop; net.cap = realCap;
delete process.env.IG_TOKEN;

await test('watchdog emails only a public clip still unsubmitted after 25 min', async () => {
  const pub = new Set(['fresh', 'late', 'repost', 'mon']);
  const isPublic = async vid => pub.has(vid);
  const queue = {
    fresh: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' },
    late: { campaign: CAMP, at: '2026-10-01 11:30', channel: 'UCx' },
    repost: { campaign: CAMP, at: '2026-10-01 11:20', channel: 'UCx' },
    held: { campaign: CAMP, at: '2026-10-01 11:20', channel: 'UCx' },
    done: { campaign: CAMP, at: '2026-10-01 11:20', channel: 'UCx' },
    mon: { campaign: CAMP, at: '2026-10-01 11:00', channel: 'UCx', mode: 'monitor' },
    old: { campaign: CAMP, at: '2026-10-01 08:00', channel: 'UCx' },
  };
  const state = {
    held: {},
    done: { submitted: '2026-10-01T03:00:00Z' },
    repost: { published: new Date(now - 40 * 60e3).toISOString() },
    late: { published: new Date(now - 26 * 60e3).toISOString() },
  };
  const r = await scan(queue, state, now, isPublic);
  assert.deepEqual(r.submitNow.map(x => x.vid).sort(), ['fresh', 'late']);
  assert.deepEqual(r.repost.map(x => x.vid).sort(), ['mon', 'repost']);
  assert.deepEqual(r.misses.map(x => x.vid).sort(), ['late', 'mon', 'repost']);
  const quiet = await scan({ held: queue.held, mon: queue.mon }, { held: {} }, now, async () => false);
  assert.deepEqual(quiet.misses, []);
});

await test('watchdog counts a public monitor clip that has a campaign and ignores a private one', async () => {
  const pub = new Set(['monFresh', 'monLate']);
  const isPublic = async vid => pub.has(vid);
  const queue = {
    monFresh: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCmissing', mode: 'monitor' },
    monLate: { campaign: CAMP, at: '2026-10-01 11:34', channel: 'UCmissing', mode: 'monitor' },
    monPriv: { campaign: CAMP, at: '2026-10-01 11:40', channel: 'UCmissing', mode: 'monitor' },
    monEarly: { campaign: CAMP, at: '2026-10-01 12:30', channel: 'UCmissing', mode: 'monitor' },
    ig: { campaign: CAMP, at: '2026-10-01 11:30', platform: 'instagram', mode: 'api' },
  };
  const r = await scan(queue, {}, now, isPublic);
  assert.deepEqual(r.submitNow.map(x => x.vid).sort(), ['monFresh', 'monLate']);
  assert.deepEqual(r.repost, []);
  assert.deepEqual(r.misses.map(x => x.vid), ['monLate']);
  assert.deepEqual(missesToAlert(r.misses, r.repost).map(x => x.vid), ['monLate']);
});

await test('SKIP_OLD_MISSES_BEFORE drops burned repost ids and keeps new misses', async () => {
  const pub = new Set(['oldBurn', 'newMiss', 'stillDue']);
  const isPublic = async vid => pub.has(vid);
  const queue = {
    oldBurn: { campaign: CAMP, at: '2026-10-01 09:00', channel: 'UCx' },
    newMiss: { campaign: CAMP, at: '2026-10-01 11:20', channel: 'UCx' },
    stillDue: { campaign: CAMP, at: '2026-10-01 11:34', channel: 'UCx' },
  };
  const state = {
    oldBurn: { published: new Date(now - 162 * 60e3).toISOString() },
    newMiss: { published: new Date(now - 40 * 60e3).toISOString() },
    stillDue: { published: new Date(now - 26 * 60e3).toISOString() },
  };
  const r = await scan(queue, state, now, isPublic);
  assert.deepEqual(r.repost.map(x => x.vid).sort(), ['newMiss', 'oldBurn']);
  assert.ok(r.misses.some(m => m.vid === 'oldBurn'));
  assert.deepEqual(missesToAlert(r.misses, r.repost).map(x => x.vid), ['stillDue']);
  const cut = new Date(now - 60 * 60e3).toISOString();
  assert.deepEqual(missesToAlert(r.misses, [], cut).map(x => x.vid).sort(), ['newMiss', 'stillDue']);
  assert.deepEqual(missesToAlert(r.misses, r.repost, 'not-a-date').map(x => x.vid), ['stillDue']);
});

await test('watchdog counts a public mapped clip that is not a queue row and ignores a private watch', async () => {
  const state = {
    sameDay1111: { campaign: CAMP, source_channel: 'UCmissing', unmapped_public_at: new Date(now - 10 * 60e3).toISOString() },
    stillPriv11: { campaign: CAMP, watch: new Date(now).toISOString() },
    _ytquota: { at: new Date(now).toISOString() },
  };
  const r = await scan({}, state, now, async vid => vid === 'sameDay1111');
  assert.deepEqual(r.submitNow.map(x => x.vid), ['sameDay1111']);
  assert.deepEqual(r.repost, []);
  assert.deepEqual(r.misses, []);
});

await test('map override adds channels and a video, and refuses to remap or drop', async () => {
  const keep = 'UC' + 'a'.repeat(22), add = 'UC' + 'b'.repeat(22), vid = 'abcdefghijk';
  const camp = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const data = { channels: { [keep]: camp }, extra: true };
  const { data: next, set } = mergeMap(data, { channels: { [add]: other }, videos: { [vid]: other } });
  assert.equal(set, 2);
  assert.equal(next.channels[keep], camp);
  assert.equal(next.channels[add], other);
  assert.equal(next.videos[vid], other);
  assert.equal(next.extra, true);
  assert.equal(mergeMap(next, { channels: { [add]: other } }).set, 0);
  assert.throws(() => mergeMap(next, { channels: { [keep]: other } }), /refusing to remap/);
  assert.equal(lookup(next, `${vid}@${keep}`), other);
  assert.equal(lookup(next, keep), camp);
  assert.equal(formatValue({ 'pet ?sim': camp, rosandbox: other }), `JOINT ${camp},${other}`);
  assert.equal(formatValue(null), 'UNMAPPED');
});

await test('receipt read retries a CR 5xx, aborts on 4xx, and flags a persistent 5xx as transient', async () => {
  let n = 0; const waits = [];
  const rows = await readReceiptsRetry(async ms => waits.push(ms), async () => { if (++n < 3) throw new Error('receipt read failed: HTTP 503'); return [1]; });
  assert.deepEqual(rows, [1]); assert.equal(n, 3); assert.equal(waits.length, 2);
  await assert.rejects(readReceiptsRetry(async () => {}, async () => { throw new Error('receipt read failed: HTTP 401'); }), e => !e.transient);
  await assert.rejects(readReceiptsRetry(async () => {}, async () => { throw new Error('receipt read failed: HTTP 503'); }), e => e.transient === true);
});

await test('multi-account CR routing: ronthegoat uses WHOP_CR_COOKIE, lrnsdc uses WHOP_CR_COOKIE_LRNSDC, independent refresh jars', async () => {
  const BLOX_UC = 'UCpBmxyif9yXUKXDvMlf2zqA', MCOC = 'a6a8334d-44b3-403e-af3d-bf6d55615760';
  const prevRon = process.env.WHOP_CR_COOKIE, prevLrn = process.env.WHOP_CR_COOKIE_LRNSDC, prevFetch = globalThis.fetch;
  process.env.WHOP_CR_COOKIE = '__Host-cr-session=ron-init; __Host-cr-whop-id=ron-id';
  process.env.WHOP_CR_COOKIE_LRNSDC = '__Host-cr-session=lrn-init; __Host-cr-whop-id=lrn-id';
  CR_ACCOUNTS[BLOX_UC] = 'lrnsdc';
  CR_ACCOUNTS[MCOC] = 'lrnsdc';
  publicVids = new Set(['ronPub1', 'ronPub2', 'lrnPub1', 'lrnMeta1']);
  const sentCookies = {}, refreshCookies = [];
  let lrnStale = true;
  globalThis.fetch = async (url, opt = {}) => {
    const u = String(url);
    if (u.includes('apps.whop.com/c/exp_') && opt.method === 'POST' && opt.headers['next-action']?.startsWith('00a318a0')) {
      refreshCookies.push(opt.headers.cookie);
      const isLrn = opt.headers.cookie.includes('lrn-init');
      return new Response('0:{}\n1:{"success":true}\n', {
        headers: [['set-cookie', `__Host-cr-session=${isLrn ? 'lrn-fresh' : 'ron-fresh'}; Path=/; HttpOnly`]],
      });
    }
    if (u.endsWith('apps.whop.com/api/submission/submissions') && opt.method === 'POST') {
      const { campaignId, url: post } = JSON.parse(opt.body);
      const vid = post.split('v=')[1];
      (sentCookies[vid] ??= []).push({ campaignId, cookie: opt.headers.cookie });
      if (vid === 'lrnPub1' && lrnStale) {
        lrnStale = false;
        return json({ error: { code: 'NOT_AUTHORIZED', message: 'stale' }, success: false }, 401);
      }
      return json({ data: { id: `sub_${vid}` }, success: true }, 201);
    }
    return prevFetch(url, opt);
  };
  try {
    assert.equal(crAccountFor({ channel: 'UCx', campaign: CAMP }), 'ronthegoat');
    assert.equal(crAccountFor({ channel: BLOX_UC, campaign: MCOC }), 'lrnsdc');
    assert.equal(crAccountFor({ campaign: MCOC }), 'lrnsdc');
    assert.equal(crAccountFor({ channel: 'UCother', campaign: CAMP, cr_account: 'lrnsdc' }), 'lrnsdc');

    const state = {};
    const queue = {
      ronPub1: { campaign: CAMP, at: '2026-10-01 11:50', channel: 'UCx' },
      lrnPub1: { campaign: MCOC, at: '2026-10-01 11:51', channel: BLOX_UC },
    };
    const r = await run(queue, state);
    assert.deepEqual(r.fatal, []);
    assert.ok(state.ronPub1.submitted && state.lrnPub1.submitted);
    assert.equal(sentCookies.ronPub1[0].cookie, '__Host-cr-session=ron-init; __Host-cr-whop-id=ron-id');
    assert.equal(sentCookies.lrnPub1[0].cookie, '__Host-cr-session=lrn-init; __Host-cr-whop-id=lrn-id');
    assert.equal(refreshCookies.length, 1);
    assert.equal(refreshCookies[0], '__Host-cr-session=lrn-init; __Host-cr-whop-id=lrn-id');
    assert.match(sentCookies.lrnPub1[1].cookie, /__Host-cr-session=lrn-fresh/);
    assert.match(sentCookies.lrnPub1[1].cookie, /__Host-cr-whop-id=lrn-id/);
    // Subsequent lrnsdc call (via cr_account metadata) reuses lrnsdc's refreshed jar; ronthegoat stays untouched
    const r2 = await run({ lrnMeta1: { campaign: 'camp-other', at: '2026-10-01 11:52', cr_account: 'lrnsdc' }, ronPub2: { campaign: CAMP, at: '2026-10-01 11:53', channel: 'UCx' } }, { ...state });
    assert.deepEqual(r2.fatal, []);
    assert.match(sentCookies.lrnMeta1[0].cookie, /__Host-cr-session=lrn-fresh/);
    assert.equal(sentCookies.ronPub2[0].cookie, '__Host-cr-session=ron-init; __Host-cr-whop-id=ron-id');
    // ronthegoat jar must stay isolated from lrnsdc's refreshSession
    assert.doesNotMatch(sentCookies.ronPub1[0].cookie, /lrn-/);
    assert.doesNotMatch(sentCookies.ronPub2[0].cookie, /lrn-/);
  } finally {
    delete CR_ACCOUNTS[BLOX_UC];
    delete CR_ACCOUNTS[MCOC];
    publicVids = new Set();
    globalThis.fetch = prevFetch;
    process.env.WHOP_CR_COOKIE = prevRon;
    if (prevLrn === undefined) delete process.env.WHOP_CR_COOKIE_LRNSDC;
    else process.env.WHOP_CR_COOKIE_LRNSDC = prevLrn;
  }
});

await test('multi-account CR safety guard: missing WHOP_CR_COOKIE_LRNSDC NEVER falls back to WHOP_CR_COOKIE', async () => {
  const BLOX_UC = 'UCpBmxyif9yXUKXDvMlf2zqA', MCOC = 'a6a8334d-44b3-403e-af3d-bf6d55615760';
  const prevRon = process.env.WHOP_CR_COOKIE, prevLrn = process.env.WHOP_CR_COOKIE_LRNSDC, prevFetch = globalThis.fetch;
  process.env.WHOP_CR_COOKIE = '__Host-cr-session=ron-only; __Host-cr-whop-id=ron-id';
  delete process.env.WHOP_CR_COOKIE_LRNSDC;
  CR_ACCOUNTS[BLOX_UC] = 'lrnsdc';
  CR_ACCOUNTS[MCOC] = 'lrnsdc';
  publicVids = new Set(['lrnMissing1', 'ronStillOk1']);
  const postHits = [];
  globalThis.fetch = async (url, opt = {}) => {
    const u = String(url);
    if (u.endsWith('apps.whop.com/api/submission/submissions') && opt.method === 'POST') {
      postHits.push({ body: JSON.parse(opt.body), cookie: opt.headers.cookie });
    }
    return prevFetch(url, opt);
  };
  try {
    assert.match(await whopCheck('lrnsdc'), /WHOP_CR_COOKIE_LRNSDC missing — refusing fallback to ronthegoat/);
    assert.equal(await whopCheck('ronthegoat'), 'ok');

    const state = {};
    const queue = {
      lrnMissing1: { campaign: MCOC, at: '2026-10-01 11:50', channel: BLOX_UC },
      lrnHoldPriv: { campaign: MCOC, at: '2026-10-01 11:51', channel: 'UCx' },
      ronStillOk1: { campaign: CAMP, at: '2026-10-01 11:52', channel: 'UCx' },
    };
    const r = await run(queue, state);
    assert.ok(!state.lrnMissing1?.submitted, 'lrnsdc public clip must not be marked submitted');
    assert.match(state.lrnMissing1.error, /WHOP_CR_COOKIE_LRNSDC missing — refusing fallback to ronthegoat/);
    assert.ok(!state.lrnHoldPriv?.published, 'lrnsdc held private clip must not publish when WHOP_CR_COOKIE_LRNSDC is missing');
    assert.ok(state.ronStillOk1.submitted, 'ronthegoat clip still submits normally');
    assert.equal(postHits.length, 1);
    assert.equal(postHits[0].body.campaignId, CAMP);
    assert.equal(postHits[0].cookie, '__Host-cr-session=ron-only; __Host-cr-whop-id=ron-id');
    assert.match(r.fatal.join(' | '), /WHOP_CR_COOKIE_LRNSDC missing — refusing fallback to ronthegoat/);
    assert.equal(splitFatals(r.fatal).hard.length >= 1, true);
  } finally {
    delete CR_ACCOUNTS[BLOX_UC];
    delete CR_ACCOUNTS[MCOC];
    publicVids = new Set();
    globalThis.fetch = prevFetch;
    process.env.WHOP_CR_COOKIE = prevRon;
    if (prevLrn === undefined) delete process.env.WHOP_CR_COOKIE_LRNSDC;
    else process.env.WHOP_CR_COOKIE_LRNSDC = prevLrn;
  }
});

await test('per-account campaign cap isolation: ronthegoat at cap on shared campaign does not block lrnsdc', async () => {
  const SHARED = '664cc1b4-a1a3-41a1-b981-b7c1f869a03e';
  const CR2_CH = 'UCMGFdGgmkJphvrYIlXbyJ6A';
  const prevCap = net.cap;
  const prevLrn = process.env.WHOP_CR_COOKIE_LRNSDC;
  process.env.WHOP_CR_COOKIE_LRNSDC = '__Host-cr-session=fake-lrn; __Host-cr-whop-id=fake-lrn';
  CR_ACCOUNTS[CR2_CH] = 'lrnsdc';
  CHANNEL_MAP[CR2_CH] = SHARED;
  net.cap = async () => 2;
  try {
    const state = {
      ron1: { campaign: SHARED, source_channel: 'UCron', submitted: '2026-10-01T00:00:00Z' },
      ron2: { campaign: SHARED, source_channel: 'UCron', submitted: '2026-10-01T01:00:00Z' },
      ron3: { campaign: SHARED, source_channel: 'UCron', unmapped_public_at: '2026-10-01T03:55:00Z' },
      lrn1: { campaign: SHARED, source_channel: CR2_CH, unmapped_public_at: '2026-10-01T03:56:00Z' },
    };
    const r = await run({}, state);
    assert.ok(!state.ron3.submitted, 'ronthegoat clip must stay capped at 2/2');
    assert.ok(state.lrn1.submitted, 'lrnsdc clip on same campaign must submit independently (0/2 -> 1/2)');
    assert.equal(r.fatal.length, 0);
  } finally {
    net.cap = prevCap;
    if (prevLrn === undefined) delete process.env.WHOP_CR_COOKIE_LRNSDC;
    else process.env.WHOP_CR_COOKIE_LRNSDC = prevLrn;
    delete CR_ACCOUNTS[CR2_CH];
    delete CHANNEL_MAP[CR2_CH];
  }
});

console.log(`selftest ok: ${cases} cases`);
