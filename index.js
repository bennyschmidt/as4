#!/usr/bin/env node
/**
 * AS4 (as4-lang) - a meta-language compiler.
 *
 * Compiles natural-language / pseudocode declaration files (*.as4) into runnable
 * source files in the declared target language, using a local (Ollama) or
 * OpenAI-compatible LLM as the compilation backend.
 *
 * Usage:
 *   as4 index            compile ./index.as4 (and its dependency .as4 files, LIFO)
 *   as4 <file|dir>       compile a specific .as4 file, or every .as4 under a dir
 *   as4 .                compile the whole project
 *   as4 init             scaffold as4.config.json + a starter index.as4
 *   as4 --help           full usage
 *
 * Flags: --strict --model <name> --provider <ollama|openai> --host <url>
 *        --cache --dry-run --no-verify --timeout <ms> --verbose
 *
 * Per-file header directives (lines starting with '#' at the top of a .as4):
 *   # best available | # any 12b+ model | # qwen 3.5 9b | # * | # parent model
 *   # target: Ruby | # strict | # output: weird-name.rb | # endpoint: http://host:port/chat
 *
 * Errors:
 *   Insufficient Declaration  the file cannot become runnable code (missing
 *                             credentials/copy/target, unknown request). Strict
 *                             mode forbids major assumptions and fails sooner.
 *   Model Error               the backing LLM is unreachable/misbehaving.
 *   Dependency Error          circular or failed dependencies.
 *
 * Zero runtime dependencies. Node >= 18.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const VERSION = '0.1.0';
const AS4_EXT = '.as4';

/* ============================== errors ============================== */

class AS4Error extends Error {
  constructor(kind, message) { super(message); this.name = 'AS4Error'; this.kind = kind; }
}
class InsufficientDeclaration extends AS4Error {
  constructor(m) { super('Insufficient Declaration', m); }
}
class ModelError extends AS4Error {
  constructor(m) { super('Model Error', m); }
}
class DependencyError extends AS4Error {
  constructor(m) { super('Dependency Error', m); }
}
class ConfigError extends AS4Error {
  constructor(m) { super('Config Error', m); }
}

/* ============================== config ============================== */

const DEFAULT_CONFIG = {
  provider: 'ollama',
  ollama: { host: 'http://localhost:11434' },
  openai: { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', model: 'gpt-4o-mini' },
  models: [
    { name: 'qwen2.5-coder:7b',  size: 7 },
    { name: 'qwen2.5-coder:14b', size: 14 },
    { name: 'qwen2.5-coder:32b', size: 32 },
    { name: 'qwen3:8b',          size: 8 },
    { name: 'mistral:7b',        size: 7 },
    { name: 'llama3.1:8b',       size: 8 },
    { name: 'deepseek-coder-v2:16b', size: 16 },
    { name: 'codellama:13b',     size: 13 }
  ],
  defaultModel: null,
  strict: false,
  temperature: 0.15,
  timeoutMs: 240000,
  retries: 2,
  repairs: 1,
  verify: true,
  cache: false,
  contextCharBudget: 24000,
  ignore: ['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.cache'],
  extensions: {}
};

const CONFIG_NAME = 'as4.config.json';

function deepMerge(base, extra) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(extra || {})) {
    const v = extra[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else out[k] = v;
  }
  return out;
}

