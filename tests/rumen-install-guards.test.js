// supabase-cron-fixes 2026-12-08 — INSTALLER-PITFALLS ledger #22 / Class P.
//
// Pins the five installer hardenings:
//   1. Project guard (pin file + allowlist, --yes never bypasses) on the
//      wizard, the upgrade path (audit-upgrade), --only-functions, --cleanup.
//   2. Cron only after a verified deploy (applySchedule + audit-upgrade);
//      present-cron-missing-function is RED/blocking; every scheduled
//      function is smoke-tested for 404.
//   3. Orphan-cron detection (rumen-guard.findOrphanCrons + health.js check)
//      that never reads cron.job_run_details.
//   4. --cleanup: dry-run default, exact SQL, typed-ref confirm.
//   5. --only-functions + --project-ref targeted deploy.
//
// Every network / CLI / DB touch is injected. Nothing here talks to
// supabase.co or spawns the supabase CLI.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const SETUP_DIR = path.join(repoRoot, 'packages', 'server', 'src', 'setup');
const guard = require(path.join(SETUP_DIR, 'rumen-guard.js'));
const { auditUpgrade, PROBES } = require(path.join(SETUP_DIR, 'audit-upgrade.js'));
const initRumen = require(path.join(repoRoot, 'packages', 'cli', 'src', 'init-rumen.js'));
const health = require(path.join(repoRoot, 'packages', 'server', 'src', 'health.js'));

const REF_A = 'aaaaaaaaaaaaaaaaaaaa';
const REF_B = 'bbbbbbbbbbbbbbbbbbbb';

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Silence wizard step output during a call; return what was written.
async function quiet(fn) {
  const out = []; const err = [];
  const ow = process.stdout.write; const ew = process.stderr.write;
  // Only capture string chunks (what the wizard writes). The node:test
  // child-process reporter writes serialized Buffers to stdout — those must
  // pass through or concurrently-finishing test results are lost.
  process.stdout.write = function (c, ...rest) {
    if (typeof c !== 'string') return ow.call(process.stdout, c, ...rest);
    out.push(c); return true;
  };
  process.stderr.write = function (c, ...rest) {
    if (typeof c !== 'string') return ew.call(process.stderr, c, ...rest);
    err.push(c); return true;
  };
  try {
    const value = await fn();
    return { value, out: out.join(''), err: err.join('') };
  } finally {
    process.stdout.write = ow; process.stderr.write = ew;
  }
}

// Fake guard environment: isolated cwd + home, optional pin + config.
function guardEnv({ pinRef, pinWhere = 'cwd', allowed } = {}) {
  const home = tmpdir('rg-home-');
  const cwd = tmpdir('rg-cwd-');
  fs.mkdirSync(path.join(home, '.termdeck'), { recursive: true });
  if (pinRef !== undefined) {
    const dir = pinWhere === 'home' ? path.join(home, '.termdeck') : cwd;
    fs.writeFileSync(path.join(dir, guard.PIN_FILENAME), `${pinRef}\n`);
  }
  if (allowed !== undefined) {
    fs.writeFileSync(path.join(home, '.termdeck', 'config.yaml'),
      `rumen:\n  allowedProjectRefs:\n${allowed.map((r) => `    - ${r}`).join('\n')}\n`);
  }
  return { home, cwd };
}

// ── 1. Project guard ────────────────────────────────────────────────────────

test('guard: no allowlist → refused even with no pin (fail closed)', () => {
  const env = guardEnv({});
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cwd: env.cwd, homedir: env.home });
  assert.equal(g.ok, false);
  assert.match(g.errors.join('\n'), /not in the Rumen project allowlist/);
  assert.match(g.errors.join('\n'), /--yes does NOT bypass/);
});

test('guard: allowlisted in config.yaml, no pin → allowed', () => {
  const env = guardEnv({ allowed: [REF_A] });
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cwd: env.cwd, homedir: env.home });
  assert.equal(g.ok, true, g.errors.join('\n'));
});

test('guard: --allow-project adds to allowlist', () => {
  const env = guardEnv({});
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cliAllow: [REF_A], cwd: env.cwd, homedir: env.home });
  assert.equal(g.ok, true);
});

test('guard: pin mismatch refuses even when allowlisted, error names BOTH refs', () => {
  const env = guardEnv({ pinRef: REF_B, allowed: [REF_A] });
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cwd: env.cwd, homedir: env.home });
  assert.equal(g.ok, false);
  const msg = g.errors.join('\n');
  assert.match(msg, new RegExp(REF_A));
  assert.match(msg, new RegExp(REF_B));
  assert.match(msg, /pin mismatch/);
});

test('guard: pin is found walking up from a nested cwd', () => {
  const env = guardEnv({ pinRef: REF_A, allowed: [REF_A] });
  const nested = path.join(env.cwd, 'x', 'y');
  fs.mkdirSync(nested, { recursive: true });
  const pin = guard.findPinFile({ cwd: nested, homedir: env.home });
  assert.equal(pin.ref, REF_A);
  assert.equal(guard.resolveProjectGuard({ targetRef: REF_A, cwd: nested, homedir: env.home }).ok, true);
});

test('guard: ~/.termdeck pin is used when cwd has none', () => {
  const env = guardEnv({ pinRef: REF_B, pinWhere: 'home', allowed: [REF_A, REF_B] });
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cwd: env.cwd, homedir: env.home });
  assert.equal(g.ok, false);
  assert.match(g.errors.join('\n'), /pin mismatch/);
});

test('guard: invalid ref and malformed config fail closed', () => {
  assert.equal(guard.checkProjectGuard({ targetRef: 'nope', allowlist: ['nope'] }).ok, false);
  const env = guardEnv({});
  fs.writeFileSync(path.join(env.home, '.termdeck', 'config.yaml'), 'rumen: [unclosed');
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cliAllow: [REF_A], cwd: env.cwd, homedir: env.home });
  assert.equal(g.ok, false);
  assert.match(g.errors[0], /could not parse/);
});

test('projectRefFromDatabaseUrl: direct + shared pooler shapes', () => {
  assert.equal(guard.projectRefFromDatabaseUrl(`postgresql://postgres:x@db.${REF_A}.supabase.co:5432/postgres`), REF_A);
  assert.equal(guard.projectRefFromDatabaseUrl(`postgresql://postgres.${REF_B}:x@aws-0-us-east-1.pooler.supabase.com:6543/postgres`), REF_B);
  assert.equal(guard.projectRefFromDatabaseUrl('postgresql://u:p@localhost:5432/db'), null);
});

// ── init-rumen flag parsing ─────────────────────────────────────────────────

test('parseFlags: new flags parse; --cleanup / --only-functions require --project-ref', () => {
  const f = initRumen._parseFlags(['--only-functions', 'doctrine-scan,graph-inference', '--project-ref', REF_A, '--allow-project', `${REF_A},${REF_B}`, '--yes']);
  assert.deepEqual(f.onlyFunctions, ['doctrine-scan', 'graph-inference']);
  assert.equal(f.projectRef, REF_A);
  assert.deepEqual(f.allowProjects, [REF_A, REF_B]);
  assert.equal(f.yes, true);
  assert.deepEqual(f.errors, []);

  assert.match(initRumen._parseFlags(['--cleanup']).errors.join(), /requires an explicit --project-ref/);
  assert.match(initRumen._parseFlags(['--only-functions', 'x']).errors.join(), /requires an explicit --project-ref/);
  assert.match(initRumen._parseFlags(['--apply', '--project-ref', REF_A]).errors.join(), /only valid with --cleanup/);
  assert.match(initRumen._parseFlags(['--cleanup', '--only-functions', 'x', '--project-ref', REF_A]).errors.join(), /cannot be combined/);
});

test('HELP documents the guard, the new flags and the doctrine-scan cloud-LLM caveat', () => {
  const h = initRumen._HELP;
  for (const flag of ['--project-ref', '--allow-project', '--only-functions', '--cleanup', '--apply', '--include-vault']) {
    assert.ok(h.includes(flag), `HELP should mention ${flag}`);
  }
  assert.match(h, /--yes does not bypass it/);
  assert.match(h, /Phase A/);
  assert.match(h, /cloud LLM/);
});

// ── 5. --only-functions ─────────────────────────────────────────────────────

test('--only-functions: guard failure refuses before any deploy, even with --yes', async () => {
  let ran = 0;
  const flags = initRumen._parseFlags(['--only-functions', 'doctrine-scan', '--project-ref', REF_A, '--yes']);
  const { value } = await quiet(() => initRumen._runOnlyFunctions(flags, {
    guardTarget: () => ({ ok: false, targetRef: REF_A, errors: ['not allowlisted'] }),
    runner: () => { ran++; return { ok: true, code: 0 }; }
  }));
  assert.equal(value, 12);
  assert.equal(ran, 0);
});

test('--only-functions: deploys ONLY the named function with --project-ref/--no-verify-jwt/--use-api, templated, then verifies', async () => {
  const calls = [];
  let stageDir = null;
  const flags = initRumen._parseFlags(['--only-functions', 'doctrine-scan', '--project-ref', REF_A, '--yes']);
  const { value, out } = await quiet(() => initRumen._runOnlyFunctions(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [], pin: null }),
    resolveRumenVersion: () => ({ version: '0.13.0', source: 'test' }),
    runner: (bin, args, opts) => { calls.push({ bin, args }); stageDir = opts.cwd; return { ok: true, code: 0 }; },
    listImpl: async () => ({ ok: true, slugs: ['rumen-tick', 'graph-inference', 'doctrine-scan'], source: 'test' })
  }));
  assert.equal(value, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['functions', 'deploy', 'doctrine-scan', '--project-ref', REF_A, '--no-verify-jwt', '--use-api']);
  const staged = fs.readFileSync(path.join(stageDir, 'supabase', 'functions', 'doctrine-scan', 'index.ts'), 'utf-8');
  assert.match(staged, /npm:@jhizzard\/rumen@0\.13\.0/);
  assert.doesNotMatch(staged, /__RUMEN_VERSION__/);
  assert.deepEqual(fs.readdirSync(path.join(stageDir, 'supabase', 'functions')), ['doctrine-scan']);
  // Stage carries a pin + link for exactly the guarded ref.
  assert.equal(fs.readFileSync(path.join(stageDir, guard.PIN_FILENAME), 'utf-8').trim(), REF_A);
  assert.equal(fs.readFileSync(path.join(stageDir, 'supabase', '.temp', 'project-ref'), 'utf-8').trim(), REF_A);
  assert.match(out, /Phase A/);
  assert.match(out, /cloud LLM/);
  assert.match(out, /No cron was created/);
});

