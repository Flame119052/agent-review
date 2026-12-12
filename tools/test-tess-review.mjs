import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, readFileSync, truncateSync, mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { snapshot, catalog, choices, validatePick } from './tess-review/catalog.mjs';
import { cycle, inspect, manualRequest, verdict } from './tess-review/cycle.mjs';
import { tessEnvironment, validateProjects, authorOf, evidence, tess } from './tess-review/tess.mjs';
import { gateReply } from './review-watch/watch.mjs';
import { github } from './tess-review/github.mjs';
import { ruleset, confirm, requireHostedRunner, lockReview, targetsFor } from './tess-review/cli.mjs';

const head='a'.repeat(40),base='b'.repeat(40);
const pr=inspect({repo:'owner/app',url:'https://github.com/owner/app/pull/1',head,base,number:1,sameRepo:true},['src/lib.ts'],{});
const author={instance:'a',model:'gpt-1',driver:'codex',thread:'original'};
const pick={instance:'b',model:'claude-3'};
const policy={repo:pr.repo,owner:'owner',allowed:['b/*'],strong:['b/claude-3'],vision:['b/claude-3'],autoFix:true};
const raw={driver:'other',instanceId:'b',enabled:true,installed:true,auth:{status:'authenticated',account:'personal'},status:'ready',checkedAt:new Date().toISOString(),
  models:[{slug:pick.model,capabilities:{optionDescriptors:[{id:'effort',options:[{id:'high'}]}]}}]};
const answer={head,verdict:'approve',report:'No blocking problems found.'};
function fixture() {
  const events=[];
  const io={request:()=>null,current:()=>true,ci:()=>true,save:()=>{},catalog:()=>[snapshot(raw)],
    author:()=>author,approach:()=>true,evidence:()=>({digest:'proof'}),choose:()=>{events.push('choose');return pick;},
    review:p=>{events.push('review');return {...answer,head:p.head};},status:(_,s)=>events.push(s),
    comment:()=>events.push('posted'),canFix:()=>true,fix:()=>events.push('fix')};
  return {events,io,state:{}};
}

