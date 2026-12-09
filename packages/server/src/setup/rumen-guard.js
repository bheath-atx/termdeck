// Rumen install safety guards (supabase-cron-fixes 2026-12-08).
//
// Three incidents motivate this module (INSTALLER-PITFALLS.md ledger #22):
//
//   1. Wrong-project installs. `termdeck init --rumen` derives the project
//      ref from SUPABASE_URL in ~/.termdeck/secrets.env and the only guard
//      was a Y/n prompt that `--yes` skips. Two production projects ended up
//      with rumen crons + Vault secrets that were never meant for them.
//   2. Cron without function. The audit-upgrade path created the
//      doctrine-scan cron before (and without) deploying the function, so
//      pg_net POSTed to a 404 every night while cron.job_run_details said
//      "succeeded" (net.http_post is async: the cron "succeeds" the moment
//      the request is queued).
//   3. No way to see or undo either state.
//
// This module holds the pure(ish) logic shared by init-rumen.js,
// audit-upgrade.js and health.js:
//
//   - checkProjectGuard / resolveProjectGuard — pin file + allowlist gate.
//     `--yes` never bypasses it.
//   - listDeployedFunctions — Management API (SUPABASE_ACCESS_TOKEN) or the
//     supabase CLI's own `functions list` (its stored login), fail-closed.
//   - findOrphanCrons — every cron.job that net.http_post's to
//     /functions/v1/<slug> where <slug> is not deployed (or the URL points
//     at a different project). Never trusts cron.job_run_details.
//   - buildCleanupSql — exact SQL for `termdeck init --rumen --cleanup`.
//
// Everything that touches the network, filesystem or a database takes an
// injectable implementation so tests never talk to supabase.co.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PIN_FILENAME = '.supabase-expected-project-ref';
const PROJECT_REF_RE = /^[a-z0-9]{20}$/;

// Cron job names created by the bundled rumen schedule migrations
// (002, 003, 005, 006 incl. its legacy name, 008). Order = unschedule order.
const RUMEN_CRON_JOBS = Object.freeze([
  { jobname: 'rumen-tick', slug: 'rumen-tick', migration: '002_pg_cron_schedule.sql' },
  { jobname: 'graph-inference-tick', slug: 'graph-inference', migration: '003_graph_inference_schedule.sql' },
  { jobname: 'doctrine-scan', slug: 'doctrine-scan', migration: '005_doctrine_scan_schedule.sql' },
  { jobname: 'rumen-inbox-promote', slug: 'inbox-promote', migration: '006_pg_cron_inbox_promote.sql' },
  { jobname: 'inbox-promote', slug: 'inbox-promote', migration: '006_pg_cron_inbox_promote.sql (legacy runbook name)' },
  { jobname: 'rumen-extract-sweep', slug: 'rumen-extract-sweep', migration: '008_pg_cron_extract_sweep.sql' }
]);

const RUMEN_VAULT_SECRETS = Object.freeze([
  'rumen_service_role_key',
  'graph_inference_service_role_key'
]);

// ── Project guard ───────────────────────────────────────────────────────────

function isValidProjectRef(ref) {
  return typeof ref === 'string' && PROJECT_REF_RE.test(ref);
}

// Walk up from `cwd` looking for .supabase-expected-project-ref (same
// semantics as the supabase CLI guard wrapper), then fall back to
// ~/.termdeck/.supabase-expected-project-ref. Returns { path, ref } or null.
function findPinFile({ cwd = process.cwd(), homedir = os.homedir(), _fs = fs } = {}) {
  const candidates = [];
  let dir = path.resolve(cwd);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    candidates.push(path.join(dir, PIN_FILENAME));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(path.join(homedir, '.termdeck', PIN_FILENAME));
  for (const p of candidates) {
    // Codex r1 #3: only a definite ENOENT on the entry itself means "no pin
    // here". Anything else (EACCES on the file or a parent dir, a broken or
    // looping symlink, a directory named like the pin) is a pin we cannot
    // inspect — returned with `error` so the guard refuses instead of
    // silently treating a mandatory pin as absent.
    try {
      _fs.lstatSync(p);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) continue;
      return { path: p, ref: null, error: `cannot inspect pin file ${p}: ${err && err.code ? err.code : ''} ${err && err.message ? err.message : err}`.trim() };
    }
    let raw;
    try {
      raw = _fs.readFileSync(p, 'utf-8');
    } catch (err) {
      const why = err && err.code === 'ENOENT' ? 'broken symlink (target missing)' : `${err && err.code ? err.code + ': ' : ''}${err && err.message ? err.message : err}`;
      return { path: p, ref: null, error: `cannot read pin file ${p}: ${why}` };
    }
    const ref = String(raw).split(/\r?\n/)[0].trim();
    return { path: p, ref };
  }
  return null;
}

