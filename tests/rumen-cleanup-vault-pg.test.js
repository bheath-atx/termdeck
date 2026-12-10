// supabase-cron-fixes Codex r2 #1 — `termdeck init --rumen --cleanup
// --include-vault` against a REAL Postgres (no Supabase): the exact SQL
// runCleanup sends is executed against stand-in vault.secrets / cron.job
// schemas, so the retention rule (name OR id references, wrapper functions,
// unresolvable Vault readers) is proven by the database, not by a mock.
//
// Opt-in: set RUMEN_CLEANUP_TEST_PG to a libpq URL for a disposable local
// server (the test creates and drops its own database). Example:
//   RUMEN_CLEANUP_TEST_PG='postgresql://postgres@/postgres?host=/path/to/socketdir'
// Skipped when unset (CI has no Postgres).

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const guard = require(path.join(repoRoot, 'packages', 'server', 'src', 'setup', 'rumen-guard.js'));
const initRumen = require(path.join(repoRoot, 'packages', 'cli', 'src', 'init-rumen.js'));

const PG_URL = process.env.RUMEN_CLEANUP_TEST_PG;
const skip = PG_URL ? false : 'RUMEN_CLEANUP_TEST_PG not set';
const REF = 'aaaaaaaaaaaaaaaaaaaa';
const FAKE_DB_URL = `postgresql://postgres.${REF}:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres`;

async function quiet(fn) {
  const out = [];
  const ow = process.stdout.write; const ew = process.stderr.write;
  process.stdout.write = function (c, ...r) { if (typeof c !== 'string') return ow.call(process.stdout, c, ...r); out.push(c); return true; };
  process.stderr.write = function (c, ...r) { if (typeof c !== 'string') return ew.call(process.stderr, c, ...r); out.push(c); return true; };
  try { return { value: await fn(), out: out.join('') }; } finally { process.stdout.write = ow; process.stderr.write = ew; }
}

const SCHEMA = `
create extension if not exists pgcrypto;
create schema vault;
create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, description text not null default '', secret text);
create view vault.decrypted_secrets as select id, name, secret as decrypted_secret from vault.secrets;
create schema cron;
create table cron.job (jobid serial primary key, jobname text unique, command text);
create function cron.unschedule(job_name text) returns boolean language sql as
  $$ with d as (delete from cron.job where jobname = job_name returning 1) select exists(select 1 from d) $$;
insert into vault.secrets (name, secret, description) values
  ('rumen_service_role_key', 's1', '${guard.RUMEN_VAULT_OWNER_MARK}'), ('graph_inference_service_role_key', 's2', '${guard.RUMEN_VAULT_OWNER_MARK}'),
  ('other_key', 's3', '');
`;
// The two rumen secrets above carry the installer's ownership mark, as the installer now writes it.

const byName = (slug, secret) =>
  `select net.http_post(url := 'https://${REF}.supabase.co/functions/v1/${slug}', headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = '${secret}')))`;

