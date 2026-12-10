#!/usr/bin/env node

// `termdeck init --rumen` — interactive wizard for deploying Rumen as a
// Supabase Edge Function + pg_cron schedule against the same Supabase
// project that holds the Mnestra store.
//
// Requirements checked at runtime:
//   - `supabase` CLI on PATH
//   - `deno` on PATH
//   - `~/.termdeck/secrets.env` with SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY +
//     DATABASE_URL + ANTHROPIC_API_KEY populated (run `termdeck init --mnestra` first)
//   - OPENAI_API_KEY in secrets.env is OPTIONAL: when present, Rumen's Relate
//     phase uses semantic+keyword hybrid search via OpenAI text-embedding-3-large.
//     When absent, Rumen falls back to keyword-only matching.
//
// Steps:
//   1. Preflight: which supabase, which deno, read secrets.env
//   2. Derive project ref from SUPABASE_URL; confirm with user
//   3. supabase link --project-ref <ref>
//   4. Apply rumen migration 001 via pg
//   5. supabase functions deploy rumen-tick AND graph-inference (Sprint 43 T3)
//      from a single staging dir with multi-function supabase/config.toml
//   6. supabase secrets set, ONE call per key (DATABASE_URL, ANTHROPIC_API_KEY,
//      [OPENAI_API_KEY], [GRAPH_LLM_CLASSIFY=1]) — per-secret to avoid the
//      v2.90.0 multi-arg drop documented in INSTALLER-PITFALLS.md Class J.
//   7. Test rumen-tick with a manual POST (graph-inference is cron-only)
//   8. Apply pg_cron schedule migrations 002 (rumen-tick) AND 003 (graph-inference)
//      with project ref substituted
//
// supabase-cron-fixes 2026-12-08 (INSTALLER-PITFALLS ledger #22):
//   - Project guard BEFORE anything mutates: the target ref must match a
//     `.supabase-expected-project-ref` pin (if one exists, walked up from cwd
//     or ~/.termdeck/) AND be in an explicit allowlist (config.yaml
//     rumen.allowedProjectRefs or --allow-project). --yes never bypasses it.
//   - Cron only after a VERIFIED deploy: deploy -> verify every scheduled
//     function is in the project's deployed function list -> smoke-test each
//     -> schedule. Audit-upgrade no longer creates crons in this flow.
//   - --only-functions <list> --project-ref <ref>: targeted deploy of one or
//     more bundled functions (no DB, no secrets, no schedule).
//   - --cleanup [--apply] [--include-vault] --project-ref <ref>: print (and
//     with --apply, execute after the ref is typed back) cron.unschedule for
//     every rumen job. --include-vault offers to delete a rumen Vault secret
//     only when this installer created that row (ownership mark), the scan
//     sees no consumer, and the operator types its name (Codex r4).

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

const SETUP_DIR = path.join(__dirname, '..', '..', 'server', 'src', 'setup');
const {
  prompts,
  dotenv,
  supabaseUrl: urlHelper,
  migrations,
  migrationTemplating,
  pgRunner,
  preconditions,
  auditUpgrade: auditUpgradeMod,
  rumenGuard
} = require(SETUP_DIR);

const {
  CLAUDE_MCP_PATH_CANONICAL,
  readMcpServers,
  writeMcpServers,
} = require('./mcp-config');

// Pinned fallback used only when the npm registry is unreachable. Bump this
// when you republish @jhizzard/rumen and can't (or won't) rely on `npm view`
// at deploy time. The wizard prefers the live registry answer — this value
// exists so a fully offline machine can still ship a working Edge Function.
const FALLBACK_RUMEN_VERSION = '0.3.4';

// Resolve the current published version of @jhizzard/rumen. Source of truth
// is the npm registry (because the Edge Function runtime pulls from there,
// not from local node_modules). On network failure we fall back to
// FALLBACK_RUMEN_VERSION and tell the user what happened — we don't silently
// deploy a bogus version.
function resolveRumenVersion() {
  const r = spawnSync('npm', ['view', '@jhizzard/rumen', 'version'], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000
  });
  if (r.status === 0) {
    const version = (r.stdout || '').trim();
    if (/^\d+\.\d+\.\d+/.test(version)) {
      return { version, source: 'npm registry' };
    }
    return {
      version: FALLBACK_RUMEN_VERSION,
      source: 'pinned fallback',
      warning: `npm view returned unexpected output: ${JSON.stringify(version)}`
    };
  }
  const stderr = (r.stderr || '').trim();
  return {
    version: FALLBACK_RUMEN_VERSION,
    source: 'pinned fallback',
    warning: stderr
      ? `npm view failed: ${stderr.split('\n').pop()}`
      : `npm view failed (exit ${r.status === null ? 'timeout' : r.status}) — offline?`
  };
}

const HELP = [
  '',
  'TermDeck Rumen Setup',
  '',
  'Usage: termdeck init --rumen [flags]',
  '',
  'Flags:',
  '  --help                      Print this message and exit',
  '  --yes                       Skip the Y/n confirmation prompts (NOT the project guard)',
  '  --dry-run                   Print what would run; touch nothing',
  '  --skip-schedule             Deploy the functions but do not install the pg_cron schedules',
  '  --project-ref <ref>         Explicit target project. Required with --only-functions and',
  '                              --cleanup; otherwise must equal the ref in SUPABASE_URL.',
  '  --allow-project <ref>       Add <ref> to the Rumen project allowlist for this run',
  '                              (repeatable or comma-separated). Persistent form:',
  '                              rumen.allowedProjectRefs in ~/.termdeck/config.yaml.',
  '  --only-functions <a,b>      Deploy only these bundled Edge Functions, verify they are',
  '                              listed as deployed, and stop (no DB, secrets or cron).',
  '                              Same `--use-api --no-verify-jwt` deploy and __RUMEN_VERSION__',
  '                              templating as the full wizard.',
  '  --cleanup                   Remove the Rumen cron jobs (rumen-tick, graph-inference-tick,',
  '                              doctrine-scan, rumen-inbox-promote, inbox-promote,',
  '                              rumen-extract-sweep). Dry-run by default: prints the SQL.',
  '  --apply                     With --cleanup: execute the SQL after you type the ref back.',
  '  --include-vault             With --cleanup: also offer to delete the rumen_service_role_key and',
  '                              graph_inference_service_role_key Vault secrets. One is deleted',
  '                              only if this installer created that row, nothing visible in the',
  '                              database still uses it, and you type its name. Anything else is',
  '                              kept and reported.',
  '',
  'Project guard (always on, --yes does not bypass it):',
  '  The target ref must match .supabase-expected-project-ref (walked up from the',
  '  current directory, then ~/.termdeck/) when such a pin exists, AND must be in the',
  '  allowlist (config.yaml rumen.allowedProjectRefs and/or --allow-project).',
  '',
  'doctrine-scan and ANTHROPIC_API_KEY:',
  '  doctrine-scan runs Phase A (DB-side detection) only when the project has no',
  '  ANTHROPIC_API_KEY Edge Function secret. If ANTHROPIC_API_KEY IS set on the project',
  '  (the full wizard sets it for rumen-tick), Phase B synthesis runs and sends memory',
  '  content to a cloud LLM (Anthropic). Edge Function secrets are project-wide.',
  '',
  'Examples:',
  '  termdeck init --rumen --only-functions doctrine-scan --project-ref <ref>',
  '  termdeck init --rumen --cleanup --project-ref <ref>            # prints SQL only',
  '  termdeck init --rumen --cleanup --apply --project-ref <ref>    # executes after confirm',
  '',
  'Prerequisites by mode:',
  '  full wizard (default):  Supabase CLI + Deno installed; `termdeck init --mnestra` has already',
  '                          run (reads ~/.termdeck/secrets.env: SUPABASE_URL, DATABASE_URL, keys).',
  '  --only-functions:       Supabase CLI + SUPABASE_ACCESS_TOKEN (or `supabase login`). No Deno,',
  '                          no secrets.env, no database access.',
  '  --cleanup:              DATABASE_URL in ~/.termdeck/secrets.env for the same project as',
  '                          --project-ref. No Supabase CLI or Deno needed.',
  ''
].join('\n');

function parseFlags(argv) {
  const out = {
    help: false, yes: false, dryRun: false, skipSchedule: false,
    projectRef: null, allowProjects: [], onlyFunctions: null,
    cleanup: false, apply: false, includeVault: false, errors: []
  };
  const args = argv || [];
  const takeValue = (i, name) => {
    const v = args[i + 1];
    if (v === undefined || String(v).startsWith('--')) {
      out.errors.push(`${name} requires a value`);
      return null;
    }
    return String(v);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--skip-schedule') out.skipSchedule = true;
    else if (a === '--cleanup') out.cleanup = true;
    else if (a === '--apply') out.apply = true;
    else if (a === '--include-vault') out.includeVault = true;
    else if (a === '--project-ref') { const v = takeValue(i, a); if (v !== null) { out.projectRef = v.trim(); i++; } }
    else if (a.startsWith('--project-ref=')) out.projectRef = a.slice('--project-ref='.length).trim();
    else if (a === '--allow-project') { const v = takeValue(i, a); if (v !== null) { out.allowProjects.push(...rumenGuard.normalizeRefList(v)); i++; } }
    else if (a.startsWith('--allow-project=')) out.allowProjects.push(...rumenGuard.normalizeRefList(a.slice('--allow-project='.length)));
    else if (a === '--only-functions') { const v = takeValue(i, a); if (v !== null) { out.onlyFunctions = rumenGuard.normalizeRefList(v); i++; } }
    else if (a.startsWith('--only-functions=')) out.onlyFunctions = rumenGuard.normalizeRefList(a.slice('--only-functions='.length));
  }
  if (out.onlyFunctions && out.onlyFunctions.length === 0) out.errors.push('--only-functions needs at least one function name');
  if (out.onlyFunctions && out.cleanup) out.errors.push('--only-functions and --cleanup cannot be combined');
  if ((out.apply || out.includeVault) && !out.cleanup) out.errors.push('--apply / --include-vault are only valid with --cleanup');
  if ((out.onlyFunctions || out.cleanup) && !out.projectRef) {
    out.errors.push(`${out.cleanup ? '--cleanup' : '--only-functions'} requires an explicit --project-ref <ref>`);
  }
  return out;
}