test('--only-functions: deployed but not in function list → non-zero (fail closed)', async () => {
  const flags = initRumen._parseFlags(['--only-functions', 'doctrine-scan', '--project-ref', REF_A, '--yes']);
  const { value } = await quiet(() => initRumen._runOnlyFunctions(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    resolveRumenVersion: () => ({ version: '0.13.0', source: 'test' }),
    runner: () => ({ ok: true, code: 0 }),
    listImpl: async () => ({ ok: false, slugs: [], error: 'SUPABASE_ACCESS_TOKEN not set' })
  }));
  assert.equal(value, 13);
});

test('--only-functions: unknown function name rejected before deploy', async () => {
  let ran = 0;
  const flags = initRumen._parseFlags(['--only-functions', 'nope', '--project-ref', REF_A, '--yes']);
  const { value } = await quiet(() => initRumen._runOnlyFunctions(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    runner: () => { ran++; return { ok: true }; }
  }));
  assert.equal(value, 3);
  assert.equal(ran, 0);
});

// ── 2. Cron only after verified deploy ──────────────────────────────────────

test('applySchedule: refuses (no DB connect) when any scheduled function is unverified', async () => {
  let connected = 0;
  const { value, out } = await quiet(() => initRumen._applySchedule(REF_A, { DATABASE_URL: 'x' }, false, {
    verifiedSlugs: ['rumen-tick', 'graph-inference'],
    pgConnect: async () => { connected++; return { query: async () => ({ rows: [] }), end: async () => {} }; }
  }));
  assert.equal(value, false);
  assert.equal(connected, 0);
  assert.match(out, /doctrine-scan/);
});

test('applySchedule: no verifiedSlugs at all → refuses (default is fail closed)', async () => {
  const { value } = await quiet(() => initRumen._applySchedule(REF_A, { DATABASE_URL: 'x' }, false));
  assert.equal(value, false);
});

test('applySchedule: all verified → schedules with real ref substituted', async () => {
  const sqls = [];
  const { value } = await quiet(() => initRumen._applySchedule(REF_A, { DATABASE_URL: 'x' }, false, {
    verifiedSlugs: initRumen._SCHEDULED_FUNCTIONS,
    pgConnect: async () => ({ query: async (sql) => { sqls.push(sql); return { rows: [] }; }, end: async () => {} })
  }));
  assert.equal(value, true);
  assert.equal(sqls.length, 3);
  for (const sql of sqls) {
    assert.ok(sql.includes(`${REF_A}.supabase.co`));
    assert.ok(!sql.includes('<project-ref>'));
  }
});

test('SCHEDULED_FUNCTIONS covers rumen-tick, graph-inference AND doctrine-scan', () => {
  assert.deepEqual([...initRumen._SCHEDULED_FUNCTIONS].sort(), ['doctrine-scan', 'graph-inference', 'rumen-tick']);
});

test('smokeTestFunction: 404 fails; 200 passes; 500 passes as deployed-error; timeout passes as pending', async () => {
  const mk = (status) => async () => ({ status });
  const s = { SUPABASE_SERVICE_ROLE_KEY: 'k' };
  assert.equal((await quiet(() => initRumen._smokeTestFunction(REF_A, s, 'doctrine-scan', { fetchImpl: mk(404) }))).value.ok, false);
  assert.equal((await quiet(() => initRumen._smokeTestFunction(REF_A, s, 'doctrine-scan', { fetchImpl: mk(200) }))).value.ok, true);
  const r500 = (await quiet(() => initRumen._smokeTestFunction(REF_A, s, 'graph-inference', { fetchImpl: mk(500) }))).value;
  assert.equal(r500.ok, true);
  assert.equal(r500.note, 'deployed-error');
  const hang = (_url, opts) => new Promise((_res, rej) => {
    opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
  });
  const pend = (await quiet(() => initRumen._smokeTestFunction(REF_A, s, 'graph-inference', { fetchImpl: hang, timeoutMs: 20 }))).value;
  assert.equal(pend.ok, true);
  assert.equal(pend.note, 'pending');
});

test('verifyDeployed: missing slug and unlistable project both fail', async () => {
  const missing = (await quiet(() => initRumen._verifyDeployed(REF_A, ['rumen-tick', 'doctrine-scan'], {
    listImpl: async () => ({ ok: true, slugs: ['rumen-tick'], source: 'test' })
  }))).value;
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ['doctrine-scan']);
  const unl = (await quiet(() => initRumen._verifyDeployed(REF_A, ['rumen-tick'], {
    listImpl: async () => ({ ok: false, slugs: [], error: 'boom' })
  }))).value;
  assert.equal(unl.ok, false);
});

// ── 2b. audit-upgrade (upgrade path) ───────────────────────────────────────

const CRON_PROBES = PROBES.filter((p) => p.cronFor);
const DOCTRINE_TABLES = PROBES.find((p) => p.migrationFile === '004_doctrine_registry.sql');
const mockMig = {
  listMnestraMigrations: () => [],
  listRumenMigrations: () => ['/m/002_pg_cron_schedule.sql', '/m/003_graph_inference_schedule.sql', '/m/004_doctrine_registry.sql', '/m/005_doctrine_scan_schedule.sql'],
  readFile: (f) => `select 'apply ${path.basename(f)} https://<project-ref>.supabase.co';`
};
function cronClient(presentJobs) {
  const applied = [];
  return {
    applied,
    async query(sql) {
      const m = sql.match(/jobname = '([^']+)'/);
      if (m && sql.includes('select 1 as present')) return { rows: presentJobs.includes(m[1]) ? [{ present: 1 }] : [] };
      if (sql.includes('information_schema.tables')) return { rows: [] };
      applied.push(sql);
      return { rows: [] };
    }
  };
}

test('cron probes are tagged with the function they call', () => {
  assert.deepEqual(CRON_PROBES.map((p) => p.cronFor), ['rumen-tick', 'graph-inference', 'doctrine-scan']);
});

test('audit-upgrade: PRESENT cron whose function is NOT deployed is RED blocking (the jizzard-brain doctrine-scan case)', async () => {
  const r = await auditUpgrade({
    pgClient: cronClient(['rumen-tick', 'graph-inference-tick', 'doctrine-scan']),
    projectRef: REF_A, probes: CRON_PROBES, _migrations: mockMig,
    projectGuard: { ok: true, errors: [] },
    _listFunctions: async () => ({ ok: true, slugs: ['rumen-tick', 'graph-inference'] })
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.blocking.map((b) => b.name), ['doctrine-scan cron schedule']);
  assert.match(r.blocking[0].reason, /NOT deployed/);
  assert.match(r.blocking[0].reason, /--only-functions doctrine-scan/);
  assert.equal(r.skipped.length, 0, 'must not be a yellow skipped[] hint');
});

test('audit-upgrade: ABSENT cron + function not deployed → NOT applied, blocking', async () => {
  const client = cronClient(['rumen-tick', 'graph-inference-tick']);
  const r = await auditUpgrade({
    pgClient: client, projectRef: REF_A, probes: CRON_PROBES, _migrations: mockMig,
    projectGuard: { ok: true, errors: [] },
    _listFunctions: async () => ({ ok: true, slugs: ['rumen-tick', 'graph-inference'] })
  });
  assert.deepEqual(r.applied, []);
  assert.equal(client.applied.length, 0, 'no cron SQL may run');
  assert.match(r.blocking[0].reason, /not deployed/);
});

test('audit-upgrade: ABSENT cron + function list unavailable → NOT applied (fail closed)', async () => {
  const client = cronClient([]);
  const r = await auditUpgrade({
    pgClient: client, projectRef: REF_A, probes: CRON_PROBES, _migrations: mockMig,
    projectGuard: { ok: true, errors: [] },
    _listFunctions: async () => ({ ok: false, slugs: [], error: 'no token' })
  });
  assert.equal(client.applied.length, 0);
  assert.equal(r.blocking.length, 3);
});

test('audit-upgrade: ABSENT cron + function deployed + guard ok → applied with ref substituted', async () => {
  const client = cronClient(['rumen-tick', 'graph-inference-tick']);
  const r = await auditUpgrade({
    pgClient: client, projectRef: REF_A, probes: CRON_PROBES, _migrations: mockMig,
    projectGuard: { ok: true, errors: [] },
    _listFunctions: async () => ({ ok: true, slugs: ['rumen-tick', 'graph-inference', 'doctrine-scan'] })
  });
  assert.deepEqual(r.applied, ['doctrine-scan cron schedule']);
  assert.equal(r.ok, true);
  assert.ok(client.applied[0].includes(`${REF_A}.supabase.co`));
});

test('audit-upgrade: guard missing/failed → NO rumen apply (tables or crons); mnestra unaffected', async () => {
  const client = cronClient([]);
  const r = await auditUpgrade({
    pgClient: client, projectRef: REF_A, probes: [DOCTRINE_TABLES, ...CRON_PROBES], _migrations: mockMig,
    _listFunctions: async () => ({ ok: true, slugs: ['rumen-tick', 'graph-inference', 'doctrine-scan'] })
  });
  assert.equal(client.applied.length, 0);
  assert.equal(r.blocking.length, 4);
  assert.match(r.blocking[0].reason, /project guard/);

  const r2 = await auditUpgrade({
    pgClient: cronClient([]), projectRef: REF_A, probes: [DOCTRINE_TABLES], _migrations: mockMig,
    projectGuard: { ok: false, errors: ['pin mismatch: x vs y'] }
  });
  assert.match(r2.blocking[0].reason, /pin mismatch/);
});

test('audit-upgrade: deferCronApply (full wizard) skips absent crons silently but still flags present orphans', async () => {
  const client = cronClient(['doctrine-scan']);
  const r = await auditUpgrade({
    pgClient: client, projectRef: REF_A, probes: CRON_PROBES, _migrations: mockMig,
    projectGuard: { ok: true, errors: [] }, deferCronApply: true,
    _listFunctions: async () => ({ ok: true, slugs: ['rumen-tick'] })
  });
  assert.equal(client.applied.length, 0);
  assert.deepEqual(r.blocking.map((b) => b.name), ['doctrine-scan cron schedule']);
});

// ── 3. Orphan-cron detection ───────────────────────────────────────────────

const cronRow = (jobname, ref, slug) => ({
  jobid: 1, jobname, active: true,
  command: `SELECT net.http_post(url := 'https://${ref}.supabase.co/functions/v1/${slug}', headers := '{}'::jsonb)`
});

function orphanClient(rows, { n404 = 0, runDetailsThrows = true } = {}) {
  const seen = [];
  return {
    seen,
    async query(sql) {
      seen.push(sql);
      if (/job_run_details/.test(sql)) {
        if (runDetailsThrows) throw new Error('must not read cron.job_run_details');
        return { rows: [] };
      }
      if (sql.includes('from cron.job')) return { rows };
      if (sql.includes('net._http_response')) return { rows: [{ n: n404 }] };
      return { rows: [] };
    }
  };
}

test('findOrphanCrons: undeployed slug is an orphan; deployed is not; job_run_details never read', async () => {
  const client = orphanClient([
    cronRow('rumen-tick', REF_A, 'rumen-tick'),
    cronRow('doctrine-scan', REF_A, 'doctrine-scan')
  ]);
  const r = await guard.findOrphanCrons({ pgClient: client, projectRef: REF_A, listing: { ok: true, slugs: ['rumen-tick'] } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.orphans.map((o) => o.jobname), ['doctrine-scan']);
  assert.ok(!client.seen.some((q) => /job_run_details/.test(q)));
});

test('findOrphanCrons: Structural/aetheria shape (0 functions deployed) → both crons orphaned', async () => {
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([cronRow('rumen-tick', REF_A, 'rumen-tick'), cronRow('graph-inference-tick', REF_A, 'graph-inference')], { n404: 95 }),
    projectRef: REF_A,
    listing: { ok: true, slugs: ['generate-advisory'] }
  });
  assert.equal(r.orphans.length, 2);
  assert.equal(r.gateway404s, 95);
});