function findConfigPath(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    const p = path.join(dir, CONFIG_NAME);
    if (fs.existsSync(p)) return p;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadConfig(cwd, overrides) {
  let cfg = DEFAULT_CONFIG;
  const p = findConfigPath(cwd);
  if (p) {
    let user;
    try { user = JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch (e) { throw new ConfigError('Invalid ' + CONFIG_NAME + ' at ' + p + ': ' + e.message); }
    cfg = deepMerge(DEFAULT_CONFIG, user);
  }
  cfg = deepMerge(cfg, overrides || {});
  if (!['ollama', 'openai'].includes(cfg.provider)) {
    throw new ConfigError('Unknown provider "' + cfg.provider + '" (expected "ollama" or "openai").');
  }
  cfg.models = (cfg.models || []).map(m => typeof m === 'string' ? { name: m } : m);
  cfg._modelsCustomized = Boolean(p && (() => { try { return JSON.parse(fs.readFileSync(p, 'utf8')).models; } catch (e) { return false; } })());
  return cfg;
}

function projectRoot(cwd) {
  const p = findConfigPath(cwd);
  return p ? path.dirname(p) : path.resolve(cwd);
}

/* ============================== language metadata ============================== */

const LANG_ALIASES = {
  js: 'javascript', javascript: 'javascript',
  node: 'nodejs', 'node.js': 'nodejs', nodejs: 'nodejs',
  ts: 'typescript', typescript: 'typescript',
  jsx: 'react', react: 'react', reactjs: 'react', 'react.js': 'react',
  html: 'html', htm: 'html', css: 'css', scss: 'css',
  bash: 'bash', sh: 'bash', shell: 'bash', zsh: 'bash',
  python: 'python', py: 'python', ruby: 'ruby', rb: 'ruby',
  go: 'go', golang: 'go', rust: 'rust', rs: 'rust',
  java: 'java', kotlin: 'kotlin', swift: 'swift',
  c: 'c', 'c++': 'cpp', cpp: 'cpp', 'c#': 'csharp', csharp: 'csharp',
  php: 'php', sql: 'sql', json: 'json', yaml: 'yaml', yml: 'yaml',
  vue: 'vue', svelte: 'svelte', perl: 'perl', lua: 'lua',
  markdown: 'markdown', md: 'markdown', r: 'r'
};

const LANG_META = {
  javascript: { label: 'JavaScript', ext: '.js',   comment: 'js',   env: 'Node.js / Browser' },
  nodejs:     { label: 'Node.js',    ext: '.js',   comment: 'js',   env: 'Node.js' },
  typescript: { label: 'TypeScript', ext: '.ts',   comment: 'js',   env: 'Node.js / Browser' },
  react:      { label: 'React',      ext: '.jsx',  comment: 'js',   env: 'Browser (React)' },
  html:       { label: 'HTML',       ext: '.html', comment: 'html', env: 'Browser' },
  css:        { label: 'CSS',        ext: '.css',  comment: 'css',  env: 'Browser' },
  bash:       { label: 'Bash',       ext: '.sh',   comment: 'hash', env: 'Shell (bash)' },
  python:     { label: 'Python',     ext: '.py',   comment: 'hash', env: 'Python 3' },
  ruby:       { label: 'Ruby',       ext: '.rb',   comment: 'hash', env: 'Ruby' },
  go:         { label: 'Go',         ext: '.go',   comment: 'js',   env: 'Go' },
  rust:       { label: 'Rust',       ext: '.rs',   comment: 'js',   env: 'Rust' },
  java:       { label: 'Java',       ext: '.java', comment: 'js',   env: 'JVM' },
  kotlin:     { label: 'Kotlin',     ext: '.kt',   comment: 'js',   env: 'JVM' },
  swift:      { label: 'Swift',      ext: '.swift',comment: 'js',   env: 'Swift' },
  c:          { label: 'C',          ext: '.c',    comment: 'js',   env: 'Native' },
  cpp:        { label: 'C++',        ext: '.cpp',  comment: 'js',   env: 'Native' },
  csharp:     { label: 'C#',         ext: '.cs',   comment: 'js',   env: '.NET' },
  php:        { label: 'PHP',        ext: '.php',  comment: 'js',   env: 'PHP' },
  sql:        { label: 'SQL',        ext: '.sql',  comment: 'dash', env: 'SQL database' },
  json:       { label: 'JSON',       ext: '.json', comment: 'none', env: 'Any' },
  yaml:       { label: 'YAML',       ext: '.yml',  comment: 'hash', env: 'Any' },
  vue:        { label: 'Vue',        ext: '.vue',  comment: 'html', env: 'Browser (Vue)' },
  svelte:     { label: 'Svelte',     ext: '.svelte',comment:'html', env: 'Browser (Svelte)' },
  perl:       { label: 'Perl',       ext: '.pl',   comment: 'hash', env: 'Perl' },
  lua:        { label: 'Lua',        ext: '.lua',  comment: 'dash', env: 'Lua' },
  markdown:   { label: 'Markdown',   ext: '.md',   comment: 'html', env: 'Any' },
  r:          { label: 'R',          ext: '.r',    comment: 'hash', env: 'R' }
};

function normalizeTarget(str) {
  if (!str) return null;
  const tokens = String(str).toLowerCase().match(/[a-z0-9+#.]+/g) || [];
  for (const t of tokens) if (LANG_ALIASES[t]) return LANG_ALIASES[t];
  return null;
}

function langForExtension(ext) {
  for (const k of Object.keys(LANG_META)) if (LANG_META[k].ext === ext) return k;
  return null;
}

function outExt(cfg, lang) {
  return (cfg.extensions && cfg.extensions[lang]) || LANG_META[lang].ext;
}

/* ============================== small utils ============================== */

const sleep = ms => new Promise(r => setTimeout(r, ms));
const posix = p => p.split(path.sep).join('/');
const rel = (ctx, p) => posix(path.relative(ctx.root, p)) || path.basename(p);
const oneLine = s => String(s == null ? '' : s).replace(/\s*\r?\n\s*/g, ' ').trim();

function isIgnored(ctx, name) {
  return name.startsWith('.') || (ctx.cfg.ignore || []).includes(name);
}

function walkFiles(ctx, dir, filter, out, depth) {
  out = out || []; depth = depth || 0;
  if (depth > 24) return out;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  ents.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of ents) {
    if (ent.isDirectory()) {
      if (isIgnored(ctx, ent.name)) continue;
      walkFiles(ctx, path.join(dir, ent.name), filter, out, depth + 1);
    } else if (ent.isFile() && (!filter || filter(ent.name))) {
      out.push(path.join(dir, ent.name));
    }
  }
  return out;
}

function findAs4Files(ctx, dir) {
  return walkFiles(ctx, dir, n => n.endsWith(AS4_EXT));
}

function projectTree(ctx) {
  if (ctx.treeCache) return ctx.treeCache;
  const codeExt = new Set(Object.values(LANG_META).map(m => m.ext).concat(['.mjs', '.cjs', '.tsx', '.txt']));
  const files = walkFiles(ctx, ctx.root, n => n.endsWith(AS4_EXT) || codeExt.has(path.extname(n)));
  ctx.treeCache = files.slice(0, 400).map(f => rel(ctx, f)).join('\n');
  return ctx.treeCache;
}

/* ============================== directive parsing ============================== */

function parseDirectives(src) {
  const lines = src.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const header = [];
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t.startsWith('#')) { header.push(t.replace(/^#+\s*/, '')); i++; continue; }
    if (!t) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && lines[j].trim().startsWith('#')) { i = j; continue; }
    }
    break;
  }
  const body = lines.slice(i).join('\n').trim();
  let strict = false, target = null, out = null, endpoint = null, provider = null;
  const modelParts = [];
  for (const h of header) {
    const kv = h.match(/^([a-zA-Z_]+)\s*:\s*(.*)$/);
    if (kv) {
      const k = kv[1].toLowerCase(), v = kv[2].trim();
      if (k === 'target') { target = v; continue; }
      if (k === 'out' || k === 'output') { out = v; continue; }
      if (k === 'model') { modelParts.push(v); continue; }
      if (k === 'strict') { strict = !/^(false|off|no|0)$/i.test(v); continue; }
      if (k === 'endpoint' || k === 'host') { endpoint = v; continue; }
      if (k === 'provider') { provider = v; continue; }
    }
    if (/^strict(?:\s+mode)?$/i.test(h)) { strict = true; continue; }
    modelParts.push(h);
  }
  return {
    header, body, strict, target, out, endpoint, provider,
    modelSpec: modelParts.join(' ').trim() || 'any'
  };
}

function bodyDeclaresStrict(body) {
  return /^\s*(?:use\s+)?strict(?:\s+mode)?\s*[:.!]?\s*$/im.test(body);
}

function bodyDeclaresTarget(body) {
  if (/\btarget\s*[:=]/i.test(body)) return true;
  return /\b(html|css|javascript|typescript|react|vue|svelte|angular|node(\.?js)?|ruby|rails|bash|shell|zsh|python|golang|rust|java|kotlin|swift|c\+\+|c#|php|sql|perl|lua)\b/i.test(body);
}

/* ============================== model selection ============================== */

const KNOWN_FAMILIES = ['codellama', 'codegemma', 'starcoder', 'deepseek', 'qwen', 'mistral', 'mixtral', 'llama', 'phi', 'gemma', 'granite', 'command'];

function looksLikeEndpoint(s) {
  if (/\s/.test(s)) return false;
  const m = s.match(/^(https?:\/\/)?([\w.-]+)(:\d+)?(\/[\w./-]*)?$/);
  if (!m) return false;
  return Boolean(m[1] || m[3] || m[4]);
}

function normalizeEndpoint(s) {
  let u = /^https?:\/\//i.test(s) ? s : 'http://' + s;
  const m = u.match(/^(https?:\/\/[^/]+)(\/.*)?$/);
  if (!m || !m[2] || m[2] === '/') return u.replace(/\/$/, '') + '/v1/chat/completions';
  return u;
}

function parseModelSpec(spec) {
  const s = (spec || '').trim();
  const lower = s.toLowerCase();
  const endpoint = looksLikeEndpoint(s) ? normalizeEndpoint(s) : null;
  const sizeM = lower.match(/(\d+(?:\.\d+)?)\s*b(\+)?/);
  const flat = lower.replace(/[^a-z0-9.]+/g, ' ');
  return {
    raw: s,
    endpoint,
    parent: /\bparent\b/.test(lower),
    best: /\bbest\b/.test(lower),
    any: endpoint ? false : (/(\*|^|\s)(any|whatever|idc)(\s|$|\*)/.test(lower) || lower === '*' || lower === ''),
    size: sizeM ? parseFloat(sizeM[1]) : null,
    sizePlus: sizeM ? Boolean(sizeM[2]) : false,
    families: KNOWN_FAMILIES.filter(f => new RegExp('\\b' + f).test(flat))
  };
}

function modelSize(entry) {
  if (typeof entry.size === 'number') return entry.size;
  const m = String(entry.name).match(/[:\-_](\d+(?:\.\d+)?)b\b/i) || String(entry.name).match(/(\d+(?:\.\d+)?)b\b/i);
  return m ? parseFloat(m[1]) : 0;
}

async function ollamaTags(ctx) {
  if (ctx.tagsCache) return ctx.tagsCache;
  const host = ctx.cfg.ollama.host.replace(/\/$/, '');
  try {
    const data = await httpJson(ctx, host + '/api/tags', { timeoutMs: 8000 });
    ctx.tagsCache = (data.models || []).map(m => m.name);
    return ctx.tagsCache;
  } catch (e) {
    throw new ModelError('Ollama not reachable at ' + host + ' (' + e.message + '). Start it with "ollama serve", or point as4.config.json at another provider/host.');
  }
}

async function resolveModel(ctx, spec, parentModel) {
  if (ctx.forceModel) return { model: ctx.forceModel, endpoint: null, provider: ctx.cfg.provider };
  const p = parseModelSpec(spec);
  if (p.endpoint) return { model: ctx.cfg.openai.model || 'local-model', endpoint: p.endpoint, provider: 'endpoint' };
  if (p.parent && parentModel) return parentModel;

  let candidates;
  if (ctx.cfg.provider === 'ollama') {
    const tags = await ollamaTags(ctx);
    const installed = name => tags.some(t => t === name || t === name + ':latest' || t.split(':')[0] === name);
    candidates = ctx.cfg.models.filter(m => installed(m.name));
    if (!candidates.length) candidates = tags.map(t => ({ name: t }));
    if (!candidates.length) throw new ModelError('No models installed in Ollama. Try: ollama pull qwen2.5-coder:14b');
  } else {
    candidates = (ctx.cfg._modelsCustomized && ctx.cfg.models.length) ? ctx.cfg.models : [{ name: ctx.cfg.openai.model }];
  }

  let pool = candidates.slice();
  if (p.families.length) {
    pool = pool.filter(m => p.families.some(f => m.name.toLowerCase().includes(f)));
    if (!pool.length) {
      throw new ModelError('No available model matches "' + p.raw + '". Available: ' +
        candidates.map(m => m.name).join(', ') +
        (ctx.cfg.provider === 'ollama' ? '. Pull one with "ollama pull <name>" or edit the models list in ' + CONFIG_NAME + '.' : '.'));
    }
  }
  if (p.size != null) {
    if (p.sizePlus) {
      const ok = pool.filter(m => modelSize(m) >= p.size);
      if (!ok.length) throw new ModelError('No available model with >= ' + p.size + 'B parameters matches "' + p.raw + '". Available: ' + candidates.map(m => m.name).join(', ') + '.');
      ok.sort((a, b) => modelSize(a) - modelSize(b) || (b.rank || 0) - (a.rank || 0));
      pool = ok;
    } else {
      pool.sort((a, b) => Math.abs(modelSize(a) - p.size) - Math.abs(modelSize(b) - p.size) || modelSize(b) - modelSize(a));
    }
  } else {
    pool.sort((a, b) => (b.rank || modelSize(b)) - (a.rank || modelSize(a)));
    if (p.any && ctx.cfg.defaultModel) {
      const def = pool.find(m => m.name === ctx.cfg.defaultModel);
      if (def) pool = [def].concat(pool.filter(m => m !== def));
    }
  }
  return { model: pool[0].name, endpoint: null, provider: ctx.cfg.provider };
}

/* ============================== sufficiency gates ============================== */
/* Deterministic credential gates. These run BEFORE the LLM so that even a small
 * model can never "compile away" a hard requirement like SMTP credentials. */

const RE_KEYISH = /(api[\s_-]*key|access[\s_-]*key|secret[\s_-]*key|client[\s_-]*secret|auth[\s_-]*token|account[\s_-]*sid|merchant[\s_-]*id)\s*[:=]\s*["'`]?[A-Za-z0-9._\-]{6,}/i;
const RE_PASSWORD = /(?:app[\s_-]*)?password\s*[:=]?\s*["'`]?[A-Za-z0-9!@#$%^&*._\-]{4,}/i;
const RE_EMAIL_ADDR = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/;

function checkGates(body, strict) {
  const b = body;

  if (/paypal/i.test(b)) {
    const id = /client[\s_-]*id\s*[:=]\s*["'`]?[A-Za-z0-9_\-]{8,}/i.test(b);
    const sec = /(?:client[\s_-]*)?secret\s*[:=]\s*["'`]?[A-Za-z0-9_\-]{8,}/i.test(b);
    if (!(id && sec)) return 'PayPal client ID and secret required.';
  }

  if (/stripe/i.test(b) && !(/sk_(?:test|live)_[A-Za-z0-9]{8,}/.test(b) || /secret[\s_-]*key\s*[:=]\s*\S{8,}/i.test(b))) {
    return 'Stripe secret key required.';
  }

  const emailIntent =
    /nodemailer|smtp|sendgrid|mailgun|postmark|amazon ses|\bses\b/i.test(b) ||
    /(send|dispatch|fire|trigger|shoot)[a-z]*\b[^.\n]{0,60}\be-?mails?\b/i.test(b) ||
    /\be-?mails?\b[^.\n]{0,40}(dispatch|sent|sending|notification)/i.test(b);
  if (emailIntent) {
    const smtpCreds = RE_PASSWORD.test(b) &&
      (RE_EMAIL_ADDR.test(b) || /host\s*[:=]|service\s*[:=]|smtp|gmail|outlook|yahoo/i.test(b));
    const apiKeyPath = /(sendgrid|mailgun|postmark)/i.test(b) && RE_KEYISH.test(b);
    if (!(smtpCreds || apiKeyPath)) return 'Email transporter configuration required.';
  }

  if (/twilio|\bsms\b|text message/i.test(b)) {
    const ok = (/account[\s_-]*sid\s*[:=]\s*\S{6,}/i.test(b) && /auth[\s_-]*token\s*[:=]\s*\S{6,}/i.test(b)) ||
      (RE_KEYISH.test(b) && /twilio|vonage|nexmo|plivo/i.test(b));
    if (!ok) return 'SMS gateway credentials (account SID and auth token) required.';
  }

  if (/\bopenai\b|\bchatgpt\b|\banthropic\b|\bclaude\b|\bgpt-[34o]|\bcohere\b|gemini api/i.test(b)) {
    if (!(/sk-[A-Za-z0-9_\-]{16,}/.test(b) || RE_KEYISH.test(b))) return 'LLM API key required (e.g. OpenAI API key).';
  }

  if (/\baws\b|amazon s3|\bs3 bucket\b|dynamodb|\bfirebase\b|google cloud|\bgcp\b/i.test(b)) {
    const ok = (/access[\s_-]*key(?:[\s_-]*id)?\s*[:=]\s*\S{8,}/i.test(b) && /secret/i.test(b)) ||
      (/credentials|service account/i.test(b) && RE_KEYISH.test(b));
    if (!ok) return 'Cloud provider credentials/configuration required.';
  }

  if (/\bpayments?\b|\bcheckout\b|\bdonate\b|\bdonations?\b|credit card|billing/i.test(b) && !/paypal|stripe/i.test(b)) {
    if (!(RE_KEYISH.test(b) || /client[\s_-]*id\s*[:=]\s*\S{6,}/i.test(b) || /sk_(?:test|live)_[A-Za-z0-9]{8,}/.test(b))) {
      return 'Payment configuration with API key and/or client secret required.';
    }
  }

  if (strict && /postgres|mysql|mongodb|database|\bdb\b|redis|sqlite/i.test(b)) {
    const ok = /(connection|uri|url|host|dsn)\s*[:=]\s*\S+/i.test(b) || /sqlite|in[\s-]*memory|mock/i.test(b);
    if (!ok) return 'Database connection configuration required (strict mode).';
  }

  return null;
}

/* ============================== LLM transport ============================== */

async function httpJson(ctx, url, opts) {
  opts = opts || {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || ctx.cfg.timeoutMs);
  try {
    const res = await ctx.fetchImpl(url, {
      method: opts.method || 'GET',
      headers: Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* handled below */ }
    if (!res.ok) {
      const detail = data && data.error ? (data.error.message || data.error) : text.slice(0, 300);
      const err = new Error('HTTP ' + res.status + ' from ' + url + (detail ? ': ' + detail : ''));
      err.status = res.status;
      throw err;
    }
    if (data == null) throw new Error('Non-JSON response from ' + url + ': ' + text.slice(0, 200));
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function chat(ctx, model, messages, opts) {
  opts = opts || {};
  const cfg = ctx.cfg;
  const useOllama = !opts.endpoint && cfg.provider === 'ollama';
  let lastErr = null;
  for (let attempt = 0; attempt <= cfg.retries; attempt++) {
    try {
      let content;
      if (useOllama) {
        const body = { model, messages, stream: false, options: { temperature: cfg.temperature } };
        if (opts.json) body.format = 'json';
        const data = await httpJson(ctx, cfg.ollama.host.replace(/\/$/, '') + '/api/chat',
          { method: 'POST', body, timeoutMs: cfg.timeoutMs });
        content = data && data.message && data.message.content;
      } else {
        const url = opts.endpoint || (cfg.openai.baseUrl.replace(/\/$/, '') + '/chat/completions');
        const key = process.env[cfg.openai.apiKeyEnv] || process.env.AS4_API_KEY || '';
        const headers = {};
        if (key) headers.Authorization = 'Bearer ' + key;
        const body = { model, messages, temperature: cfg.temperature };
        if (opts.json) body.response_format = { type: 'json_object' };
        const data = await httpJson(ctx, url, { method: 'POST', headers, body, timeoutMs: cfg.timeoutMs });
        content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      }
      if (!content || !String(content).trim()) throw new Error('Empty completion from model ' + model);
      return String(content);
    } catch (e) {
      lastErr = e;
      if (e.status && e.status >= 400 && e.status < 500 && e.status !== 429) break;
      if (attempt < cfg.retries) await sleep(300 * Math.pow(2, attempt));
    }
  }
  throw new ModelError(lastErr ? String(lastErr.message || lastErr) : 'model call failed');
}

function extractJson(text) {
  let t = String(text).trim();
  const fence = t.match(/```[a-zA-Z0-9_+-]*\s*\n([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(t.slice(start, i + 1)); } catch (e) { return null; } } }
  }
  return null;
}

/* ============================== prompts ============================== */

const ANALYZER_SYS = [
  'You are the declaration-analysis stage of the AS4 meta-language compiler.',
  'Decide whether the AS4 declaration is sufficient to compile into ONE runnable source file, and produce a compilation plan.',
  'Respond with ONLY a JSON object (no markdown fences) of exactly this shape:',
  '{"sufficient":boolean,"reason":string,"name":string,"type":string,"purpose":string,"target":string,"environment":string,"dependencies":string[],"assumptions":string[],"notes":string}',
  '- reason: when insufficient, one precise line (e.g. "PayPal client ID and secret required."); otherwise "".',
  '- name/type/purpose: human-readable module name, kind (e.g. "API Endpoint", "UI Component", "CLI Tool"), and one-line purpose.',
  '- target: display name of the compile target language (JavaScript, Node.js, TypeScript, React, HTML, CSS, Ruby, Bash, Python, ...). Infer a sensible one from the declaration only when STRICT is off.',
  '- environment: runtime, e.g. "Node.js", "Browser", "Shell".',
  '- dependencies: relative paths (files or directories) of OTHER project modules this declaration references or imports. Choose ONLY from the project tree provided. [] if none.',
  '- assumptions: concrete liberties taken (non-strict only), e.g. "In-memory mock data for CRM records".',
  'Sufficiency rules:',
  '- Credentials that can never be guessed or mocked (payment providers, email/SMTP transport, SMS gateways, LLM API keys, cloud credentials) MUST be present in the declaration itself; otherwise sufficient=false with a precise reason.',
  '- STRICT on: make NO major assumptions. Missing compile target, missing required copy/content, unspecified external resources, ambiguous or unknown requests => sufficient=false.',
  '- STRICT off: take reasonable liberties; invent sensible names and copy; mock unspecified data sources; pick a fitting target. Only fail when no working value can be assumed (hard credentials above) or the request is unknown/meaningless.',
  '- A public demo key or key-less public API (e.g. NASA DEMO_KEY, open-meteo, jsonplaceholder) counts as sufficient configuration.'
].join('\n');

function generatorSystem(ctx, lang, outRel, importRels) {
  const meta = LANG_META[lang];
  return [
    'You are the code-generation stage of the AS4 meta-language compiler.',
    'Write ONE complete, immediately runnable ' + meta.label + ' source file that fulfils the AS4 declaration.',
    'Hard rules:',
    '- Output ONLY the raw file contents. No markdown fences, no explanations, no prose before or after.',
    '- Do NOT add <!NEW FILE> or <!END OF FILE> bookend comments; the compiler inserts them itself.',
    '- The file will be saved at: ' + outRel + '. Every relative import must resolve from that location.',
    importRels.length
      ? '- Compiled dependency files you may import (already on disk, use these exact relative paths): ' + importRels.join(', ') + '.'
      : '- This file has no compiled project dependencies.',
    '- The code must run as-is: no TODO stubs, no YOUR_API_KEY placeholders, no pseudo-code.',
    '- Where the plan lists assumptions or mock data, implement them concretely (e.g. realistic in-memory fixtures).',
    '- Match the plan target language exactly: ' + meta.label + '.'
  ].join('\n');
}

/* ============================== analysis ============================== */

function titleFrom(body) {
  const m = body.match(/^\s*([A-Za-z0-9][^\n:{]{2,80})\s*:?\s*$/m);
  return m ? m[1].trim() : null;
}

async function analyze(ctx, file, parentModel) {
  const src = fs.readFileSync(file, 'utf8');
  const d = parseDirectives(src);
  const body = d.body;
  if (!body) throw new InsufficientDeclaration('Empty declaration.');
  const strict = Boolean(ctx.forceStrict || d.strict || ctx.cfg.strict || bodyDeclaresStrict(body));

  const gate = checkGates(body, strict);
  if (gate) throw new InsufficientDeclaration(gate);
  if (strict && !d.target && !bodyDeclaresTarget(body)) {
    throw new InsufficientDeclaration('Compile target not declared (strict mode).');
  }

  let model;
  if (d.endpoint) {
    model = { model: ctx.forceModel || ctx.cfg.openai.model || 'local-model', endpoint: normalizeEndpoint(d.endpoint), provider: 'endpoint' };
  } else {
    model = await resolveModel(ctx, d.modelSpec, parentModel);
  }
  const messages = [
    { role: 'system', content: ANALYZER_SYS },
    { role: 'user', content: 'PROJECT TREE:\n' + projectTree(ctx) + '\n\nFILE: ' + rel(ctx, file) + '\nSTRICT: ' + (strict ? 'on' : 'off') + '\n\nDECLARATION:\n' + body }
  ];
  let raw = await chat(ctx, model.model, messages, { json: true, endpoint: model.endpoint });
  let plan = extractJson(raw);
  if (!plan) {
    raw = await chat(ctx, model.model,
      messages.concat([
        { role: 'assistant', content: raw },
        { role: 'user', content: 'Return ONLY the JSON object described in the system message. No prose, no fences.' }
      ]), { json: true, endpoint: model.endpoint });
    plan = extractJson(raw);
  }
  if (!plan || typeof plan.sufficient !== 'boolean') {
    throw new ModelError('Analyzer returned unparseable output for ' + rel(ctx, file) + '.');
  }
  if (!plan.sufficient) {
    throw new InsufficientDeclaration(oneLine(plan.reason) || 'Declaration is not sufficiently declarative.');
  }

  let targetStr = d.target || plan.target;
  if (!targetStr) {
    const m = body.match(/\btarget\s*[:=]\s*([A-Za-z0-9.+#/ ]+)/i);
    if (m) targetStr = m[1];
  }
  let lang = normalizeTarget(targetStr);
  if (!lang) {
    if (strict) throw new InsufficientDeclaration('Compile target not declared or not recognized (strict mode).');
    lang = 'javascript';
    plan.assumptions = (plan.assumptions || []).concat(['Target not declared; defaulted to JavaScript.']);
  }

  plan.name = oneLine(plan.name) || titleFrom(body) || path.basename(file, AS4_EXT);
  plan.type = oneLine(plan.type) || 'Module';
  plan.purpose = oneLine(plan.purpose) || oneLine(body.split('\n')[0]).slice(0, 160);
  plan.environment = oneLine(plan.environment) || LANG_META[lang].env;
  plan.dependencies = Array.isArray(plan.dependencies) ? plan.dependencies.filter(x => typeof x === 'string') : [];
  plan.assumptions = Array.isArray(plan.assumptions) ? plan.assumptions.filter(x => typeof x === 'string') : [];
  plan.notes = oneLine(plan.notes);

  return { plan, model, strict, directives: d, lang, label: LANG_META[lang].label, body };
}

/* ============================== dependency graph ============================== */

function resolveDep(ctx, fromFile, token) {
  let t = String(token).trim().replace(/^["'`(]+/, '').replace(/["'`),;:.]+$/, '');
  if (!t || t.length > 300) return [];
  const bases = [path.resolve(path.dirname(fromFile), t), path.resolve(ctx.root, t)];
  const found = [];
  const push = f => { if (f !== fromFile && f.endsWith(AS4_EXT) && fs.existsSync(f) && !found.includes(f)) found.push(f); };
  for (const base of bases) {
    let st = null;
    try { st = fs.statSync(base); } catch (e) { /* try suffixed candidates */ }
    if (st && st.isFile()) {
      if (base.endsWith(AS4_EXT)) push(base);
      else push(base.slice(0, -path.extname(base).length) + AS4_EXT);
    } else if (st && st.isDirectory()) {
      for (const f of findAs4Files(ctx, base)) push(f);
    }
    push(base + AS4_EXT);
    push(path.join(base, 'index' + AS4_EXT));
  }
  return found;
}

function scanDepTokens(ctx, fromFile, body) {
  const tokens = body.match(/[A-Za-z0-9_@./-]+/g) || [];
  const out = [];
  for (const t of tokens) {
    if (!t.includes('/') && !t.endsWith(AS4_EXT)) continue;
    if (/^https?:/i.test(t) || t.includes('://')) continue;
    for (const f of resolveDep(ctx, fromFile, t)) if (!out.includes(f)) out.push(f);
  }
  return out;
}

async function buildGraph(ctx, file, parentModel, stack) {
  if (ctx.nodes.has(file)) return;
  const node = { file, deps: [], error: null, analysis: null };
  ctx.nodes.set(file, node);

  let body = '';
  try { body = parseDirectives(fs.readFileSync(file, 'utf8')).body; } catch (e) { /* unreadable handled in analyze */ }

  try {
    node.analysis = await analyze(ctx, file, parentModel);
  } catch (e) {
    if (e instanceof ModelError) throw e;
    node.error = e;
  }

  const llmDeps = node.analysis ? node.analysis.plan.dependencies : [];
  const deps = [];
  for (const t of llmDeps) for (const f of resolveDep(ctx, file, t)) if (!deps.includes(f)) deps.push(f);
  for (const f of scanDepTokens(ctx, file, body)) if (!deps.includes(f)) deps.push(f);
  node.deps = deps;

  for (const dep of deps) {
    if (!ctx.parentMap.has(dep)) ctx.parentMap.set(dep, []);
    if (!ctx.parentMap.get(dep).includes(file)) ctx.parentMap.get(dep).push(file);
    if (stack.includes(dep)) {
      node.error = node.error || new DependencyError('Circular dependency: ' +
        stack.concat([dep]).map(f => rel(ctx, f)).join(' -> '));
      continue;
    }
    await buildGraph(ctx, dep, node.analysis ? node.analysis.model : null, stack.concat([dep]));
  }
}

/* Depth-first post-order over an explicit LIFO stack: dependencies are always
 * compiled before the files that use them. */
function compileOrder(ctx, entries) {
  const order = [], done = new Set(), onStack = new Set();
  const stack = entries.slice().reverse().map(f => ({ f, expand: true }));
  while (stack.length) {
    const item = stack.pop();
    if (done.has(item.f)) continue;
    if (item.expand) {
      if (onStack.has(item.f)) continue;
      onStack.add(item.f);
      stack.push({ f: item.f, expand: false });
      const node = ctx.nodes.get(item.f);
      const deps = node ? node.deps.slice().reverse() : [];
      for (const d of deps) if (!done.has(d)) stack.push({ f: d, expand: true });
    } else {
      onStack.delete(item.f);
      done.add(item.f);
      order.push(item.f);
    }
  }
  return order;
}

/* ============================== context assembly ============================== */

function truncate(s, n) {
  if (s.length <= n) return s;
  return s.slice(0, Math.max(0, n - 24)) + '\n...[truncated]';
}

function buildContext(ctx, file) {
  const node = ctx.nodes.get(file);
  const budget = ctx.cfg.contextCharBudget;
  const imports = [];
  for (const dep of node.deps) {
    const r = ctx.results.get(dep);
    if (r && r.ok && r.outPath && fs.existsSync(r.outPath)) {
      imports.push({ label: 'IMPORT (compiled): ' + rel(ctx, r.outPath), text: fs.readFileSync(r.outPath, 'utf8') });
    }
  }
  const parents = [];
  for (const p of ctx.parentMap.get(file) || []) {
    const pn = ctx.nodes.get(p);
    const src = pn && pn.analysis ? pn.analysis.body : '';
    const tgt = pn && pn.analysis ? pn.analysis.label : 'unknown target';
    if (src) parents.push({ label: 'PARENT DECLARATION: ' + rel(ctx, p) + ' (will import this file; target ' + tgt + ')', text: src });
  }
  const parts = [];
  const impShare = imports.length ? Math.floor((budget * 0.65) / imports.length) : 0;
  const parShare = parents.length ? Math.floor((budget * 0.35) / parents.length) : 0;
  for (const i of imports) parts.push('--- ' + i.label + ' ---\n' + truncate(i.text, impShare));
  for (const p of parents) parts.push('--- ' + p.label + ' ---\n' + truncate(p.text, parShare));
  if (!parts.length) return '';
  return '=== AS4 CONTEXT (compiled imports and parent declarations) ===\n' + parts.join('\n\n') + '\n=== END CONTEXT ===\n\n';
}

/* ============================== code generation ============================== */

function cleanCode(text) {
  let t = String(text).trim();
  const fence = t.match(/```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  t = t.replace(/^\/\*[\s\S]*?\*\/\s*/, m => (m.includes('<!NEW FILE>') ? '' : m));
  t = t.replace(/^<!--[\s\S]*?-->\s*/, m => (m.includes('<!NEW FILE>') ? '' : m));
  t = t.replace(/^(?:#[^\n]*\n)+/, m => (m.includes('<!NEW FILE>') ? '' : m));
  t = t.replace(/\/\*[\s\S]*?\*\/\s*$/, m => (m.includes('<!END OF FILE>') ? '' : m));
  t = t.replace(/<!--[\s\S]*?-->\s*$/, m => (m.includes('<!END OF FILE>') ? '' : m));
  t = t.replace(/(?:^|\n)(?:#[^\n]*\n?)+$/, m => (m.includes('<!END OF FILE>') ? '' : m));
  return t.trim();
}

function tryCmd(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
    if (r.error) return { skipped: true };
    return { ok: r.status === 0, error: String(r.stderr || r.stdout || '').trim() };
  } catch (e) { return { skipped: true }; }
}

function verifySyntax(ctx, lang, code) {
  if (!ctx.cfg.verify) return { skipped: true };
  const ext = outExt(ctx.cfg, lang);
  const tmp = path.join(os.tmpdir(), 'as4-verify-' + Date.now() + '-' + Math.random().toString(36).slice(2) + ext);
  fs.writeFileSync(tmp, code);
  try {
    if (lang === 'javascript' || lang === 'nodejs') {
      let r = tryCmd(process.execPath, ['--check', tmp]);
      if (r.skipped) return r;
      if (!r.ok && /\b(import|export)\b/.test(code)) {
        const mjs = tmp.slice(0, -ext.length) + '.mjs';
        fs.writeFileSync(mjs, code);
        try {
          const r2 = tryCmd(process.execPath, ['--check', mjs]);
          if (!r2.skipped && r2.ok) r = r2;
        } finally { try { fs.unlinkSync(mjs); } catch (e) {} }
      }
      return r;
    }
    if (lang === 'bash') return tryCmd('bash', ['-n', tmp]);
    if (lang === 'python') {
      const r = tryCmd('python3', ['-c', 'import sys;compile(open(sys.argv[1]).read(),sys.argv[1],"exec")', tmp]);
      return r.skipped ? tryCmd('python', ['-c', 'import sys;compile(open(sys.argv[1]).read(),sys.argv[1],"exec")', tmp]) : r;
    }
    if (lang === 'ruby') return tryCmd('ruby', ['-c', tmp]);
    return { skipped: true };
  } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
}

async function generate(ctx, file, analysis, context, outRel) {
  const importRels = [];
  for (const dep of ctx.nodes.get(file).deps) {
    const r = ctx.results.get(dep);
    if (r && r.ok && r.outPath) {
      let rp = posix(path.relative(path.dirname(path.resolve(ctx.root, outRel)), r.outPath));
      if (!rp.startsWith('.')) rp = './' + rp;
      importRels.push(rp);
    }
  }
  const planForPrompt = {
    name: analysis.plan.name, type: analysis.plan.type, purpose: analysis.plan.purpose,
    target: analysis.label, environment: analysis.plan.environment,
    assumptions: analysis.plan.assumptions, notes: analysis.plan.notes, strict: analysis.strict
  };
  const messages = [
    { role: 'system', content: generatorSystem(ctx, analysis.lang, outRel, importRels) },
    { role: 'user', content: context +
      'COMPILATION PLAN (JSON):\n' + JSON.stringify(planForPrompt, null, 2) +
      '\n\nAS4 DECLARATION (' + rel(ctx, file) + '):\n' + analysis.body +
      '\n\nOutput the complete ' + analysis.label + ' file now. Raw code only.' }
  ];
  let raw = await chat(ctx, analysis.model.model, messages, { json: false, endpoint: analysis.model.endpoint });
  let code = cleanCode(raw);
  if (!code) throw new ModelError('Model produced an empty code file for ' + rel(ctx, file) + '.');

  for (let attempt = 0; ; attempt++) {
    const v = verifySyntax(ctx, analysis.lang, code);
    if (v.skipped || v.ok) return code;
    if (attempt >= ctx.cfg.repairs) {
      throw new ModelError('Generated code failed ' + analysis.label + ' syntax check for ' + rel(ctx, file) + ': ' + oneLine(v.error).slice(0, 400));
    }
    if (ctx.verbose) ctx.log('   \u00B7 syntax check failed, requesting repair (' + (attempt + 1) + '/' + ctx.cfg.repairs + ')');
    raw = await chat(ctx, analysis.model.model, messages.concat([
      { role: 'assistant', content: code },
      { role: 'user', content: 'The file failed a syntax check with this error:\n' + v.error + '\nOutput the corrected COMPLETE file only. Raw code, no fences.' }
    ]), { json: false, endpoint: analysis.model.endpoint });
    const fixed = cleanCode(raw);
    if (!fixed) throw new ModelError('Model produced an empty repair for ' + rel(ctx, file) + '.');
    code = fixed;
  }
}

/* ============================== bookends & output ============================== */

function commentBlock(style, lines) {
  if (style === 'none') return '';
  if (style === 'hash') return lines.map(l => '# ' + l).join('\n');
  if (style === 'dash') return lines.map(l => '-- ' + l).join('\n');
  if (style === 'html') return '<!--\n' + lines.map(l => '  ' + l).join('\n') + '\n-->';
  if (style === 'css') return '/*\n' + lines.map(l => ' * ' + l).join('\n') + '\n */';
  return '/**\n' + lines.map(l => ' * ' + l).join('\n') + '\n */';
}

function wrapBookends(ctx, code, lang, fields) {
  const style = LANG_META[lang].comment;
  if (style === 'none') return code.trimEnd() + '\n';
  const clean = v => String(v == null || v === '' ? '-' : v).replace(/\*\//g, '* /').replace(/-->/g, '-- >');
  const topLines = ['<!NEW FILE>'].concat(Object.keys(fields).map(k => k + ': ' + clean(fields[k])));
  const top = commentBlock(style, topLines);
  const bottom = commentBlock(style, ['<!END OF FILE>']);
  let body = code.trim();
  let prefix = '';
  const doc = body.match(/^<!DOCTYPE[^>]*>\s*/i);   // HTML: doctype stays first
  if (doc) { prefix = doc[0].trimEnd() + '\n'; body = body.slice(doc[0].length); }
  const bang = body.match(/^#![^\n]*\r?\n?/);       // Bash/Python: shebang stays on line 1
  if (bang) { prefix += bang[0].trimEnd() + '\n'; body = body.slice(bang[0].length); }
  return prefix + top + '\n\n' + body + '\n\n' + bottom + '\n';
}

function outputPath(ctx, file, lang, directives) {
  const dir = path.dirname(file);
  if (directives.out) return path.resolve(dir, directives.out);
  return path.join(dir, path.basename(file, AS4_EXT) + outExt(ctx.cfg, lang));
}

/* ============================== per-file compilation ============================== */

async function compileOne(ctx, file) {
  const node = ctx.nodes.get(file);
  const name = rel(ctx, file);
  ctx.log('Compiling ' + name + '...');

  const fail = e => {
    ctx.results.set(file, { ok: false, error: e });
    ctx.log('\u274C ' + (e.kind || 'Error') + ': ' + e.message);
  };

  if (node.error) return fail(node.error);
  const failedDep = node.deps.find(d => { const r = ctx.results.get(d); return r && !r.ok; });
  if (failedDep) return fail(new DependencyError('dependency ' + rel(ctx, failedDep) + ' failed to compile.'));

  const a = node.analysis;
  try {
    const outPath = outputPath(ctx, file, a.lang, a.directives);
    const outRel = rel(ctx, outPath);

    if (ctx.cfg.cache && fs.existsSync(outPath) &&
        fs.statSync(outPath).mtimeMs > fs.statSync(file).mtimeMs) {
      ctx.results.set(file, { ok: true, outPath, cached: true });
      ctx.log('\u23ED Up to date: ' + outRel + ' (' + a.label + ')');
      return;
    }

    if (ctx.verbose) {
      ctx.log('   \u00B7 model: ' + a.model.model + (a.model.endpoint ? ' @ ' + a.model.endpoint : '') + (a.strict ? ' [strict]' : ''));
    }

    const context = buildContext(ctx, file);
    const code = await generate(ctx, file, a, context, outRel);

    const depNames = node.deps.map(d => {
      const r = ctx.results.get(d);
      return r && r.outPath ? path.basename(r.outPath, path.extname(r.outPath)) : path.basename(d, AS4_EXT);
    });
    const fields = {
      NAME: a.plan.name,
      TYPE: a.plan.type,
      PURPOSE: a.plan.purpose,
      FILE_PATH: outRel,
      DEPENDENCIES: depNames.length ? depNames.join(', ') : '-',
      ENVIRONMENT: a.plan.environment,
      NOTES: a.plan.assumptions.length ? oneLine(a.plan.assumptions.join('; ')) : (a.plan.notes || '-')
    };
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, wrapBookends(ctx, code, a.lang, fields));
    if (a.lang === 'bash' || a.lang === 'python') { try { fs.chmodSync(outPath, 0o755); } catch (e) {} }

    ctx.results.set(file, { ok: true, outPath });
    ctx.log('\u2705 Compiled successfully to ' + a.label + ' \u2192 ' + outRel);
  } catch (e) {
    fail(e instanceof AS4Error ? e : new ModelError(String(e.message || e)));
  }
}

/* ============================== CLI ============================== */

const USAGE = [
  'as4-lang v' + VERSION + ' - compile .as4 declarations into runnable code',
  '',
  'Usage:',
  '  as4 index                 compile ./index.as4 + its dependency .as4 files (LIFO)',
  '  as4 <file.as4|name|dir>   compile a file (extension optional) or every .as4 in a dir',
  '  as4 .                     compile every .as4 in the project',
  '  as4 init                  scaffold ' + CONFIG_NAME + ' and a starter index.as4',
  '  as4 --help | --version',
  '',
  'Flags:',
  '  --strict          strict mode: no major assumptions; Insufficient Declaration fails sooner',
  '  --model <name>    force a specific model for every file',
  '  --provider <p>    ollama (default) | openai (any OpenAI-compatible server)',
  '  --host <url>      Ollama host (default http://localhost:11434)',
  '  --cache           skip files whose compiled output is newer than the .as4',
  '  --dry-run         run sufficiency analysis only; write nothing',
  '  --no-verify       skip best-effort syntax verification',
  '  --timeout <ms>    per-request LLM timeout',
  '  --verbose         show model selection and repair attempts',
  '',
  'File headers:  # best available | # any 12b+ model | # qwen 3.5 9b | # * | # parent model',
  '               # target: Ruby | # strict | # output: name.rb | # endpoint: http://host:8000/chat',
  '',
  'Config: ' + CONFIG_NAME + ' (models list, provider, strict, extensions, ignore, ...).',
  'Every .as4 must compile for the build to succeed; exit code 0 = success, 1 = failures.'
].join('\n');

function resolveEntries(ctx, args, cwd) {
  const entries = [];
  const add = f => { if (!entries.includes(f)) entries.push(f); };
  for (const arg of args) {
    if (arg === '.' || arg === 'all' || arg === 'build') {
      for (const f of findAs4Files(ctx, path.resolve(cwd))) add(f);
      continue;
    }
    const p = path.resolve(cwd, arg);
    let st = null;
    try { st = fs.statSync(p); } catch (e) {}
    if (st && st.isFile()) {
      if (p.endsWith(AS4_EXT)) add(p);
      else throw new ConfigError('Not an .as4 file: ' + arg);
    } else if (st && st.isDirectory()) {
      for (const f of findAs4Files(ctx, p)) add(f);
    } else if (fs.existsSync(p + AS4_EXT)) add(p + AS4_EXT);
    else if (fs.existsSync(path.join(p, 'index' + AS4_EXT))) add(path.join(p, 'index' + AS4_EXT));
    else throw new ConfigError('Entry not found: ' + arg + ' (looked for ' + arg + ', ' + arg + AS4_EXT + ', ' + arg + '/index' + AS4_EXT + ')');
  }
  return entries;
}

function scaffold(ctx, cwd) {
  const cfgPath = path.join(cwd, CONFIG_NAME);
  if (!fs.existsSync(cfgPath)) {
    fs.writeFileSync(cfgPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
    ctx.log('Created ' + CONFIG_NAME);
  } else ctx.log('Exists, kept: ' + CONFIG_NAME);
  const idx = path.join(cwd, 'index' + AS4_EXT);
  if (!fs.existsSync(idx)) {
    fs.writeFileSync(idx, '# best available\n\nHello AS4:\n  target: Bash\n  Print "Hello from AS4" followed by the current date and time\n');
    ctx.log('Created index' + AS4_EXT);
  } else ctx.log('Exists, kept: index' + AS4_EXT);
  ctx.log('Run: as4 index');
}

async function run(argv, io) {
  io = io || {};
  const log = io.log || console.log;
  const cwd = io.cwd || process.cwd();
  const args = [];
  const overrides = {};
  let forceStrict = false, forceModel = null, cache = null, dryRun = false, verbose = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { log(USAGE); return 0; }
    if (a === '--version' || a === '-v') { log('as4-lang v' + VERSION); return 0; }
    if (a === '--strict') { forceStrict = true; continue; }
    if (a === '--cache') { cache = true; continue; }
    if (a === '--dry-run') { dryRun = true; continue; }
    if (a === '--no-verify') { overrides.verify = false; continue; }
    if (a === '--verbose') { verbose = true; continue; }
    if (a === '--model') { forceModel = argv[++i]; if (!forceModel) { log('Config Error: --model needs a value'); return 2; } continue; }
    if (a === '--provider') { overrides.provider = argv[++i]; if (!overrides.provider) { log('Config Error: --provider needs a value'); return 2; } continue; }
    if (a === '--host') { const h = argv[++i]; if (!h) { log('Config Error: --host needs a value'); return 2; } overrides.ollama = { host: h }; continue; }
    if (a === '--timeout') { const t = parseInt(argv[++i], 10); if (!t) { log('Config Error: --timeout needs a number'); return 2; } overrides.timeoutMs = t; continue; }
    if (a.startsWith('--')) { log('Config Error: unknown flag ' + a + '\n\n' + USAGE); return 2; }
    args.push(a);
  }

  let cfg;
  try { cfg = loadConfig(cwd, overrides); } catch (e) { log('ERROR ' + e.kind + ': ' + e.message); return 2; }
  if (cache != null) cfg.cache = cache;

  const ctx = {
    cfg, root: projectRoot(cwd), log, verbose,
    fetchImpl: io.fetch || globalThis.fetch,
    forceStrict, forceModel,
    nodes: new Map(), parentMap: new Map(), results: new Map(),
    tagsCache: null, treeCache: null
  };

  if (args[0] === 'init') { scaffold(ctx, cwd); return 0; }

  let entries;
  try {
    if (!args.length) {
      if (fs.existsSync(path.join(cwd, 'index' + AS4_EXT))) args.push('index');
      else { log(USAGE); return 0; }
    }
    entries = resolveEntries(ctx, args, cwd);
  } catch (e) { log('ERROR ' + (e.kind || 'Error') + ': ' + e.message); return 2; }
  if (!entries.length) { log('No .as4 files found.'); return 2; }

  try {
    for (const e of entries) await buildGraph(ctx, e, null, [e]);
  } catch (e) {
    if (e instanceof ModelError) { log('\u274C Model Error: ' + e.message); return 1; }
    log('\u274C ' + (e.kind || 'Error') + ': ' + e.message);
    return 1;
  }

  const order = compileOrder(ctx, entries);

  if (dryRun) {
    let ok = 0, bad = 0;
    for (const f of order) {
      const n = ctx.nodes.get(f);
      log('Compiling ' + rel(ctx, f) + '...');
      if (n.error) { bad++; log('\u274C ' + n.error.kind + ': ' + n.error.message); }
      else { ok++; log('\u2705 Declaration sufficient (' + n.analysis.label + ')'); }
    }
    log('------------------------------');
    log('AS4 dry run: ' + ok + ' sufficient, ' + bad + ' insufficient, ' + order.length + ' total.');
    return bad ? 1 : 0;
  }

  for (const f of order) await compileOne(ctx, f);

  let ok = 0, bad = 0;
  for (const f of order) { const r = ctx.results.get(f); if (r && r.ok) ok++; else bad++; }
  log('------------------------------');
  if (bad) {
    log('AS4 build: ' + ok + ' compiled, ' + bad + ' failed, ' + order.length + ' total.');
    log('\u274C Build failed.');
    return 1;
  }
  log('\u2705 Build succeeded (' + ok + '/' + order.length + ' files).');
  return 0;
}

if (require.main === module) {
  run(process.argv.slice(2)).then(code => { process.exitCode = code; })
    .catch(e => { console.error('\u274C ' + (e.kind || 'Error') + ': ' + (e.message || e)); process.exitCode = 1; });
}

module.exports = {
  run, VERSION, DEFAULT_CONFIG,
  parseDirectives, parseModelSpec, resolveModel, checkGates,
  normalizeTarget, wrapBookends, cleanCode, extractJson,
  compileOrder, buildGraph, analyze,
  AS4Error, InsufficientDeclaration, ModelError, DependencyError, ConfigError
};