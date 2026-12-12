import { createHash } from 'node:crypto';
import { tierForPaths, looksSecret, containsHeldSecret } from '../agent-review.mjs';
import { tagDigest, validRepo, validSha } from '../review-target.mjs';
import { choices, validatePick } from './catalog.mjs';

export const context = 'Tess Review';
export const hash = input => createHash('sha256').update(input).digest('hex');
export const visualPath = path => /(?:^|\/)(?:theme|ui|frontend|components|views|screens|styles|assets|renderer|mobile|web|desktop)\/|\.(?:[cm]?[jt]sx|css|scss|less|swift|vue|svelte|html?|svg|png|webp|storyboard|xib)$/i.test(path);

export function manualRequest(comments, owner, sha) {
  for (const c of [...comments].reverse()) {
    if (typeof c?.body !== 'string' || c.user?.login?.toLowerCase() !== owner.toLowerCase() || c.user.type !== 'User' || c.updated_at !== c.created_at) continue;
    const m = /^@(?:tess-review|review) run ([a-f0-9]{40})(?: provider=([\w.:-]+) model=([\w.:/+\-]+)((?: [\w.-]+=[\w.:/+\-]+)*))?$/.exec(c.body.trim());
    if (m && m[1] === sha) return { id: c.id, digest:tagDigest(c), pick: m[2] ? {instance:m[2],model:m[3],...(m[4]?{options:Object.fromEntries(m[4].trim().split(' ').map(pair=>pair.split('=')))}:{})} : null };
  }
  return null;
}

export function inspect(pr, files, policy) {
  if (!validRepo(pr.repo) || !validSha(pr.head) || !validSha(pr.base) || !Number.isSafeInteger(pr.number) ||
      pr.number < 1 || !files.length || files.some(f=>typeof f !== 'string' || !f)) throw Error('Invalid review identity');
  return { ...pr, tier: tierForPaths(files, policy), visual: files.some(visualPath) };
}

export function verdict(value, pr, proof) {
  if (!value || value.head !== pr.head || !['approve','changes needed'].includes(value.verdict)
    || typeof value.report !== 'string' || !value.report.trim() || value.report.length > 12000 ||
    looksSecret(value.report) || containsHeldSecret(value.report) || /<!--|@(?:tess-)?review\b|^[ \t]*(?:Verdict|Reviewed|Tier|Reviewer):/im.test(value.report)) {
    throw Error('Invalid or unsafe reviewer response');
  }
  if (pr.visual && (!proof || value.evidence !== proof.digest || typeof value.visual !== 'string'
    || value.visual.trim().length < 12 || value.visual.length > 2000 || looksSecret(value.visual) ||
    containsHeldSecret(value.visual) || /<!--|@(?:tess-)?review\b|^[ \t]*(?:Verdict|Reviewed|Tier|Reviewer):/im.test(value.visual))) throw Error('Visual verdict missing or stale');
  return { result:value.verdict, report:value.report + (pr.visual ? '\n\nVisual review\n' + value.visual : '') };
}