test('findOrphanCrons: cron pointing at another project is an orphan', async () => {
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([cronRow('rumen-tick', REF_B, 'rumen-tick')]),
    projectRef: REF_A, listing: { ok: true, slugs: ['rumen-tick'] }
  });
  assert.match(r.orphans[0].reason, /posts to project/);
});

test('findOrphanCrons: no function list → unverified (not silently healthy) + 404 count', async () => {
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([cronRow('rumen-tick', REF_A, 'rumen-tick')], { n404: 3 }),
    projectRef: REF_A, listing: { ok: false, slugs: [], error: 'no token' }
  });
  assert.equal(r.unverified.length, 1);
  assert.equal(r.gateway404s, 3);
});

test('health: rumen-orphan-crons is a WARN check that names the orphan and the fix', async () => {
  health._resetCache();
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([cronRow('doctrine-scan', REF_A, 'doctrine-scan')]),
    projectRef: REF_A, listing: { ok: true, slugs: ['rumen-tick'] }
  });
  const c = await health._checkOrphanCrons({}, { _orphanCronProbe: async () => r });
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /doctrine-scan/);
  assert.match(c.detail, /--only-functions/);
  assert.match(c.detail, /--cleanup/);
  assert.ok(!health.REQUIRED_CHECKS.has('rumen-orphan-crons'));

  const clean = await health._checkOrphanCrons({}, { _orphanCronProbe: async () => ({ ok: true, crons: [], orphans: [], unverified: [], gateway404s: 0 }) });
  assert.equal(clean.status, 'pass');

  const unver = await health._checkOrphanCrons({}, { _orphanCronProbe: async () => ({ ok: true, crons: [], orphans: [], unverified: [{ jobname: 'rumen-tick', slug: 'rumen-tick' }], gateway404s: 12 }) });
  assert.equal(unver.status, 'warn');
  assert.match(unver.detail, /12 "function not found"/);
});

test('health: getFullHealth includes rumen-orphan-crons and the outer catch fence works', async () => {
  health._resetCache();
  const report = await health.getFullHealth({}, {
    refresh: true,
    _pgClient: { query: async () => ({ rows: [{ ok: 1, active: true }] }) },
    _rumenPoolProbe: async () => ({ ok: true }),
    _doctrineJobsProbe: async () => ({ ok: true }),
    _doctrineProposedProbe: async () => ({ ok: true }),
    _orphanCronProbe: async () => ({ ok: true, crons: [], orphans: [], unverified: [], gateway404s: 0 }),
    _throwIn: 'rumen-orphan-crons'
  });
  const c = report.checks.find((x) => x.name === 'rumen-orphan-crons');
  assert.ok(c);
  assert.equal(c.status, 'warn');
  assert.ok(c.category);
  health._resetCache();
});

// ── 4. --cleanup ────────────────────────────────────────────────────────────

test('buildCleanupSql: every bundled rumen job name; vault only on request', () => {
  const base = guard.buildCleanupSql();
  assert.equal(base.length, 1);
  for (const j of ['rumen-tick', 'graph-inference-tick', 'doctrine-scan', 'rumen-inbox-promote', 'inbox-promote', 'rumen-extract-sweep']) {
    assert.ok(base[0].includes(`'${j}'`), j);
  }
  // Vault is never part of the cron statements, whatever is asked for: a secret is deleted
  // only by VAULT_DELETE_OWNED_SQL, one confirmed row at a time.
  assert.deepEqual(guard.buildCleanupSql({ includeVault: true }), base);
  assert.ok(!/vault/i.test(base[0]));
  for (const sql of [guard.VAULT_CANDIDATES_SQL, guard.VAULT_DELETE_OWNED_SQL]) {
    assert.match(sql, /rumen_service_role_key/);
    assert.match(sql, /graph_inference_service_role_key/);
    assert.ok(sql.includes(`'${guard.RUMEN_VAULT_OWNER_MARK}'`), 'ownership mark');
  }
  assert.ok(!/delete/i.test(guard.VAULT_CANDIDATES_SQL), 'the scan is read only');
  assert.match(guard.VAULT_DELETE_OWNED_SQL, /s\.id = \$1::uuid and s\.name = \$2/);
  assert.match(guard.VAULT_DELETE_OWNED_SQL, /s\.id in \(select id from cand where owned\)/);
  assert.match(guard.VAULT_DELETE_OWNED_SQL, /s\.name not in \(select name from consumers\)/);
});

test('every RUMEN_CRON_JOBS entry matches a cron.schedule/unschedule name in the bundled migrations', () => {
  const dir = path.join(SETUP_DIR, 'rumen', 'migrations');
  const all = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf-8')).join('\n');
  for (const j of guard.RUMEN_CRON_JOBS) {
    assert.ok(all.includes(`'${j.jobname}'`), `${j.jobname} not found in bundled migrations`);
  }
});

const dbUrlFor = (ref) => `postgresql://postgres.${ref}:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres`;

test('--cleanup: default is dry-run — prints exact SQL, never connects', async () => {
  let connected = 0;
  const flags = initRumen._parseFlags(['--cleanup', '--project-ref', REF_A, '--include-vault']);
  const { value, out } = await quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    secrets: { DATABASE_URL: dbUrlFor(REF_A) },
    pgConnect: async () => { connected++; return {}; }
  }));
  assert.equal(value, 0);
  assert.equal(connected, 0);
  for (const st of guard.buildCleanupSql()) assert.ok(out.includes(st));
  assert.ok(out.includes(guard.VAULT_CANDIDATES_SQL), 'the scan is printed');
  assert.ok(out.includes(guard.VAULT_DELETE_OWNED_SQL), 'the delete is printed');
  assert.match(out, /The scan is advisory/);
  assert.match(out, /Dry run/);
});

test('--cleanup --apply: wrong typed ref → nothing executed', async () => {
  let connected = 0;
  const flags = initRumen._parseFlags(['--cleanup', '--apply', '--project-ref', REF_A]);
  const { value } = await quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    secrets: { DATABASE_URL: dbUrlFor(REF_A) },
    ask: async () => REF_B,
    pgConnect: async () => { connected++; return {}; }
  }));
  assert.equal(value, 0);
  assert.equal(connected, 0);
});

test('--cleanup --apply: typed ref matches → runs SQL in a transaction and verifies', async () => {
  const sqls = [];
  const flags = initRumen._parseFlags(['--cleanup', '--apply', '--project-ref', REF_A]);
  const { value } = await quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    secrets: { DATABASE_URL: dbUrlFor(REF_A) },
    ask: async () => ` ${REF_A} `,
    pgConnect: async () => ({ query: async (sql) => { sqls.push(sql); return { rows: [] }; }, end: async () => {} })
  }));
  assert.equal(value, 0);
  assert.equal(sqls[0], 'begin');
  assert.ok(sqls.includes(guard.buildCleanupSql()[0]));
  assert.ok(sqls.includes('commit'));
  assert.ok(!sqls.some((q) => /vault/.test(q)), 'vault untouched without --include-vault');
});