async function withDb(fn) {
  const { Client } = require('pg');
  const { parse } = require('pg-connection-string');
  const admin = new Client({ connectionString: PG_URL });
  await admin.connect();
  const dbName = `rumen_cleanup_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  try {
    await admin.query(`create database ${dbName}`);
    const client = new Client({ ...parse(PG_URL), database: dbName });
    try {
      await client.connect();
      await client.query(SCHEMA);
      await fn(client);
    } finally {
      await client.end().catch(() => {});
      await admin.query(`drop database if exists ${dbName}`);
    }
  } finally {
    await admin.end();
  }
}

// The operator types the project ref, then types back every secret name offered (confirm: false presses Enter).
async function cleanup(client, { confirm = true, asked = [] } = {}) {
  const flags = initRumen._parseFlags(['--cleanup', '--apply', '--include-vault', '--project-ref', REF]);
  return quiet(() => initRumen._runCleanup(flags, {
    guardTarget: () => ({ ok: true, targetRef: REF, errors: [] }),
    secrets: { DATABASE_URL: FAKE_DB_URL },
    ask: async (prompt) => {
      if (/Type the project ref/.test(prompt)) return REF;
      const m = /Type the secret name \(([^)]+)\)/.exec(prompt);
      if (!m) throw new Error(`unexpected prompt: ${prompt}`);
      asked.push(m[1]);
      return confirm ? m[1] : '';
    },
    pgConnect: async () => ({ query: (...a) => client.query(...a), end: async () => {} })
  }));
}

const secretNames = async (c) => (await c.query('select name from vault.secrets order by name')).rows.map((r) => r.name);
const jobNames = async (c) => (await c.query('select jobname from cron.job order by jobname')).rows.map((r) => r.jobname);

test('real PG: surviving cron referencing the secret by UUID keeps it; repeat is a no-op', { skip }, async () => {
  await withDb(async (c) => {
    const id = (await c.query("select id from vault.secrets where name = 'rumen_service_role_key'")).rows[0].id;
    await c.query('insert into cron.job (jobname, command) values ($1,$2),($3,$4),($5,$6)', [
      'rumen-tick', byName('rumen-tick', 'rumen_service_role_key'),
      'graph-inference-tick', byName('graph-inference', 'graph_inference_service_role_key'),
      'custom-by-id', `select net.http_post(url := 'https://${REF}.supabase.co/functions/v1/rumen-reinforce', headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where id = '${String(id).toUpperCase()}')))`
    ]);
    const r1 = await cleanup(c);
    assert.equal(r1.value, 0, r1.out);
    assert.deepEqual(await jobNames(c), ['custom-by-id']);
    assert.deepEqual(await secretNames(c), ['other_key', 'rumen_service_role_key']);
    assert.match(r1.out, /kept Vault secret rumen_service_role_key: .*cron custom-by-id \(by name or id\)/);
    const r2 = await cleanup(c);
    assert.equal(r2.value, 0, r2.out);
    assert.deepEqual(await secretNames(c), ['other_key', 'rumen_service_role_key']);
  });
});

test('real PG: surviving cron with an unresolvable Vault lookup retains every rumen secret', { skip }, async () => {
  await withDb(async (c) => {
    await c.query('insert into cron.job (jobname, command) values ($1,$2),($3,$4)', [
      'rumen-tick', byName('rumen-tick', 'rumen_service_role_key'),
      'dynamic', "select net.http_post(url := current_setting('app.fn_url'), headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = current_setting('app.key_name'))))"
    ]);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key', 'rumen_service_role_key']);
    assert.match(r.out, /cron dynamic \(unresolved Vault lookup\)/);
  });
});

test('real PG: wrapper function reading the secret keeps it', { skip }, async () => {
  await withDb(async (c) => {
    await c.query(`create function public.reinforce_job() returns text language sql as
      $$ select decrypted_secret from vault.decrypted_secrets where name = 'graph_inference_service_role_key' $$`);
    await c.query('insert into cron.job (jobname, command) values ($1,$2),($3,$4)', [
      'graph-inference-tick', byName('graph-inference', 'graph_inference_service_role_key'),
      'wrapper', 'select public.reinforce_job()'
    ]);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key']);
    assert.match(r.out, /function public\.reinforce_job/);
  });
});

test('real PG: no surviving consumer → both rumen secrets deleted; resolved non-rumen Vault reader does not block', { skip }, async () => {
  await withDb(async (c) => {
    await c.query('insert into cron.job (jobname, command) values ($1,$2),($3,$4),($5,$6)', [
      'rumen-tick', byName('rumen-tick', 'rumen_service_role_key'),
      'doctrine-scan', byName('doctrine-scan', 'rumen_service_role_key'),
      'other-app', byName('other-fn', 'other_key')
    ]);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await jobNames(c), ['other-app']);
    assert.deepEqual(await secretNames(c), ['other_key']);
    assert.doesNotMatch(r.out, /kept Vault secret/);
  });
});

test('real PG: the cron statement, the scan and the guarded delete are valid SQL', { skip }, async () => {
  const st = guard.buildCleanupSql({ includeVault: true });
  assert.equal(st.length, 1, 'Vault is never part of the cron statements');
  await withDb(async (c) => {
    for (const s of st) await c.query(s); // valid SQL on a real server
    const found = await c.query(guard.VAULT_CANDIDATES_SQL);
    assert.deepEqual(found.rows.map((r) => [r.name, r.owned, r.consumers]), [
      ['graph_inference_service_role_key', true, []], ['rumen_service_role_key', true, []]
    ]);
  });
});

// ── Codex r4 #1: ownership evidence and the operator, not inference ─────────

test('r4 real PG: a pre-existing secret of the same name with no visible database reference is kept', { skip }, async () => {
  await withDb(async (c) => {
    // As an older installer, a person or another tool would have left it: no ownership mark.
    await c.query("update vault.secrets set description = '' where name = 'rumen_service_role_key'");
    await c.query("update vault.secrets set description = 'my own note' where name = 'graph_inference_service_role_key'");
    await c.query('insert into cron.job (jobname, command) values ($1,$2)', ['rumen-tick', byName('rumen-tick', 'rumen_service_role_key')]);
    const asked = [];
    const r = await cleanup(c, { asked });
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await jobNames(c), []);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key', 'rumen_service_role_key']);
    assert.deepEqual(asked, [], 'never offered for deletion');
    assert.match(r.out, /kept Vault secret rumen_service_role_key: this installer did not create it/);
    assert.match(r.out, /does not show that nothing uses it/);
  });
});

test('r4 real PG: the guarded delete refuses an unmarked row, a row with a consumer and a wrong id; it deletes a marked, unused row', { skip }, async () => {
  await withDb(async (c) => {
    const idOf = async (n) => (await c.query('select id from vault.secrets where name = $1', [n])).rows[0].id;
    const rumen = await idOf('rumen_service_role_key');
    const graph = await idOf('graph_inference_service_role_key');
    const other = await idOf('other_key');
    const del = (id, name) => c.query(guard.VAULT_DELETE_OWNED_SQL, [id, name]).then((r) => r.rows.length);
    // not a rumen secret at all
    assert.equal(await del(other, 'other_key'), 0);
    // right name, another row's id
    assert.equal(await del(graph, 'rumen_service_role_key'), 0);
    // marked, but a surviving cron still reads it
    await c.query('insert into cron.job (jobname, command) values ($1,$2)', ['custom', byName('rumen-reinforce', 'rumen_service_role_key')]);
    assert.equal(await del(rumen, 'rumen_service_role_key'), 0);
    // unmarked
    await c.query("update vault.secrets set description = '' where id = $1", [graph]);
    assert.equal(await del(graph, 'graph_inference_service_role_key'), 0);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key', 'rumen_service_role_key']);
    // marked and unused: goes
    await c.query('update vault.secrets set description = $2 where id = $1', [graph, guard.RUMEN_VAULT_OWNER_MARK]);
    assert.equal(await del(graph, 'graph_inference_service_role_key'), 1);
    assert.deepEqual(await secretNames(c), ['other_key', 'rumen_service_role_key']);
  });
});

test('r4 real PG: the operator presses Enter and installer-created secrets stay; the scan left nothing changed', { skip }, async () => {
  await withDb(async (c) => {
    await c.query('insert into cron.job (jobname, command) values ($1,$2)', ['rumen-tick', byName('rumen-tick', 'rumen_service_role_key')]);
    const asked = [];
    const r = await cleanup(c, { confirm: false, asked });
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(asked, ['graph_inference_service_role_key', 'rumen_service_role_key']);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key', 'rumen_service_role_key']);
    assert.deepEqual(await jobNames(c), [], 'the crons are still removed');
    assert.match(r.out, /you chose to keep it/);
  });
});

// ── Codex r3 #1 ────────────────────────────────────────────────────────────

const dynLookup = "(select decrypted_secret from vault.decrypted_secrets where name = current_setting('app.key_name'))";
const litLookup = (n) => `(select decrypted_secret from vault.decrypted_secrets where name = '${n}')`;

test('r3 real PG: command mixing a literal other_key lookup with a dynamic lookup retains every rumen secret', { skip }, async () => {
  await withDb(async (c) => {
    await c.query('insert into cron.job (jobname, command) values ($1,$2),($3,$4)', [
      'rumen-tick', byName('rumen-tick', 'rumen_service_role_key'),
      'mixed', `select net.http_post(url := 'https://example.com/hook', headers := jsonb_build_object('X-A', ${litLookup('other_key')}, 'Authorization', 'Bearer ' || ${dynLookup}))`
    ]);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key', 'rumen_service_role_key']);
    assert.match(r.out, /cron mixed \(unresolved Vault lookup\)/);
  });
});

test('r3 real PG: dynamic wrapper function (EXECUTE / setting-driven name) retains every rumen secret', { skip }, async () => {
  await withDb(async (c) => {
    await c.query(`create function public.get_key(k text) returns text language plpgsql as $f$
      declare v text; begin
        execute format('select decrypted_secret from vault.decrypted_secrets where name = %L', k) into v;
        return v;
      end $f$`);
    await c.query('insert into cron.job (jobname, command) values ($1,$2),($3,$4)', [
      'rumen-tick', byName('rumen-tick', 'rumen_service_role_key'),
      'via-wrapper', "select net.http_post(url := 'https://example.com/x', headers := jsonb_build_object('Authorization', public.get_key(current_setting('app.k'))))"
    ]);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key', 'rumen_service_role_key']);
    assert.match(r.out, /function public\.get_key \(unresolved Vault lookup\)/);
  });
});

test('r3 real PG: SQL wrapper with a setting-driven name retains; "or" after a literal lookup is not resolved', { skip }, async () => {
  await withDb(async (c) => {
    await c.query(`create function public.k2() returns text language sql as
      $f$ select decrypted_secret from vault.decrypted_secrets where name = 'other_key' or name = current_setting('app.k') $f$`);
    await c.query('insert into cron.job (jobname, command) values ($1,$2)', ['w', 'select public.k2()']);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await secretNames(c), ['graph_inference_service_role_key', 'other_key', 'rumen_service_role_key']);
  });
});

test('r3 real PG: aliased / limit-1 / ::uuid literal lookups of other secrets are resolved (rumen secrets deleted)', { skip }, async () => {
  await withDb(async (c) => {
    const id = (await c.query("select id from vault.secrets where name = 'other_key'")).rows[0].id;
    await c.query('insert into cron.job (jobname, command) values ($1,$2),($3,$4)', [
      'rumen-tick', byName('rumen-tick', 'rumen_service_role_key'),
      'aliased', `select net.http_post(url := 'https://example.com/a', headers := jsonb_build_object('A', (SELECT ds.decrypted_secret FROM vault.decrypted_secrets AS ds WHERE ds.name = 'other_key' LIMIT 1), 'B', (select decrypted_secret from vault.decrypted_secrets where id = '${id}'::uuid)))`
    ]);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await secretNames(c), ['other_key']);
  });
});

test('r3 real PG: extension-owned functions do not count as consumers', { skip }, async () => {
  await withDb(async (c) => {
    // pgcrypto (installed by SCHEMA) owns many functions; none mention vault,
    // and a dynamic Vault reader owned by no extension is still caught (above).
    await c.query('insert into cron.job (jobname, command) values ($1,$2)', ['rumen-tick', byName('rumen-tick', 'rumen_service_role_key')]);
    const r = await cleanup(c);
    assert.equal(r.value, 0, r.out);
    assert.deepEqual(await secretNames(c), ['other_key']);
  });
});
