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

// Codex r2 #3: identity comes from the EFFECTIVE connection parameters as
// node-postgres resolves them (pg.Client.connectionParameters — the same
// parser pg-runner's connect() uses), not from URL.hostname/username. Query
// strings can override the destination (?host=, ?user=, ?port=, ...), so any
// destination/identity override is refused outright, and the effective host
// and user must agree with each other.
const DESTINATION_OVERRIDE_PARAMS = ['host', 'hostaddr', 'port', 'user', 'service', 'servicefile', 'dbname'];

function cleanDbUrl(url) {
  return String(url).trim().replace(/^["']|["']$/g, '');
}

function effectiveConnectionParams(url, { _pg } = {}) {
  let pg = _pg;
  if (!pg) {
    try { pg = require('pg'); } catch (err) { return { error: `pg module unavailable: ${err.message}` }; }
  }
  try {
    const c = new pg.Client({ connectionString: url });
    const p = c.connectionParameters || {};
    return { host: p.host, user: p.user, port: p.port, database: p.database };
  } catch (err) {
    return { error: `unparseable connection string: ${err.message}` };
  }
}

// Returns { ref, host, user, reason }. ref is null whenever the target
// project cannot be established with certainty; reason says why.
function databaseIdentity(url, opts = {}) {
  if (!url || typeof url !== 'string' || !url.trim()) return { ref: null, reason: 'DATABASE_URL is empty' };
  const raw = cleanDbUrl(url);
  let u;
  try { u = new URL(raw); } catch (_err) { return { ref: null, reason: 'DATABASE_URL is not a URL' }; }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return { ref: null, reason: `unsupported scheme ${u.protocol}` };
  const overrides = [...new Set([...u.searchParams.keys()].map((k) => k.toLowerCase()))]
    .filter((k) => DESTINATION_OVERRIDE_PARAMS.includes(k));
  if (overrides.length) {
    return { ref: null, reason: `DATABASE_URL query string overrides the connection destination/identity (${overrides.join(', ')}) — refusing; remove the override` };
  }
  const eff = effectiveConnectionParams(raw, opts);
  if (eff.error) return { ref: null, reason: eff.error };
  const host = String(eff.host || '').toLowerCase();
  const user = String(eff.user || '');
  if (!host || host.startsWith('/')) return { ref: null, host, user, reason: `effective host "${host || '(none)'}" is not a Supabase endpoint` };
  // The literal URL host must be the effective host (no driver-side rewrite).
  if (u.hostname.toLowerCase() !== host) {
    return { ref: null, host, user, reason: `URL host "${u.hostname}" differs from the effective host "${host}"` };
  }
  const direct = host.match(/^db\.([a-z0-9]{20})\.supabase\.(co|in)$/);
  const userRef = (user.match(/^[^.]+\.([a-z0-9]{20})$/) || [])[1] || null;
  if (direct) {
    if (userRef && userRef !== direct[1]) {
      return { ref: null, host, user, reason: `host is project "${direct[1]}" but user names project "${userRef}"` };
    }
    return { ref: direct[1], host, user };
  }
  if (/^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host)) {
    if (userRef) return { ref: userRef, host, user };
    return { ref: null, host, user, reason: 'Shared Pooler URL without a postgres.<ref> user' };
  }
  return { ref: null, host, user, reason: `effective host "${host}" is not a recognizable Supabase endpoint` };
}

// Back-compat wrapper: the project ref, or null when it cannot be established.
function projectRefFromDatabaseUrl(url, opts) {
  return databaseIdentity(url, opts).ref;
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

const HTTP_CALL_RE_G = /\bhttp_(post|get|delete|put|patch)\s*\(/gi; // pg_net net.http_* and pgsql-http http_*
const LITERAL_URL_RE_G = /'(https?:\/\/[^']*)'/gi;

// Codex r1 #6 / r2 #4: parse a cron command per HTTP call. Each
// [net.]http_{post,get,delete,put,patch}( call is one segment (up to the next).
// A segment is
//   - one or more Edge Function targets when it contains /functions/v1/<slug>
//     (literal host → ref; host built at runtime → ref null, templated),
//   - positively classified as non-Edge-Function only when it contains a
//     literal http(s) URL and no /functions/v1/ path,
//   - otherwise UNRESOLVED (whole URL computed at runtime, e.g.
//     url := current_setting('app.fn_url')) — never silently dropped.
// Returns { calls, targets: [{ slug, ref, templated }], unresolved, external }.
function parseCronHttpCalls(command) {
  const out = { calls: 0, targets: [], unresolved: 0, external: 0 };
  if (!command || typeof command !== 'string') return out;
  const starts = [];
  HTTP_CALL_RE_G.lastIndex = 0;
  let m;
  while ((m = HTTP_CALL_RE_G.exec(command)) !== null) starts.push(m.index);
  out.calls = starts.length;
  const seen = new Set();
  for (let i = 0; i < starts.length; i++) {
    const seg = command.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : command.length);
    let found = 0;
    FUNCTION_PATH_RE_G.lastIndex = 0;
    let f;
    while ((f = FUNCTION_PATH_RE_G.exec(seg)) !== null) {
      found++;
      const host = seg.slice(0, f.index).match(LITERAL_HOST_BEFORE_RE);
      const ref = host ? host[1] : null;
      const key = `${ref || '?'}/${f[1]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.targets.push({ slug: f[1], ref, templated: !host });
    }
    if (found > 0) continue;
    LITERAL_URL_RE_G.lastIndex = 0;
    if (LITERAL_URL_RE_G.test(seg)) out.external++;
    else out.unresolved++;
  }
  return out;
}

// Every Edge Function target in a cron command (see parseCronHttpCalls).
function parseCronFunctionTargets(command) {
  return parseCronHttpCalls(command).targets;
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
      "where command ilike '%/functions/v1/%' or command ~* 'http_(post|get|delete|put|patch)\\s*\\(' order by jobname"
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
    const parsed = parseCronHttpCalls(command);
    for (const t of parsed.targets) {
      crons.push({ jobname: row.jobname, jobid: row.jobid, active: row.active, ref: t.ref, slug: t.slug, templated: t.templated });
    }
    if (parsed.calls === 0) {
      // Mentions an Edge Function path but no recognizable HTTP call (e.g. a
      // wrapper function): cannot be classified → UNKNOWN, never dropped.
      unverified.push({
        jobname: row.jobname,
        slug: null,
        reason: 'mentions /functions/v1/ but makes no recognizable http_* call (wrapper function?) — verify by hand'
      });
      continue;
    }
    if (parsed.unresolved > 0) {
      // Whole URL built at runtime: cannot be classified, so it is UNKNOWN.
      unverified.push({
        jobname: row.jobname,
        slug: null,
        reason: `${parsed.unresolved} pg_net call(s) whose URL is computed at runtime could not be resolved — may target an Edge Function; verify by hand`
      });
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

// Vault retention (Codex r1 #1, r2 #1). A rumen Vault secret is deleted
// only when nothing that survives the unschedule can still consume it:
//   (a) a cron.job command naming it by NAME or by its UUID (id),
//   (b) a user function body (outside system/extension schemas) naming it by
//       name or id — a cron may call a wrapper function,
//   (c) CONSERVATIVE: any surviving cron that reads Vault but references no
//       existing Vault secret by literal name or id (dynamic lookup) — its
//       consumer cannot be resolved, so every rumen secret is retained.
// The same CTE drives the DELETE and the retained-secret report, and both
// run inside the cleanup transaction after the unschedule. Repeat = no-op.
const VAULT_SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'vault', 'pgsodium', 'pgsodium_masks', 'cron', 'net', 'extensions', 'graphql', 'graphql_public', 'realtime', 'supabase_functions', 'storage', 'auth'];

function vaultRetentionCte() {
  const names = RUMEN_VAULT_SECRETS.map((n) => `'${n}'`).join(', ');
  const sys = VAULT_SYSTEM_SCHEMAS.map((n) => `'${n}'`).join(', ');
  return (
    'with cand as (select s.id, s.name from vault.secrets s where s.name in (' + names + ')), ' +
    'unresolved as (select j.jobname from cron.job j ' +
      "where j.command ~* '(vault|decrypted_secret)' " +
      'and not exists (select 1 from vault.secrets s2 where strpos(j.command, s2.name) > 0 ' +
      'or strpos(lower(j.command), lower(s2.id::text)) > 0)), ' +
    'consumers as (' +
      "select c.name, 'cron ' || j.jobname || ' (by name or id)' as consumer from cand c join cron.job j " +
        'on strpos(j.command, c.name) > 0 or strpos(lower(j.command), lower(c.id::text)) > 0 ' +
      'union all ' +
      "select c.name, 'cron ' || u.jobname || ' (reads Vault, secret not resolvable)' from cand c cross join unresolved u " +
      'union all ' +
      "select c.name, 'function ' || n.nspname || '.' || p.proname || ' (by name or id)' from cand c " +
        'join pg_proc p on strpos(p.prosrc, c.name) > 0 or strpos(lower(p.prosrc), lower(c.id::text)) > 0 ' +
        'join pg_namespace n on n.oid = p.pronamespace where n.nspname not in (' + sys + ')' +
    ') '
  );
}

function buildCleanupSql({ includeVault = false } = {}) {
  const names = RUMEN_CRON_JOBS.map((j) => `'${j.jobname}'`).join(', ');
  const statements = [
    `select cron.unschedule(jobname) from cron.job where jobname in (${names});`
  ];
  if (includeVault) {
    statements.push(
      vaultRetentionCte() +
      'delete from vault.secrets s where s.id in (select id from cand) and s.name not in (select name from consumers);'
    );
  }
  return statements;
}

// Rumen Vault secrets kept by the retention rule, with their consumers.
const RETAINED_SECRETS_SQL =
  vaultRetentionCte() +
  'select name, array_agg(distinct consumer order by consumer) as jobs from consumers group by name order by name';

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
  databaseIdentity,
  DESTINATION_OVERRIDE_PARAMS,
  listDeployedFunctions,
  partitionVerified,
  parseCronFunctionTarget,
  parseCronFunctionTargets,
  parseCronHttpCalls,
  findOrphanCrons,
  buildCleanupSql,
  RETAINED_SECRETS_SQL
};