test('--cleanup: guard failure or DATABASE_URL for a different project → refused before connecting', async () => {
  let connected = 0;
  const pgConnect = async () => { connected++; return {}; };
  const flags = initRumen._parseFlags(['--cleanup', '--apply', '--project-ref', REF_A]);
  const a = await quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: false, targetRef: REF_A, errors: ['nope'] }),
    secrets: { DATABASE_URL: dbUrlFor(REF_A) }, ask: async () => REF_A, pgConnect
  }));
  assert.equal(a.value, 12);
  const b = await quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    secrets: { DATABASE_URL: dbUrlFor(REF_B) }, ask: async () => REF_A, pgConnect
  }));
  assert.equal(b.value, 12);
  assert.match(b.err, new RegExp(REF_B));
  assert.equal(connected, 0);
});

// ── main() wiring ───────────────────────────────────────────────────────────

test('main: bad flag combos and invalid --project-ref exit 3 before doing anything', async () => {
  assert.equal((await quiet(() => initRumen(['--cleanup']))).value, 3);
  assert.equal((await quiet(() => initRumen(['--only-functions', 'doctrine-scan', '--project-ref', 'BAD']))).value, 3);
});

test('init-rumen source: full flow guards (project + DB identity) before writes, then finishInstall', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'packages', 'cli', 'src', 'init-rumen.js'), 'utf-8');
  const mainBody = src.slice(src.indexOf('async function main('));
  const iDb = mainBody.indexOf('checkDatabaseIdentity(secrets.DATABASE_URL');
  const iGuard = mainBody.indexOf('const guard = guardTarget(');
  const iVault = mainBody.indexOf('ensureVaultSecrets(');
  const iLink = mainBody.indexOf('await link(');
  const iDeploy = mainBody.indexOf('deployFunctions(resolved.version');
  const iFinish = mainBody.indexOf('finishInstall(');
  assert.ok(iGuard > 0 && iGuard < iVault && iGuard < iLink, 'guard must run before any write');
  assert.ok(iDb > 0 && iDb < iVault && iDb < iLink, 'DB identity check before any write');
  assert.ok(iDeploy > 0 && iDeploy < iFinish, 'finishInstall after deploy');
  const fin = src.slice(src.indexOf('async function finishInstall('), src.indexOf('async function main('));
  const iVerify = fin.indexOf('verifyDeployed(projectRef, SCHEDULED_FUNCTIONS)');
  const iSmoke = fin.indexOf('smokeTestFunction(');
  const iSched = fin.indexOf('applySchedule(projectRef');
  assert.ok(iVerify > 0 && iVerify < iSched, 'verify before schedule');
  assert.ok(iSmoke > 0 && iSmoke < iSched, 'smoke before schedule');
  assert.match(fin, /verifiedSlugs/);
});

// ═══ Codex r1 fixes (FIX-BRIEF-B1-r1) ═══════════════════════════════════════

// ── r1 #1: --cleanup keeps Vault secrets still used by surviving crons ─────

// Tiny in-memory cron.job + vault.secrets model that interprets exactly the
// statements runCleanup sends, so the shared-key case is behavioural.
// secrets: names (created by this installer) or { name, owned: false } for a
// secret of that name that something else created.
function cleanupDb({ jobs, secrets }) {
  const row = (x, i) => (typeof x === 'string' ? { name: x, owned: true } : { owned: true, ...x });
  const state = {
    jobs: jobs.map((j) => ({ ...j })),
    secrets: secrets.map((x, i) => ({ id: `00000000-0000-4000-8000-00000000000${i}`, ...row(x, i) })),
    log: [], asked: [], saved: null
  };
  const names = guard.RUMEN_CRON_JOBS.map((j) => j.jobname);
  const consumersOf = (n) => state.jobs.filter((j) => j.command.includes(n)).map((j) => `cron ${j.jobname} (by name or id)`).sort();
  state.names = () => state.secrets.map((x) => x.name).sort();
  state.client = {
    async query(sql, params) {
      state.log.push(sql);
      if (sql === 'begin') { state.saved = { jobs: state.jobs.map((j) => ({ ...j })), secrets: state.secrets.map((x) => ({ ...x })) }; return { rows: [] }; }
      if (sql === 'commit') { state.saved = null; return { rows: [] }; }
      if (sql === 'rollback') { if (state.saved) { state.jobs = state.saved.jobs; state.secrets = state.saved.secrets; state.saved = null; } return { rows: [] }; }
      if (sql.startsWith('select cron.unschedule')) {
        state.jobs = state.jobs.filter((j) => !names.includes(j.jobname));
        return { rows: [] };
      }
      if (sql === guard.VAULT_CANDIDATES_SQL) {
        return { rows: state.secrets.filter((x) => guard.RUMEN_VAULT_SECRETS.includes(x.name))
          .map((x) => ({ id: x.id, name: x.name, owned: x.owned, consumers: consumersOf(x.name) }))
          .sort((a, b) => (a.name < b.name ? -1 : 1)) };
      }
      if (sql === guard.VAULT_DELETE_OWNED_SQL) {
        const [id, name] = params;
        const hit = state.secrets.find((x) => x.id === id && x.name === name && x.owned && consumersOf(x.name).length === 0);
        if (!hit) return { rows: [] };
        state.secrets = state.secrets.filter((x) => x !== hit);
        return { rows: [{ name }] };
      }
      if (/select jobname from cron\.job where jobname = any/.test(sql)) {
        return { rows: state.jobs.filter((j) => params[0].includes(j.jobname)).map((j) => ({ jobname: j.jobname })) };
      }
      throw new Error(`unexpected SQL in cleanup model: ${sql}`);
    },
    async end() {}
  };
  return state;
}

const vaultCmd = (slug, secret) =>
  `select net.http_post(url := 'https://${REF_A}.supabase.co/functions/v1/${slug}', headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = '${secret}')))`;

// The operator: types the project ref, then answers each "Type the secret name" prompt.
// confirm: 'all' types every name back; 'none' presses Enter; or a list of names to type back.
async function runCleanupApply(state, { confirm = 'all', before } = {}) {
  const flags = initRumen._parseFlags(['--cleanup', '--apply', '--include-vault', '--project-ref', REF_A]);
  return quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    secrets: { DATABASE_URL: dbUrlFor(REF_A) },
    ask: async (prompt) => {
      state.asked.push(prompt);
      if (/Type the project ref/.test(prompt)) return REF_A;
      const m = /Type the secret name \(([^)]+)\)/.exec(prompt);
      if (!m) throw new Error(`unexpected prompt: ${prompt}`);
      if (before) before(m[1]);
      if (confirm === 'all' || (Array.isArray(confirm) && confirm.includes(m[1]))) return m[1];
      return '';
    },
    pgConnect: async () => state.client
  }));
}
const secretPrompts = (state) => state.asked.filter((q) => /Type the secret name/.test(q));

test('r1#1 --cleanup --include-vault: secret still used by a surviving custom cron is kept + reported; repeat is a no-op', async () => {
  const state = cleanupDb({
    jobs: [
      { jobname: 'rumen-tick', command: vaultCmd('rumen-tick', 'rumen_service_role_key') },
      { jobname: 'graph-inference-tick', command: vaultCmd('graph-inference', 'graph_inference_service_role_key') },
      { jobname: 'my-rumen-reinforce', command: vaultCmd('rumen-reinforce', 'rumen_service_role_key') }
    ],
    secrets: ['rumen_service_role_key', 'graph_inference_service_role_key', 'unrelated']
  });
  const first = await runCleanupApply(state);
  assert.equal(first.value, 0);
  assert.deepEqual(state.jobs.map((j) => j.jobname), ['my-rumen-reinforce'], 'custom cron survives');
  assert.deepEqual(state.names(), ['rumen_service_role_key', 'unrelated'], 'shared key retained, unused one deleted');
  assert.match(first.out, /kept Vault secret rumen_service_role_key: still used \(or possibly used\) by cron my-rumen-reinforce/);
  assert.match(first.out, /deleted Vault secret graph_inference_service_role_key/);
  assert.equal(secretPrompts(state).length, 1, 'asked only about the secret that could go');
  // Scan in a rolled-back transaction first; the delete and the unschedule share the committed one.
  const iScan = state.log.indexOf(guard.VAULT_CANDIDATES_SQL);
  const iRollback = state.log.indexOf('rollback');
  const iDelete = state.log.indexOf(guard.VAULT_DELETE_OWNED_SQL);
  const iCommit = state.log.indexOf('commit');
  assert.ok(state.log[0] === 'begin' && iScan > 0 && iRollback > iScan && iDelete > iRollback && iCommit > iDelete, 'scan, roll back, then delete inside the committed transaction');
  assert.equal(state.log.filter((q) => q === 'commit').length, 1);

  const second = await runCleanupApply(state);
  assert.equal(second.value, 0);
  assert.deepEqual(state.names(), ['rumen_service_role_key', 'unrelated'], 'repeat cleanup changes nothing');
  assert.match(second.out, /kept Vault secret rumen_service_role_key/);
});

test('r1#1 --cleanup --include-vault: installer-created secrets with no surviving consumer go once each is typed back', async () => {
  const state = cleanupDb({
    jobs: [
      { jobname: 'rumen-tick', command: vaultCmd('rumen-tick', 'rumen_service_role_key') },
      { jobname: 'doctrine-scan', command: vaultCmd('doctrine-scan', 'rumen_service_role_key') },
      { jobname: 'unrelated-job', command: 'select 1' }
    ],
    secrets: ['rumen_service_role_key', 'graph_inference_service_role_key']
  });
  const r = await runCleanupApply(state);
  assert.equal(r.value, 0);
  assert.deepEqual(state.names(), []);
  assert.deepEqual(state.jobs.map((j) => j.jobname), ['unrelated-job']);
  assert.doesNotMatch(r.out, /kept Vault secret/);
  assert.equal(secretPrompts(state).length, 2, 'one confirmation per secret');
});