// Read rumen.allowedProjectRefs from ~/.termdeck/config.yaml. Accepts a YAML
// list or a comma-separated string. Missing file/key → []. A malformed file
// is an error (fail closed — never "no allowlist means allow").
function readConfigAllowlist({ configPath, homedir = os.homedir(), _fs = fs } = {}) {
  const p = configPath || path.join(homedir, '.termdeck', 'config.yaml');
  if (!_fs.existsSync(p)) return { refs: [], path: p };
  const yaml = require('yaml');
  let parsed;
  try {
    parsed = yaml.parse(_fs.readFileSync(p, 'utf-8')) || {};
  } catch (err) {
    return { refs: [], path: p, error: `could not parse ${p}: ${err.message}` };
  }
  const raw = parsed && parsed.rumen && parsed.rumen.allowedProjectRefs;
  return { refs: normalizeRefList(raw), path: p };
}

function normalizeRefList(raw) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  return list.map((x) => String(x).trim()).filter(Boolean);
}

// Pure decision function. Inputs:
//   targetRef  — the project the installer is about to mutate
//   pin        — { path, ref } | null
//   allowlist  — string[] (config ∪ --allow-project)
//   allowlistSources — human-readable list of where the allowlist came from
// Returns { ok, targetRef, errors: string[] }.
function checkProjectGuard({ targetRef, pin, allowlist, allowlistSources } = {}) {
  const errors = [];
  if (!isValidProjectRef(targetRef)) {
    errors.push(`target project ref ${JSON.stringify(targetRef)} is not a valid 20-character Supabase project ref`);
    return { ok: false, targetRef, errors };
  }
  if (pin && pin.error) {
    errors.push(
      `${pin.error}. A project pin exists but could not be read, so the target cannot be checked against it. ` +
      `Fix its permissions/symlink (it must contain the expected 20-character project ref), or remove it if it is stale.`
    );
  } else if (pin) {
    if (pin.ref !== targetRef) {
      errors.push(
        `project pin mismatch: about to modify project "${targetRef}" but the pin file ` +
        `${pin.path} expects "${pin.ref || '(empty)'}". Run from the right directory, or fix the pin if it is wrong.`
      );
    }
  }
  const allow = Array.isArray(allowlist) ? allowlist : [];
  if (!allow.includes(targetRef)) {
    const where = (allowlistSources && allowlistSources.length) ? allowlistSources.join(' + ') : 'nowhere';
    errors.push(
      `project "${targetRef}" is not in the Rumen project allowlist ` +
      `(allowed: ${allow.length ? allow.map((r) => `"${r}"`).join(', ') : 'none'}; read from ${where}). ` +
      `If "${targetRef}" really is a Rumen/Mnestra memory project, add it under rumen.allowedProjectRefs in ` +
      `~/.termdeck/config.yaml or pass --allow-project ${targetRef}. --yes does NOT bypass this check.`
    );
  }
  return { ok: errors.length === 0, targetRef, errors };
}

// Convenience wrapper that gathers pin + allowlist from disk/flags.
function resolveProjectGuard({ targetRef, cliAllow = [], cwd, homedir, configPath, _fs } = {}) {
  const pin = findPinFile({ cwd, homedir, _fs });
  const cfg = readConfigAllowlist({ configPath, homedir, _fs });
  const sources = [];
  if (cfg.refs.length) sources.push(`${cfg.path} rumen.allowedProjectRefs`);
  const cli = normalizeRefList(cliAllow);
  if (cli.length) sources.push('--allow-project');
  const result = checkProjectGuard({
    targetRef,
    pin,
    allowlist: [...cfg.refs, ...cli],
    allowlistSources: sources
  });
  if (cfg.error) {
    result.ok = false;
    result.errors.unshift(cfg.error);
  }
  result.pin = pin;
  return result;
}

