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
  const withVault = guard.buildCleanupSql({ includeVault: true });
  assert.equal(withVault.length, 2);
  assert.match(withVault[1], /rumen_service_role_key/);
  assert.match(withVault[1], /graph_inference_service_role_key/);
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
  for (const st of guard.buildCleanupSql({ includeVault: true })) assert.ok(out.includes(st));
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

test('init-rumen source: full flow verifies + smoke-tests before applySchedule and guards before link', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'packages', 'cli', 'src', 'init-rumen.js'), 'utf-8');
  const mainBody = src.slice(src.indexOf('async function main('));
  const iGuard = mainBody.indexOf('const guard = guardTarget(');
  const iVault = mainBody.indexOf('ensureVaultSecrets(');
  const iLink = mainBody.indexOf('await link(');
  const iVerify = mainBody.indexOf('verifyDeployed(projectRef, SCHEDULED_FUNCTIONS)');
  const iSmoke = mainBody.indexOf('smokeTestFunction(');
  const iSched = mainBody.indexOf('applySchedule(projectRef');
  assert.ok(iGuard > 0 && iGuard < iVault && iGuard < iLink, 'guard must run before any write');
  assert.ok(iVerify > 0 && iVerify < iSched, 'verify before schedule');
  assert.ok(iSmoke > 0 && iSmoke < iSched, 'smoke before schedule');
  assert.match(mainBody, /verifiedSlugs/);
});
