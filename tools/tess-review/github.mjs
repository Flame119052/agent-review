import { join } from 'node:path';
import { changedPaths, ciPassed, readReviewConfig, repositoryTarget, targetApi, validRepo, validSha } from '../review-target.mjs';
import { marker, matchesPath, tierForPaths, looksSecret, containsHeldSecret } from '../agent-review.mjs';
import { t3Providers } from '../review-watch/watch.mjs';
import { catalog, family } from './catalog.mjs';
import { context, exceptionDescription, inspect, manualRequest } from './cycle.mjs';
import { authorOf, command, evidence, tess } from './tess.mjs';

export function reviewDiff(diff,rules,expected) {
  const kept=[], omitted=[], seen=new Set();
  for (const section of diff.split(/\n(?=diff --git )/)) {
    const header=/^diff --git a\/(\S+) b\/(\S+)\n/.exec(section);
    if (!header) throw Error('Ambiguous diff path. Manual review required');
    const paths=header.slice(1);
    for (const path of paths) seen.add(path);
    if (!paths.some(path=>rules.omitDiffPaths?.some(rule=>matchesPath(path,rule)))) {
      kept.push(section);
      continue;
    }
    // The hosted reviewer has no checkout to inspect a sensitive excerpt or a rename.
    if (paths[0]!==paths[1] || tierForPaths(paths,rules)==='sensitive')
      throw Error('Unsafe diff omission. Manual review required');
    omitted.push(paths[0]);
  }
  if (expected && (seen.size!==new Set(expected).size || expected.some(path=>!seen.has(path))))
    throw Error('Incomplete diff. Manual review required');
  if (!kept.length) throw Error('All changes omitted. Manual review required');
  if (omitted.length) kept.push('Omitted by repository policy: '+JSON.stringify(omitted));
  return kept.join('\n');
}

