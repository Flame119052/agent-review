import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { looksSecret } from '../agent-review.mjs';

const ident = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,159}$/.test(s) && !looksSecret(s);
const excluded = value => /nvidia|nemotron|(?:^|[/:])opencode-go(?:[/:]|$)/i.test(value);
const known = (s, values) => values.includes(s) ? s : 'unknown';
const iso = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;

// Consume the status that Tess actually observed on this host. A sync grant alone says nothing about login.
export function snapshot(p, now = Date.now()) {
  if (!ident(p?.instanceId) || !ident(p.driver) || !Array.isArray(p.models)) return null;
  if (excluded(p.instanceId) || excluded(p.driver)) return null;
  const checkedAt = iso(p.checkedAt);
  const age = checkedAt ? now - Date.parse(checkedAt) : Infinity;
  const auth = known(p.auth?.status, ['authenticated', 'unauthenticated']);
  const status = known(p.status, ['ready', 'warning', 'error', 'disabled']);
  const windows = (p.usageLimits?.windows ?? []).map(w => ({
    kind: known(w.kind, ['session','weekly','monthly','daily','other']),
    left: Number.isFinite(w.usedPercent) && w.usedPercent >= 0 ? Math.max(0,100 - w.usedPercent) : null,
    reset: iso(w.resetsAt),
  }));
  const blocked = !p.enabled || !p.installed ? 'disabled or missing'
    : age < -60000 || age > 1800000 ? 'stale'
    : status !== 'ready' ? status : auth === 'unauthenticated' ? 'signed out'
    : auth !== 'authenticated' ? 'unverified login'
    : windows.some(w => w.left === 0) ? 'quota exhausted' : null;
  const models = p.models.filter(m => ident(m.slug) && !excluded(m.slug)).map(m => ({
    id: m.slug, legacy: !!m.isLegacy,
    options: (m.capabilities?.optionDescriptors ?? []).filter(d => ident(d.id)).map(d => ({
      id: d.id, values: d.type === 'boolean' ? ['true','false'] : (d.options ?? []).map(x => x.id).filter(ident),
    })),
  }));
  return { instance: p.instanceId, driver: p.driver, checkedAt, auth, status, blocked, windows, models };
}

export function catalog(dir = join(process.env.T3CODE_HOME || join(homedir(), '.tess'), 'caches'), now = Date.now()) {
  const entries = [];
  let files;
  try { files = readdirSync(dir); }
  catch (error) { if (error.code==='ENOENT') return []; throw error; }
  for (const file of files.sort()) {
    if (!/^[\w.-]+\.json$/.test(file) || /^(?:acp-auth-|continuity-)|(?:token|secret|credentials)/i.test(file)) continue;
    try {
      const path = join(dir, file);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 16e6) continue;
      const entry = snapshot(JSON.parse(readFileSync(path, 'utf8')), now);
      if (entry && file === entry.instance + '.json') entries.push(entry);
    } catch { /* A partially refreshed snapshot is unavailable until the next tick. */ }
  }
  return entries;
}

const opaque = id => /^(?:auto|default|router|best|recommended)(?:[-.:].*)?$/i.test(id.split('/').at(-1));

export function family(model, policy = {}) {
  if (!ident(model)) return null;
  const slug = model.toLowerCase().split('/').at(-1);
  if (/^(?:o[134]|codex)(?:[-.:]|$)/.test(slug)) return 'gpt';
  const match = /^(claude|gpt|gemini|grok|deepseek|swe|glm|muse|mistral|qwen|kimi|llama|minimax|mimo|nemotron)(?=[-.:0-9]|$)/.exec(slug);
  if (match) return match[1];
  const alias = Object.hasOwn(policy.families ?? {},model) && policy.families[model];
  return typeof alias === 'string' && ident(alias) ? alias.toLowerCase() : null;
}

export function choices(entries, author, policy, { sensitive, visual }) {
  const driver = entries.find(p => p.instance === author.instance)?.driver ?? author.driver;
  if (author.instance !== 'none' && (!driver || !ident(author.model) || opaque(author.model))) return [];
  const authorFamily = author.model && family(author.model,policy);
  if (sensitive && author.instance !== 'none' && !authorFamily) return [];
  return entries.flatMap(p => {
    if (excluded(p.instance) || excluded(p.driver) || p.blocked || p.driver === driver || p.instance === author.instance) return [];
    return p.models.flatMap(m => {
      const key = p.instance + '/' + m.id;
      const reviewerFamily = family(m.id,policy);
      if (excluded(m.id) || m.legacy || opaque(m.id) || (sensitive && !reviewerFamily)) return [];
      if (author.model && (m.id === author.model || (authorFamily && reviewerFamily === authorFamily))) return [];
      if (!policy.allowed?.includes('*') && !policy.allowed?.includes(key) && !policy.allowed?.includes(p.instance + '/*')) return [];
      if (sensitive && !policy.strong?.includes(key)) return [];
      if (visual && !policy.vision?.includes(key)) return [];
      return [{ instance: p.instance, model: m.id, options: m.options, auth: p.auth, quota: p.windows }];
    });
  });
}

export function validatePick(options, pick) {
  const match = options.find(o => o.instance === pick?.instance && o.model === pick.model);
  if (!match) throw Error('Reviewer unavailable or ineligible');
  const settings = pick.options ?? {};
  if (typeof settings !== 'object' || Array.isArray(settings)) throw Error('Invalid options');
  for (const [key,value] of Object.entries(settings)) {
    if (!match.options.some(d => d.id === key && d.values.includes(value))) throw Error('Unsupported model option');
  }
  return { instance: match.instance, model: match.model, options: settings };
}
