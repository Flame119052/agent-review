#!/usr/bin/env node
import { realpathSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { command, validateProjects } from './tess.mjs';
import { catalog, choices } from './catalog.mjs';
import { github } from './github.mjs';
import { cycle, context } from './cycle.mjs';
import { validRepo } from '../review-target.mjs';

const read = path => JSON.parse(readFileSync(path,'utf8'));
function save(path,value) {
  writeFileSync(path+'.new',JSON.stringify(value,null,2)+'\n',{mode:0o600});
  renameSync(path+'.new',path);
}

export function launchAgent(root) {
  const path = [dirname(process.execPath),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'].join(':');
  const string = value => '<string>'+value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')+'</string>';
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>music.tess.review</string>
<key>ProgramArguments</key><array>${[process.execPath,fileURLToPath(import.meta.url),'tick'].map(string).join('')}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}<key>TESS_REVIEW_HOME</key>${string(root)}</dict>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>120</integer>
</dict></plist>`;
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
      display dialog ("Bypass Tess Review for this commit only?" & return & item 1 of args & return & item 2 of args & return & "Public reason: " & item 3 of args) buttons {"Cancel", "Bypass once"} default button "Cancel" cancel button "Cancel" with title "Tess Review" with icon caution
      return button returned of result
    end run`,300000);
    if (result !== 'Bypass once') throw Error('Cancelled');
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Use a terminal, the current full SHA and a public reason');
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try {
    const target=pr.repo+'#'+pr.number+' '+sha;
    const response=await rl.question('Bypass Tess Review only for '+target+'? Type the full SHA to confirm: ');
    if (response!==sha) throw Error('Cancelled');
  } finally { rl.close(); }
}

export function targetsFor(io,policy,num) {
  return num ? [Number(num)] : io.open().filter(n=>!policy.only || policy.only.includes(n));
}

export function lockReview(dir,lock) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  mkdirSync(lock,{mode:0o700});
}

export async function main([cmd,repo,num,sha,...reason]) {
  const root=resolve(process.env.TESS_REVIEW_HOME || join(homedir(),'.config','tess-review'));
  if (cmd==='launchd') return console.log(launchAgent(root));
  if (cmd==='providers') return console.log(JSON.stringify(catalog(),null,2));
  if (cmd==='ruleset') return console.log(JSON.stringify(ruleset(),null,2));
  if (cmd==='watch') {
    for (;;) {
      try { await main(['tick',repo,num]); }
      catch (e) { console.error(e.message); }
      await new Promise(resolve=>setTimeout(resolve,120000));
    }
  }
  if (!['inspect','tick','bypass'].includes(cmd)) throw Error('Use providers, launchd, ruleset, inspect, watch, tick or bypass');
  const config=read(join(root,'config.json'));
  const targets=config.repositories.filter(p=>!repo || p.repo===repo);
  if (!targets.length || (cmd==='bypass' && (!repo || !num))) throw Error('Choose a configured repository and pull request');
  for (const policy of targets) {
    if (!validRepo(policy.repo) || !policy.owner) throw Error('Invalid target');
    const dir=join(root,policy.repo);
    let io, numbers;
    try {
      validateProjects(policy);
      io=github(policy,dir);
      numbers=targetsFor(io,policy,num);
    } catch (e) {
      console.error(policy.repo,e.message);
      process.exitCode=1;
      continue;
    }
    for (const n of numbers) {
      if (!Number.isSafeInteger(n) || n<1) throw Error('Invalid PR number');
      const file=join(dir,n+'.json');
      const lock=file+'.lock';
      let locked=false;
      try {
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
          await confirm(pr,sha,reason.join(' '),pick);
          io.bypass(pr,reason.join(' '));
          save(file,{...state,bypass:[n,pr.base,pr.head].join(':')});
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