// ── r4 #1: deleting a credential needs positive ownership evidence and the operator ──

test('r4#1 a pre-existing secret of the same name, with no visible database reference, is kept and never asked about', async () => {
  // Not created by this installer (no ownership mark). Nothing in cron.job, no function, no view mentions it:
  // exactly the case the text scan used to read as "unused". An external application may still read it.
  const state = cleanupDb({
    jobs: [{ jobname: 'rumen-tick', command: 'select 1' }],
    secrets: [{ name: 'rumen_service_role_key', owned: false }, { name: 'graph_inference_service_role_key', owned: false }]
  });
  const r = await runCleanupApply(state, { confirm: 'all' });
  assert.equal(r.value, 0);
  assert.deepEqual(state.names(), ['graph_inference_service_role_key', 'rumen_service_role_key'], 'both credentials still there');
  assert.equal(secretPrompts(state).length, 0, 'no confirmation is offered for a secret that is not ours');
  assert.ok(!state.log.includes(guard.VAULT_DELETE_OWNED_SQL), 'no delete statement was sent');
  assert.match(r.out, /kept Vault secret rumen_service_role_key: this installer did not create it/);
  assert.match(r.out, /does not show that nothing uses it/);
  assert.match(r.out, /delete from vault\.secrets where id = '00000000-0000-4000-8000-000000000000';/, 'the manual statement names the exact row');
  assert.match(r.out, /Vault secrets deleted: none; kept: graph_inference_service_role_key, rumen_service_role_key/);
  assert.deepEqual(state.jobs, [], 'the crons were still removed');
});

test('r4#1 a mixed pair: the installer-created one may go, the pre-existing one stays', async () => {
  const state = cleanupDb({ jobs: [], secrets: ['rumen_service_role_key', { name: 'graph_inference_service_role_key', owned: false }] });
  const r = await runCleanupApply(state);
  assert.equal(r.value, 0);
  assert.deepEqual(state.names(), ['graph_inference_service_role_key']);
  assert.deepEqual(secretPrompts(state).map((q) => /\(([^)]+)\)/.exec(q)[1]), ['rumen_service_role_key']);
});

test('r4#1 the operator decides: Enter keeps an installer-created secret; a wrong name keeps it too', async () => {
  const mk = () => cleanupDb({ jobs: [], secrets: ['rumen_service_role_key', 'graph_inference_service_role_key'] });
  const none = mk();
  const r1 = await runCleanupApply(none, { confirm: 'none' });
  assert.equal(r1.value, 0);
  assert.deepEqual(none.names(), ['graph_inference_service_role_key', 'rumen_service_role_key']);
  assert.ok(!none.log.includes(guard.VAULT_DELETE_OWNED_SQL));
  assert.match(r1.out, /kept Vault secret rumen_service_role_key: you chose to keep it/);
  const one = mk();
  await runCleanupApply(one, { confirm: ['graph_inference_service_role_key'] });
  assert.deepEqual(one.names(), ['rumen_service_role_key'], 'only the one typed back is deleted');
});

test('r4#1 a consumer that appears after the scan stops the delete, though the operator confirmed', async () => {
  const state = cleanupDb({ jobs: [], secrets: ['rumen_service_role_key'] });
  const r = await runCleanupApply(state, {
    before: () => state.jobs.push({ jobname: 'late-custom-job', command: vaultCmd('rumen-reinforce', 'rumen_service_role_key') })
  });
  assert.equal(r.value, 0);
  assert.deepEqual(state.names(), ['rumen_service_role_key']);
  assert.ok(state.log.includes(guard.VAULT_DELETE_OWNED_SQL), 'the guarded delete ran and matched nothing');
  assert.match(r.out, /kept Vault secret rumen_service_role_key: it changed after the scan/);
});

test('r4#1 the installer marks the Vault secrets it creates', async () => {
  const src = fs.readFileSync(path.join(repoRoot, 'packages', 'cli', 'src', 'init-rumen.js'), 'utf-8');
  assert.match(src, /SELECT vault\.create_secret\(\$1, \$2, \$3\)', \[value, name, rumenGuard\.RUMEN_VAULT_OWNER_MARK\]/);
  for (const f of [['packages', 'cli', 'src', 'mcp-supabase-provision.js'], ['packages', 'server', 'src', 'setup', 'preconditions.js'], ['packages', 'cli', 'src', 'init-rumen.js']]) {
    const text = fs.readFileSync(path.join(repoRoot, ...f), 'utf-8');
    const calls = text.split('\n').filter((l) => /vault\.create_secret\('/.test(l) && !/^\s*\/\//.test(l));
    assert.ok(calls.length > 0, f.join('/'));
    for (const l of calls) assert.match(l, /RUMEN_VAULT_OWNER_MARK/, `${f.join('/')}: ${l.trim()}`);
  }
  assert.equal(guard.RUMEN_VAULT_OWNER_MARK, 'termdeck-rumen-installer:v1');
});

// ── r4 #2: the Management API listing has a deadline ───────────────────────

test('r4#2 listDeployedFunctions: a Management API that never answers is "could not verify", not a hang', async () => {
  const never = () => new Promise(() => {});
  const t0 = Date.now();
  const r = await guard.listDeployedFunctions({ projectRef: REF_A, accessToken: 't', fetchImpl: never, allowCli: false, timeoutMs: 30 });
  assert.ok(Date.now() - t0 < 2000, 'returned promptly');
  assert.equal(r.ok, false);
  assert.deepEqual(r.slugs, []);
  assert.match(r.error, /did not answer within 30 ms/);
  // the request is aborted, for a fetch that honours the signal
  let aborted = false;
  const honours = (_url, opts) => new Promise((_res, rej) => {
    opts.signal.addEventListener('abort', () => { aborted = true; const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
  });
  const r2 = await guard.listDeployedFunctions({ projectRef: REF_A, accessToken: 't', fetchImpl: honours, allowCli: false, timeoutMs: 30 });
  assert.equal(r2.ok, false);
  assert.equal(aborted, true);
  assert.match(r2.error, /did not answer within 30 ms/);
  // headers arrive, the body never does
  const stalledBody = async () => ({ ok: true, json: () => new Promise(() => {}) });
  const r3 = await guard.listDeployedFunctions({ projectRef: REF_A, accessToken: 't', fetchImpl: stalledBody, allowCli: false, timeoutMs: 30 });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /did not answer within 30 ms/);
  // an answer inside the deadline is unaffected
  const fine = async () => ({ ok: true, json: async () => [{ slug: 'rumen-tick', status: 'ACTIVE' }] });
  assert.deepEqual(await guard.listDeployedFunctions({ projectRef: REF_A, accessToken: 't', fetchImpl: fine, allowCli: false, timeoutMs: 30 }),
    { ok: true, slugs: ['rumen-tick'], source: 'management-api' });
  assert.equal(guard.MANAGEMENT_API_TIMEOUT_MS, 10000);
});

test('r4#2 a timed-out Management API reaches the CLI fallback', async () => {
  const never = () => new Promise(() => {});
  let cli = 0;
  const r = await guard.listDeployedFunctions({
    projectRef: REF_A, accessToken: 't', fetchImpl: never, timeoutMs: 30,
    cliRunner: () => { cli++; return { ok: true, stdout: JSON.stringify([{ slug: 'doctrine-scan', status: 'ACTIVE' }]) }; }
  });
  assert.equal(cli, 1);
  assert.deepEqual(r, { ok: true, slugs: ['doctrine-scan'], source: 'supabase-cli' });
});

test('r4#2 a timeout still prevents cron creation: verify fails, and --only-functions exits non-zero', async () => {
  const never = () => new Promise(() => {});
  const timedOut = () => guard.listDeployedFunctions({ projectRef: REF_A, accessToken: 't', fetchImpl: never, allowCli: false, timeoutMs: 30 });
  const v = (await quiet(() => initRumen._verifyDeployed(REF_A, ['rumen-tick', 'graph-inference', 'doctrine-scan'], { listImpl: timedOut }))).value;
  assert.equal(v.ok, false, 'nothing is verified, so nothing may be scheduled');
  const part = guard.partitionVerified(await timedOut(), ['rumen-tick']);
  assert.deepEqual(part.verified, []);
  assert.deepEqual(part.unverifiable, ['rumen-tick']);
  const flags = initRumen._parseFlags(['--only-functions', 'doctrine-scan', '--project-ref', REF_A, '--yes']);
  const { value } = await quiet(() => initRumen._runOnlyFunctions(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    resolveRumenVersion: () => ({ version: '0.13.0', source: 'test' }),
    runner: () => ({ ok: true, code: 0 }),
    listImpl: timedOut
  }));
  assert.equal(value, 13);
});

// ── r1 #2: unverifiable existing cron is RED; caller completion obeys audit ─

test('r1#2 audit-upgrade: existing cron + function listing unavailable → blocking (ok=false), not skipped', async () => {
  const fakeClient = { async query() { return { rows: [{ present: 1 }] }; } };
  const cronProbes = PROBES.filter((p) => p.cronFor);
  assert.equal(cronProbes.length, 3);
  const r = await auditUpgrade({
    pgClient: fakeClient,
    projectRef: REF_A,
    probes: cronProbes,
    projectGuard: { ok: true },
    deferCronApply: true,
    _listFunctions: async () => ({ ok: false, slugs: [], error: 'Management API returned HTTP 500' })
  });
  assert.equal(r.present.length, 3);
  const cronBlocking = r.blocking.filter((b) => b.unverified);
  assert.ok(cronBlocking.length > 0, `expected unverified cron blockers, got ${JSON.stringify(r.blocking)}`);
  assert.equal(r.ok, false);
  assert.ok(!r.skipped.some((s) => /could not verify function/.test(s.reason)), 'not demoted to skipped');
  assert.match(cronBlocking[0].reason, /HTTP 500/);
});

function finishDeps(over = {}) {
  const calls = [];
  const base = {
    verifyDeployed: async (ref, slugs) => { calls.push('verify'); return { ok: true, verified: slugs, missing: [], unverifiable: [] }; },
    smokeTestFunction: async (ref, s, slug) => { calls.push(`smoke:${slug}`); return { ok: true }; },
    applySchedule: async () => { calls.push('schedule'); return true; },
    verifyRumenOutcomes: async () => { calls.push('outcomes'); return { ok: true }; },
    printVerifyReport: () => {},
    runRumenAudit: async () => { calls.push('reaudit'); return { ok: true, blocking: [] }; }
  };
  return { calls, deps: { ...base, ...over } };
}
const finishArgs = (argv) => ({ flags: initRumen._parseFlags(argv), projectRef: REF_A, secrets: {}, guard: { ok: true } });

test('r1#2 finishInstall: clean re-audit → 0, re-audit runs after schedule', async () => {
  const { calls, deps } = finishDeps();
  const { value } = await quiet(() => initRumen._finishInstall(finishArgs([]), deps));
  assert.equal(value, 0);
  assert.ok(calls.indexOf('reaudit') > calls.indexOf('schedule'));
});

test('r1#2 finishInstall: unresolved RED after deploy → nonzero (15)', async () => {
  const { deps } = finishDeps({
    runRumenAudit: async () => ({ ok: false, blocking: [{ name: 'doctrine-scan-cron', reason: 'not deployed' }] })
  });
  const { value, err } = await quiet(() => initRumen._finishInstall(finishArgs([]), deps));
  assert.equal(value, 15);
  assert.match(err, /unresolved RED audit findings/);
});

test('r1#2 finishInstall --skip-schedule: still re-audits; RED → 15, never schedules', async () => {
  const { calls, deps } = finishDeps({
    runRumenAudit: async () => { calls.push('reaudit'); return { ok: false, blocking: [{ name: 'x', reason: 'unverified', unverified: true }] }; }
  });
  const { value } = await quiet(() => initRumen._finishInstall(finishArgs(['--skip-schedule']), deps));
  assert.equal(value, 15);
  assert.deepEqual(calls, ['reaudit']);
});

test('r1#2 finishInstall --skip-schedule: clean re-audit → 0', async () => {
  const { calls, deps } = finishDeps();
  const { value } = await quiet(() => initRumen._finishInstall(finishArgs(['--skip-schedule']), deps));
  assert.equal(value, 0);
  assert.deepEqual(calls, ['reaudit']);
});

test('r1#2 finishInstall: re-audit that cannot run (connect failure) is a failure, not success', async () => {
  const { deps } = finishDeps({ runRumenAudit: async () => ({ ok: false, blocking: [], error: 'connect failed: ECONNREFUSED' }) });
  const { value } = await quiet(() => initRumen._finishInstall(finishArgs(['--skip-schedule']), deps));
  assert.equal(value, 15);
});

test('r1#2 runRumenAudit: returns the audit outcome (blocking findings surface to the caller)', async () => {
  const blocking = [{ name: 'doctrine-scan-cron', reason: 'cron exists but function could not be verified', unverified: true }];
  const { value } = await quiet(() => initRumen._runRumenAudit(REF_A, { DATABASE_URL: 'x' }, false, { ok: true }, {
    pgConnect: async () => ({ end: async () => {} }),
    auditUpgrade: async () => ({ ok: false, probed: ['a'], present: [], missing: [], applied: [], skipped: [], errors: [], blocking })
  }));
  assert.equal(value.ok, false);
  assert.deepEqual(value.blocking, blocking);
  const conn = await quiet(() => initRumen._runRumenAudit(REF_A, { DATABASE_URL: 'x' }, false, { ok: true }, {
    pgConnect: async () => { throw new Error('ECONNREFUSED'); }
  }));
  assert.equal(conn.value.ok, false);
});

// ── r1 #3: unreadable pin refuses ───────────────────────────────────────────

test('r1#3 pin unreadable (EACCES) → guard refuses even with target allowlisted', () => {
  const pinPath = path.join('/work', guard.PIN_FILENAME);
  const fakeFs = {
    lstatSync: (p) => { if (p === pinPath) return {}; const e = new Error('nope'); e.code = 'ENOENT'; throw e; },
    readFileSync: (p) => { const e = new Error(`EACCES: permission denied, open '${p}'`); e.code = 'EACCES'; throw e; },
    existsSync: () => false
  };
  const pin = guard.findPinFile({ cwd: '/work', homedir: '/home/x', _fs: fakeFs });
  assert.ok(pin && pin.error, 'pin error surfaced');
  assert.match(pin.error, /EACCES/);
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cliAllow: [REF_A], cwd: '/work', homedir: '/home/x', _fs: fakeFs });
  assert.equal(g.ok, false);
  assert.match(g.errors.join('\n'), new RegExp(`cannot read pin file ${pinPath.replace(/[.]/g, '\\.')}`));
});

test('r1#3 pin is a broken symlink → guard refuses (real filesystem)', () => {
  const dir = tmpdir('rumen-pin-broken-');
  const home = tmpdir('rumen-home-');
  fs.symlinkSync(path.join(dir, 'does-not-exist'), path.join(dir, guard.PIN_FILENAME));
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cliAllow: [REF_A], cwd: dir, homedir: home });
  assert.equal(g.ok, false);
  assert.match(g.errors.join('\n'), /broken symlink/);
});