test('Tess refreshes instances on each read without auth or command fields',t=>{
  const d=mkdtempSync(join(tmpdir(),'tess-review-'));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  writeFileSync(join(d,'b.json'),JSON.stringify({...raw,token:'sensitive',runtimePaths:['private']}));
  symlinkSync(join(d,'b.json'),join(d,'alt.json'));
  const list=catalog(d);
  assert.equal(list.length,1);
  assert.doesNotMatch(JSON.stringify(list),/personal|private|sensitive/);
  assert.deepEqual(list[0].windows,[]);
  writeFileSync(join(d,'b.json'),JSON.stringify({...raw,enabled:false}));
  assert.ok(catalog(d)[0].blocked);
});
test('missing, stale, signed out and exhausted providers cannot be assigned',()=>{
  for(const change of [{installed:false},{checkedAt:null},{auth:{status:'unauthenticated'}},{auth:null},{auth:{status:'expired'}},{auth:{status:'error'}},{usageLimits:{windows:[{usedPercent:100}]}}])
    assert.equal(choices([snapshot({...raw,...change})],author,policy,{}).length,0);
});
test('the model sees quota and option ids, with no replacement on a bad choice',()=>{
  const options=choices([snapshot({...raw,usageLimits:{windows:[{kind:'weekly',usedPercent:35}]}})],author,policy,{});
  assert.equal(options[0].quota[0].left,65);
  assert.throws(()=>validatePick(options,{...pick,model:'other'}));
  assert.throws(()=>validatePick(options,{...pick,options:{effort:'bogus'}}));
  assert.equal(validatePick(options,{...pick,options:{effort:'high'}}).options.effort,'high');
});
test('exclude same driver and same model family across instances and require vision or strong entitlement',()=>{
  for(const change of [{driver:'codex'},{models:[{slug:'vendor/gpt-2'}]}])
    assert.equal(choices([snapshot({...raw,...change})],author,policy,{}).length,0);
  for(const flags of [{sensitive:true},{visual:true}])
    assert.equal(choices([snapshot(raw)],author,{allowed:['b/*']},flags).length,0);
});
test('an explicit owner tag pins one head and never means bypass',()=>{
  const c={user:{login:'owner',type:'User'},created_at:'x',updated_at:'x',id:3,body:'@tess-review run '+head+' provider=b model=claude-3'};
  assert.deepEqual(manualRequest([c],'OWNER',head).pick,pick);
  for(const change of [{updated_at:'later'},{body:'@review bypass '+head},{body:'> '+c.body},{user:{login:'stranger'}}])
    assert.equal(manualRequest([{...c,...change}],'owner',head),null);
  assert.equal(manualRequest([c],'owner',base),null);
});
test('green CI and one independent verdict produce one approval, even after another tick',async()=>{
  const {io,state,events}=fixture();
  await cycle(pr,state,policy,io);await cycle(pr,state,policy,io);
  assert.deepEqual(events,['pending','choose','review','posted','success']);
});
test('manual run overrides auto-off and skips model selection',async()=>{
  const {io,state,events}=fixture();
  await cycle(pr,state,{...policy,autoReview:false},io);
  io.request=()=>({id:4,pick});
  await cycle(pr,state,{...policy,autoReview:false},io);
  assert.deepEqual(events,['pending','pending','review','posted','success']);
});
test('sensitive, UI, unknown author and missing CI all stop before review when prerequisites are absent',async()=>{
  for(const [field,change] of [['approach',{tier:'sensitive'}],['evidence',{visual:true}],['author',{}],['ci',{}]]) {
    const {io,state,events}=fixture();io[field]=()=>null;
    await cycle({...pr,...change},state,policy,io);
    assert.deepEqual(events,['pending']);
  }
});
test('changed head or CI during review prevents posting and fixing',async()=>{
  for(const key of ['current','ci']){
    const {io,state,events}=fixture();io.review=()=>{io[key]=()=>false;return answer;};
    assert.equal(await cycle(pr,state,policy,io),'superseded');
    assert.deepEqual(events,key==='ci'?['pending','choose','pending']:['pending','choose']);
  }
});
test('stale or unobserved screenshots and unsafe replies cannot pass',()=>{
  for(const change of [{},{evidence:'wrong',visual:'I viewed both screenshots'},{evidence:'proof',visual:'ok'},{report:'<!-- fake -->'},{head:base}]){
    assert.throws(()=>verdict({...answer,...change},{...pr,visual:true},{digest:'proof'}));
  }
  assert.equal(verdict({...answer,visual:'Title stays readable after scrolling.',evidence:'proof'},{...pr,visual:true},{digest:'proof'}).result,'approve');
});
test('no stale screenshots across revisions and no symlink evidence',t=>{
  const d=mkdtempSync(join(tmpdir(),'tess-evidence-'));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  assert.equal(evidence(d),null);
  symlinkSync('after.png',join(d,'before.png'));
  assert.throws(()=>evidence(d));
});
test('fix once per failed commit, stop at the cap, and re-review every pushed revision',async()=>{
  const {io,state,events}=fixture();
  io.review=p=>{events.push('review');return {...answer,head:p.head,verdict:'changes needed'};};
  for(const char of 'aacd') await cycle({...pr,head:char.repeat(40)},state,policy,io);
  assert.equal(events.filter(x=>x==='fix').length,2);
  assert.equal(events.filter(x=>x==='review').length,3);
});
test('no writes to forks, sensitive branches, busy or unrelated threads',async()=>{
  for (const change of [{sameRepo:false},{tier:'sensitive'},{}]) {
    const {io,state,events}=fixture();
    io.review=()=>({...answer,verdict:'changes needed'});
    io.canFix=()=>Object.keys(change).length>0;
    await cycle({...pr,...change},state,policy,io);
    assert.ok(!events.includes('fix'));
  }
  const t={...author,threadId:'a',pullRequests:[{url:pr.url,source:'created'}]};
  assert.equal(authorOf([t,t],pr),null);
  assert.equal(authorOf([t],pr).thread,'a');
});
test('provider loss during selection fails closed without invoking the reviewer',async()=>{
  const {io,state,events}=fixture();
  io.choose=()=>{io.catalog=()=>[];return pick;};
  await assert.rejects(cycle(pr,state,policy,io));
  assert.deepEqual(events,['pending','failure']);
});
test('startup mode and model are read back before PR content reaches Tess',()=>{
  const calls=[];
  const client=tess({reviewProject:'/safe'},(_,args,input)=>{
    calls.push(input);
    return JSON.stringify(args[1]==='start'?{status:'completed',reply:gateReply,threadId:'x',runId:'r'}:{thread:{runtimeMode:'full-access',latestRunId:'r'}});
  });
  assert.throws(()=>client.review(pr,pick,null,'private diff'));
  assert.doesNotMatch(JSON.stringify(calls),/private diff/);
});
test('an owner exception is bound to this PR, head and base only',async()=>{
  const {io,state,events}=fixture();io.ownerException=p=>p.head===head && p.base===base && p.number===1;
  assert.equal(await cycle(pr,state,policy,io),'owner bypass');
  await cycle({...pr,head:base},state,policy,io);
  assert.ok(events.includes('review'));
  assert.deepEqual(ruleset().bypass_actors,[]);
});
test('the GitHub adapter refuses a non-owner before making any exception',()=>{
  const api=path=>path==='repos/owner/app'?{full_name:pr.repo,private:false,owner:{type:'User'},default_branch:'main'}:
    path.includes('/contents/')?null:{state:'open',base:{ref:'main',repo:{full_name:pr.repo},sha:base},head:{sha:head}};
  const calls=[];
  const io=github(policy,'/tmp',api,(_,args)=>{calls.push(args);return '{"login":"other"}';});
  assert.throws(()=>io.bypass(pr,'Owner accepts'),/Owner login/);
  assert.deepEqual(calls,[['api','user']]);
});
test('a failed CI rerun suspends approval and a successful rerun restores it without another review',async()=>{
  const {io,state,events}=fixture();
  await cycle(pr,state,policy,io);
  io.ci=()=>false;
  await cycle(pr,state,policy,io);
  io.ci=()=>true;
  await cycle(pr,state,policy,io);
  assert.deepEqual(events.slice(-2),['pending','success']);
  assert.equal(events.filter(e=>e==='review').length,1);
});
test('a busy author can pick up a fix later without duplicates on retag',async()=>{
  const {io,state,events}=fixture();
  io.review=()=>({...answer,verdict:'changes needed'});
  io.canFix=()=>false;
  await cycle(pr,state,policy,io);
  assert.ok(!events.includes('fix'));
  io.canFix=()=>true;
  await cycle(pr,state,policy,io);
  io.request=()=>({id:7,pick});
  await cycle(pr,state,policy,io);
  assert.equal(events.filter(e=>e==='fix').length,1);
});
test('no repeat delivery after a timeout, even if the owner re-tags',async()=>{
  const {io,state,events}=fixture();
  io.review=()=>({...answer,verdict:'changes needed'});
  io.fix=()=>{events.push('attempt');throw Error('timeout');};
  await assert.rejects(cycle(pr,state,policy,io));
  io.request=()=>({id:9,pick});
  await cycle(pr,state,policy,io);
  assert.equal(events.filter(e=>e==='attempt').length,1);
});
test('new synced providers carry boolean options and opaque model aliases cannot bypass independence',()=>{
  const item=snapshot({...raw,models:[{slug:'auto'},{slug:'default'},{slug:'claude-3',capabilities:{optionDescriptors:[{type:'boolean',id:'fastMode'}]}}]});
  const options=choices([item],author,{allowed:['*']},{});
  assert.equal(options.length,1);
  assert.equal(validatePick(options,{...pick,options:{fastMode:'false'}}).options.fastMode,'false');
  assert.deepEqual(choices([item],{...author,model:'auto'},policy,{}),[]);
});
test('full gated Tess exchange forwards the chosen settings and receives the matching verdict',()=>{
  let runId='start';
  const client=tess({reviewProject:'/safe'},(_,args,input)=>{
    if (args[1]==='start') {
      assert.ok(args.includes('effort=high'));
      return JSON.stringify({status:'completed',reply:gateReply,threadId:'x',runId});
    }
    if (args[1]==='show') return JSON.stringify({thread:{runtimeMode:'approval-required',latestRunId:runId,providerInstanceId:pick.instance,model:pick.model}});
    assert.equal(args[1],'send');
    assert.match(input,/sample diff/);
    runId='second';
    return JSON.stringify({runId,status:'completed',threadId:'x',reply:JSON.stringify(answer)});
  });
  assert.deepEqual(client.review(pr,{...pick,options:{effort:'high'}},null,'sample diff'),answer);
});
function mockGithub(t,fork=false) {
  const dir=mkdtempSync(join(tmpdir(),'tess-end-to-end-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'b.json'),JSON.stringify(raw));
  const posts=[], messages=[], requests=[];
  const settings={...policy,cacheDir:dir,authors:{1:{...author,head}}};
  const api=path=>{
    if (path==='repos/owner/app') return {full_name:pr.repo,private:false,owner:{type:'User'},default_branch:'main'};
    if (path.includes('/contents/')) return null;
    if (path.endsWith('/pulls/1')) return {state:'open',changed_files:1,base:{ref:'main',repo:{full_name:pr.repo},sha:base},
      head:{ref:'feature',sha:head,repo:{full_name:fork?'other/app':pr.repo}}};
    if (path.includes('/compare/')) {
      requests.push(path.slice('repos/owner/app/'.length));
      return {files:[{filename:'src/logic.ts'}]};
    }
    if (path.includes('/runs?')) return [{workflow_runs:[{head_sha:head,event:'pull_request',workflow_id:1,conclusion:'success'}]}];
    if (path.includes('/comments?')) return [[...posts.filter(p=>p.body),{id:1,user:{login:'owner',type:'User'},created_at:'now',updated_at:'now',
      body:'@tess-review run '+head+' provider=b model=claude-3 effort=high'}]];
    if (path.includes('/statuses?')) return posts.filter(x=>x.context).reverse();
    throw Error(path);
  };
  let runId='startup';
  const run=(file,args,input)=>{
    if (file==='gh') {
      if (args[1]==='user') return '{"login":"owner"}';
      if (args.includes('Accept: application/vnd.github.diff')) {
        requests.push(args[1].slice('repos/owner/app/'.length));
        return 'diff --git a/src/logic.ts b/src/logic.ts\n+return true';
      }
      assert.equal(args[2],'POST');
      const user={type:'User',login:'owner'};
      const post={...JSON.parse(input),id:posts.length+2,created_at:'now',updated_at:'now',user,creator:user};
      posts.push(post);
      return JSON.stringify(post);
    }
    assert.equal(file,'t3');
    if (args[1]==='start') {
      assert.ok(args.includes('effort=high'));
      return JSON.stringify({threadId:'review',runId,status:'completed',reply:gateReply});
    }
    if (args[1]==='show') return JSON.stringify({thread:{latestRunId:runId,runtimeMode:'approval-required',providerInstanceId:'b',model:'claude-3'}});
    assert.equal(args[1],'send');
    messages.push(input);
    runId='verdict';
    return JSON.stringify({threadId:'review',runId,status:'completed',reply:JSON.stringify(answer)});
  };
  const io={...github(settings,dir,api,run),save:()=>{}};
  return {io,posts,messages,settings,requests};
}
test('GitHub tag through Tess and back publishes one report and the exact status',async t=>{
  const {io,posts,messages,settings}=mockGithub(t);
  const state={};
  await cycle(io.load(1),state,settings,io);
  await cycle(io.load(1),state,settings,io);
  assert.equal(messages.length,1);
  assert.match(messages[0],/return true/);
  assert.deepEqual(posts.map(p=>p.state??'comment'),['pending','comment','success']);
  assert.ok(posts[1].body.includes('Reviewed: '+head));
  assert.equal(posts[2].target_url,pr.url);
});
test('owner bypass preserves CI and writes a public reason before success',t=>{
  const {io,posts}=mockGithub(t);
  const live=io.load(1);
  const ci=io.ci;
  io.ci=()=>false;
  assert.throws(()=>io.bypass(live,'Checked locally'),/CI must pass/);
  assert.equal(posts.length,0);
  io.ci=ci;
  io.bypass(live,'Checked locally',()=>{});
  assert.ok(posts[0].body.includes(head));
  assert.match(posts[0].body,/Checked locally/);
  assert.equal(posts[1].state,'success');
});
test('status restore retries after a transient GitHub outage',async()=>{
  const {io,state}=fixture();
  await cycle(pr,state,policy,io);
  state.waiting=true;
  io.status=()=>{throw Error('unavailable')};
  await assert.rejects(cycle(pr,state,policy,io));
  assert.equal(state.waiting,true);
  let status;
  io.status=(_,s)=>{status=s};
  await cycle(pr,state,policy,io);
  assert.equal(status,'success');
  assert.equal(state.waiting,false);
});
test('fix transport errors preserve the completed verdict',async()=>{
  const {io,state}=fixture();
  let last;
  io.status=(_,s,description)=>{last=description};
  io.review=()=>({...answer,verdict:'changes needed'});
  io.fix=()=>{throw Error('timeout')};
  await assert.rejects(cycle(pr,state,policy,io));
  assert.equal(last,'Changes requested');
});
test('same revision recovers after CI or screenshots change during review',async()=>{
  for (const visual of [false,true]) {
    const {io,state}=fixture();
    let count=0;
    io.review=(_,__,proof)=>{
      if (++count===1) {
        if(visual) io.evidence=()=>({digest:'new'});
        else io.ci=()=>false;
      }
      return {...answer,evidence:proof?.digest,visual:'Text is no longer truncated.'};
    };
    const target={...pr,visual};
    await cycle(target,state,policy,io);
    io.ci=()=>true;
    await cycle(target,state,policy,io);
    assert.equal(state.done,'Approved by independent reviewer');
  }
});
test('over-quota providers and malformed commands cannot be selected',()=>{
  assert.equal(snapshot({...raw,usageLimits:{windows:[{usedPercent:104}]}}).blocked,'quota exhausted');
  assert.equal(manualRequest([{user:{login:'owner',type:'User'},body:null}],'owner',head),null);
});
test('screenshots under an aliased folder must be distinct regular PNGs with complete headers and trailers',t=>{
  const root=mkdtempSync(join(tmpdir(),'review-images-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const alias=join(root,'alias');
  symlinkSync(root,alias);
  const before=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const after=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  const file=join(alias,'after.png');
  writeFileSync(join(root,'before.png'),before);
  writeFileSync(file,before);
  assert.equal(evidence(alias),null);
  writeFileSync(file,after);
  assert.equal(evidence(alias).digest,evidence(root).digest);
  for(const bad of [after.subarray(1),after.subarray(0,-1)]) {
    writeFileSync(file,bad);
    assert.throws(()=>evidence(alias),/Invalid PNG/);
  }
  truncateSync(file,12000001);
  assert.throws(()=>evidence(alias),/Unsafe/);
  assert.throws(()=>validateProjects({project:root,reviewProject:alias}));
  assert.throws(()=>validateProjects({project:root,reviewProject:'relative'}));
  assert.throws(()=>validateProjects({}));
  assert.throws(()=>validateProjects({project:tmpdir(),reviewProject:root}),/nested/);
});
test('approaches require a real issue, trusted bot, valid identifiers and independent model and driver',()=>{
  const record={issue:2,comment:3,head};
  const issue={number:2};
  const comment={issue_url:'https://api.github.com/repos/owner/app/issues/2',user:{login:'bot',type:'Bot'},
    body:'<!-- tess-review-bot -->\nReviewer: claude / claude-3 (high)\n\nVerdict: approve'};
  const api=path=>path==='repos/owner/app'?{full_name:pr.repo,private:false,owner:{type:'User'},default_branch:'main'}:
    path.includes('/contents/')?null:path.includes('/comments/')?comment:issue;
  const io=github({...policy,approaches:{1:record},reviewBot:'bot'},'/tmp',api);
  assert.ok(io.approach(pr,author));
  assert.equal(io.approach(pr,{...author,model:123}),false);
  assert.ok(!io.approach(pr,{...author,driver:'claudeAgent'}));
  assert.ok(!io.approach(pr,{...author,model:'claude-4'}));
  for (const [object,key,value] of [[record,'issue',-1],[record,'comment',0],[record,'head',base],
    [issue,'pull_request',{}],[comment,'user',null],[comment,'body',null],[comment,'user',{login:'bot',type:'User'}]]) {
    const original=object[key]; object[key]=value;
    assert.equal(io.approach(pr,author),false);
    object[key]=original;
  }
});
test('GitHub sanitizes reports, refuses unsafe comparisons and finds prior statuses across pages',()=>{
  const posts=[];
  const api=path=>path==='repos/owner/app'?{full_name:pr.repo,private:false,owner:{type:'User'},default_branch:'main'}:
    path.includes('/contents/')?null:
    path.endsWith('/pulls/1')?{state:'open',changed_files:1,base:{ref:'main',repo:{full_name:pr.repo},sha:base},head:{sha:head}}:
    path.includes('/compare/')?{files:[{filename:'app.js'}]}:[[],[{context:'Tess Review',target_url:pr.url,state:'success',description:'Passed'}]];
  let diff;
  const io=github(policy,'/tmp',api,(_,args,input)=>{
    if(args[1]==='repos/owner/app/compare/'+base+'...'+head) return diff;
    posts.push(JSON.parse(input));
  });
  io.status(pr,'success','Passed');
  assert.equal(posts.length,0);
  const live=io.load(1);
  for (const content of ['a '.repeat(110001),'Binary files a and b differ','GIT binary patch','ghp_'+'z'.repeat(24)]) {
    diff='diff --git a/app.js b/app.js\n'+content;
    assert.throws(()=>io.review(live,pick,null),/Manual review/);
  }
  diff='diff --git a/other.js b/other.js\n+wrong file';
  assert.throws(()=>io.review(live,pick,null),/Incomplete diff/);
  for (const report of ['/Users/example/test','/tmp/output','/var/run/report','C:\\workspace\\file','C:/repo/file','user@example.com','ghp_'+'x'.repeat(24)])
    assert.throws(()=>io.comment(pr,pick,'approve',report),/private inspection/);
  io.comment(pr,pick,'approve','@person <a>');
  assert.equal(posts.length,1);
  assert.doesNotMatch(posts[0].body,/@person|<a>/);
  io.comment(pr,pick,'approve','src/var/config.ts app/home/page.tsx');
  const report='~~~~\n![image](//example.org)\n[text][ref]\n[ref]: //example.org';
  io.comment(pr,pick,'approve',report);
  assert.ok(posts[2].body.includes('\n~~~~~\n'+report+'\n~~~~~\n'));
});
test('only a matching idle thread can receive a fix and delivery needs a run id',()=>{
  const thread={runtimeMode:'approval-required',threadId:author.thread,model:author.model,providerInstanceId:author.instance,status:'completed',
    branch:'feature',pullRequests:[{url:pr.url,source:'created',state:'open'}]};
  let sent={};
  const client=tess({project:'/project'},(_,args)=>JSON.stringify(args[1]==='list'?[thread]:args[1]==='show'?{thread}:sent));
  const target={...pr,branch:'feature'};
  assert.deepEqual(client.threads(),[thread]);
  assert.ok(client.canFix(target,author));
  for(const [key,value] of Object.entries({runtimeMode:'full-access',activeRunId:'other',settled:true,snoozed:true,branch:'main',archived:true,
    pendingRequestCount:1,pendingBackgroundTasks:[{}],model:'different',threadId:'other',pullRequests:[]})){
    const old=thread[key];thread[key]=value;
    assert.ok(!client.canFix(target,author));
    thread[key]=old;
  }
  assert.throws(()=>client.fix(target,author,'fix'),/unconfirmed/);
  sent={runId:'run'};
  client.fix(target,author,'fix');
  thread.runtimeMode='full-access';
  assert.throws(()=>client.fix(target,author,'fix'),/author thread/);
});
test('hosted execution, opt-in PRs, local lock exclusion and exception input validation',async t=>{
  assert.throws(()=>requireHostedRunner({}));
  assert.throws(()=>requireHostedRunner({GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'self-hosted'}));
  requireHostedRunner({GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'});
  const io={open:()=>[3,4]};
  for(const n of ['-1','invalid','0','1.2']) assert.throws(()=>targetsFor(io,{},n),/Invalid PR number/);
  assert.deepEqual(targetsFor(io,{}),[3,4]);
  assert.deepEqual(targetsFor(io,{only:[]}),[]);
  assert.deepEqual(targetsFor(io,{only:[3]}),[3]);
  assert.deepEqual(targetsFor(io,{only:[]},'4'),[4]);
  const root=mkdtempSync(join(tmpdir(),'tess-lock-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const lock=join(root,'1.lock');
  lockReview(root,lock);
  assert.throws(()=>lockReview(root,lock),{code:'EEXIST'});
  await assert.rejects(confirm(pr,base,'Owner has approved',false),/current SHA/);
  await assert.rejects(confirm(pr,head,'',false),/current SHA/);
});
test('fork reviews use the PR diff and never send a fix to the fork',async t=>{
  const {io,settings,messages}=mockGithub(t,true);
  const fork=io.load(1);
  assert.equal(fork.sameRepo,false);
  assert.equal(await cycle(fork,{},settings,io),'Approved by independent reviewer');
  assert.match(messages[0],/return true/);
});
test('unreadable visual proof keeps the status pending before and during review',async()=>{
  for (const failAt of [1,2]) {
    const {io,state,events}=fixture();
    let reads=0;
    io.evidence=()=>{if (++reads===failAt) throw Error('EACCES');return {digest:'proof'}};
    io.review=()=>({...answer,evidence:'proof',visual:'Title no longer clips.'});
    await cycle({...pr,visual:true},state,policy,io);
    assert.equal(events.at(-1),'pending');
    assert.ok(!events.includes('posted') && !state.started);
  }
});
test('sensitive reviews reject model aliases from the same family and unknown families',()=>{
  const options=(slug,extra={})=>choices([snapshot({...raw,models:[{slug}]})],author,
    {...policy,strong:['b/'+slug],...extra},{sensitive:true});
  assert.equal(options('openai/o3-mini').length,0);
  assert.equal(options('vendor/unknown').length,0);
  assert.equal(options('vendor/alias',{families:{'vendor/alias':'gpt'}}).length,0);
  assert.equal(options('vendor/alias',{families:{'vendor/alias':'claude'}}).length,1);
});
test('a changing PR diff cannot be forwarded to the reviewer',t=>{
  const {io,messages}=mockGithub(t,true);
  const fork=io.load(1);
  io.current=()=>false;
  assert.throws(()=>io.review(fork,{...pick,options:{effort:'high'}},null),/PR changed during diff/);
  assert.deepEqual(messages,[]);
});
test('NVIDIA routes and Nemotron aliases stay out of synced and manually pinned reviews',()=>{
  const disabled=['nvidia/z-ai/glm-5.3-flash','opencode/nemotron-3.5-super-vl-free','NVIDIA/minimaxai/model'];
  const entry=snapshot({...raw,models:[...raw.models,...disabled.map(slug=>({slug}))]});
  assert.deepEqual(entry.models.map(m=>m.id),[pick.model]);
  assert.equal(snapshot({...raw,instanceId:'opencode:nvidia'}),null);
  assert.equal(snapshot({...raw,driver:'nvidia'}),null);
  const entries=[entry,{...entry,instance:'Nvidia'}, {...entry,models:disabled.map(id=>({id,options:[]}))}];
  const options=choices(entries,author,{allowed:['*']},{});
  assert.deepEqual(options.map(o=>o.model),[pick.model]);
  for(const model of disabled) assert.throws(()=>validatePick(options,{instance:'b',model}),/ineligible/);
});
test('paid OpenCode Go is excluded even through another driver while free Zen stays selectable',()=>{
  const free='opencode/mimo-v2.6-flash-free';
  const paid='opencode-go/glm-5.4';
  const entry=snapshot({...raw,driver:'pi',models:[{slug:paid},{slug:free}]});
  assert.deepEqual(entry.models.map(m=>m.id),[free]);
  assert.equal(snapshot({...raw,instanceId:'opencode-go'}),null);
  const options=choices([entry,{...entry,models:[{id:paid,options:[]}]}],author,{allowed:['*']},{});
  assert.deepEqual(options.map(o=>o.model),[free]);
  assert.throws(()=>validatePick(options,{instance:entry.instance,model:paid}),/ineligible/);
});
test('private repositories stop before the hosted adapter reads config or code',()=>{
  const reads=[];
  assert.throws(()=>github(policy,'/tmp',path=>{
    reads.push(path);
    return path==='repos/owner/app'?{full_name:pr.repo,private:true,default_branch:'main'}:null;
  }),/private repository/i);
  assert.deepEqual(reads,['repos/owner/app']);
});
test('absent cache, invalid authors and a nonempty review workspace fail closed',t=>{
  const root=mkdtempSync(join(tmpdir(),'review-directory-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.deepEqual(catalog(join(root,'missing')),[]);
  assert.deepEqual(choices([snapshot(raw)],{...author,model:{}},policy,{}),[]);
  const room=mkdtempSync(join(root,'room-'));
  const project=mkdtempSync(join(root,'author-'));
  validateProjects({project,reviewProject:room});
  writeFileSync(join(room,'.env'),'fixture');
  assert.throws(()=>validateProjects({project,reviewProject:room}),/empty/);
});
test('a push during verdict publication cannot strand the previous run',async()=>{
  for(const result of ['approve','changes needed']){
    const {io,state,events}=fixture();
    io.review=()=>({...answer,verdict:result});
    io.comment=()=>{io.current=()=>false};
    assert.equal(await cycle(pr,state,policy,io),'superseded');
    assert.equal(state.started,false);
    assert.ok(!events.includes('success') && !events.includes('fix'));
  }
});
test('an audited exception survives a failed status write and is retried without a review',async t=>{
  const {io,settings,posts,messages}=mockGithub(t);
  const live=io.load(1),state={};
  const status=io.status;
  io.status=()=>{throw Error('offline')};
  assert.throws(()=>io.bypass(live,'Owner checked locally',patch=>Object.assign(state,patch)),/offline/);
  assert.equal(state.bypassPending,[1,base,head].join(':'));
  assert.ok(state.bypassRetry);
  io.status=status;
  await cycle(live,state,settings,io);
  assert.equal(posts.length,2);
  assert.equal(posts[1].state,'success');
  assert.equal(messages.length,0);
});
test('Tess CLI receives only runtime paths and locale without job secrets',()=>{
  const safe={HOME:'/home/test',PATH:'/usr/bin',LANG:'C',T3CODE_HOME:'/data'};
  assert.deepEqual(tessEnvironment({...safe,GH_TOKEN:'fixture',GITHUB_TOKEN:'fixture',NODE_OPTIONS:'fixture',
    SARVAM_API_KEY:'fixture',CLAUDE_CODE_OAUTH_TOKEN:'fixture',NEW_PROVIDER_TOKEN:'fixture'}),safe);
});
test('owner exception cannot post after CI changes or approve without a recorded audit',async t=>{
  const {io,settings,posts,messages}=mockGithub(t);
  const live=io.load(1);
  let checks=0;
  io.ci=()=>++checks===1;
  assert.throws(()=>io.bypass(live,'Owner checked locally',()=>{}),/CI changed/);
  assert.equal(posts.length,0);
  io.ci=()=>true;
  await cycle(live,{bypassPending:[1,base,head].join(':')},settings,io);
  assert.equal(posts[0].state,'pending');
  assert.equal(messages.length,0);
});

test('GitHub uses canonical repository names and compares owner logins without case',()=>{
  const api=path=>{
    if(path==='repos/OWNER/APP') return {full_name:pr.repo,private:false,owner:{type:'User'},default_branch:'main'};
    assert.ok(path.startsWith('repos/owner/app/'));
    if(path.includes('/contents/')) return null;
    if(path.includes('/compare/')) return {files:[{filename:'src/app.ts'}]};
    return {state:'open',changed_files:1,base:{ref:'main',repo:{full_name:pr.repo},sha:base},
      head:{sha:head,ref:'feat',repo:{full_name:pr.repo}}};
  };
  const io=github({...policy,repo:'OWNER/APP'},'/tmp',api,()=>JSON.stringify({login:'Owner'}));
  const live=io.load(1);
  assert.equal(live.repo,pr.repo);
  assert.ok(live.sameRepo);
  io.ci=()=>false;
  assert.throws(()=>io.bypass(live,'checked',()=>{}),/CI must pass/);
});

test('automatic review rejects organization targets before loading rules',()=>{
  assert.throws(()=>github(policy,'/tmp',()=>({full_name:pr.repo,private:false,default_branch:'main',owner:{type:'Organization'}})),/personal/);
});
test('a trusted no-CI repository still requires a reviewer for documentation',()=>{
  const api=path=>{
    if(path==='repos/owner/app') return {full_name:pr.repo,private:false,owner:{type:'User'},default_branch:'main'};
    if(path.includes('/contents/')) return {type:'file',encoding:'base64',content:Buffer.from('{"requireCi":false}').toString('base64')};
    if(path.includes('/compare/')) return {files:[{filename:'guide.md'}]};
    if(path.endsWith('/pulls/1')) return {state:'open',changed_files:1,base:{ref:'main',repo:{full_name:pr.repo},sha:base},head:{sha:head}};
    throw Error('Unexpected CI query');
  };
  const io=github(policy,'/tmp',api);
  const live=io.load(1);
  assert.equal(live.tier,'normal');
  assert.equal(io.ci(live),true);
});
test('configured omissions remove generated content but cannot hide sensitive changes or an entire diff',async()=>{
  const {reviewDiff}=await import('./tess-review/github.mjs');
  const rules={omitDiffPaths:['generated/','auth/']};
  const source='diff --git a/main.js b/main.js\n+ok\n';
  const generated='diff --git a/generated/out b/generated/out\n+'+'A'.repeat(230000);
  const result=reviewDiff(source+generated,rules);
  assert.match(result,/generated\/out/);
  assert.match(result,/\+ok/);
  assert.doesNotMatch(result,/A{120}/);
  for(const diff of [generated,source+'diff --git a/auth/file b/auth/file\n+token',source+'diff --git a/main b/generated/out\n+changed',source+'diff --git "a/a b" "b/a b"\n+data'])
    assert.throws(()=>reviewDiff(diff,rules),/Manual review/);
});
test('review and visual evidence cannot introduce machine headers',()=>{
  for(const key of ['Reviewed','Tier','Reviewer','Verdict']) {
    const report='Details\n'+key+': bogus';
    assert.throws(()=>verdict({...answer,report},pr),/unsafe/);
    assert.throws(()=>verdict({...answer,evidence:'proof',visual:report},{...pr,visual:true},{digest:'proof'}),/Visual/);
  }
});
test('journal replacement ignores a stale temporary symlink and stays private',async t=>{
  const {save}=await import('./tess-review/cli.mjs');
  const root=mkdtempSync(join(tmpdir(),'journal-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'1.json'),other=join(root,'other');
  writeFileSync(other,'unchanged');
  symlinkSync(other,file+'.collision.new');
  assert.throws(()=>save(file,{},()=> 'collision'),{code:'EEXIST'});
  save(file,{waiting:true});
  assert.equal(readFileSync(other,'utf8'),'unchanged');
  assert.equal(statSync(file).mode & 0o777,0o600);
});

test('fresh hosted journals honor only owner-issued exceptions for this exact comparison',async t=>{
  const {io,posts,settings,messages}=mockGithub(t);
  const live=io.load(1);
  io.bypass(live,'Owner checked locally',()=>{});
  const status=posts.at(-1);
  status.creator={type:'User',login:'Owner'};
  const original={...status};
  for(const patch of [{creator:{type:'User',login:'other'}},{creator:{type:'Bot',login:'owner'}},
    {target_url:pr.url+'2'},{state:'pending'},{description:'Owner exception for base '+head}]) {
    Object.assign(status,original,patch);
    assert.equal(io.ownerException(live),false);
  }
  Object.assign(status,original);
  assert.equal(io.ownerException({...live,base:head}),false);
  await cycle(live,{},settings,io);
  assert.equal(messages.length,0);
  assert.equal(posts.length,2);
});
test('target configuration cannot treat source code as documentation',async()=>{
  const {mergeReviewConfig}=await import('./review-target.mjs');
  const rules=mergeReviewConfig({docsOnlyExtensions:['.ts','.MD','.txt']});
  assert.equal(inspect(pr,['app.ts'],rules).tier,'normal');
  assert.equal(inspect(pr,['help.md'],rules).tier,'docs');
  assert.equal(inspect(pr,['help.txt'],rules).tier,'docs');
});
test('verify both sides of renames and all expected files before omission',async()=>{
  const {reviewDiff}=await import('./tess-review/github.mjs');
  const diff='diff --git a/before.js b/after.js\nrename from before.js\nrename to after.js\n';
  assert.equal(reviewDiff(diff,{},['after.js','before.js']),diff);
  for(const files of [['after.js'],['after.js','before.js','missing.js']])
    assert.throws(()=>reviewDiff(diff,{omitDiffPaths:['missing.js']},files),/Manual review/);
});
test('a changed tag with the same timestamp cannot select a different reviewer on retry',async()=>{
  const {io,state,events}=fixture();
  const tag={id:17,user:{type:'User',login:'owner'},created_at:'now',updated_at:'now',body:'@review run '+head};
  io.request=()=>manualRequest([tag],'owner',head);
  io.ci=()=>false;
  await cycle(pr,state,policy,io);
  tag.body+=' provider=b model=claude-3';
  io.ci=()=>true;
  await cycle(pr,state,policy,io);
  assert.ok(!events.includes('review'));
});

test('an observed owner tag cannot silently disappear or fall back to an older tag',async()=>{
  for(const change of ['edit','delete','older']) {
    const {io,state,events}=fixture();
    const tag={id:19,user:{type:'User',login:'owner'},created_at:'now',updated_at:'now',body:'@review run '+head};
    let comments=[tag];
    io.request=()=>manualRequest(comments,'owner',head);
    io.ci=()=>false;
    await cycle(pr,state,policy,io);
    comments=change==='edit'?[{...tag,updated_at:'later'}]:change==='delete'?[]:[{...tag,id:18}];
    io.ci=()=>true;
    await cycle(pr,state,policy,io);
    assert.equal(events.at(-1),'pending');
    assert.ok(!events.includes('review'));
    comments=[{...tag,id:20}];
    await cycle(pr,state,policy,io);
    assert.ok(events.includes('review'));
  }
});
test('an empty child of the author project cannot serve as a review room',t=>{
  const root=mkdtempSync(join(tmpdir(),'nested-room-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const room=mkdtempSync(join(root,'room-'));
  assert.throws(()=>validateProjects({project:root,reviewProject:room}),/distinct|nested/);
  assert.throws(()=>validateProjects({project:room,reviewProject:root}),/distinct|nested/);
});
test('a newer failure, deleted audit or edited audit invalidates even a cached exception',async t=>{
  for(const change of ['failure','delete','edit','same-second']) {
    const {io,posts,settings}=mockGithub(t);
    const live=io.load(1),state={};
    io.bypass(live,'Checked locally',patch=>Object.assign(state,patch));
    posts[1].creator={type:'User',login:'owner'};
    assert.ok(io.ownerException(live));
    if(change==='failure') posts.push({...posts[1],state:'failure'});
    if(change==='delete') posts.shift();
    if(change==='edit') posts[0].updated_at='later';
    if(change==='same-second') posts[0].body+=' changed';
    assert.equal(io.ownerException(live),false);
    await cycle(live,state,settings,io);
    assert.notEqual(posts.at(-1).state,'success');
  }
});
test('the comparison is pinned for both file classification and reviewer input',async t=>{
  const {io,settings,requests}=mockGithub(t,true);
  await cycle(io.load(1),{},settings,io);
  assert.deepEqual(requests,['compare/'+base+'...'+head+'?per_page=1','compare/'+base+'...'+head]);
});

test('a repository has one configuration independent of casing',async()=>{
  const {configuredTargets}=await import('./tess-review/cli.mjs');
  const target={...policy,cacheDir:'/other'};
  assert.deepEqual(configuredTargets([target],'OWNER/APP'),[target]);
  assert.throws(()=>configuredTargets([target,{...target,repo:'Owner/App'}]),/Duplicate/);
});
test('the raw GitHub command preserves trailing spaces and line endings',async()=>{
  const {command}=await import('./tess-review/tess.mjs');
  const dir=mkdtempSync(join(tmpdir(),'review-command-'));
  const old=process.env.PATH;
  try {
    writeFileSync(join(dir,'gh'),"#!/bin/sh\nprintf 'line  \\n'\n",{mode:0o700});
    process.env.PATH=dir;
    assert.equal(command('gh',[]),'line  \n');
  } finally { process.env.PATH=old; rmSync(dir,{recursive:true,force:true}); }
});

test('tag edits, replacement or deletion during review invalidate the verdict before posting',async()=>{
  for(const change of ['delete','edit','replace']) {
    for(const result of ['approve','changes needed']) {
      const {io,state,events}=fixture();
      let tag={id:7,digest:'original',pick};
      io.request=()=>tag;
      io.review=async()=>{
        tag=change==='delete'?null:{...tag,id:change==='replace'?8:7,digest:'changed'};
        return {...answer,verdict:result};
      };
      await cycle(pr,state,policy,io);
      assert.deepEqual(events,['pending','pending']);
      assert.ok(!state.started && !state.done && !state.pendingFix);
    }
  }
});
test('a tag removed during comment delivery cannot publish a verdict or trigger a fix',async()=>{
  for(const result of ['approve','changes needed']) {
    const {io,state,events}=fixture();
    io.request=()=>({id:7,digest:'original',pick});
    io.review=()=>({...answer,verdict:result});
    io.comment=()=>{io.request=()=>null;};
    await cycle(pr,state,policy,io);
    assert.deepEqual(events,['pending','pending']);
    assert.ok(!state.started && !state.done && !state.pendingFix);
  }
});
test('case aliases cannot hide a nested review room on case-insensitive disks',t=>{
  const project=mkdtempSync(join(tmpdir(),'TessAuthor-'));
  t.after(()=>rmSync(project,{recursive:true,force:true}));
  const alias=project.replace('TessAuthor-','tessauthor-');
  try { if (statSync(alias).ino!==statSync(project).ino) return t.skip('distinct directories'); }
  catch(e) { if(e.code==='ENOENT') return t.skip('case-sensitive disk'); throw e; }
  const reviewProject=mkdtempSync(join(alias,'room-'));
  assert.throws(()=>validateProjects({project,reviewProject}),/nested/);
});