// The journal is local. A comment, a branch name or a model reply cannot grant a bypass or name a fix destination.
export async function cycle(pr, state, policy, io) {
  const request = io.request(pr);
  const key = [pr.number,pr.base,pr.head].join(':');
  const run = key + ':' + (request?.id ?? 'auto');
  const save = patch => { Object.assign(state, patch); io.save(state); };
  const requestChanged = () => {
    const current=io.request(pr);
    return current?.id!==request?.id || current?.digest!==request?.digest;
  };
  const publish = (status, reason) => {
    if (!io.current(pr)) return 'superseded';
    if (status!=='pending' && requestChanged()) {
      io.status(pr,'pending','Review request changed — post a new tag');
      return 'superseded';
    }
    io.status(pr,status,reason);
    return reason;
  };
  async function tryFix(author) {
    if (policy.autoFix === true && !state.sent?.includes(pr.head) && author?.thread && author.thread === state.pendingFix?.thread && pr.sameRepo && pr.tier === 'normal' &&
        (state.rounds ?? 0) < Math.min(5,policy.maxFixes ?? 2) && io.canFix(pr,author) && io.current(pr) && !requestChanged()) {
      // Reserve before sending. A timeout can mean Tess already received the request.
      const report = state.pendingFix.report;
      save({pendingFix:null,rounds:(state.rounds ?? 0)+1, sent:[...(state.sent ?? []),pr.head]});
      await io.fix(pr,author,report);
    }
  }
  const prior=state.tag?.key===key ? state.tag : null;
  const edited=prior && (!request || request.id<prior.id || (request.id===prior.id && request.digest!==prior.digest));
  if (!edited && request?.digest && prior?.id!==request.id) save({tag:{key,id:request.id,digest:request.digest}});
  if (!io.ci(pr)) {
    if (!state.waiting) save({waiting:true});
    return publish('pending','Waiting for CI');
  }
  if (io.ownerException?.(pr) || (state.bypassPending===key && state.bypassRetry && io.resumeException?.(pr,state.bypassRetry))) {
    save({bypass:key,bypassPending:null,bypassRetry:null,waiting:false,done:null,pendingFix:null});
    return 'owner bypass';
  }
  if (state.bypass===key) {
    save({bypass:null,done:null,pendingFix:null});
    return publish('pending','Owner exception no longer valid');
  }
  if (state.bypassPending===key) return publish('pending','Interrupted owner exception — confirm again');
  if (edited) return publish('pending','Edited review request — post a new tag');
  if (state.waiting) {
    let restored;
    if (state.run === run && state.done) restored = state.done === 'changes needed'
      ? publish('failure','Changes requested') : publish('success',state.done);
    if (restored !== 'superseded') save({waiting:false});
    if (restored) return restored;
  }
  if (state.run === run && state.done) {
    if (state.done === 'changes needed' && state.pendingFix) await tryFix(io.author(pr));
    return state.done;
  }

  if (pr.tier === 'docs' && !pr.visual && !request) {
    const result = publish('success','Documentation checks passed');
    if (result !== 'superseded') save({run,done:result});
    return result;
  }
  if (!request && policy.autoReview === false) return publish('pending','Waiting for manual tag');
  const author = io.author(pr);
  if (!author) return publish('pending','Identify the author in Tess Review');
  if (pr.tier === 'sensitive' && !io.approach(pr,author)) return publish('pending','Independent approach approval required');
  const readProof = () => {
    try { return io.evidence(pr); }
    catch { return null; }
  };
  const proof = pr.visual ? readProof() : null;
  if (pr.visual && !proof) return publish('pending','Before and after screenshots required');
  if (state.run === run && state.started) return 'Interrupted review — inspect and tag again';
  if (!io.current(pr)) return 'superseded';
  const available = () => choices(io.catalog(), author, policy, {sensitive:pr.tier === 'sensitive',visual:pr.visual});
  const options = available();
  if (!options.length) return publish('pending','No eligible reviewer available');
  if (publish('pending','Review in progress') === 'superseded') return 'superseded';
  save({run,started:true,done:null,pendingFix:null});
  const superseded = () => {
    save({started:false});
    return 'superseded';
  };
  const invalidateRequest = () => {
    save({started:false});
    return publish('pending','Review request changed — post a new tag');
  };
  try {
    const selected = request?.pick ?? await io.choose(pr, options);
    const reviewer = validatePick(available(), selected);
    if (!io.current(pr)) return superseded();
    if (requestChanged()) return invalidateRequest();
    const reply = await io.review(pr, reviewer, proof);
    const {result,report} = verdict(reply,pr,proof);
    if (!io.current(pr)) return superseded();
    if (!io.ci(pr) || (pr.visual && proof.digest !== readProof()?.digest)) {
      save({started:false});
      publish('pending','Review inputs changed — waiting for fresh checks');
      return 'superseded';
    }
    if (!io.current(pr)) return superseded();
    if (requestChanged()) return invalidateRequest();
    io.comment(pr,reviewer,result,report);
    if (result === 'approve') {
      const outcome = publish('success','Approved by independent reviewer');
      if (outcome === 'superseded') return superseded();
      save({done:outcome,started:false});
      return outcome;
    }
    if (publish('failure','Changes requested') === 'superseded') return superseded();
    save({done:'changes needed',started:false,pendingFix:policy.autoFix === true && author.thread &&
      pr.sameRepo && pr.tier === 'normal' && !state.sent?.includes(pr.head) ? {thread:author.thread,report} : null});
  } catch (err) {
    publish('failure','Review incomplete — inspect and tag again');
    throw err;
  }
  await tryFix(author);
  return state.done;
}