export function github(policy, dir, api = targetApi, run = command) {
  const {owner} = policy;
  if (!validRepo(policy.repo) || !owner || policy.repo.split('/')[0].toLowerCase() !== owner.toLowerCase()) throw Error('An owner-controlled repository is required');
  const target = repositoryTarget(policy.repo,api,{personalOnly:true});
  const {repo} = target;
  if (target.private) throw Error('A private repository cannot use the hosted review cycle');
  const rules = readReviewConfig(target,api);
  const local = tess(policy,run);
  const get = path => api('repos/'+repo+'/'+path);
  const pages = path => api('repos/'+repo+'/'+path,{pages:true}).flat();
  const post = (path,data) => run('gh',['api','--method','POST','repos/'+repo+'/'+path,'--input','-','--silent'],JSON.stringify(data));
  const active = p => p.state === 'open' && !p.draft && p.base.ref === target.defaultBranch && p.base.repo.full_name === repo;
  const filesByPr=new WeakMap();
  const statuses=pr=>pages('commits/'+pr.head+'/statuses?per_page=100');
  const issuedByOwner=s=>s.creator?.type==='User' && s.creator.login?.toLowerCase()===owner.toLowerCase();
  const load = number => {
    const p = get('pulls/'+number);
    if (!active(p)) throw Error('Expected a live PR to the default branch');
    const files=changedPaths(repo,number,api,p.changed_files);
    const pr=inspect({repo,number,head:p.head.sha,base:p.base.sha,branch:p.head.ref, sameRepo:p.head.repo?.full_name===repo,
      url:'https://github.com/'+repo+'/pull/'+number},files,rules);
    filesByPr.set(pr,files);
    return pr;
  };
  return {
    ...local, load,
    open: () => pages('pulls?state=open&per_page=100').filter(active).map(p=>p.number),
    current(pr) {
      const p = get('pulls/'+pr.number);
      return active(p) && p.head.ref === pr.branch && p.head.sha === pr.head && p.base.sha === pr.base;
    },
    request: pr => manualRequest(pages('issues/'+pr.number+'/comments?per_page=100'),owner,pr.head),
    ci: pr => rules.requireCi === false || ciPassed(target,pr.head,api),
    catalog: () => catalog(policy.cacheDir),
    author(pr) {
      const record = policy.authors?.[pr.number];
      if (record?.head === pr.head) return record;
      return authorOf(local.threads(),pr);
    },
    approach(pr,author) {
      const record = policy.approaches?.[pr.number];
      if (record?.head !== pr.head || !policy.reviewBot ||
          ![record.issue,record.comment].every(n=>Number.isSafeInteger(n) && n>0)) return false;
      const c=get('issues/comments/'+record.comment);
      if (c?.issue_url !== 'https://api.github.com/repos/'+repo+'/issues/'+record.issue ||
          c.user?.login !== policy.reviewBot || c.user.type !== 'Bot' || typeof c.body !== 'string' ||
          !c.body.startsWith(marker+'\n') || /^Reviewed:/m.test(c.body) || !c.body.trim().endsWith('Verdict: approve')) return false;
      const match=/^Reviewer: ([\w.-]+) \/ ([\w.:/+\-]+)/.exec(c.body.split('\n')[1]);
      if (!match) return false;
      const issue=get('issues/'+record.issue);
      if (issue?.number !== record.issue || issue.pull_request) return false;
      if (author.instance === 'none') return true;
      const driver=author.driver ?? this.catalog().find(p=>p.instance===author.instance)?.driver;
      return !!driver && !!author.model && (t3Providers[match[1]] ?? match[1]) !== driver &&
        !!family(match[2],policy) && !!family(author.model,policy) &&
        family(match[2],policy) !== family(author.model,policy);
    },
    evidence: pr => evidence(join(dir,'evidence',String(pr.number),pr.head)),
    ownerException(pr) {
      return statuses(pr).some(s=>s.context===context && s.state==='success' && s.target_url===pr.url &&
        s.description===exceptionDescription(pr) && issuedByOwner(s));
    },
    status(pr,state,description,requireOwner=false) {
      if (!validSha(pr.head)) throw Error('Missing review head');
      const last = statuses(pr).find(s=>s.context===context);
      if (last?.state===state && last.description===description && last.target_url===pr.url && (!requireOwner || issuedByOwner(last))) return;
      post('statuses/'+pr.head,{context,state,description,target_url:pr.url});
    },
    review(pr,reviewer,proof) {
      const expected=filesByPr.get(pr);
      if (!expected) throw Error('Missing file list. Manual review required');
      const diff = reviewDiff(run('gh',['api','repos/'+repo+'/pulls/'+pr.number,'-H','Accept: application/vnd.github.diff']),rules,expected);
      if (!diff || diff.length>220000 || /^(?:Binary files |GIT binary patch)/m.test(diff) || looksSecret(diff) || containsHeldSecret(diff))
        throw Error('Incomplete or sensitive diff. Manual review required');
      if (!this.current(pr)) throw Error('PR changed during diff download');
      return local.review(pr,reviewer,proof,diff);
    },
    comment(pr,reviewer,result,report) {
      // Keep local instance names and evidence paths off GitHub.
      // A longer fence keeps links, images and embedded fences inert in GitHub Markdown.
      const width = (report.match(/~+/g) ?? []).reduce((n,s)=>Math.max(n,s.length+1),3);
      const fence = '~'.repeat(width);
      const body = [marker,'Tess Review','Reviewed: '+pr.head,'Tier: '+pr.tier,'Reviewer: '+reviewer.model,'',
        fence,report.replaceAll('@','@\u200b').replaceAll('<','&lt;'),fence,'','Verdict: '+result].join('\n');
      if (/(?<![\w.\/-])(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|private|Volumes|tmp|var|root|etc|opt|mnt|usr|run|srv|workspace)\/)|[\w.+-]+@[\u200b]?[\w.-]+\.[a-z]{2,}/i.test(body) || looksSecret(body) || containsHeldSecret(body))
        throw Error('Report needs private inspection');
      post('issues/'+pr.number+'/comments',{body});
    },
    bypass(pr,reason,save) {
      if (get('pulls/'+pr.number).head.sha !== pr.head || !this.current(pr)) throw Error('PR changed');
      if (JSON.parse(run('gh',['api','user'])).login?.toLowerCase()!==owner.toLowerCase()) throw Error('Owner login required');
      if (!this.ci(pr)) throw Error('CI must pass before an exception');
      if (!/^[\w .,()-]{6,90}$/.test(reason) || looksSecret(reason) || containsHeldSecret(reason)) throw Error('A short public reason is required');
      const key=[pr.number,pr.base,pr.head].join(':');
      if (!this.current(pr) || !this.ci(pr)) throw Error('PR or CI changed');
      save({bypassPending:key});
      post('issues/'+pr.number+'/comments',{body:marker+'\nTess Review exception by '+owner+' for '+pr.head+' only.\n'+reason});
      if (!this.current(pr) || !this.ci(pr)) throw Error('PR or CI changed');
      // The audit comment must exist before a retry may restore the success status.
      save({bypassPending:null,bypass:key,waiting:true});
      this.status(pr,'success',exceptionDescription(pr),true);
      save({waiting:false});
    },
  };
}
