#!/usr/bin/env node
import { realpathSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { command, validateProjects } from './tess.mjs';
import { catalog, choices } from './catalog.mjs';
import { github } from './github.mjs';
import { cycle, context } from './cycle.mjs';
import { validRepo } from '../review-target.mjs';

const read = path => JSON.parse(readFileSync(path,'utf8'));
export function save(path,value,nonce=randomUUID) {
  const temp=path+'.'+nonce()+'.new';
  writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
  renameSync(temp,path);
}

export function requireHostedRunner(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted')
    throw Error('Tess Review jobs require a GitHub-hosted runner');
}

export function ruleset() {
  return {
    name:context, target:'branch', enforcement:'active', bypass_actors:[],
    conditions:{ref_name:{include:['~DEFAULT_BRANCH'],exclude:[]}},
    rules:[{type:'pull_request',parameters:{required_approving_review_count:0,
      dismiss_stale_reviews_on_push:true,require_code_owner_review:false,require_last_push_approval:false,
      required_review_thread_resolution:true}},{type:'required_status_checks',parameters:{strict_required_status_checks_policy:true,
      required_status_checks:[{context}]}}],
  };
}

export async function confirm(pr,sha,reason,pick) {
  if (pr.head !== sha || !/^[\w .,()-]{6,90}$/.test(reason)) throw Error('Check the current SHA and public reason');
  if (process.platform === 'darwin' && pick) {
    const result = command('osascript',['-',pr.url,sha,reason],`on run args
      try
        display dialog ("Bypass Tess Review for this commit only?" & return & item 1 of args & return & item 2 of args & return & "Public reason: " & item 3 of args) buttons {"Cancel", "Bypass once"} default button "Cancel" cancel button "Cancel" with title "Tess Review" with icon caution
        return button returned of result
      on error number -128
        return "Cancel"
      end try
    end run`,300000);
    return result === 'Bypass once';
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Use a terminal, the current full SHA and a public reason');
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try {
    const target=pr.repo+'#'+pr.number+' '+sha;
    const response=await rl.question('Bypass Tess Review only for '+target+'? Type the full SHA to confirm: ');
    return response===sha;
  } finally { rl.close(); }
}

export function targetsFor(io,policy,num) {
  if (num !== undefined) {
    const n=Number(num);
    if (!Number.isSafeInteger(n) || n<1) throw Error('Invalid PR number');
    return [n];
  }
  return io.open().filter(n=>!policy.only || policy.only.includes(n));
}

export function lockReview(dir,lock) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  mkdirSync(lock,{mode:0o700});
}

export function configuredTargets(repositories,repo) {
  const seen=new Set();
  for (const target of repositories) {
    if (!validRepo(target.repo) || !target.owner) throw Error('Invalid target');
    const name=target.repo.toLowerCase();
    if (seen.has(name)) throw Error('Duplicate repository in Tess Review configuration');
    seen.add(name);
  }
  return repositories.filter(p=>!repo || p.repo.toLowerCase()===repo.toLowerCase());
}

export async function main([cmd,repo,num,sha,...reason]) {
  const root=resolve(process.env.TESS_REVIEW_HOME || join(homedir(),'.config','tess-review'));
  if (cmd==='providers' && !repo) return console.log(JSON.stringify(catalog(),null,2));
  if (cmd==='ruleset') return console.log(JSON.stringify(ruleset(),null,2));
  if (!['inspect','tick','bypass','providers'].includes(cmd)) throw Error('Use providers, ruleset, inspect, tick or bypass');
  if (cmd==='tick') requireHostedRunner(process.env);
  const config=read(join(root,'config.json'));
  const targets=configuredTargets(config.repositories,repo);
  if (!targets.length || (cmd==='bypass' && (!repo || !num))) throw Error('Choose a configured repository and pull request');
  for (const policy of targets) {
    if (cmd==='providers') return console.log(JSON.stringify(catalog(policy.cacheDir),null,2));
    const dir=join(root,policy.repo);
    let io, numbers;
    try {
      if (cmd==='tick') validateProjects(policy);
      io=github(policy,dir);
      numbers=targetsFor(io,policy,num);
    } catch (e) {
      console.error(policy.repo,e.message);
      process.exitCode=1;
      continue;
    }
    for (const n of numbers) {
      const file=join(dir,n+'.json');
      const lock=file+'.lock';
      let locked=false;
      try {
        if (!Number.isSafeInteger(n) || n<1) throw Error('Invalid PR number');
        if (cmd!=='inspect') {
          lockReview(dir,lock);
          locked=true;
        }
        const pr=io.load(n);
        if (cmd==='inspect') {
          const author=io.author(pr);
          const eligible=author ? choices(io.catalog(),author,policy,{sensitive:pr.tier==='sensitive',visual:pr.visual}) : [];
          console.log(JSON.stringify({...pr,ci:io.ci(pr),hasEvidence:pr.visual?!!io.evidence(pr):null,
            authorKnown:!!author,eligible:eligible.length}));
          continue;
        }
        const state=existsSync(file)?read(file):{};
        if (cmd==='bypass') {
          const pick = reason[0]==='--pick';
          if (pick) reason.shift();
          if (!await confirm(pr,sha,reason.join(' '),pick)) { console.log('Cancelled'); continue; }
          io.bypass(pr,reason.join(' '),patch=>save(file,Object.assign(state,patch)));
          console.log('Owner exception recorded for '+pr.head);
        } else {
          const result=await cycle(pr,state,policy,{...io,save:s=>save(file,s)});
          console.log(pr.url,result);
        }
      } catch (err) {
        console.error(policy.repo+'#'+n,err.code==='EEXIST'?'Review lock held':err.message);
        process.exitCode=1;
      } finally { if (locked) rmdirSync(lock); }
    }
  }
}
if (process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
}
