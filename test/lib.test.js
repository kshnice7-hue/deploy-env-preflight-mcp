'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractEnvUsage, auditDeployEnv, generateEnvExample, generateEnvValidator, compareEnvSets, deployChecklist, scanDirectory } = require('../src/lib');

const app = { path: 'src/app.ts', content: `
  const key = process.env.OPENAI_API_KEY;
  const url = process.env.NEXT_PUBLIC_API_URL;
  const port = process.env.PORT || 3000;
  const { DATABASE_URL, LOG_LEVEL = 'info' } = process.env;
` };

test('extracts JS usage incl. destructuring and defaults', () => {
  const names = extractEnvUsage([app]).map(v => v.name);
  assert.deepStrictEqual(names, ['DATABASE_URL', 'LOG_LEVEL', 'NEXT_PUBLIC_API_URL', 'OPENAI_API_KEY', 'PORT']);
  const usage = extractEnvUsage([app]);
  assert.strictEqual(usage.find(v => v.name === 'PORT').has_default, true);
  assert.strictEqual(usage.find(v => v.name === 'LOG_LEVEL').has_default, true);
});

test('extracts polyglot usage', () => {
  const files = [
    { path: 'a.py', content: "import os\nx = os.environ['PY_SECRET']\ny = os.getenv('PY_OPT', 'd')\n" },
    { path: 'b.go', content: 'v := os.Getenv("GO_TOKEN")' },
    { path: 'c.rb', content: "ENV.fetch('RB_KEY')" },
    { path: 'deploy.sh', content: 'echo ${SHELL_VAR} and ${WITH_DEFAULT:-x}' },
  ];
  const names = extractEnvUsage(files).map(v => v.name);
  for (const n of ['PY_SECRET', 'PY_OPT', 'GO_TOKEN', 'RB_KEY', 'SHELL_VAR', 'WITH_DEFAULT']) assert.ok(names.includes(n), n);
});

test('flags public-prefixed secret as critical, publishable key is fine', () => {
  const r = auditDeployEnv({ files: [{ path: 'x.ts', content: 'process.env.NEXT_PUBLIC_OPENAI_API_KEY; process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;' }], env_example: 'NEXT_PUBLIC_OPENAI_API_KEY=\nNEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=\nNEXT_PUBLIC_SUPABASE_ANON_KEY=\n' });
  const crit = r.issues.filter(i => i.code === 'public-secret');
  assert.strictEqual(crit.length, 1);
  assert.strictEqual(crit[0].variable, 'NEXT_PUBLIC_OPENAI_API_KEY');
  assert.match(crit[0].fix, /rotate/i);
});

test('flags used-not-documented and documented-not-used', () => {
  const r = auditDeployEnv({ files: [app], env_example: 'OPENAI_API_KEY=\nSTALE_VAR=\n' });
  assert.ok(r.issues.some(i => i.code === 'used-not-documented' && i.variable === 'DATABASE_URL'));
  assert.ok(r.issues.some(i => i.code === 'documented-not-used' && i.variable === 'STALE_VAR'));
  assert.ok(r.summary.build_time.includes('NEXT_PUBLIC_API_URL'));
});

test('real secret in .env.example is flagged and never echoed', () => {
  const fake = 'sk_live_' + 'A'.repeat(24);
  const r = auditDeployEnv({ files: [app], env_example: `OPENAI_API_KEY=${fake}\n` });
  assert.ok(r.issues.some(i => i.code === 'real-secret-in-example'));
  assert.ok(!JSON.stringify(r).includes(fake));
});

test('env file hazards without echoing values', () => {
  const r = auditDeployEnv({ files: [app], env_example: 'OPENAI_API_KEY=\nDATABASE_URL=\nNEXT_PUBLIC_API_URL=\n', env_file: 'OPENAI_API_KEY=\nDATABASE_URL=postgres://localhost:5432/app\nDEBUG=true\nNODE_TLS_REJECT_UNAUTHORIZED=0\n', production: true });
  for (const code of ['required-missing-or-empty', 'debug-on', 'tls-verify-off', 'localhost-url-in-prod']) {
    assert.ok(r.issues.some(i => i.code === code), code);
  }
  assert.ok(!JSON.stringify(r).includes('postgres://localhost'));
});

test('secret read in use-client file is serious', () => {
  const r = auditDeployEnv({ files: [{ path: 'c.tsx', content: "'use client';\nconst k = process.env.RESEND_API_KEY;" }], env_example: 'RESEND_API_KEY=\n' });
  assert.ok(r.issues.some(i => i.code === 'secret-in-client-file'));
});

test('generate example groups server vs browser, placeholders only', () => {
  const out = generateEnvExample({ files: [app] });
  assert.match(out.env_example, /Server only/);
  assert.match(out.env_example, /Browser-exposed/);
  assert.match(out.env_example, /OPENAI_API_KEY=replace-with-your-secret/);
  assert.match(out.env_example, /DATABASE_URL=postgres:\/\//);
});

test('generate validators for TS and Python', () => {
  const ts = generateEnvValidator({ files: [app], language: 'typescript' });
  assert.match(ts.code, /OPENAI_API_KEY/);
  assert.match(ts.code, /checkEnv/);
  const py = generateEnvValidator({ files: [app], language: 'python' });
  assert.match(py.code, /def check_env/);
  assert.match(py.code, /DATABASE_URL/);
});

test('compare env sets reports drift by name only', () => {
  const r = compareEnvSets({ environments: { production: ['A_KEY', 'B_URL'], preview: ['A_KEY'] }, files: [app] });
  assert.strictEqual(r.verdict, 'DRIFT');
  assert.ok(r.drift.some(d => d.variable === 'B_URL' && d.missing_from.includes('preview')));
  assert.ok(r.used_in_code_but_in_no_environment.includes('OPENAI_API_KEY'));
});

test('deploy checklist is host-specific', () => {
  const r = deployChecklist({ host: 'vercel', files: [app], env_example: 'OPENAI_API_KEY=\n' });
  assert.ok(r.required_variables.includes('OPENAI_API_KEY'));
  assert.ok(r.steps.some(s => /Production/.test(s)));
  assert.ok(r.steps.some(s => /rebuild|redeploy/i.test(s)));
});

test('scanDirectory skips node_modules and never reads real .env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envpre-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'process.env.MY_KEY');
  fs.writeFileSync(path.join(dir, 'node_modules', 'b.js'), 'process.env.SHOULD_NOT_APPEAR');
  fs.writeFileSync(path.join(dir, '.env'), 'MY_KEY=realvalue123');
  fs.writeFileSync(path.join(dir, '.env.example'), 'MY_KEY=\n');
  const { files, env_example } = scanDirectory(dir);
  assert.strictEqual(env_example, 'MY_KEY=\n');
  assert.ok(!JSON.stringify(files).includes('realvalue123'));
  assert.ok(!JSON.stringify(files).includes('SHOULD_NOT_APPEAR'));
  const r = auditDeployEnv({ files, env_example });
  assert.strictEqual(r.score, 100);
});
