import { join } from 'node:path';
import { changedPaths, ciPassed, readReviewConfig, repositoryTarget, targetApi, validRepo, validSha } from '../review-target.mjs';
import { marker, looksSecret, containsHeldSecret } from '../agent-review.mjs';
import { catalog } from './catalog.mjs';
import { context, inspect, manualRequest } from './cycle.mjs';
import { authorOf, command, evidence, tess } from './tess.mjs';

export function github(policy, dir, api = targetApi, run = command) {
  const {repo,owner} = policy;
  if (!validRepo(repo) || !owner || repo.split('/')[0] !== owner) throw Error('An owner-controlled repository is required');
  const target = repositoryTarget(repo,api);
  const rules = readReviewConfig(target,api);
  const local = tess(policy,run);
  const get = path => api('repos/'+repo+'/'+path);
  const pages = path => api('repos/'+repo+'/'+path,{pages:true}).flat();
  const post = (path,data) => run('gh',['api','--method','POST','repos/'+repo+'/'+path,'--input','-','--silent'],JSON.stringify(data));
  const active = p => p.state === 'open' && !p.draft && p.base.ref === target.defaultBranch && p.base.repo.full_name === repo;
  const load = number => {
    const p = get('pulls/'+number);
    if (!active(p)) throw Error('Expected a live PR to the default branch');
    return inspect({repo,number,head:p.head.sha,base:p.base.sha,branch:p.head.ref, sameRepo:p.head.repo?.full_name===repo,
      url:'https://github.com/'+repo+'/pull/'+number}, changedPaths(repo,number,api,p.changed_files),rules);
  };
  return {
    ...local, load,
    open: () => pages('pulls?state=open&per_page=100').filter(active).map(p=>p.number),
    current(pr) {
      const p = get('pulls/'+pr.number);
      return active(p) && p.head.ref === pr.branch && p.head.sha === pr.head && p.base.sha === pr.base;
    },
    request: pr => manualRequest(pages('issues/'+pr.number+'/comments?per_page=100'),owner,pr.head),
    ci: pr => ciPassed(target,pr.head,api),
    catalog: () => catalog(policy.cacheDir),
    author(pr) {
      const record = policy.authors?.[pr.number];
      if (record?.head === pr.head) return record;
      return authorOf(local.threads(),pr);
    },
    approach(pr) {
      const record = policy.approaches?.[pr.number];
      if (record?.head !== pr.head || !Number.isSafeInteger(record.comment) || !policy.reviewBot) return false;
      const c=get('issues/comments/'+record.comment);
      return c.issue_url === 'https://api.github.com/repos/'+repo+'/issues/'+record.issue &&
        c.user.login===policy.reviewBot && c.user.type==='Bot' && c.body.startsWith(marker) &&
        !/^Reviewed:/m.test(c.body) && c.body.trim().endsWith('Verdict: approve');
    },
    evidence: pr => evidence(join(dir,'evidence',String(pr.number),pr.head)),
    status(pr,state,description) {
      if (!validSha(pr.head)) throw Error('Missing review head');
      const last = get('commits/'+pr.head+'/statuses?per_page=100').find(s=>s.context===context);
      if (last?.state===state && last.description===description && last.target_url===pr.url) return;
      post('statuses/'+pr.head,{context,state,description,target_url:pr.url});
    },
    review(pr,reviewer,proof) {
      const diff = run('gh',['api','repos/'+repo+'/compare/'+pr.base+'...'+pr.head,'-H','Accept: application/vnd.github.diff']);
      if (!diff || diff.length>220000 || /^(?:Binary files |GIT binary patch)/m.test(diff) || looksSecret(diff) || containsHeldSecret(diff))
        throw Error('Incomplete or sensitive diff. Manual review required');
      return local.review(pr,reviewer,proof,diff);
    },
    comment(pr,reviewer,result,report) {
      // Keep local instance names and evidence paths off GitHub.
      const body = [marker,'Tess Review','Reviewed: '+pr.head,'Tier: '+pr.tier,'Reviewer: '+reviewer.model,'',
        report.replaceAll('@','@\u200b').replaceAll('<','&lt;'),'','Verdict: '+result].join('\n');
      if (/\/(?:Users|home|private|Volumes)\/|[\w.+-]+@[\u200b]?[\w.-]+\.[a-z]{2,}/i.test(body) || looksSecret(body) || containsHeldSecret(body))
        throw Error('Report needs private inspection');
      post('issues/'+pr.number+'/comments',{body});
    },
    bypass(pr,reason) {
      if (get('pulls/'+pr.number).head.sha !== pr.head || !this.current(pr)) throw Error('PR changed');
      if (JSON.parse(run('gh',['api','user'])).login!==owner) throw Error('Owner login required');
      if (!this.ci(pr)) throw Error('CI must pass before an exception');
      if (!/^[\w .,()-]{6,90}$/.test(reason) || looksSecret(reason) || containsHeldSecret(reason)) throw Error('A short public reason is required');
      post('issues/'+pr.number+'/comments',{body:marker+'\nTess Review exception by '+owner+' for '+pr.head+' only.\n'+reason});
      if (!this.current(pr) || !this.ci(pr)) throw Error('PR or CI changed');
      this.status(pr,'success','Owner exception for '+pr.head.slice(0,12));
    },
  };
}