test('r1#3 pin unreadable on the real filesystem (chmod 000) → refuses', { skip: process.getuid && process.getuid() === 0 }, () => {
  const dir = tmpdir('rumen-pin-eacces-');
  const home = tmpdir('rumen-home-');
  const p = path.join(dir, guard.PIN_FILENAME);
  fs.writeFileSync(p, `${REF_A}\n`);
  fs.chmodSync(p, 0o000);
  try {
    const g = guard.resolveProjectGuard({ targetRef: REF_A, cliAllow: [REF_A], cwd: dir, homedir: home });
    assert.equal(g.ok, false);
    assert.match(g.errors.join('\n'), /EACCES/);
  } finally {
    fs.chmodSync(p, 0o600);
  }
});

test('r1#3 inaccessible parent directory (EACCES on lstat) → refuses, not "absent"', () => {
  const fakeFs = {
    lstatSync: () => { const e = new Error('permission denied'); e.code = 'EACCES'; throw e; },
    readFileSync: () => { throw new Error('should not read'); },
    existsSync: () => false
  };
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cliAllow: [REF_A], cwd: '/locked', homedir: '/home/x', _fs: fakeFs });
  assert.equal(g.ok, false);
  assert.match(g.errors.join('\n'), /cannot inspect pin file/);
});

test('r1#3 absent pin (ENOENT everywhere) still passes with allowlist', () => {
  const dir = tmpdir('rumen-pin-none-');
  const home = tmpdir('rumen-home-');
  const g = guard.resolveProjectGuard({ targetRef: REF_A, cliAllow: [REF_A], cwd: dir, homedir: home });
  assert.equal(g.ok, true, g.errors.join('; '));
});

// ── r1 #4: DB identity must be established ──────────────────────────────────

test('r1#4 checkDatabaseIdentity: unknown hosts refused; mismatch refused; match passes', () => {
  for (const url of [
    'postgresql://postgres:pw@10.0.0.5:5432/postgres',
    'postgresql://postgres:pw@my-proxy.internal:6543/postgres',
    'postgresql://postgres:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres', // pooler without postgres.<ref>
    'not a url',
    '',
    undefined
  ]) {
    const r = initRumen._checkDatabaseIdentity(url, REF_A);
    assert.equal(r.ok, false, String(url));
    assert.match(r.message, /cannot tell which Supabase project DATABASE_URL points at/);
  }
  const mis = initRumen._checkDatabaseIdentity(`postgresql://postgres:pw@db.${REF_B}.supabase.co:5432/postgres`, REF_A);
  assert.equal(mis.ok, false);
  assert.match(mis.message, new RegExp(`points at project "${REF_B}"`));
  assert.equal(initRumen._checkDatabaseIdentity(`postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres`, REF_A).ok, true);
  assert.equal(initRumen._checkDatabaseIdentity(dbUrlFor(REF_A), REF_A).ok, true);
});

// ── r1 #5: health/doctor never pass on missing evidence ─────────────────────

test('r1#5 health: listing OK + slug deployed + gateway 404s → warn (independent signal)', async () => {
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([cronRow('doctrine-scan', REF_A, 'doctrine-scan')], { n404: 12 }),
    projectRef: REF_A, listing: { ok: true, slugs: ['doctrine-scan'] }
  });
  assert.equal(r.orphans.length, 0);
  const c = await health._checkOrphanCrons({}, { _orphanCronProbe: async () => r });
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /12 "function not found"/);
  assert.match(c.detail, /not attributed/);
});

test('r1#5 health: listing unavailable, 0 404s → warn UNKNOWN (never pass)', async () => {
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([cronRow('rumen-tick', REF_A, 'rumen-tick')], { n404: 0 }),
    projectRef: REF_A, listing: { ok: false, slugs: [], error: 'SUPABASE_ACCESS_TOKEN not set' }
  });
  const c = await health._checkOrphanCrons({}, { _orphanCronProbe: async () => r });
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /UNKNOWN/);
  assert.match(c.detail, /SUPABASE_ACCESS_TOKEN not set/);
});

test('r1#5 health: net._http_response unreadable with crons present → warn UNKNOWN', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('from cron.job')) return { rows: [cronRow('rumen-tick', REF_A, 'rumen-tick')] };
      if (sql.includes('net._http_response')) throw new Error('permission denied for schema net');
      return { rows: [] };
    }
  };
  const r = await guard.findOrphanCrons({ pgClient: client, projectRef: REF_A, listing: { ok: true, slugs: ['rumen-tick'] } });
  assert.equal(r.gateway404s, null);
  const sum = health._summarizeOrphanResult(r);
  assert.equal(sum.status, 'warn');
  assert.match(sum.why, /gateway 404 evidence unavailable.*permission denied/);
});