// Gather pin + allowlist and decide whether `targetRef` may be modified.
// Exposed for tests (injectable cwd/homedir/configPath/_fs).
function guardTarget({ targetRef, flags, cwd, homedir, configPath, _fs } = {}) {
  return rumenGuard.resolveProjectGuard({
    targetRef,
    cliAllow: (flags && flags.allowProjects) || [],
    cwd, homedir, configPath, _fs
  });
}

function printGuardResult(guard) {
  if (guard.ok) {
    const pinNote = guard.pin ? `pin ${guard.pin.path}` : 'no pin file found';
    process.stdout.write(`→ Project guard: ${guard.targetRef} allowed (${pinNote}; allowlisted) ✓\n`);
  } else {
    process.stderr.write(rumenGuard.formatGuardRefusal(guard) + '\n');
  }
}

function printBanner() {
  process.stdout.write(`
TermDeck Rumen Setup
────────────────────

This wizard deploys Rumen as a Supabase Edge Function with a pg_cron schedule.
Requires: Supabase CLI + Deno already installed.

Press Ctrl+C at any time to cancel.

`);
}

function step(msg) { process.stdout.write(`→ ${msg}`); }
function ok(suffix = '') { process.stdout.write(` ✓${suffix ? ' ' + suffix : ''}\n`); }
function fail(err) { process.stdout.write(` ✗\n    ${err}\n`); }

function which(bin) {
  const r = spawnSync('which', [bin], { encoding: 'utf-8' });
  if (r.status !== 0) return null;
  return (r.stdout || '').trim() || null;
}

function preflight() {
  step('Checking for supabase CLI...');
  const sb = which('supabase');
  if (!sb) {
    fail('not found on PATH');
    process.stderr.write(
      '\nInstall it first:\n' +
      '  macOS:   brew install supabase/tap/supabase\n' +
      '  other:   https://supabase.com/docs/guides/local-development/cli/getting-started\n'
    );
    return null;
  }
  ok();

  step('Checking for deno...');
  const deno = which('deno');
  if (!deno) {
    fail('not found on PATH');
    process.stderr.write(
      '\nInstall it first:\n' +
      '  macOS:   brew install deno\n' +
      '  other:   https://deno.com/#installation\n'
    );
    return null;
  }
  ok();

  step('Reading Mnestra config from ~/.termdeck/secrets.env...');
  const secrets = dotenv.readSecrets();
  const required = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'DATABASE_URL', 'ANTHROPIC_API_KEY'];
  const missing = required.filter((k) => !secrets[k]);
  if (missing.length > 0) {
    fail(`missing keys: ${missing.join(', ')}`);
    // Sprint 56 (T1 Cell 10) — distinguish "no secrets file" (current
    // message is correct: run init --mnestra to bootstrap) from "secrets
    // file exists but missing one or more keys" (current message is
    // misleading: user already ran init --mnestra; the actual cause is
    // that ANTHROPIC_API_KEY is OPTIONAL for Mnestra but REQUIRED for
    // Rumen, so a user who skipped it during init --mnestra ends up here).
    const secretsPath = path.join(os.homedir(), '.termdeck', 'secrets.env');
    const fileExists = fs.existsSync(secretsPath);
    if (fileExists) {
      process.stderr.write(
        `\n~/.termdeck/secrets.env exists but is missing the keys above.\n` +
        `${missing.includes('ANTHROPIC_API_KEY')
          ? 'Note: ANTHROPIC_API_KEY is optional for Mnestra but REQUIRED for Rumen.\n'
          : ''}` +
        `Re-run \`termdeck init --mnestra\` to add the missing keys, or edit\n` +
        `${secretsPath} directly and re-run \`termdeck init --rumen\`.\n`
      );
    } else {
      process.stderr.write(
        '\nRun `termdeck init --mnestra` first — it writes the keys this wizard needs.\n'
      );
    }
    return null;
  }
  ok();

  // Normalize DATABASE_URL for transaction-pooler usage (v0.6.6+). Users
  // whose ~/.termdeck/secrets.env was written by an earlier wizard version
  // may have a Shared Pooler URL without ?pgbouncer=true. The Edge Function
  // logs a warning when that's the case (Brad's 2026-04-26 report). Fix it
  // here in-memory before forwarding to `supabase secrets set` so the
  // Function gets a clean URL even on partial-upgrade installs. Direct
  // connections and session-mode pooler URLs are returned unchanged.
  const normalized = urlHelper.normalizeDatabaseUrl(secrets.DATABASE_URL);
  if (normalized.modified) {
    step('Detected transaction pooler URL — appending ?pgbouncer=true&connection_limit=1 for the Edge Function...');
    secrets.DATABASE_URL = normalized.url;
    ok();
  }

  // Sprint 75 T2 (part B): warn-only endpoint-shape feedback — the same
  // stored URL feeds the Edge Function secrets, so a direct-endpoint URL
  // (IPv6-only) carried over from an earlier install gets flagged here too.
  for (const line of urlHelper.directEndpointWarningLines(urlHelper.classifyDbEndpoint(secrets.DATABASE_URL))) {
    process.stdout.write(`  ${line}\n`);
  }

  // OPENAI_API_KEY is optional: when present, Rumen's Relate phase generates
  // real embeddings for semantic+keyword hybrid search. When absent, Rumen
  // falls back to keyword-only matching (still works, but loses cross-project
  // conceptual retrieval).
  if (!secrets.OPENAI_API_KEY) {
    process.stderr.write(
      '\n⚠  OPENAI_API_KEY is not set in ~/.termdeck/secrets.env.\n' +
      '   Rumen will run in keyword-only mode — for full cross-project conceptual\n' +
      '   retrieval, add OPENAI_API_KEY to secrets.env and re-run `termdeck init --rumen`.\n\n'
    );
  }

  return { supabaseBin: sb, denoBin: deno, secrets };
}

function deriveProjectRef(secrets) {
  const parsed = urlHelper.parseProjectUrl(secrets.SUPABASE_URL);
  if (!parsed.ok) {
    throw new Error(`SUPABASE_URL is not a valid Supabase project URL: ${parsed.error}`);
  }
  return parsed.projectRef;
}

// Shell out with inherited stdio so the user sees real-time supabase CLI
// output. Returns `{ ok, code }`.
function runShell(command, args, opts = {}) {
  const r = spawnSync(command, args, {
    stdio: 'inherit',
    encoding: 'utf-8',
    ...opts
  });
  return { ok: r.status === 0, code: r.status };
}