function formatGuardRefusal(guard) {
  return [
    '',
    'REFUSED: Rumen project guard failed — nothing was changed.',
    ...guard.errors.map((e) => `  - ${e}`),
    ''
  ].join('\n');
}

// Extract the project ref a DATABASE_URL points at (direct endpoint host
// db.<ref>.supabase.co, or Shared Pooler user postgres.<ref>). null when the
// URL is not a recognizable Supabase URL.
function projectRefFromDatabaseUrl(url) {
  if (!url || typeof url !== 'string') return null;
  let u;
  try { u = new URL(url.trim().replace(/^["']|["']$/g, '')); } catch (_err) { return null; }
  const host = u.hostname.toLowerCase();
  const direct = host.match(/^db\.([a-z0-9]{20})\.supabase\.(co|in)$/);
  if (direct) return direct[1];
  if (host.endsWith('.pooler.supabase.com')) {
    let user = u.username;
    try { user = decodeURIComponent(user); } catch (_err) { /* keep raw */ }
    const m = user.match(/^[^.]+\.([a-z0-9]{20})$/);
    if (m) return m[1];
  }
  return null;
}

// ── Deployed function listing ──────────────────────────────────────────────

// Returns { ok, slugs: string[], source, error }. Fail-closed: ok=false means
// "could not verify" — callers must NOT treat that as "deployed".
async function listDeployedFunctions({
  projectRef,
  accessToken = process.env.SUPABASE_ACCESS_TOKEN,
  fetchImpl,
  cliRunner,
  allowCli = true
} = {}) {
  if (!isValidProjectRef(projectRef)) {
    return { ok: false, slugs: [], source: null, error: 'valid projectRef required' };
  }
  const errors = [];
  const fetchFn = fetchImpl || (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
  if (accessToken && typeof fetchFn === 'function') {
    try {
      const res = await fetchFn(`https://api.supabase.com/v1/projects/${projectRef}/functions`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (res && res.ok) {
        const body = await res.json();
        if (Array.isArray(body)) {
          const slugs = body
            .filter((f) => f && f.slug && (!f.status || String(f.status).toUpperCase() === 'ACTIVE'))
            .map((f) => f.slug);
          return { ok: true, slugs, source: 'management-api' };
        }
        errors.push('Management API returned a non-array body');
      } else {
        errors.push(`Management API returned HTTP ${res ? res.status : '?'}`);
      }
    } catch (err) {
      errors.push(`Management API request failed: ${err.message}`);
    }
  } else if (!accessToken) {
    errors.push('SUPABASE_ACCESS_TOKEN not set');
  }

  if (allowCli) {
    const run = cliRunner || defaultCliRunner;
    let r;
    try {
      r = run('supabase', ['functions', 'list', '--project-ref', projectRef, '--output', 'json']);
    } catch (err) {
      r = { ok: false, stderr: err.message };
    }
    if (r && r.ok) {
      try {
        const body = JSON.parse(r.stdout || '');
        if (Array.isArray(body)) {
          const slugs = body
            .filter((f) => f && (f.slug || f.name) && (!f.status || String(f.status).toUpperCase() === 'ACTIVE'))
            .map((f) => f.slug || f.name);
          return { ok: true, slugs, source: 'supabase-cli' };
        }
        errors.push('supabase functions list returned non-array JSON');
      } catch (err) {
        errors.push(`supabase functions list output was not JSON: ${err.message}`);
      }
    } else {
      errors.push(`supabase functions list failed${r && r.stderr ? `: ${String(r.stderr).trim().split('\n').pop()}` : ''}`);
    }
  }
  return { ok: false, slugs: [], source: null, error: errors.join('; ') };
}

function defaultCliRunner(bin, args) {
  const r = spawnSync(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', timeout: 60000 });
  return { ok: r.status === 0, code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Given a verification listing and the slugs we need, split into
// verified/missing. If the listing itself failed, everything is unverified.
function partitionVerified(listing, wanted) {
  if (!listing || !listing.ok) {
    return { verified: [], missing: [], unverifiable: [...wanted], error: listing && listing.error };
  }
  const have = new Set(listing.slugs);
  return {
    verified: wanted.filter((s) => have.has(s)),
    missing: wanted.filter((s) => !have.has(s)),
    unverifiable: []
  };
}

// ── Orphan cron detection ──────────────────────────────────────────────────

const FUNCTION_URL_RE = /https?:\/\/([a-z0-9]+)\.supabase\.(?:co|in)\/functions\/v1\/([A-Za-z0-9_-]+)/;
const FUNCTION_PATH_RE_G = /\/functions\/v1\/([A-Za-z0-9_-]+)/g;
const LITERAL_HOST_BEFORE_RE = /https?:\/\/([a-z0-9]+)\.supabase\.(?:co|in)$/;

// Every Edge Function target in a cron command (Codex r1 #6). A command may
// POST to several functions, and the URL may be templated, e.g.
//   url := current_setting('app.settings.supabase_url') || '/functions/v1/doctrine-scan'
// Returns [{ slug, ref, templated }]: ref is the literal project ref when the
// host is spelled out, null when the host is built at runtime (templated).
function parseCronFunctionTargets(command) {
  if (!command || typeof command !== 'string') return [];
  if (!/net\.http_post/i.test(command)) return [];
  const out = [];
  const seen = new Set();
  FUNCTION_PATH_RE_G.lastIndex = 0;
  let m;
  while ((m = FUNCTION_PATH_RE_G.exec(command)) !== null) {
    const before = command.slice(0, m.index);
    const host = before.match(LITERAL_HOST_BEFORE_RE);
    const ref = host ? host[1] : null;
    const key = `${ref || '?'}/${m[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ slug: m[1], ref, templated: !host });
  }
  return out;
}

// Back-compat: first literal target only.
function parseCronFunctionTarget(command) {
  const t = parseCronFunctionTargets(command).find((x) => x.ref);
  return t ? { ref: t.ref, slug: t.slug } : null;
}

// Inputs:
//   pgClient     — open client with .query()
//   projectRef   — this project's ref
//   listing      — result of listDeployedFunctions (or injected)
// Returns {
//   ok,            // false when cron.job itself could not be read
//   crons: [{ jobname, jobid, active, ref, slug, templated }],  // one per target
//   orphans: [{ jobname, slug, reason }],
//   unverified: [{ jobname, slug, reason }],  // could not be verified — never "healthy"
//   gateway404s: number|null,  // project-wide "function not found" 404s, 24h; null = unavailable
//   gateway404Error,           // why gateway404s is null
//   error
// }
// cron.job_run_details is deliberately NOT consulted: pg_net requests are
// async, so the cron run "succeeds" even when every POST returns 404.
async function findOrphanCrons({ pgClient, projectRef, listing }) {
  let rows;
  try {
    const r = await pgClient.query(
      "select jobid, jobname, active, command from cron.job " +
      "where command ilike '%/functions/v1/%' or command ilike '%net.http_post%' order by jobname"
    );
    rows = (r && r.rows) || [];
  } catch (err) {
    return { ok: false, crons: [], orphans: [], unverified: [], gateway404s: null, error: `cron.job unreadable: ${err.message}` };
  }
  const crons = [];
  const orphans = [];
  const unverified = [];
  for (const row of rows) {
    const command = String(row.command || '');
    const targets = parseCronFunctionTargets(command);
    if (targets.length === 0) {
      // Calls pg_net (or mentions /functions/v1/) but no parseable function
      // path — e.g. the whole URL comes from a setting. Surface, never drop.
      if (/\/functions\/v1\//i.test(command) || /supabase\.(co|in)|functions/i.test(command)) {
        unverified.push({
          jobname: row.jobname,
          slug: null,
          reason: 'calls net.http_post but the Edge Function URL could not be parsed (built at runtime?) — verify by hand'
        });
      }
      continue;
    }
    for (const t of targets) {
      crons.push({ jobname: row.jobname, jobid: row.jobid, active: row.active, ref: t.ref, slug: t.slug, templated: t.templated });
    }
  }
  const deployed = listing && listing.ok ? new Set(listing.slugs) : null;
  for (const c of crons) {
    if (c.ref && projectRef && c.ref !== projectRef) {
      orphans.push({
        jobname: c.jobname,
        slug: c.slug,
        reason: `posts to project "${c.ref}" but this database is project "${projectRef}"`
      });
      continue;
    }
    if (!deployed) {
      unverified.push({
        jobname: c.jobname,
        slug: c.slug,
        reason: `deployed-function list unavailable (${(listing && listing.error) || 'unknown'})`
      });
      continue;
    }
    if (!deployed.has(c.slug)) {
      orphans.push({
        jobname: c.jobname,
        slug: c.slug,
        reason: `function "${c.slug}" is not deployed — every run gets HTTP 404 (cron still reports "succeeded")`
      });
      continue;
    }
    if (c.templated) {
      unverified.push({
        jobname: c.jobname,
        slug: c.slug,
        reason: `"${c.slug}" is deployed here, but the URL host is built at runtime so the target project cannot be confirmed`
      });
    } else if (!projectRef) {
      unverified.push({
        jobname: c.jobname,
        slug: c.slug,
        reason: 'this database\'s project ref is unknown, so the target project cannot be confirmed'
      });
    }
  }

  // Independent signal (Codex r1 #5): reported regardless of listing success.
  // net._http_response does not record the request URL, so this is a
  // project-wide, UNATTRIBUTED count of the gateway's "function not found"
  // body, not a per-cron attribution.
  let gateway404s = null;
  let gateway404Error = null;
  try {
    const r = await pgClient.query(
      "select count(*)::int as n from net._http_response " +
      "where status_code = 404 and created > now() - interval '24 hours' " +
      "and content ilike '%function was not found%'"
    );
    gateway404s = (r && r.rows && r.rows[0] && Number(r.rows[0].n)) || 0;
  } catch (err) {
    gateway404s = null; // pg_net absent or no privilege — signal unavailable
    gateway404Error = err && err.message ? err.message : String(err);
  }

  return { ok: true, crons, orphans, unverified, gateway404s, gateway404Error };
}

// ── Cleanup SQL ─────────────────────────────────────────────────────────────

// Codex r1 #1: a Vault secret is deleted only when NO surviving cron.job
// command still references it (a renamed/custom cron, a hand-scheduled
// rumen-reinforce, ...). The check runs in the same statement, inside the
// cleanup transaction, after the unschedule — so it sees exactly the crons
// that will survive. Repeating cleanup is a no-op.
function buildCleanupSql({ includeVault = false } = {}) {
  const names = RUMEN_CRON_JOBS.map((j) => `'${j.jobname}'`).join(', ');
  const statements = [
    `select cron.unschedule(jobname) from cron.job where jobname in (${names});`
  ];
  if (includeVault) {
    statements.push(
      `delete from vault.secrets s where s.name in (${RUMEN_VAULT_SECRETS.map((n) => `'${n}'`).join(', ')}) ` +
      'and not exists (select 1 from cron.job j where strpos(j.command, s.name) > 0);'
    );
  }
  return statements;
}

// Which rumen Vault secrets are still referenced by surviving crons (run
// inside the cleanup transaction, after buildCleanupSql's statements).
const RETAINED_SECRETS_SQL =
  'select s.name, array_agg(j.jobname order by j.jobname) as jobs from vault.secrets s ' +
  'join cron.job j on strpos(j.command, s.name) > 0 where s.name = any($1::text[]) group by s.name order by s.name';

module.exports = {
  PIN_FILENAME,
  RUMEN_CRON_JOBS,
  RUMEN_VAULT_SECRETS,
  isValidProjectRef,
  findPinFile,
  readConfigAllowlist,
  normalizeRefList,
  checkProjectGuard,
  resolveProjectGuard,
  formatGuardRefusal,
  projectRefFromDatabaseUrl,
  listDeployedFunctions,
  partitionVerified,
  parseCronFunctionTarget,
  parseCronFunctionTargets,
  findOrphanCrons,
  buildCleanupSql,
  RETAINED_SECRETS_SQL
};