test('r1#5 health: fully verified + 0 404s → pass', () => {
  const sum = health._summarizeOrphanResult({
    ok: true, crons: [{ jobname: 'rumen-tick', slug: 'rumen-tick', ref: REF_A }], orphans: [], unverified: [], gateway404s: 0
  });
  assert.equal(sum.status, 'pass');
});

// ── r1 #6: templated URLs + multiple targets ────────────────────────────────

const templatedCmd = (slug) =>
  `select net.http_post(url := current_setting('app.settings.supabase_url') || '/functions/v1/${slug}', headers := '{}'::jsonb)`;

test('r1#6 parseCronFunctionTargets: templated URL and multiple targets per command', () => {
  assert.deepEqual(guard.parseCronFunctionTargets(templatedCmd('doctrine-scan')), [{ slug: 'doctrine-scan', ref: null, templated: true }]);
  const multi = `select net.http_post(url := 'https://${REF_A}.supabase.co/functions/v1/rumen-tick'); ` +
    `select net.http_post(url := 'https://${REF_B}.supabase.co/functions/v1/graph-inference');`;
  assert.deepEqual(guard.parseCronFunctionTargets(multi), [
    { slug: 'rumen-tick', ref: REF_A, templated: false },
    { slug: 'graph-inference', ref: REF_B, templated: false }
  ]);
  assert.deepEqual(guard.parseCronFunctionTargets('select 1'), []);
});

test('r1#6 findOrphanCrons: templated undeployed target is an orphan, templated deployed one is unverified, never dropped', async () => {
  const rows = [
    { jobid: 1, jobname: 'doctrine-scan', active: true, command: templatedCmd('doctrine-scan') },
    { jobid: 2, jobname: 'rumen-tick', active: true, command: templatedCmd('rumen-tick') }
  ];
  const r = await guard.findOrphanCrons({ pgClient: orphanClient(rows), projectRef: REF_A, listing: { ok: true, slugs: ['rumen-tick'] } });
  assert.deepEqual(r.orphans.map((o) => o.jobname), ['doctrine-scan']);
  assert.deepEqual(r.unverified.map((u) => u.jobname), ['rumen-tick']);
  assert.match(r.unverified[0].reason, /built at runtime/);
  assert.equal(health._summarizeOrphanResult(r).status, 'warn');
});

test('r1#6 findOrphanCrons: second target in one command is checked (other-project orphan)', async () => {
  const command = `select net.http_post(url := 'https://${REF_A}.supabase.co/functions/v1/rumen-tick'); ` +
    `select net.http_post(url := 'https://${REF_B}.supabase.co/functions/v1/rumen-tick');`;
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([{ jobid: 1, jobname: 'combo', active: true, command }]),
    projectRef: REF_A, listing: { ok: true, slugs: ['rumen-tick'] }
  });
  assert.equal(r.crons.length, 2);
  assert.equal(r.orphans.length, 1);
  assert.match(r.orphans[0].reason, new RegExp(`posts to project "${REF_B}"`));
});

test('r1#6 findOrphanCrons: net.http_post with an unparseable function URL is surfaced as unverified', async () => {
  const command = "select net.http_post(url := current_setting('app.fn_url'), headers := '{}'::jsonb)";
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([{ jobid: 9, jobname: 'mystery', active: true, command }]),
    projectRef: REF_A, listing: { ok: true, slugs: [] }
  });
  assert.equal(r.unverified.length, 1);
  assert.equal(r.unverified[0].slug, null);
  assert.equal(health._summarizeOrphanResult(r).status, 'warn');
});

test('r1#5/#6 doctor: unverified/templated target is warn (not pass); gateway 404s get their own row', async () => {
  const doctor = require(path.join(repoRoot, 'packages', 'cli', 'src', 'doctor.js'));
  const home = tmpdir('rumen-doctor-');
  const secretsPath = path.join(home, 'secrets.env');
  fs.writeFileSync(secretsPath, 'DATABASE_URL=x\n');
  const rows = [
    cronRow('rumen-tick', REF_A, 'rumen-tick'),
    { jobid: 2, jobname: 'doctrine-scan', active: true, command: templatedCmd('doctrine-scan') }
  ];
  const base = orphanClient(rows, { n404: 7 });
  const client = {
    async query(sql) {
      if (sql.includes('from cron.job') || sql.includes('net._http_response') || /job_run_details/.test(sql)) return base.query(sql);
      return { rows: [{ exists: true }] };
    },
    async end() {}
  };
  const res = await doctor._runSchemaCheck({
    secretsPath,
    secrets: { DATABASE_URL: `postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres` },
    _pgClient: client,
    mnestraVersion: '0.4.0',
    _functionListing: { ok: true, slugs: ['rumen-tick', 'doctrine-scan'] }
  });
  const sec = res.sections.find((x) => x.name === 'Edge Function crons');
  assert.ok(sec, 'section present');
  const byLabel = Object.fromEntries(sec.checks.map((c) => [c.label, c.status]));
  assert.equal(byLabel['cron rumen-tick -> rumen-tick'], 'pass');
  assert.equal(byLabel['cron doctrine-scan -> doctrine-scan'], 'warn', JSON.stringify(sec.checks));
  assert.equal(byLabel['gateway "function not found" 404s (24h, project-wide)'], 'fail');
});

// ── NIT: mode-specific prerequisites ───────────────────────────────────────

test('r1 NIT: help lists prerequisites per mode', () => {
  const h = initRumen._HELP;
  assert.match(h, /Prerequisites by mode:/);
  assert.match(h, /--only-functions:\s+Supabase CLI \+ SUPABASE_ACCESS_TOKEN[^]*No Deno/);
  assert.match(h, /--cleanup:\s+DATABASE_URL/);
  assert.doesNotMatch(h, /^Requires: `termdeck init --mnestra`/m);
});

// ═══ Codex r2 fixes (FIX-BRIEF-B1-r2) ═══════════════════════════════════════

test('r2#1 vault scan and delete honour name OR id consumers, wrappers and unresolvable readers', () => {
  for (const sql of [guard.VAULT_CANDIDATES_SQL, guard.VAULT_DELETE_OWNED_SQL]) {
    assert.match(sql, /strpos\(lower\(r\.body\), lower\(c\.id::text\)\)/, 'id references');
    assert.match(sql, /pg_proc/, 'wrapper functions');
    assert.match(sql, /pg_get_viewdef/, 'views');
    assert.match(sql, /unresolved Vault lookup/, 'unresolvable readers retain');
  }
  // same CTE drives the scan and the delete
  const cte = guard.VAULT_DELETE_OWNED_SQL.slice(0, guard.VAULT_DELETE_OWNED_SQL.indexOf('delete from'));
  assert.ok(guard.VAULT_CANDIDATES_SQL.startsWith(cte));
});

// ── r2 #2: unreadable cron state blocks; caller honours ok/errors ──────────

test('r2#2 audit-upgrade: permission denied on every cron probe → 3 blockers, ok=false (not "missing")', async () => {
  const denied = { async query() { const e = new Error('permission denied for schema cron'); e.code = '42501'; throw e; } };
  const r = await auditUpgrade({
    pgClient: denied,
    projectRef: REF_A,
    probes: PROBES.filter((p) => p.cronFor),
    projectGuard: { ok: true },
    deferCronApply: true,
    _listFunctions: async () => ({ ok: true, slugs: ['rumen-tick', 'graph-inference', 'doctrine-scan'] })
  });
  assert.equal(r.ok, false);
  assert.equal(r.blocking.filter((b) => b.probeError).length, 3);
  assert.deepEqual(r.missing, []);
  assert.match(r.blocking[0].reason, /permission denied/);
});

test('r2#2 runRumenAudit: ok=false with no blockers, or errors[] only, is a failure', async () => {
  const mk = (res) => quiet(() => initRumen._runRumenAudit(REF_A, { DATABASE_URL: 'x' }, false, { ok: true }, {
    pgConnect: async () => ({ end: async () => {} }),
    auditUpgrade: async () => ({ probed: ['a'], present: [], missing: [], applied: [], skipped: [], errors: [], blocking: [], ...res })
  }));
  const a = await mk({ ok: false });
  assert.equal(a.value.ok, false);
  assert.match(a.value.error, /ok=false/);
  const b = await mk({ ok: false, errors: [{ name: 'doctrine-scan cron schedule', error: 'boom' }] });
  assert.equal(b.value.ok, false);
  assert.equal(b.value.errors.length, 1);
  const c = await mk({ errors: [{ name: 'x', error: 'boom' }] }); // errors but ok missing
  assert.equal(c.value.ok, false);
  const d = await mk({ ok: true });
  assert.equal(d.value.ok, true);
});

test('r2#2 finishInstall --skip-schedule: audit ok=false/errors (no blockers) → 15, end to end through runRumenAudit', async () => {
  for (const res of [{ ok: false }, { ok: false, errors: [{ name: 'rumen-tick cron schedule', error: 'permission denied' }] }]) {
    const { value, err } = await quiet(() => initRumen._finishInstall(finishArgs(['--skip-schedule']), {
      runRumenAudit: (ref, sec, dry, g, opts) => initRumen._runRumenAudit(ref, { DATABASE_URL: 'x' }, dry, g, {
        ...opts,
        pgConnect: async () => ({ end: async () => {} }),
        auditUpgrade: async () => ({ probed: ['a'], present: [], missing: [], applied: [], skipped: [], errors: [], blocking: [], ...res })
      })
    }));
    assert.equal(value, 15, JSON.stringify(res));
    assert.match(err, /unresolved RED audit findings/);
  }
});