// Same but capture stdout for things we want to inspect programmatically.
function runShellCaptured(command, args, opts = {}) {
  const r = spawnSync(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf-8',
    ...opts
  });
  return { ok: r.status === 0, code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Detect the "no access token" signature in `supabase link` stderr so the
// wizard can surface a path-aware hint instead of dumping raw CLI output at
// the user. Brad hit this on 2026-04-26 00:25 UTC on MobaXterm SSH after
// v0.6.3 unblocked init --mnestra: he had no SUPABASE_ACCESS_TOKEN env var
// and `supabase login` requires a browser, which his SSH session doesn't
// have. The actionable path on a non-desktop install is always a PAT from
// the dashboard — link() now points users straight at it.
function looksLikeMissingAccessToken(stderr) {
  if (!stderr) return false;
  return /Access token not provided/i.test(stderr) ||
    /SUPABASE_ACCESS_TOKEN environment variable/i.test(stderr);
}

function printAccessTokenHint() {
  process.stderr.write(
    '\nThe Supabase CLI needs a Personal Access Token to link your project.\n' +
    'On a desktop install you can run `supabase login`, but that opens a\n' +
    'browser, so SSH/headless users should use the env-var path instead:\n' +
    '\n' +
    '  1. Generate a token: https://supabase.com/dashboard/account/tokens\n' +
    '  2. Export it in your shell:\n' +
    '       export SUPABASE_ACCESS_TOKEN=sbp_...\n' +
    '  3. Re-run: termdeck init --rumen\n' +
    '\n' +
    'TermDeck does not store this token — it only lives in your shell\n' +
    'environment for the duration of the install.\n'
  );
}

async function link(projectRef, dryRun) {
  step(`Running: supabase link --project-ref ${projectRef}...`);
  if (dryRun) { ok('(dry-run)'); return true; }
  const r = runShellCaptured('supabase', ['link', '--project-ref', projectRef]);
  if (!r.ok) {
    fail(`supabase link failed (exit ${r.code})`);
    if (r.stderr) process.stderr.write(r.stderr + '\n');
    if (looksLikeMissingAccessToken(r.stderr)) printAccessTokenHint();
    return false;
  }
  ok();
  return true;
}

async function applyRumenTables(secrets, dryRun) {
  step('Applying rumen tables migration...');
  if (dryRun) { ok('(dry-run)'); return true; }
  const files = migrations.listRumenMigrations();
  const tableFile = files.find((f) => /001.*rumen_tables/.test(path.basename(f)));
  if (!tableFile) {
    fail('bundled 001_rumen_tables.sql is missing');
    return false;
  }
  let client;
  try {
    client = await pgRunner.connect(secrets.DATABASE_URL);
  } catch (err) {
    fail(err.message);
    return false;
  }
  try {
    const result = await pgRunner.applyFile(client, tableFile);
    if (!result.ok) { fail(result.error); return false; }
    ok(`(${result.elapsedMs}ms)`);
    return true;
  } finally {
    try { await client.end(); } catch (_err) { /* ignore */ }
  }
}

// Sprint 51.5 T1 — schema-introspection audit-upgrade. Probes for missing
// mnestra schema artifacts AND missing rumen cron schedules. Runs before
// the existing init-rumen flow so the user sees what's about to be applied
// up front. Idempotent: a re-run on an up-to-date project reports
// "install up to date" and applies nothing.
//
// Brad's 2026-05-02 peer install report (INSTALLER-PITFALLS.md ledger #13)
// is the originating motivation: he upgraded npm packages but his database
// stayed frozen at first-kickstart because no installer code path diffed an
// existing install against the bundled migration set. After v1.0.1 ships,
// `npm install -g @jhizzard/termdeck@1.0.1 && termdeck init --rumen` will
// surface and apply every missing artifact in one pass.
//
// Errors are surfaced inline but do NOT abort the wizard — a single
// failing probe (e.g., pg_cron not enabled when probing for cron.job)
// shouldn't block the rest of the audit or the rest of the init flow.
// Returns { ok, blocking[], error? } (Codex r1 #2: callers act on it — the
// initial audit is advisory because the deploy step can repair RED findings,
// the post-deploy re-audit decides the exit code).
async function runRumenAudit(projectRef, secrets, dryRun, projectGuard, opts = {}) {
  step(opts.label || 'Audit-upgrade: probing for missing schema + cron artifacts...');
  if (dryRun) { ok('(dry-run)'); return { ok: true, blocking: [], dryRun: true }; }
  const connect = opts.pgConnect || pgRunner.connect;
  const audit = opts.auditUpgrade || auditUpgradeMod.auditUpgrade;
  let client;
  try {
    client = await connect(secrets.DATABASE_URL);
  } catch (err) {
    fail(err.message);
    return { ok: false, blocking: [], error: `connect failed: ${err.message}` };
  }
  try {
    // supabase-cron-fixes 2026-12-08: crons are scheduled by this wizard
    // itself, AFTER deploy + verify (deferCronApply). The audit still reports
    // a PRESENT cron whose function is missing as a RED blocking finding —
    // the deploy step below is what fixes it in this flow.
    const result = await audit({
      pgClient: client,
      projectRef,
      projectGuard,
      deferCronApply: true,
      ...(opts._listFunctions ? { _listFunctions: opts._listFunctions } : {})
    });
    const blocking = result.blocking || [];
    const auditErrors = result.errors || [];
    // Codex r2 #2: success requires the audit's own ok AND no blockers AND
    // no errors — never rebuilt from the blocker count alone.
    const auditOk = result.ok !== false && blocking.length === 0 && auditErrors.length === 0;
    for (const b of (result.blocking || [])) {
      process.stdout.write(`    ✗ RED ${b.name}: ${b.reason}\n`);
    }
    const nBlocking = (result.blocking || []).length;
    if (nBlocking === 0 && (result.applied || []).length === 0 && auditErrors.length === 0 && (result.skipped || []).length === 0) {
      if (!auditOk) {
        fail('audit reported failure (ok=false) without findings');
        return { ok: false, blocking, errors: auditErrors, error: 'audit returned ok=false' };
      }
      ok(`(install up to date — ${(result.probed || []).length} probes all present)`);
      return { ok: true, blocking, errors: auditErrors };
    }
    const applied = result.applied || [];
    const skipped = result.skipped || [];
    ok(`(probed ${(result.probed || []).length}, applied ${applied.length}, skipped ${skipped.length}, blocking ${nBlocking}, errors ${auditErrors.length})`);
    for (const name of applied) {
      process.stdout.write(`    ✓ applied ${name}\n`);
    }
    // Sprint 51.6 T3 — Bug D: surface skipped[] entries (functionSource
    // probes that detected drift but can't auto-redeploy from audit). The
    // wizard will redeploy below in the deployFunctions step, which fixes
    // the drift; this print just makes the diagnosis visible.
    for (const s of skipped) {
      process.stdout.write(`    ⊘ skipped ${s.name}: ${s.reason}\n`);
    }
    for (const e of auditErrors) {
      process.stdout.write(`    ! ${e.name}: ${e.error}\n`);
    }
    const out = { ok: auditOk, blocking, errors: auditErrors };
    if (!auditOk && result.ok === false && nBlocking === 0 && auditErrors.length === 0) out.error = 'audit returned ok=false';
    return out;
  } catch (err) {
    fail(err.message);
    return { ok: false, blocking: [], error: err.message };
  } finally {
    try { await client.end(); } catch (_err) { /* ignore */ }
  }
}

// Sprint 43 T3: rumen-tick is the only function with a `__RUMEN_VERSION__`
// placeholder (its `npm:@jhizzard/rumen@<ver>` import is rewritten at deploy
// time). graph-inference pins its own deps (`npm:postgres@3.4.4`) and is
// copied verbatim. If a future function adds a placeholder, list it here.
// Sprint 79 T3 (T4-CODEX AUDIT-FAIL 12:26 ET): doctrine-scan's wrapper
// (rumen `supabase/functions/doctrine-scan/index.ts`) imports
// `npm:@jhizzard/rumen@<ver>` the same way rumen-tick does — added here so
// `termdeck init --rumen` rewrites it to the installed version instead of
// deploying a hardcoded stale pin.
const FUNCTIONS_WITH_VERSION_PLACEHOLDER = new Set(['rumen-tick', 'doctrine-scan']);

// Sprint 51.6 T3 — `projectRef` is required and passed explicitly to every
// `supabase functions deploy` invocation as `--project-ref <ref>`. Brad's
// 2026-05-03 peer install install hit Bug C: `supabase link --project-ref`
// runs successfully (audit-upgrade probes confirm the link is live), but a
// few subprocess calls later `supabase functions deploy` errors with
// `Cannot find project ref. Have you run supabase link?` because the link
// state persists per-cwd in supabase/config.toml and the staged-functions
// directory has none. Threading --project-ref through dodges link-state
// coupling entirely. The flag is supported by supabase CLI v1.x and v2.x.
// supabase-cron-fixes 2026-12-08: `opts.only` restricts the deploy to a
// subset of bundled functions (--only-functions); `opts.runner` is a test
// seam with runShell's shape.
function deployFunctions(rumenVersion, projectRef, dryRun, opts = {}) {
  if (!projectRef || typeof projectRef !== 'string') {
    fail('deployFunctions: projectRef is required (Sprint 51.6 T3 — explicit --project-ref to dodge subprocess link-state isolation)');
    return false;
  }
  const bundled = migrations.listRumenFunctions();
  if (bundled.length === 0) {
    fail('no Rumen Edge Function source found in bundled setup or @jhizzard/rumen package');
    return false;
  }
  let fnNames = bundled;
  if (Array.isArray(opts.only)) {
    const unknown = opts.only.filter((n) => !bundled.includes(n));
    if (unknown.length > 0) {
      fail(`unknown function(s): ${unknown.join(', ')} — bundled: ${bundled.join(', ')}`);
      return false;
    }
    fnNames = bundled.filter((n) => opts.only.includes(n));
  }
  const runner = typeof opts.runner === 'function' ? opts.runner : runShell;

  step(`Staging ${fnNames.length} Edge Function(s) (${fnNames.join(', ')})...`);
  if (dryRun) { ok('(dry-run)'); return true; }

  // Stage all functions in one directory and one config.toml so a single
  // `supabase functions deploy <name>` invocation per function can share the
  // project root. This mirrors how a real Supabase repo is laid out.
  let stage;
  try {
    stage = stageRumenFunctions(rumenVersion, { only: fnNames, projectRef });
  } catch (err) {
    fail(err.message);
    return false;
  }
  if (!stage) {
    fail('could not stage Rumen Edge Function source');
    return false;
  }
  ok();

  for (const name of fnNames) {
    // Sprint 51.6 T3 — `--project-ref <ref>` explicit, dodging supabase
    // link-state subprocess isolation (Bug C, Brad's 2026-05-03 install).
    // Sprint 52 dogfood (2026-05-04): `--use-api` added because the default
    // Docker-bundler path fails on macOS when the staging dir is under
    // os.tmpdir() (= /var/folders/... on macOS, which is NOT in Docker
    // Desktop's default file-sharing allowlist). Symptom on stale supabase
    // CLI 2.75.0: `entrypoint path does not exist (supabase/functions/<name>/
    // index.ts)` even though the file IS present. `--use-api` uploads via
    // the Management API and bypasses Docker entirely. v1.0.8 fold-in.
    step(`Running: supabase functions deploy ${name} --project-ref ${projectRef} --no-verify-jwt --use-api...`);
    const r = runner('supabase', [
      'functions', 'deploy', name,
      '--project-ref', projectRef,
      '--no-verify-jwt',
      '--use-api',
    ], { cwd: stage });
    if (!r.ok) {
      fail(`deploy of ${name} failed (exit ${r.code})`);
      return false;
    }
    ok();
  }
  return true;
}

// Create a staging directory containing every bundled Rumen Edge Function:
//   <stage>/supabase/functions/<name>/{index.ts, tsconfig.json}
//   <stage>/supabase/config.toml  (one [functions.<name>] block per function)
//
// `__RUMEN_VERSION__` is substituted only in functions listed in
// FUNCTIONS_WITH_VERSION_PLACEHOLDER (currently just rumen-tick). Other
// files are copied verbatim. Returns the staging dir path or null if no
// function source could be located.
//
// supabase-cron-fixes 2026-12-08: `opts.only` stages a subset; when
// `opts.projectRef` is given (only after the project guard passed) the stage
// also gets `.supabase-expected-project-ref` + `supabase/.temp/project-ref`
// holding that ref, so a project-ref guard wrapper around the supabase CLI
// (which refuses `functions deploy` without a matching pin + link) accepts
// the staged deploy for exactly the guarded project and no other.
function stageRumenFunctions(rumenVersion, opts = {}) {
  if (!rumenVersion || !/^\d+\.\d+\.\d+/.test(rumenVersion)) {
    throw new Error(`stageRumenFunctions: invalid rumenVersion ${JSON.stringify(rumenVersion)}`);
  }
  const root = migrations.rumenFunctionsRoot();
  let fnNames = migrations.listRumenFunctions();
  if (Array.isArray(opts.only)) fnNames = fnNames.filter((n) => opts.only.includes(n));
  if (fnNames.length === 0) return null;

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'termdeck-rumen-stage-'));

  for (const name of fnNames) {
    const fnSrc = path.join(root, name);
    const fnDest = path.join(stage, 'supabase', 'functions', name);
    fs.mkdirSync(fnDest, { recursive: true });
    for (const f of fs.readdirSync(fnSrc)) {
      const srcPath = path.join(fnSrc, f);
      const destPath = path.join(fnDest, f);
      if (f === 'index.ts' && FUNCTIONS_WITH_VERSION_PLACEHOLDER.has(name)) {
        const raw = fs.readFileSync(srcPath, 'utf-8');
        if (!raw.includes('__RUMEN_VERSION__')) {
          throw new Error(
            `${name}/index.ts is missing the __RUMEN_VERSION__ placeholder — ` +
            `has someone reintroduced a hardcoded version? ` +
            `Re-run scripts/sync-rumen-functions.sh to repopulate the placeholder.`
          );
        }
        fs.writeFileSync(destPath, raw.replace(/__RUMEN_VERSION__/g, rumenVersion));
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  const fnBlocks = fnNames.map((name) => `[functions.${name}]\nverify_jwt = false\n`).join('\n');
  const configToml = `# staged by termdeck init --rumen
project_id = "termdeck-rumen-stage"

${fnBlocks}`;
  fs.writeFileSync(path.join(stage, 'supabase', 'config.toml'), configToml);

  if (opts.projectRef) {
    if (!rumenGuard.isValidProjectRef(opts.projectRef)) {
      throw new Error(`stageRumenFunctions: invalid projectRef ${JSON.stringify(opts.projectRef)}`);
    }
    fs.writeFileSync(path.join(stage, rumenGuard.PIN_FILENAME), `${opts.projectRef}\n`);
    fs.mkdirSync(path.join(stage, 'supabase', '.temp'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'supabase', '.temp', 'project-ref'), opts.projectRef);
  }

  return stage;
}

// supabase-cron-fixes 2026-12-08: verify every slug is in the project's
// deployed function list (Management API with SUPABASE_ACCESS_TOKEN, else
// `supabase functions list`). Fail-closed — "could not list" is a failure,
// never a pass. Returns { ok, verified, missing, unverifiable, error }.
async function verifyDeployed(projectRef, slugs, opts = {}) {
  step(`Verifying deployed: ${slugs.join(', ')}...`);
  const list = typeof opts.listImpl === 'function'
    ? opts.listImpl
    : () => rumenGuard.listDeployedFunctions({ projectRef });
  let listing;
  try { listing = await list(); }
  catch (err) { listing = { ok: false, slugs: [], error: err.message }; }
  const part = rumenGuard.partitionVerified(listing, slugs);
  if (part.unverifiable.length > 0) {
    fail(`could not list deployed functions (${part.error || 'unknown error'}) — refusing to treat as deployed`);
    return { ok: false, ...part };
  }
  if (part.missing.length > 0) {
    fail(`not in the deployed function list: ${part.missing.join(', ')}`);
    return { ok: false, ...part };
  }
  ok(`(${listing.source || 'listed'})`);
  return { ok: true, ...part };
}

// Sprint 51.5 T3: per-secret CLI loop. Pre-Sprint-51.5 this issued a single
// `supabase secrets set KEY1=VAL1 KEY2=VAL2 ...` call with all keys as
// positional args. Brad's 2026-05-03 4-project install pass observed
// supabase CLI v2.90.0 silently dropping some args from a multi-arg call —
// even materializing stray entries from misparsed argv (his email landed as
// a secret name). Documented as INSTALLER-PITFALLS.md Class J. The
// deterministic fix is one CLI invocation per secret, exit code checked per
// call, stderr surfaced with the failing key name. Order is preserved for
// log readability (DATABASE_URL → ANTHROPIC_API_KEY → optional → optional).
function setFunctionSecrets(secrets, dryRun, opts = {}) {
  const orderedKeys = ['DATABASE_URL', 'ANTHROPIC_API_KEY'];
  if (secrets.OPENAI_API_KEY) orderedKeys.push('OPENAI_API_KEY');
  if (secrets.GRAPH_LLM_CLASSIFY === '1') orderedKeys.push('GRAPH_LLM_CLASSIFY');

  const haveOpenAI = Boolean(secrets.OPENAI_API_KEY);
  step(`Setting function secrets per-call (${orderedKeys.join(', ')})...`);
  if (dryRun) { ok('(dry-run)'); return true; }

  // Test surface: opts.runner is an optional injected function that mimics
  // runShellCaptured((bin, args) => { ok, code, stdout, stderr }). Production
  // path passes nothing and shells out to the real supabase CLI.
  const runner = (typeof opts.runner === 'function') ? opts.runner : runShellCaptured;

  for (const key of orderedKeys) {
    const value = secrets[key];
    if (value === undefined || value === null || value === '') {
      fail(`secret ${key} missing from in-memory secrets map — wizard wiring bug`);
      return false;
    }
    const r = runner('supabase', ['secrets', 'set', `${key}=${value}`]);
    if (!r || !r.ok) {
      fail(`supabase secrets set ${key} failed (exit ${r ? r.code : 'no-result'})`);
      if (r && r.stderr) process.stderr.write(r.stderr + '\n');
      return false;
    }
  }
  const llmTag = secrets.GRAPH_LLM_CLASSIFY === '1' ? ', graph LLM classify on' : '';
  ok(`${haveOpenAI ? '(hybrid mode' : '(keyword-only mode — OPENAI_API_KEY not set'}${llmTag})`);
  return true;
}

// Sprint 51.5 T3: Build a Supabase SQL-Editor deeplink that pre-fills the
// vault.create_secret() call for one secret. Used as the fallback when
// auto-apply via pgRunner can't write to vault.secrets (permission denied,
// missing extension, etc.) AND as the manual-fix surface in any wizard text
// that previously instructed users to "click Vault in the dashboard" — the
// Vault dashboard panel was quietly removed/relocated in current Supabase
// UIs (Brad 2026-05-03 takeaway #2; INSTALLER-PITFALLS.md Class B).
//
// vault.create_secret signature is `(secret text, name text [, description text])`
// — value-then-name. Both arguments are escaped as Postgres string literals
// (single-quote doubling). The full URL is roughly:
//   https://supabase.com/dashboard/project/<ref>/sql/new?content=<encoded SQL>
// Click → SQL Editor opens with the call pre-filled → user clicks Run.
function vaultSqlEditorUrl(projectRef, secretName, secretValue) {
  if (!projectRef || typeof projectRef !== 'string') {
    throw new Error('vaultSqlEditorUrl: projectRef is required');
  }
  const value = String(secretValue == null ? '' : secretValue).replace(/'/g, "''");
  const name = String(secretName == null ? '' : secretName).replace(/'/g, "''");
  const sql = `select vault.create_secret('${value}', '${name}', '${rumenGuard.RUMEN_VAULT_OWNER_MARK}');`;
  return `https://supabase.com/dashboard/project/${projectRef}/sql/new?content=${encodeURIComponent(sql)}`;
}

// Sprint 51.5 T3: Ensure the two Vault secrets the cron schedules need are
// present, auto-creating them via the user's pg connection when possible.
//
// Required:
//   - rumen_service_role_key            (used by 002_pg_cron_schedule.sql)
//   - graph_inference_service_role_key  (used by 003_graph_inference_schedule.sql)
//
// Both keys hold the same value (`secrets.SUPABASE_SERVICE_ROLE_KEY`). Brad's
// 2026-05-02 recovery on peer install literally cloned rumen → graph_inference
// in vault.
//
// Strategy:
//   1. Open a pg connection to DATABASE_URL (same path as applyRumenTables).
//   2. Probe vault.secrets for both names. (Reads vault.secrets, NOT
//      vault.decrypted_secrets — we don't need the decrypted value, just
//      presence.)
//   3. For any missing name, call `vault.create_secret($value, $name)`.
//   4. On per-secret failure (permission denied, etc.), surface a SQL-Editor
//      deeplink the user can click; do not fail the wizard hard — the
//      preconditions audit will catch a still-missing rumen_service_role_key
//      with its own hint, and the user has the actionable URL in front of
//      them either way.
//
// Returns `{ ok, created: [...], deeplinks: [{ name, url, error }] }`.
async function ensureVaultSecrets({ projectRef, secrets, dryRun, _pgClient }) {
  const required = [
    { name: 'rumen_service_role_key', value: secrets.SUPABASE_SERVICE_ROLE_KEY },
    { name: 'graph_inference_service_role_key', value: secrets.SUPABASE_SERVICE_ROLE_KEY }
  ];

  step('Ensuring Vault secrets (rumen_service_role_key, graph_inference_service_role_key)...');
  if (dryRun) { ok('(dry-run)'); return { ok: true, created: [], deeplinks: [] }; }

  if (!secrets.SUPABASE_SERVICE_ROLE_KEY) {
    fail('SUPABASE_SERVICE_ROLE_KEY missing from in-memory secrets — preflight should have rejected');
    return { ok: false, created: [], deeplinks: [], error: 'service-role-key-missing' };
  }

  let client = _pgClient;
  let ownsClient = false;
  if (!client) {
    try {
      client = await pgRunner.connect(secrets.DATABASE_URL);
      ownsClient = true;
    } catch (err) {
      fail(err.message);
      return { ok: false, created: [], deeplinks: [], error: 'pg-connect-failed' };
    }
  }

  let existing = new Set();
  try {
    const probe = await client.query(
      'SELECT name FROM vault.secrets WHERE name = ANY($1::text[])',
      [required.map((x) => x.name)]
    );
    existing = new Set((probe.rows || []).map((r) => r.name));
  } catch (err) {
    fail(`vault.secrets probe failed: ${err.message}`);
    if (ownsClient) { try { await client.end(); } catch (_e) { /* ignore */ } }
    // Emit deeplinks for both — user can click through manually.
    const deeplinks = required.map(({ name, value }) => ({
      name,
      url: vaultSqlEditorUrl(projectRef, name, value),
      error: err.message
    }));
    printVaultDeeplinks(deeplinks);
    return { ok: false, created: [], deeplinks, error: 'vault-probe-failed' };
  }

  const missing = required.filter((x) => !existing.has(x.name));
  if (missing.length === 0) {
    if (ownsClient) { try { await client.end(); } catch (_e) { /* ignore */ } }
    ok('(both already present)');
    return { ok: true, created: [], deeplinks: [] };
  }

  const created = [];
  const deeplinks = [];
  for (const { name, value } of missing) {
    try {
      // The description marks the row as created by this installer (see rumen-guard RUMEN_VAULT_OWNER_MARK):
      // --cleanup deletes only rows that carry it.
      await client.query('SELECT vault.create_secret($1, $2, $3)', [value, name, rumenGuard.RUMEN_VAULT_OWNER_MARK]);
      created.push(name);
    } catch (err) {
      deeplinks.push({
        name,
        url: vaultSqlEditorUrl(projectRef, name, value),
        error: err && err.message ? err.message : String(err)
      });
    }
  }
  if (ownsClient) { try { await client.end(); } catch (_e) { /* ignore */ } }

  if (deeplinks.length > 0) {
    fail(`auto-created ${created.length} of ${missing.length}; ${deeplinks.length} need a manual SQL Editor click`);
    printVaultDeeplinks(deeplinks);
    return { ok: false, created, deeplinks };
  }

  ok(`(created ${created.length}: ${created.map((n) => n).join(', ')})`);
  return { ok: true, created, deeplinks: [] };
}

function printVaultDeeplinks(deeplinks) {
  process.stderr.write(
    '\nThe Supabase Vault dashboard panel has been removed in current Supabase UIs.\n' +
    'Open each link below and click Run in SQL Editor to create the secret:\n\n'
  );
  for (const d of deeplinks) {
    process.stderr.write(`  ${d.name}\n    ${d.url}\n`);
    if (d.error) process.stderr.write(`    (auto-apply error: ${d.error})\n`);
    process.stderr.write('\n');
  }
}

// Sprint 51.5 T3: Install-time prompt for the GRAPH_LLM_CLASSIFY toggle.
//
// graph-inference (the daily cron Edge Function) defaults every new edge to
// `relates_to` unless GRAPH_LLM_CLASSIFY=1 AND ANTHROPIC_API_KEY are set as
// Edge Function secrets. Pre-Sprint-51.5, no install path covered this — the
// wizard set ANTHROPIC_API_KEY (already required) but never set
// GRAPH_LLM_CLASSIFY, leaving the LLM classifier off by default. This is
// INSTALLER-PITFALLS.md Class F (default-vs-runtime asymmetry — Joshua may
// or may not have set the flag manually; new installs definitely don't).
//
// Side-effect: mutates `secrets.GRAPH_LLM_CLASSIFY` to '1' on Y-path. The
// per-secret loop in setFunctionSecrets reads that key and pushes it into
// the supabase secrets set sequence. On N-path the key is left undefined
// and the loop skips it; the wizard prints the manual flip command so the
// user can opt in later without re-running the whole wizard.
//
// --yes accepts the default (Y). --dry-run reports the plan and assumes Y.
async function promptGraphLlmClassify({ secrets, flags }) {
  const explainer =
    '\nGraph edge classification\n' +
    '─────────────────────────\n' +
    'When enabled, the daily graph-inference cron uses Claude Haiku 4.5 to label\n' +
    'each new edge with a relationship type (supersedes, contradicts, elaborates,\n' +
    'caused_by, blocks, inspired_by, cross_project_link, relates_to).\n' +
    '\n' +
    'Cost: ~$0.003 per 1k edges classified (a typical project sees a few hundred\n' +
    'new edges per day). Disabled = every edge is typed "relates_to".\n\n';

  if (flags.dryRun) {
    process.stdout.write(explainer);
    process.stdout.write('? Enable AI-classified graph edges? [Y/n] (dry-run, defaulting Y)\n');
    secrets.GRAPH_LLM_CLASSIFY = '1';
    return { enabled: true, source: 'dry-run' };
  }
  if (flags.yes) {
    process.stdout.write(explainer);
    process.stdout.write('? Enable AI-classified graph edges? [Y/n] (--yes, defaulting Y)\n');
    secrets.GRAPH_LLM_CLASSIFY = '1';
    return { enabled: true, source: '--yes' };
  }

  process.stdout.write(explainer);
  const yes = await prompts.confirm('? Enable AI-classified graph edges?', { defaultYes: true });
  if (yes) {
    secrets.GRAPH_LLM_CLASSIFY = '1';
    process.stdout.write('  → Will set GRAPH_LLM_CLASSIFY=1 + ANTHROPIC_API_KEY in Edge Function secrets.\n\n');
    return { enabled: true, source: 'prompt' };
  }
  process.stdout.write(
    '  → GRAPH_LLM_CLASSIFY left unset. Edges will default to "relates_to".\n' +
    '    To enable later: supabase secrets set GRAPH_LLM_CLASSIFY=1\n\n'
  );
  return { enabled: false, source: 'prompt' };
}

async function testFunction(projectRef, secrets, dryRun) {
  step('Testing function with a manual POST...');
  if (dryRun) { ok('(dry-run)'); return true; }

  const functionUrl = `https://${projectRef}.supabase.co/functions/v1/rumen-tick`;
  let response;
  try {
    response = await fetch(functionUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${secrets.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json'
      },
      body: '{}'
    });
  } catch (err) {
    fail(`network error: ${err.message}`);
    return false;
  }

  let body;
  try { body = await response.json(); } catch (_err) { body = {}; }

  if (response.status !== 200 || !body || body.ok !== true) {
    fail(`function returned ${response.status} — ${JSON.stringify(body).slice(0, 200)}`);
    process.stderr.write(
      '\nCheck the function logs in the Supabase dashboard: ' +
      `https://supabase.com/dashboard/project/${projectRef}/functions/rumen-tick\n`
    );
    return false;
  }

  const summary = body.summary || {};
  ok(`(job_id: ${summary.job_id || '?'}, extracted: ${summary.extracted ?? '?'}, surfaced: ${summary.insights_generated ?? summary.surfaced ?? '?'})`);
  return true;
}

// supabase-cron-fixes 2026-12-08: smoke-test a scheduled function that is
// NOT rumen-tick (graph-inference, doctrine-scan). These run real work on
// every invocation, so the bar is "the gateway routes to a deployed
// function": HTTP 404 is a hard failure; 2xx passes; a response still pending
// after `timeoutMs` passes (a missing function 404s immediately); any other
// status passes with a warning (the function exists but reported an error —
// check its logs). Returns { ok, status, note }.
async function smokeTestFunction(projectRef, secrets, slug, opts = {}) {
  step(`Smoke-testing ${slug} (must not be 404)...`);
  if (opts.dryRun) { ok('(dry-run)'); return { ok: true, status: null, note: 'dry-run' }; }
  const fetchFn = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = opts.timeoutMs || 20000;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetchFn(`https://${projectRef}.supabase.co/functions/v1/${slug}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${secrets.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json'
      },
      body: '{}',
      signal: controller ? controller.signal : undefined
    });
  } catch (err) {
    if (err && (err.name === 'AbortError' || /abort/i.test(String(err.message)))) {
      ok(`(no response within ${Math.round(timeoutMs / 1000)}s — function is running, not 404)`);
      return { ok: true, status: null, note: 'pending' };
    }
    fail(`network error: ${err && err.message ? err.message : err}`);
    return { ok: false, status: null, note: 'network-error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (response.status === 404) {
    fail(`HTTP 404 — ${slug} is not deployed on ${projectRef}; refusing to schedule its cron`);
    return { ok: false, status: 404, note: 'not-found' };
  }
  if (response.status >= 200 && response.status < 300) {
    ok(`(HTTP ${response.status})`);
    return { ok: true, status: response.status, note: 'ok' };
  }
  ok(`(HTTP ${response.status} — deployed but reported an error; check https://supabase.com/dashboard/project/${projectRef}/functions/${slug}/logs)`);
  return { ok: true, status: response.status, note: 'deployed-error' };
}

// Sprint 42 T3: bundle of cron-schedule migrations whose `<project-ref>`
// placeholder must be substituted at apply-time. Both are idempotent
// (cron.unschedule + cron.schedule), so applying in sequence is safe even
// when one was already installed. Pre-Sprint 42, only 002 was applied —
// migration 003 (graph-inference-tick) shipped bundled but unsubstituted
// and unscheduled, which is part of why Sprint 38 close-out left the
// graph-inference cron disabled.
//
// Sprint 79 T3 (seam (b), ORCH ruling): 005_doctrine_scan_schedule.sql (bundle
// name — mirrors 003_graph_inference_schedule.sql's <function>_schedule
// convention; rumen's own repo copy is migrations/005_pg_cron_doctrine_scan.sql,
// vendored here byte-identical modulo filename) adds the doctrine-scan
// schedule (daily 03:30 UTC, after graph-inference's 03:00 — density
// clustering consumes that day's memory_relationships edges). Same
// `<project-ref>` + `rumen_service_role_key` Vault-secret shape as 002/003 —
// no new secret to provision. 004_doctrine_registry.sql (the doctrine_registry
// / doctrine_jobs TABLES) is bundled alongside this but is NOT a schedule
// migration — it has no cron.schedule call, so it is applied via the same
// general migration-apply enumeration 001_rumen_tables.sql uses, not this list.
const SCHEDULE_MIGRATIONS = [
  { matcher: /002.*pg_cron/, label: '002_pg_cron_schedule (rumen-tick)', slug: 'rumen-tick' },
  { matcher: /003.*graph_inference/, label: '003_graph_inference_schedule (graph-inference-tick)', slug: 'graph-inference' },
  { matcher: /005.*doctrine_scan/, label: '005_doctrine_scan_schedule (doctrine-scan)', slug: 'doctrine-scan' }
];
const SCHEDULED_FUNCTIONS = SCHEDULE_MIGRATIONS.map((m) => m.slug);

// supabase-cron-fixes 2026-12-08: `opts.verifiedSlugs` (array) is REQUIRED
// outside dry-run — every schedule's function must have been verified
// deployed (and smoke-tested) first. A cron is never created for a function
// that is not in that set. `opts.pgConnect` is a test seam.
async function applySchedule(projectRef, secrets, dryRun, opts = {}) {
  step('Applying pg_cron schedules (rumen-tick + graph-inference-tick + doctrine-scan)...');
  if (dryRun) { ok('(dry-run)'); return true; }

  const verified = new Set(Array.isArray(opts.verifiedSlugs) ? opts.verifiedSlugs : []);
  const unverified = SCHEDULE_MIGRATIONS.filter((m) => !verified.has(m.slug)).map((m) => m.slug);
  if (unverified.length > 0) {
    fail(`refusing to schedule cron for function(s) not verified deployed: ${unverified.join(', ')}`);
    return false;
  }

  const files = migrations.listRumenMigrations();
  const planned = [];
  for (const { matcher, label } of SCHEDULE_MIGRATIONS) {
    const file = files.find((f) => matcher.test(path.basename(f)));
    if (!file) { fail(`bundled ${label} is missing`); return false; }
    planned.push({ file, label });
  }

  // Substitute the project ref into each schedule body. Both bundled
  // migrations ship with the `<project-ref>` placeholder per Rumen's
  // deploy docs; the helper also accepts `{{PROJECT_REF}}` for robustness
  // and refuses to ship an unsubstituted placeholder to the database.
  const substituted = [];
  try {
    for (const { file, label } of planned) {
      const raw = migrations.readFile(file);
      substituted.push({
        sql: migrationTemplating.applyTemplating(raw, { projectRef }),
        label
      });
    }
  } catch (err) {
    fail(err.message);
    return false;
  }

  // The shipped migrations use Supabase Vault (`vault.decrypted_secrets`)
  // to pull the service-role keys (`rumen_service_role_key` for 002 and
  // `graph_inference_service_role_key` for 003). If a key isn't stored in
  // Vault the corresponding cron call will fail at runtime. We leave that
  // as a post-install step and print a reminder below.

  let client;
  try {
    client = await (opts.pgConnect || pgRunner.connect)(secrets.DATABASE_URL);
  } catch (err) {
    fail(err.message);
    return false;
  }
  try {
    for (const { sql, label } of substituted) {
      try {
        await pgRunner.run(client, sql);
      } catch (err) {
        fail(`${label}: ${err.message}`);
        process.stderr.write(
          '\nThe schedule SQL failed — the most common cause is that pg_cron or pg_net\n' +
          'is not enabled in the Supabase project. Enable them in Dashboard → Database\n' +
          '→ Extensions, then re-run `termdeck init --rumen --skip-schedule=false`.\n'
        );
        return false;
      }
    }
    ok();
    return true;
  } finally {
    try { await client.end(); } catch (_err) { /* ignore */ }
  }
}

// Backfill SUPABASE_ACCESS_TOKEN into ~/.claude.json's Supabase MCP
// server entry. Background: the meta-installer (`@jhizzard/termdeck-stack`)
// writes `SUPABASE_ACCESS_TOKEN: 'SUPABASE_PAT_HERE'` as a literal
// placeholder when it wires the Supabase MCP entry. The user is expected
// to replace it after install. v0.6.4 unblocked the Rumen install path by
// telling users to `export SUPABASE_ACCESS_TOKEN=sbp_...` in their shell —
// but that token only got used for `supabase link`, never propagated into
// the MCP config. So Brad's Claude Code was talking to a Supabase MCP
// server with a placeholder token. Reported 2026-04-26.
//
// Sprint 36 T2: default target moved from ~/.claude/mcp.json (legacy) to
// ~/.claude.json (canonical — what Claude Code v2.1.119+ actually reads).
// Internal write goes through writeMcpServers so the ~55 unrelated
// top-level keys Claude Code stores in ~/.claude.json (oauthAccount,
// projects, installMethod, …) are preserved byte-equivalent.
//
// Idempotent and conservative:
//   - Only runs if a token is provided via env or arg
//   - Only updates when the existing value is the literal placeholder
//     'SUPABASE_PAT_HERE' — preserves any real token the user already set
//   - No-op when the file doesn't exist or has no `supabase` entry
//   - No-op (with a soft warning) when the JSON is malformed
//   - Atomic write via tmp-and-rename; mode 0600
//   - All other mcpServers entries preserved verbatim
//
// Returns one of: { status: 'updated', path }, { status: 'already-set', path },
//   { status: 'no-file' }, { status: 'no-supabase-entry', path },
//   { status: 'no-token-in-env' }, { status: 'malformed', path, error }.
function wireAccessTokenInMcpJson({ token, mcpJsonPath, _testFs } = {}) {
  const fsImpl = _testFs || fs;
  const tokenValue = token || process.env.SUPABASE_ACCESS_TOKEN;
  if (!tokenValue) return { status: 'no-token-in-env' };

  const targetPath = mcpJsonPath || CLAUDE_MCP_PATH_CANONICAL;
  if (!fsImpl.existsSync(targetPath)) return { status: 'no-file' };

  const read = readMcpServers(targetPath);
  if (read.malformed) {
    return { status: 'malformed', path: targetPath, error: read.error };
  }

  const supabaseEntry = read.servers && read.servers.supabase;
  if (!supabaseEntry || typeof supabaseEntry !== 'object') {
    return { status: 'no-supabase-entry', path: targetPath };
  }

  supabaseEntry.env = supabaseEntry.env || {};
  const current = supabaseEntry.env.SUPABASE_ACCESS_TOKEN;
  if (current === tokenValue) return { status: 'already-set', path: targetPath };
  if (current && current !== 'SUPABASE_PAT_HERE') {
    return { status: 'already-set', path: targetPath };
  }

  supabaseEntry.env.SUPABASE_ACCESS_TOKEN = tokenValue;

  // writeMcpServers re-reads `targetPath` to preserve every top-level key
  // (oauthAccount, projects, installMethod, …) that Claude Code owns. Only
  // .mcpServers gets replaced with our mutated map.
  writeMcpServers(targetPath, read.servers);

  return { status: 'updated', path: targetPath };
}

function printNextSteps(projectRef, vaultResult, llmResult, skipSchedule) {
  const rumenTickUrl = `https://${projectRef}.supabase.co/functions/v1/rumen-tick`;
  const graphInferenceUrl = `https://${projectRef}.supabase.co/functions/v1/graph-inference`;
  const now = new Date();
  // Round up to the next 15-minute mark so the hint is accurate.
  const next = new Date(now.getTime());
  next.setUTCMinutes(Math.ceil((now.getUTCMinutes() + 1) / 15) * 15, 0, 0);

  const vaultLine = (vaultResult && vaultResult.ok)
    ? '  Vault secrets: rumen_service_role_key + graph_inference_service_role_key in place.'
    : '  Vault secrets: open the SQL Editor URLs above and click Run for any deeplinks shown.';

  const llmLine = llmResult && llmResult.enabled
    ? '  Graph edges: classified by Claude Haiku 4.5 (GRAPH_LLM_CLASSIFY=1).'
    : '  Graph edges: untyped (relates_to). To enable: supabase secrets set GRAPH_LLM_CLASSIFY=1';

  // Sprint 56 (T1 Cell 12) — when --skip-schedule was passed, the cron
  // schedule wasn't applied. Don't print "first run" or the cron-cadence
  // claim — there is no scheduled first run. Show the function URL so
  // the user knows what to manually invoke instead.
  const rumenLine = skipSchedule
    ? `  rumen-tick        cron NOT scheduled (--skip-schedule). Manual fire only.`
    : `  rumen-tick        every 15 min — first run: ${next.toISOString().replace(/\.\d+Z$/, 'Z')}`;
  const graphLine = skipSchedule
    ? `  graph-inference   cron NOT scheduled (--skip-schedule). Manual fire only.`
    : `  graph-inference   daily at 03:00 UTC (Sprint 42 cron)`;

  process.stdout.write(`
Rumen is deployed.

Edge Functions:
${rumenLine}
                    ${rumenTickUrl}
${graphLine}
                    ${graphInferenceUrl}

Next steps:
${vaultLine}
${llmLine}
  Monitor rumen jobs: psql "$DATABASE_URL" -c "SELECT * FROM rumen_jobs ORDER BY started_at DESC LIMIT 5"
  Rumen surfaces insights in rumen_insights (read-only — nothing auto-writes them into
  memory_items). Recurring cross-project lessons can be elevated to ratified, recallable
  doctrine via 'termdeck doctrine list|ratify' (Sprint 79).
  graph-inference fills memory_relationships edges nightly (cosine similarity ≥ 0.85).
  TermDeck's Flashback will surface cross-project patterns automatically.
`);
}

// ── --only-functions: targeted deploy ──────────────────────────────────────
// Deploy just the named bundled functions to an explicit, guarded project,
// then verify each one is listed as deployed. Touches no database, sets no
// Edge Function secrets, schedules nothing. Needs only the supabase CLI +
// SUPABASE_ACCESS_TOKEN (or `supabase login`) — not secrets.env.
async function runOnlyFunctions(flags, deps = {}) {
  const projectRef = flags.projectRef;
  const guard = (deps.guardTarget || guardTarget)({ targetRef: projectRef, flags });
  printGuardResult(guard);
  if (!guard.ok) return 12;

  const bundled = migrations.listRumenFunctions();
  const unknown = flags.onlyFunctions.filter((n) => !bundled.includes(n));
  if (unknown.length > 0) {
    process.stderr.write(`\n[init --rumen] unknown function(s): ${unknown.join(', ')}. Bundled: ${bundled.join(', ')}\n`);
    return 3;
  }

  if (flags.onlyFunctions.includes('doctrine-scan')) {
    process.stdout.write(
      '\n  Note (doctrine-scan): it runs Phase A (DB-side detection) only unless the project has an\n' +
      '  ANTHROPIC_API_KEY Edge Function secret. If that secret is set (project-wide — the full wizard\n' +
      '  sets it for rumen-tick), Phase B synthesis sends memory content to a cloud LLM (Anthropic).\n' +
      '  This command does not set or change any secret. Check with: supabase secrets list --project-ref ' + projectRef + '\n\n'
    );
  }

  if (!flags.yes && !flags.dryRun) {
    const go = await (deps.confirm || prompts.confirm)(`? Deploy ${flags.onlyFunctions.join(', ')} to project ${projectRef}?`);
    if (!go) { process.stdout.write('Cancelled.\n'); return 0; }
  }

  const resolved = (deps.resolveRumenVersion || resolveRumenVersion)();
  process.stdout.write(`→ Using rumen version: ${resolved.version} (from ${resolved.source})\n`);
  if (resolved.warning) process.stderr.write(`  ! ${resolved.warning}\n`);

  if (!deployFunctions(resolved.version, projectRef, flags.dryRun, { only: flags.onlyFunctions, runner: deps.runner })) return 6;
  if (flags.dryRun) {
    process.stdout.write('→ (dry-run) would verify the deployed function list. Nothing was deployed.\n');
    return 0;
  }
  const v = await verifyDeployed(projectRef, flags.onlyFunctions, { listImpl: deps.listImpl });
  if (!v.ok) return 13;
  process.stdout.write(
    `\nDeployed + verified: ${flags.onlyFunctions.join(', ')} on ${projectRef}.\n` +
    'No cron was created or changed. Existing crons for these functions will reach them on their next run.\n'
  );
  return 0;
}

// ── --cleanup: remove rumen crons (+ optional Vault secrets) ───────────────
async function runCleanup(flags, deps = {}) {
  const projectRef = flags.projectRef;
  const guard = (deps.guardTarget || guardTarget)({ targetRef: projectRef, flags });
  printGuardResult(guard);
  if (!guard.ok) return 12;

  const secrets = deps.secrets || dotenv.readSecrets();
  const dbUrl = secrets.DATABASE_URL;
  if (!dbUrl) {
    process.stderr.write('\n[init --rumen --cleanup] DATABASE_URL missing from ~/.termdeck/secrets.env — cannot connect.\n');
    return 2;
  }
  // Codex r2 #3: same driver-semantics identity check as the wizard.
  const dbCheck = checkDatabaseIdentity(dbUrl, projectRef, '--project-ref');
  if (!dbCheck.ok) {
    process.stderr.write(`\n${dbCheck.message}\n`);
    return 12;
  }

  const statements = rumenGuard.buildCleanupSql();
  process.stdout.write(`\nCleanup SQL for project ${projectRef} (exact statements):\n\n`);
  for (const st of statements) process.stdout.write(`  ${st}\n`);
  process.stdout.write('\n');
  if (flags.includeVault) {
    process.stdout.write(
      'Vault secrets (--include-vault). A secret is deleted only when ALL of these hold:\n' +
      `  1. this installer created that exact row (its description is '${rumenGuard.RUMEN_VAULT_OWNER_MARK}');\n` +
      '  2. the scan below sees nothing in this database that still uses it;\n' +
      '  3. you type that secret\'s name when asked.\n' +
      'The scan is advisory. It can show that something uses a secret. It cannot show that nothing does\n' +
      '(another application, or a lookup built at run time, is invisible to it). A secret with the same\n' +
      'name that this installer did not create is always kept.\n\n' +
      'Read-only scan, run after the crons are unscheduled:\n\n' +
      `  ${rumenGuard.VAULT_CANDIDATES_SQL}\n\n` +
      'Delete, once per secret you confirm ($1 = its id, $2 = its name):\n\n' +
      `  ${rumenGuard.VAULT_DELETE_OWNED_SQL}\n\n`
    );
  }

  if (!flags.apply || flags.dryRun) {
    process.stdout.write('Dry run (default) — nothing executed. Re-run with --apply to execute.\n');
    return 0;
  }

  const ask = deps.ask || prompts.ask;
  const typed = await ask(`Type the project ref (${projectRef}) to execute the SQL above: `);
  if (String(typed || '').trim() !== projectRef) {
    process.stdout.write('Ref did not match — cancelled, nothing executed.\n');
    return 0;
  }

  let client;
  try {
    client = await (deps.pgConnect || pgRunner.connect)(dbUrl);
  } catch (err) {
    process.stderr.write(`\n[init --rumen --cleanup] connect failed: ${err.message}\n`);
    return 2;
  }
  let inTransaction = false;
  const rollback = async () => {
    if (!inTransaction) return;
    inTransaction = false;
    try { await client.query('rollback'); } catch (rbErr) { process.stderr.write(`[init --rumen --cleanup] rollback failed: ${rbErr.message}\n`); }
  };
  try {
    // Vault, step 1: look, change nothing. The crons are unscheduled inside a
    // transaction that is rolled back, so the scan sees the database as it will
    // be after cleanup (the rumen crons themselves read these secrets).
    const kept = [];   // { name, why }
    const confirmed = []; // { id, name } the operator typed back
    if (flags.includeVault) {
      await client.query('begin'); inTransaction = true;
      for (const st of statements) await client.query(st);
      const found = await client.query(rumenGuard.VAULT_CANDIDATES_SQL);
      await rollback();
      for (const row of (found && found.rows) || []) {
        const consumers = Array.isArray(row.consumers) ? row.consumers : [];
        if (consumers.length > 0) {
          kept.push({ name: row.name, why: `still used (or possibly used) by ${consumers.join(', ')}. Remove those consumers first if the secret should go.` });
        } else if (row.owned !== true) {
          kept.push({
            name: row.name,
            why: 'this installer did not create it (no ownership mark), so it is not ours to delete. ' +
              'The scan found no user of it in this database, which does not show that nothing uses it. ' +
              `If you are sure it is unused, delete it yourself: delete from vault.secrets where id = '${row.id}';`
          });
        } else {
          process.stdout.write(
            `\nVault secret ${row.name} (id ${row.id}) was created by this installer, and the scan found nothing in this database that uses it.\n` +
            'The scan cannot see users outside this database. Deleting a credential cannot be undone.\n'
          );
          const answer = await ask(`Type the secret name (${row.name}) to delete it, or press Enter to keep it: `);
          if (String(answer || '').trim() === row.name) confirmed.push({ id: row.id, name: row.name });
          else kept.push({ name: row.name, why: 'you chose to keep it.' });
        }
      }
    }

    await client.query('begin'); inTransaction = true;
    for (const st of statements) await client.query(st);
    const deleted = [];
    for (const c of confirmed) {
      // Re-checked by the statement itself: still marked as ours, still no visible consumer.
      const gone = await client.query(rumenGuard.VAULT_DELETE_OWNED_SQL, [c.id, c.name]);
      if (gone && Array.isArray(gone.rows) && gone.rows.length === 1) deleted.push(c.name);
      else kept.push({ name: c.name, why: 'it changed after the scan (a consumer appeared, or the row is no longer marked as ours).' });
    }
    await client.query('commit'); inTransaction = false;
    for (const k of kept) process.stdout.write(`  ⊘ kept Vault secret ${k.name}: ${k.why}\n`);
    for (const name of deleted) process.stdout.write(`  ✓ deleted Vault secret ${name} (created by this installer, confirmed by you)\n`);
    const left = await client.query(
      'select jobname from cron.job where jobname = any($1::text[])',
      [rumenGuard.RUMEN_CRON_JOBS.map((j) => j.jobname)]
    );
    const remaining = ((left && left.rows) || []).map((r) => r.jobname);
    if (remaining.length > 0) {
      process.stderr.write(`\n[init --rumen --cleanup] still present after cleanup: ${remaining.join(', ')}\n`);
      return 14;
    }
    const vaultNote = !flags.includeVault
      ? ''
      : ` (Vault secrets deleted: ${deleted.length ? deleted.join(', ') : 'none'}; kept: ${kept.length ? [...new Set(kept.map((k) => k.name))].join(', ') : 'none'})`;
    process.stdout.write(`✓ Rumen cron jobs removed from ${projectRef}${vaultNote}.\n`);
    return 0;
  } catch (err) {
    await rollback();
    process.stderr.write(`\n[init --rumen --cleanup] failed, rolled back: ${err.message}\n`);
    return 14;
  } finally {
    try { await client.end(); } catch (_err) { /* ignore */ }
  }
}

// Codex r1 #4: the wizard writes tables, Vault secrets and crons through
// DATABASE_URL, so its project must be PROVEN equal to the guarded ref.
// An unrecognizable host is refused (fail closed), not waved through.
function checkDatabaseIdentity(databaseUrl, projectRef, source = 'SUPABASE_URL') {
  const id = rumenGuard.databaseIdentity(databaseUrl);
  const dbRef = id.ref;
  if (!dbRef) {
    return {
      ok: false,
      dbRef: null,
      message:
        `REFUSED: cannot tell which Supabase project DATABASE_URL points at (${id.reason || 'unknown'}; expected the direct host ` +
        `db.<ref>.supabase.co or a Shared Pooler URL with user postgres.<ref>). The guard verified project ` +
        `"${projectRef}" from ${source}, but database/Vault/cron writes go through DATABASE_URL. ` +
        'Nothing was changed. Use the direct or pooler connection string from the project dashboard.'
    };
  }
  if (dbRef !== projectRef) {
    return {
      ok: false,
      dbRef,
      message:
        `REFUSED: DATABASE_URL points at project "${dbRef}" but ${source} is project "${projectRef}". ` +
        'The wizard would write tables/crons into one project and deploy functions to another. Nothing was changed.'
    };
  }
  return { ok: true, dbRef };
}

// Wizard tail: verify -> smoke -> schedule (unless --skip-schedule), then a
// post-deploy re-audit whose RED findings decide the exit code (Codex r1 #2).
// The re-audit runs with --skip-schedule too, so an existing cron whose
// function is still missing/unverifiable never ends in "success".
// Exit 15 = unresolved RED audit findings. deps are test seams.
async function finishInstall({ flags, projectRef, secrets, guard }, deps = {}) {
  const d = {
    verifyDeployed,
    smokeTestFunction,
    applySchedule,
    verifyRumenOutcomes: (a) => preconditions.verifyRumenOutcomes(a),
    printVerifyReport: (v, k) => preconditions.printVerifyReport(v, k),
    runRumenAudit,
    ...deps
  };
  if (!flags.skipSchedule) {
    // supabase-cron-fixes 2026-12-08: deploy -> verify -> smoke -> schedule.
    // Every function that gets a cron must be in the deployed function list
    // and answer something other than 404 before its cron is created.
    let verifiedSlugs = [];
    if (!flags.dryRun) {
      const v = await d.verifyDeployed(projectRef, SCHEDULED_FUNCTIONS);
      if (!v.ok) return 13;
      for (const slug of SCHEDULED_FUNCTIONS.filter((x) => x !== 'rumen-tick')) {
        const smoke = await d.smokeTestFunction(projectRef, secrets, slug);
        if (!smoke.ok) return 8;
      }
      verifiedSlugs = v.verified;
    }
    if (!(await d.applySchedule(projectRef, secrets, flags.dryRun, { verifiedSlugs }))) return 9;
    // v0.6.9: post-write outcome verification. Confirms cron.job has the
    // active rumen-tick row. Doesn't poll for the first 15-min tick — that's
    // too long for an interactive wizard — but tells the user the exact
    // query to run after waiting if they want firing-confirmation.
    if (!flags.dryRun) {
      const verify = await d.verifyRumenOutcomes({ secrets });
      d.printVerifyReport(verify, 'rumen');
      if (!verify.ok) return 11;
    }
  } else {
    process.stdout.write('→ Skipping pg_cron schedule (per --skip-schedule) ✓\n');
  }

  if (!flags.dryRun) {
    const after = await d.runRumenAudit(projectRef, secrets, false, guard, {
      label: 'Re-audit after deploy: checking every rumen cron has a verified function...'
    });
    const blocking = (after && after.blocking) || [];
    const auditErrors = (after && after.errors) || [];
    if (!after || after.ok !== true || blocking.length > 0 || auditErrors.length > 0) {
      const what = [
        blocking.length ? `${blocking.length} blocking` : '',
        auditErrors.length ? `${auditErrors.length} error(s): ${auditErrors.map((e) => e.name).join(', ')}` : '',
        after && after.error ? after.error : ''
      ].filter(Boolean).join('; ') || 'audit failed';
      process.stderr.write(
        `\n[init --rumen] unresolved RED audit findings (${what}) — ` +
        'the install is NOT complete. Fix the items above (or remove orphan crons with --cleanup) and re-run.\n'
      );
      return 15;
    }
  }
  return 0;
}

async function main(argv) {
  const flags = parseFlags(argv || []);
  if (flags.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (flags.errors.length > 0) {
    process.stderr.write(`\n[init --rumen] ${flags.errors.join('; ')}\nRun \`termdeck init --rumen --help\` for usage.\n`);
    return 3;
  }
  if (flags.projectRef && !rumenGuard.isValidProjectRef(flags.projectRef)) {
    process.stderr.write(`\n[init --rumen] --project-ref ${JSON.stringify(flags.projectRef)} is not a valid 20-character Supabase project ref.\n`);
    return 3;
  }
  if (flags.onlyFunctions) return runOnlyFunctions(flags);
  if (flags.cleanup) return runCleanup(flags);

  printBanner();

  const pf = preflight();
  if (!pf) return 2;
  const { secrets } = pf;

  let projectRef;
  try {
    projectRef = deriveProjectRef(secrets);
    process.stdout.write(`→ Deriving project ref from SUPABASE_URL... ✓ ${projectRef}\n`);
  } catch (err) {
    process.stderr.write(`\n[init --rumen] ${err.message}\n`);
    return 3;
  }

  // supabase-cron-fixes 2026-12-08 — hard project guard, BEFORE any write.
  // --yes skips the Y/n prompt below, never this.
  if (flags.projectRef && flags.projectRef !== projectRef) {
    process.stderr.write(
      `\nREFUSED: --project-ref "${flags.projectRef}" does not match SUPABASE_URL's project "${projectRef}" ` +
      '(~/.termdeck/secrets.env). Nothing was changed.\n'
    );
    return 12;
  }
  const dbCheck = checkDatabaseIdentity(secrets.DATABASE_URL, projectRef);
  if (!dbCheck.ok) {
    process.stderr.write(`\n${dbCheck.message}\n`);
    return 12;
  }
  const guard = guardTarget({ targetRef: projectRef, flags });
  printGuardResult(guard);
  if (!guard.ok) return 12;

  if (!flags.yes) {
    // Sprint 56 (T1 Cell 13b) — dry-run-aware annotation parity. The
    // graph-classify confirm at line 696-698 already prints "(dry-run,
    // defaulting Y)" when flags.dryRun is set; this prompt didn't, leaving
    // users unsure whether they were authorizing a real deploy or a no-op
    // simulation. Match the same shape: print the prompt with the dry-run
    // annotation, auto-progress without blocking on user input in dry-run.
    if (flags.dryRun) {
      process.stdout.write(`? Proceed with deploy to project ${projectRef}? [Y/n] (dry-run, defaulting Y)\n`);
    } else {
      const go = await prompts.confirm(`? Proceed with deploy to project ${projectRef}?`);
      if (!go) {
        process.stdout.write('Cancelled.\n');
        return 0;
      }
    }
  }

  // Sprint 51.5 T3: ensure both Vault secrets are present BEFORE the
  // precondition audit (which checks vault.decrypted_secrets for
  // rumen_service_role_key). Auto-applies via pgRunner; on permission
  // failure prints SQL-Editor deeplinks and lets the audit's own hint
  // catch the still-missing secret. The Vault dashboard panel was quietly
  // removed in current Supabase UIs (Brad 2026-05-03 takeaway #2;
  // INSTALLER-PITFALLS.md Class B), which is why we no longer instruct
  // users to "click Vault."
  let vaultResult = { ok: true, created: [], deeplinks: [] };
  if (!flags.dryRun) {
    vaultResult = await ensureVaultSecrets({ projectRef, secrets, dryRun: false });
    // Continue regardless — preconditions audit will catch a still-missing
    // secret with its own hint, and the user already has the deeplinks if
    // any auto-apply failed.
  }

  // v0.6.9: front-loaded precondition audit. Runs BEFORE link so we don't
  // create state (function deploy, function secrets, schedule SQL) that the
  // user would have to manually clean up if a precondition is missing. Every
  // gap is reported in one pass with actionable hints. The audit class — env
  // tokens, pg extensions, Vault secret — covers the v0.6.4 / v0.6.6 / v0.6.7
  // / v0.6.9-equivalent failure modes that previously surfaced one-per-patch.
  if (!flags.dryRun) {
    const audit = await preconditions.auditRumenPreconditions({ secrets, env: process.env });
    preconditions.printAuditReport(audit, 'rumen');
    if (!audit.ok) return 10;
  }

  if (!(await link(projectRef, flags.dryRun))) return 4;

  // Backfill SUPABASE_ACCESS_TOKEN into ~/.claude.json now that
  // `supabase link` succeeded (the token is verified-real). The
  // meta-installer wrote a literal 'SUPABASE_PAT_HERE' placeholder
  // there during Tier 4 install — this closes that loop.
  if (!flags.dryRun) {
    const r = wireAccessTokenInMcpJson();
    if (r.status === 'updated') {
      step(`Backfilled SUPABASE_ACCESS_TOKEN into ${r.path}...`);
      ok();
    } else if (r.status === 'malformed') {
      process.stderr.write(
        `\n  ! ${r.path} is not valid JSON — skipping token backfill (${r.error}).\n` +
        `    Update the supabase mcpServers entry manually if Claude Code's Supabase MCP is misbehaving.\n\n`
      );
    }
    // Other statuses (no-file, no-supabase-entry, no-token-in-env,
    // already-set) are silent — they're all expected paths.
  }

  // Sprint 51.5 T1 — audit-upgrade BEFORE the rest of the flow. Surfaces
  // and applies any drift between the bundled artifact set and what's
  // actually live on the user's project. Non-blocking on failure (probe
  // errors get logged inline; main flow continues).
  if (!flags.dryRun) {
    const initialAudit = await runRumenAudit(projectRef, secrets, flags.dryRun, guard);
    if (initialAudit.blocking.length > 0 || !initialAudit.ok) {
      process.stdout.write('    → RED findings are re-checked after the deploy step; the install fails if any remain.\n');
    }
  }

  if (!(await applyRumenTables(secrets, flags.dryRun))) return 5;

  step('Resolving @jhizzard/rumen version from npm registry...');
  const resolved = resolveRumenVersion();
  ok();
  process.stdout.write(`→ Using rumen version: ${resolved.version} (from ${resolved.source})\n`);
  if (resolved.warning) {
    process.stderr.write(`  ! ${resolved.warning}\n`);
    process.stderr.write(`  ! falling back to pinned FALLBACK_RUMEN_VERSION=${FALLBACK_RUMEN_VERSION}\n`);
  }

  if (!deployFunctions(resolved.version, projectRef, flags.dryRun)) return 6;

  // Sprint 51.5 T3: install-time prompt for AI edge classification. Sets
  // secrets.GRAPH_LLM_CLASSIFY in-memory; the per-secret loop below picks
  // it up. On --yes / --dry-run defaults to enabled (Y).
  const llmResult = await promptGraphLlmClassify({ secrets, flags });

  if (!setFunctionSecrets(secrets, flags.dryRun)) return 7;
  if (!(await testFunction(projectRef, secrets, flags.dryRun))) return 8;
  const finished = await finishInstall({ flags, projectRef, secrets, guard });
  if (finished !== 0) return finished;
  printNextSteps(projectRef, vaultResult, llmResult, flags.skipSchedule);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code || 0))
    .catch((err) => {
      process.stderr.write(`\n[init --rumen] unexpected error: ${err && err.stack || err}\n`);
      process.exit(1);
    });
}

module.exports = main;
// Test surface — kept on the same export object so the regression suite can
// pin the access-token detection without spawning a real `supabase` binary.
module.exports._looksLikeMissingAccessToken = looksLikeMissingAccessToken;
module.exports._wireAccessTokenInMcpJson = wireAccessTokenInMcpJson;
// Sprint 43 T3: stage helper exposed so init-rumen-deploy.test.js can pin
// the multi-function staging contract without shelling out to `supabase`.
module.exports._stageRumenFunctions = stageRumenFunctions;
// Sprint 51.6 T3 — exported for tests/init-rumen-project-ref.test.js so the
// --project-ref invariant can be asserted without spawning a real shell.
module.exports._deployFunctions = deployFunctions;
// Sprint 51.5 T3: per-secret CLI loop, Vault SQL-Editor URL builder, and
// Vault-secret ensure helper exposed for tests/init-rumen-secrets-per-call,
// init-rumen-graph-llm, and init-rumen-vault-deeplinks.
module.exports._setFunctionSecrets = setFunctionSecrets;
module.exports._vaultSqlEditorUrl = vaultSqlEditorUrl;
module.exports._ensureVaultSecrets = ensureVaultSecrets;
module.exports._promptGraphLlmClassify = promptGraphLlmClassify;
// supabase-cron-fixes 2026-12-08 test surface.
module.exports._parseFlags = parseFlags;
module.exports._HELP = HELP;
module.exports._guardTarget = guardTarget;
module.exports._verifyDeployed = verifyDeployed;
module.exports._smokeTestFunction = smokeTestFunction;
module.exports._applySchedule = applySchedule;
module.exports._runOnlyFunctions = runOnlyFunctions;
module.exports._runCleanup = runCleanup;
module.exports._SCHEDULED_FUNCTIONS = SCHEDULED_FUNCTIONS;
module.exports._finishInstall = finishInstall;
module.exports._checkDatabaseIdentity = checkDatabaseIdentity;
module.exports._runRumenAudit = runRumenAudit;