test('r2#2 finishInstall --skip-schedule: real auditUpgrade with denied cron probes → 15', async () => {
  const denied = { async query() { throw new Error('permission denied for schema cron'); }, async end() {} };
  const { value } = await quiet(() => initRumen._finishInstall(finishArgs(['--skip-schedule']), {
    runRumenAudit: (ref, sec, dry, g, opts) => initRumen._runRumenAudit(ref, { DATABASE_URL: 'x' }, dry, g, {
      ...opts,
      pgConnect: async () => denied,
      auditUpgrade: (args) => auditUpgrade({ ...args, probes: PROBES.filter((p) => p.cronFor), _listFunctions: async () => ({ ok: true, slugs: [] }) })
    })
  }));
  assert.equal(value, 15);
});

// ── r2 #3: identity from the driver's effective parameters ─────────────────

test('r2#3 databaseIdentity: query-string destination/identity overrides are refused', () => {
  const overrides = [
    `postgresql://postgres.${REF_A}:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres?host=db.${REF_B}.supabase.co`,
    `postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres?user=postgres.${REF_B}`,
    `postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres?HOST=evil.example.com`,
    `postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres?hostaddr=10.0.0.1`,
    `postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres?port=6543`,
    `postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres?service=other`
  ];
  for (const url of overrides) {
    const id = guard.databaseIdentity(url);
    assert.equal(id.ref, null, url);
    assert.match(id.reason, /overrides the connection destination/);
    const w = initRumen._checkDatabaseIdentity(url, REF_A);
    assert.equal(w.ok, false);
  }
  // sslmode etc. are not destination overrides
  assert.equal(guard.databaseIdentity(`postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres?sslmode=require`).ref, REF_A);
});

test('r2#3 databaseIdentity agrees with pg.Client.connectionParameters for every accepted URL', () => {
  const { Client } = require('pg');
  for (const url of [
    `postgresql://postgres:pw@db.${REF_A}.supabase.co:5432/postgres`,
    dbUrlFor(REF_A),
    `postgres://postgres.${REF_A}:p%40ss@aws-1-eu-west-2.pooler.supabase.com:5432/postgres?sslmode=require`
  ]) {
    const id = guard.databaseIdentity(url);
    assert.equal(id.ref, REF_A, url);
    const p = new Client({ connectionString: url }).connectionParameters;
    assert.equal(p.host, id.host);
    assert.equal(p.user, id.user);
  }
});

test('r2#3 databaseIdentity: direct host with a user naming another project is refused', () => {
  const id = guard.databaseIdentity(`postgresql://postgres.${REF_B}:pw@db.${REF_A}.supabase.co:5432/postgres`);
  assert.equal(id.ref, null);
  assert.match(id.reason, /user names project/);
});

test('r2#3 --cleanup refuses a DATABASE_URL whose query string redirects to another project', async () => {
  let connected = 0;
  const flags = initRumen._parseFlags(['--cleanup', '--apply', '--project-ref', REF_A]);
  const { value, err } = await quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF_A, errors: [] }),
    secrets: { DATABASE_URL: `${dbUrlFor(REF_A)}?host=db.${REF_B}.supabase.co` },
    ask: async () => REF_A,
    pgConnect: async () => { connected++; return {}; }
  }));
  assert.equal(value, 12);
  assert.equal(connected, 0);
  assert.match(err, /overrides the connection destination/);
  assert.match(err, /--project-ref/);
});

// ── r2 #4: whole runtime URLs are unknown, never dropped ───────────────────

test('r2#4 parseCronHttpCalls: whole runtime URL is unresolved; literal non-function URL is external', () => {
  const rt = guard.parseCronHttpCalls("select net.http_post(url := current_setting('app.fn_url'), headers := '{}'::jsonb)");
  assert.deepEqual(rt, { calls: 1, targets: [], unresolved: 1, external: 0 });
  const ext = guard.parseCronHttpCalls("select net.http_get(url := 'https://example.com/ping')");
  assert.deepEqual(ext, { calls: 1, targets: [], unresolved: 0, external: 1 });
  const mixed = guard.parseCronHttpCalls(
    `select net.http_post(url := 'https://${REF_A}.supabase.co/functions/v1/rumen-tick'); select net.http_post(url := (select v from cfg))`
  );
  assert.equal(mixed.targets.length, 1);
  assert.equal(mixed.unresolved, 1);
});

test('r2#4 health: cron whose URL is entirely runtime-computed → warn UNKNOWN (no comment crutch)', async () => {
  const command = "select net.http_post(url := current_setting('app.fn_url'), headers := '{}'::jsonb)";
  assert.doesNotMatch(command, /supabase|functions/);
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([{ jobid: 3, jobname: 'runtime-url', active: true, command }]),
    projectRef: REF_A, listing: { ok: true, slugs: ['rumen-tick'] }
  });
  assert.equal(r.unverified.length, 1);
  assert.match(r.unverified[0].reason, /computed at runtime/);
  const c = await health._checkOrphanCrons({}, { _orphanCronProbe: async () => r });
  assert.equal(c.status, 'warn');
});

test('r2#4 findOrphanCrons: a cron calling only a literal non-Supabase URL stays healthy', async () => {
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([{ jobid: 4, jobname: 'ping', active: true, command: "select net.http_get(url := 'https://example.com/ping')" }]),
    projectRef: REF_A, listing: { ok: true, slugs: [] }
  });
  assert.equal(r.unverified.length, 0);
  assert.equal(r.orphans.length, 0);
  assert.equal(health._summarizeOrphanResult(r).status, 'pass');
});

test('r2#4 findOrphanCrons: /functions/v1/ mentioned via a wrapper (no http call) → unverified', async () => {
  const r = await guard.findOrphanCrons({
    pgClient: orphanClient([{ jobid: 5, jobname: 'wrap', active: true, command: "select public.call_fn('/functions/v1/doctrine-scan')" }]),
    projectRef: REF_A, listing: { ok: true, slugs: ['doctrine-scan'] }
  });
  assert.equal(r.unverified.length, 1);
  assert.match(r.unverified[0].reason, /wrapper/);
});

// ═══ Codex r3 fixes (FIX-BRIEF-B1-r3) ═══════════════════════════════════════

test('r3#2 runtime URL + unrelated https literal in the body/headers/comment stays UNRESOLVED → health warn', async () => {
  const commands = [
    "select net.http_post(url := current_setting('app.fn_url'), body := '{\"callback\":\"https://example.com/cb\"}'::jsonb)",
    "select net.http_post(url := current_setting('app.fn_url'), headers := jsonb_build_object('Referer', 'https://example.com'))",
    "select net.http_post(url := current_setting('app.fn_url') /* was 'https://example.com/x' */, body := '{}'::jsonb)",
    "select net.http_post(current_setting('app.fn_url'), '{\"u\":\"https://example.com\"}'::jsonb)",
    "select net.http_post(body := '{}'::jsonb, url := (select v from cfg where k = 'https://example.com'))"
  ];
  for (const command of commands) {
    const p = guard.parseCronHttpCalls(command);
    assert.equal(p.external, 0, command);
    assert.equal(p.unresolved, 1, command);
    const r = await guard.findOrphanCrons({
      pgClient: orphanClient([{ jobid: 7, jobname: 'runtime', active: true, command }]),
      projectRef: REF_A, listing: { ok: true, slugs: [] }
    });
    assert.equal(health._summarizeOrphanResult(r).status, 'warn', command);
  }
});

test('r3#2 only the URL argument classifies: function path in the body does not create a target', () => {
  const p = guard.parseCronHttpCalls(`select net.http_post(url := 'https://example.com/hook', body := '{"next":"https://${REF_A}.supabase.co/functions/v1/rumen-tick"}'::jsonb)`);
  assert.deepEqual(p, { calls: 1, targets: [], unresolved: 0, external: 1 });
});

test('r3#2 literal URL argument forms: named, positional, ::text cast, escaped quote', () => {
  const lit = `https://${REF_A}.supabase.co/functions/v1/rumen-tick`;
  for (const command of [
    `select net.http_post(url := '${lit}', headers := '{}'::jsonb)`,
    `select net.http_post(url => '${lit}'::text)`,
    `select net.http_post('${lit}', '{}'::jsonb)`,
    `SELECT net.http_post(\n  url := '${lit}', -- nightly\n  body := '{}'::jsonb)`
  ]) {
    assert.deepEqual(guard.parseCronHttpCalls(command).targets, [{ slug: 'rumen-tick', ref: REF_A, templated: false }], command);
  }
  // coalesce with a literal fallback is NOT a literal URL: templated, not trusted
  const co = guard.parseCronHttpCalls(`select net.http_post(url := coalesce(current_setting('app.u', true), '${lit}'))`);
  assert.deepEqual(co.targets, [{ slug: 'rumen-tick', ref: null, templated: true }]);
});

test('r3#2 uncertain argument split (dollar quoting, unbalanced) → UNRESOLVED', () => {
  assert.equal(guard.parseCronHttpCalls("select net.http_post(url := $u$https://example.com$u$)").unresolved, 1);
  assert.equal(guard.parseCronHttpCalls("select net.http_post(url := 'https://example.com'").unresolved, 1);
  assert.equal(guard.parseCronHttpCalls("select net.http_post(body := '{}'::jsonb)").unresolved, 1, 'no url argument');
});

test('r3#2 bundled schedule migrations (templated with a real ref) parse as literal targets', () => {
  const dir = path.join(SETUP_DIR, 'rumen', 'migrations');
  for (const [file, slug] of [['002_pg_cron_schedule.sql', 'rumen-tick'], ['003_graph_inference_schedule.sql', 'graph-inference'], ['005_doctrine_scan_schedule.sql', 'doctrine-scan'], ['008_pg_cron_extract_sweep.sql', 'rumen-extract-sweep']]) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf-8').replace(/<project-ref>/g, REF_A);
    const body = sql.slice(sql.indexOf('SELECT net.http_post('));
    const p = guard.parseCronHttpCalls(body);
    assert.deepEqual(p.targets, [{ slug, ref: REF_A, templated: false }], file);
    assert.equal(p.unresolved, 0, file);
  }
});
