'use strict';
const fs = require('fs');
const path = require('path');

const PUBLIC_PREFIXES = ['NEXT_PUBLIC_', 'VITE_', 'REACT_APP_', 'EXPO_PUBLIC_', 'GATSBY_', 'NUXT_PUBLIC_', 'VUE_APP_', 'PUBLIC_'];
const SECRET_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|API[_-]?KEY|ACCESS[_-]?KEY|CLIENT[_-]?SECRET|WEBHOOK|CREDENTIAL|AUTH[_-]?KEY|SIGNING|ENCRYPTION|SERVICE[_-]?ROLE)/i;
const PUBLIC_SAFE_RE = /(PUBLISHABLE|ANON|PUBLIC[_-]?KEY|SITE[_-]?KEY|PROJECT[_-]?KEY|MEASUREMENT|TRACKING|APP[_-]?ID|CLIENT[_-]?ID)/i;
const PLACEHOLDER_RE = /^(|changeme|change-me|todo|your[-_ ].*|xxx+|<[^>]+>|\$\{[^}]+\}|placeholder|example|test|dummy|redacted|replace[-_ ]?me|insert[-_ ].*)$/i;
const REAL_SECRET_RE = /(sk-(live|proj|ant)-[A-Za-z0-9_-]{12,}|sk_live_[A-Za-z0-9]{12,}|rk_live_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{15,})/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FRAMEWORK_VARS = new Set(['NODE_ENV', 'PORT', 'HOST', 'HOSTNAME', 'CI', 'VERCEL', 'VERCEL_ENV', 'NETLIFY', 'RENDER', 'RAILWAY_ENVIRONMENT', 'FLY_APP_NAME', 'HOME', 'PATH', 'PWD', 'USER', 'SHELL', 'TZ', 'LANG', 'TERM']);

function isPublicName(name) { return PUBLIC_PREFIXES.some(p => name.startsWith(p)); }
function isSecretLike(name) { return SECRET_RE.test(name) && !PUBLIC_SAFE_RE.test(name); }
function inferType(name) {
  if (/(^|_)PORT$/.test(name)) return 'port';
  if (/(URL|URI|ENDPOINT|ORIGIN|DOMAIN|HOSTNAME)$/.test(name) || name === 'DATABASE_URL' || name === 'REDIS_URL') return 'url';
  if (/EMAIL/.test(name)) return 'email';
  if (/^(DEBUG|VERBOSE)$/.test(name) || /(_ENABLED|_DISABLED|_FLAG)$/.test(name) || /^ENABLE_/.test(name) || /^DISABLE_/.test(name)) return 'bool';
  if (/(TIMEOUT|_MS|_SECONDS|_DAYS|COUNT|LIMIT|_SIZE|_MAX|_MIN|RETRIES|WORKERS|CONCURRENCY)$/.test(name)) return 'int';
  if (isSecretLike(name)) return 'secret';
  return 'string';
}
function placeholderFor(name) {
  const t = inferType(name);
  if (name === 'PORT') return '3000';
  if (name === 'NODE_ENV') return 'development';
  if (name === 'LOG_LEVEL') return 'info';
  if (t === 'url') return name.includes('DATABASE') ? 'postgres://user:password@localhost:5432/app' : 'https://example.com';
  if (t === 'email') return 'you@example.com';
  if (t === 'bool') return 'false';
  if (t === 'int' || t === 'port') return '0';
  if (t === 'secret') return 'replace-with-your-secret';
  return '';
}

// Parse .env text. Values are kept in-memory only for shape checks; audit
// output never echoes them (see redact-by-construction in auditDeployEnv).
function parseEnv(text) {
  const entries = [];
  String(text || '').replace(/^﻿/, '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) { entries.push({ name: null, line: i + 1, malformed: true }); return; }
    let value = m[2].trim();
    const quoted = /^(['"]).*\1$/.test(value);
    if (quoted) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '').trim();
    entries.push({ name: m[1], value, line: i + 1, quoted });
  });
  return entries;
}

const USAGE_PATTERNS = [
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bprocess\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
  /\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bBun\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bDeno\.env\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  /\bos\.environ(?:\.get)?[([]\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  /\bos\.getenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  /\benviron\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  /\bos\.(?:Getenv|LookupEnv)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /\bENV(?:\.fetch)?[([]\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  /\bgetenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g,
  /\$_ENV\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g,
  /\benv::var\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /\boption_env!\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /\bSystem\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
];

function extractEnvUsage(files) {
  const vars = new Map();
  const add = (name, file, opts = {}) => {
    if (!NAME_RE.test(name)) return;
    if (!vars.has(name)) vars.set(name, { name, used_in: [], has_default: false, client_file: false, next_config_env: false });
    const v = vars.get(name);
    if (file && !v.used_in.includes(file)) v.used_in.push(file);
    if (opts.has_default) v.has_default = true;
    if (opts.client_file) v.client_file = true;
    if (opts.next_config_env) v.next_config_env = true;
  };
  for (const f of files || []) {
    const file = f.path || f.name || '(inline)';
    const content = String(f.content || '');
    const client = /['"]use client['"]/.test(content.slice(0, 500));
    const isNextConfig = /next\.config\.[a-z]+$/i.test(file);
    for (const re of USAGE_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(content))) {
        const after = content.slice(m.index + m[0].length, m.index + m[0].length + 60);
        const hasDefault = /^\s*(\|\||\?\?|,)/.test(after) || /^\s*\)\s*(\|\||\?\?)/.test(after);
        add(m[1], file, { has_default: hasDefault, client_file: client, next_config_env: isNextConfig && /\benv\s*:/.test(content) });
      }
    }
    // const { A, B: alias, C = 'x' } = process.env
    const destructure = content.matchAll(/\{([^}]{1,500})\}\s*=\s*(?:process\.env|import\.meta\.env)/g);
    for (const d of destructure) {
      for (const part of d[1].split(',')) {
        const p = part.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(=.*)?$/s) || part.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:/);
        if (p) add(p[1], file, { has_default: /=/.test(part), client_file: client });
      }
    }
    // Shell / YAML / Dockerfile references: ${NAME} and $NAME
    if (/\.(sh|bash|zsh|ya?ml)$/i.test(file) || /Dockerfile/i.test(file)) {
      for (const m of content.matchAll(/\$\{([A-Z_][A-Z0-9_]*)(?::[-?][^}]*)?\}/g)) add(m[1], file, { has_default: /:-/.test(m[0]) });
      for (const m of content.matchAll(/(?:^|\s)\$([A-Z_][A-Z0-9_]*)\b/g)) add(m[1], file, {});
    }
    // Bare public-prefixed names mentioned in config/docs code (e.g. env schema objects)
    for (const m of content.matchAll(/\b((?:NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|GATSBY|NUXT_PUBLIC|VUE_APP)_[A-Z0-9_]+)\b/g)) {
      add(m[1], file, { client_file: client });
    }
  }
  return [...vars.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function classify(v) {
  const pub = isPublicName(v.name);
  const secret = isSecretLike(v.name);
  return {
    name: v.name,
    used_in: v.used_in,
    exposure: pub || v.next_config_env ? 'browser (inlined at build time)' : v.client_file ? 'client file (check bundling)' : 'server only',
    timing: pub || v.next_config_env ? 'build-time — set before build, changing it needs a rebuild' : 'runtime',
    secret_like: secret,
    public_safe_name: PUBLIC_SAFE_RE.test(v.name),
    type: inferType(v.name),
    required: !v.has_default && !FRAMEWORK_VARS.has(v.name),
    has_code_default: !!v.has_default,
    framework_provided: FRAMEWORK_VARS.has(v.name),
  };
}

const HOST_NOTES = {
  vercel: ['Set each variable for Production (and Preview only if intended) — a Preview-only value is absent in production.', 'NEXT_PUBLIC_* values are frozen at build: after changing one, trigger a new deployment, not just a restart.', 'Env changes apply to new deployments only.'],
  netlify: ['Scope variables to the right context (Production vs Deploy Preview) and trigger a new deploy after changes.', 'VITE_/REACT_APP_ values are inlined at build time; changing them needs a rebuild.'],
  railway: ['Variables are per-service and per-environment; check the service that actually runs the code.', 'Reference variables (${{...}}) break silently if the source service is renamed.'],
  render: ['Environment groups do not auto-apply to new services — link the group explicitly.', 'Build-time public vars must exist during the build step, not only at runtime.'],
  fly: ['Secrets are set with fly secrets set and trigger a rolling restart; plain [env] values in fly.toml are not secret.', 'Build args (ARG) are baked into the image — never pass secrets as build args.'],
  docker: ['ARG values are baked into image layers and visible in image history — pass secrets at runtime (env_file / secrets), never as build args.', 'NEXT_PUBLIC_/VITE_ values must be present during the image build, which conflicts with runtime secrets: use a public-only value or runtime config injection.'],
  'github-actions': ['Repository secrets are not available to workflows from forks; environment secrets need the job to declare that environment.', 'Masking is best-effort: never echo a secret, even transformed (base64 defeats masking).'],
};

function auditDeployEnv(input = {}) {
  const files = input.files || [];
  const usage = extractEnvUsage(files);
  const exampleEntries = input.env_example != null ? parseEnv(input.env_example) : null;
  const envEntries = input.env_file != null ? parseEnv(input.env_file) : null;
  const documented = new Map((exampleEntries || []).filter(e => e.name).map(e => [e.name, e]));
  const present = new Map((envEntries || []).filter(e => e.name).map(e => [e.name, e]));
  const issues = [];
  const push = (severity, code, variable, message, fix) => issues.push({ severity, code, variable: variable || null, message, fix });

  const variables = usage.map(v => {
    const c = classify(v);
    c.documented_in_example = exampleEntries ? documented.has(v.name) : null;
    c.present_in_env_file = envEntries ? (present.has(v.name) ? !PLACEHOLDER_RE.test(present.get(v.name).value) : false) : null;
    return c;
  });

  for (const v of variables) {
    if (isPublicName(v.name) && v.secret_like) {
      push('critical', 'public-secret', v.name,
        `${v.name} has a browser-exposed prefix but a secret-like name — its value is inlined into JavaScript every visitor downloads.`,
        `Rename to a server-only name (drop the public prefix), read it in server code / a route handler / server action, and rotate the value: anything already deployed must be treated as published.`);
    }
    const raw = usage.find(u => u.name === v.name);
    if (raw && raw.next_config_env && v.secret_like) {
      push('critical', 'next-config-env-secret', v.name,
        `${v.name} is referenced in a next.config env block, which inlines values into the browser bundle regardless of prefix.`,
        'Remove it from the env block; read it server-side only and rotate the value.');
    }
    if (raw && raw.client_file && v.secret_like && !isPublicName(v.name)) {
      push('serious', 'secret-in-client-file', v.name,
        `${v.name} is read in a 'use client' file. Without a public prefix it will be undefined in the browser, and adding the prefix would publish it.`,
        'Move the read to a server component, route handler, or server action and pass only the safe result to the client.');
    }
    if (exampleEntries && !v.documented_in_example && !v.framework_provided) {
      push(v.required ? 'serious' : 'moderate', 'used-not-documented', v.name,
        `${v.name} is read in code (${v.used_in.slice(0, 3).join(', ')}) but missing from .env.example — the next deploy or teammate will not know to set it.`,
        `Add ${v.name}=${placeholderFor(v.name)} to .env.example and set it in the host's production environment.`);
    }
    if (envEntries && v.required && !v.present_in_env_file) {
      push('serious', 'required-missing-or-empty', v.name,
        `${v.name} is required by code but absent, empty, or a placeholder in the supplied env file. An empty string passes naive existence checks and fails on first real use.`,
        `Set a real ${v.name} value in the target environment before deploying.`);
    }
  }

  if (!exampleEntries && variables.some(v => !v.framework_provided)) {
    push('serious', 'no-env-example', null,
      'Code reads environment variables but no .env.example was supplied — there is no documented contract for what a deploy must set.',
      'Generate one with generate_env_example and commit it (placeholders only, never real values).');
  }
  if (exampleEntries) {
    for (const e of exampleEntries) {
      if (e.malformed) push('moderate', 'malformed-example-line', null, `.env.example line ${e.line} is not a NAME=value assignment.`, 'Fix or remove the line; parsers differ on malformed lines.');
      if (!e.name) continue;
      if (REAL_SECRET_RE.test(e.value) || (isSecretLike(e.name) && e.value.length >= 24 && !PLACEHOLDER_RE.test(e.value) && !/example|localhost/.test(e.value))) {
        push('critical', 'real-secret-in-example', e.name,
          `.env.example appears to contain a real value for ${e.name} (value redacted here). Example files get committed and shared.`,
          'Replace it with a placeholder, rotate the exposed value, and purge it from git history if it was committed.');
      }
      if (!usage.some(u => u.name === e.name) && !FRAMEWORK_VARS.has(e.name)) {
        push('minor', 'documented-not-used', e.name,
          `${e.name} is documented in .env.example but no supplied code reads it — stale documentation or a missing code path.`,
          'Remove it, or confirm the code that should read it exists (dynamic access is not detected).');
      }
    }
    const dupes = [...documented.keys()].filter(n => exampleEntries.filter(e => e.name === n).length > 1);
    for (const n of dupes) push('moderate', 'duplicate-key', n, `${n} is defined more than once in .env.example; parsers disagree on first-vs-last wins.`, 'Keep one definition.');
  }
  if (envEntries) {
    const get = n => present.get(n)?.value;
    if (/^(true|1)$/i.test(get('DEBUG') || '')) push('serious', 'debug-on', 'DEBUG', 'DEBUG is enabled in the supplied env file — in production this can leak stack traces and internals.', 'Set DEBUG=false for production.');
    if (get('NODE_TLS_REJECT_UNAUTHORIZED') === '0') push('critical', 'tls-verify-off', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS certificate verification for every outbound request.', 'Remove it; fix the certificate chain instead.');
    for (const e of envEntries.filter(e => e.name && inferType(e.name) === 'url' && e.value && !PLACEHOLDER_RE.test(e.value))) {
      if (/localhost|127\.0\.0\.1/.test(e.value) && input.production) {
        push('serious', 'localhost-url-in-prod', e.name, `${e.name} points at localhost in a production env file (value redacted).`, 'Point it at the production host before deploying.');
      }
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(e.value)) {
        push('moderate', 'url-missing-scheme', e.name, `${e.name} does not look like a URL with a scheme (value redacted) — clients often fail or treat it as a relative path.`, 'Include the scheme, e.g. https://…');
      }
    }
  }

  const weights = { critical: 30, serious: 15, moderate: 6, minor: 2 };
  const score = Math.max(0, 100 - issues.reduce((s, i) => s + weights[i.severity], 0));
  const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
  return {
    score, grade,
    host: input.host || null,
    summary: {
      variables_used: variables.length,
      required: variables.filter(v => v.required).map(v => v.name),
      build_time: variables.filter(v => v.timing.startsWith('build-time')).map(v => v.name),
      documented: exampleEntries ? [...documented.keys()] : null,
      issues_by_severity: Object.fromEntries(['critical', 'serious', 'moderate', 'minor'].map(s => [s, issues.filter(i => i.severity === s).length])),
    },
    variables,
    issues,
    host_notes: HOST_NOTES[String(input.host || '').toLowerCase()] || [],
    note: 'Static analysis of supplied files only. Dynamic access (process.env[someVar]), framework-injected vars, and values in the real host dashboard are not seen. Values from env files are never echoed in this report.',
  };
}

function generateEnvExample(input = {}) {
  const usage = extractEnvUsage(input.files || []);
  const existing = input.env_example != null ? parseEnv(input.env_example).filter(e => e.name) : [];
  const names = new Map();
  for (const v of usage) names.set(v.name, v);
  for (const e of existing) if (!names.has(e.name)) names.set(e.name, { name: e.name, used_in: [], has_default: false });
  const all = [...names.values()].sort((a, b) => a.name.localeCompare(b.name));
  const server = all.filter(v => !isPublicName(v.name));
  const client = all.filter(v => isPublicName(v.name));
  const render = v => {
    const c = classify(v);
    const meta = [`type: ${c.type}`, c.required ? 'required' : 'optional', v.used_in.length ? `used in: ${v.used_in.slice(0, 3).join(', ')}` : 'not read by supplied code'].join(' · ');
    return `# ${meta}\n${v.name}=${placeholderFor(v.name)}`;
  };
  const parts = ['# Copy to .env and fill in real values. Never commit real secrets in this file.'];
  if (server.length) parts.push('# --- Server only (never expose to the browser) ---\n' + server.map(render).join('\n\n'));
  if (client.length) parts.push('# --- Browser-exposed (inlined at build time; public values only) ---\n' + client.map(render).join('\n\n'));
  return { env_example: parts.join('\n\n') + '\n', variables: all.map(v => v.name), note: 'Placeholders only — no supplied env values are copied into the generated example.' };
}

function generateEnvValidator(input = {}) {
  const usage = extractEnvUsage(input.files || []);
  const existing = input.env_example != null ? parseEnv(input.env_example).filter(e => e.name).map(e => e.name) : [];
  const names = new Set([...usage.map(v => v.name), ...existing]);
  const specs = [...names].sort().map(name => {
    const v = usage.find(u => u.name === name) || { name, used_in: [], has_default: false };
    const c = classify(v);
    return { name, type: c.type, required: c.required && !FRAMEWORK_VARS.has(name), public: isPublicName(name) };
  }).filter(s => !FRAMEWORK_VARS.has(s.name) || s.name === 'PORT');
  const lang = String(input.language || 'typescript').toLowerCase();
  if (lang === 'python') {
    const rows = specs.map(s => `    (${JSON.stringify(s.name)}, ${JSON.stringify(s.type)}, ${s.required ? 'True' : 'False'}),`).join('\n');
    return {
      language: 'python', variables: specs,
      code: `# env_check.py — fail fast at boot when required env vars are missing or malformed.\n# Zero dependencies. Call check_env() before starting the app / in the build step.\nimport os, re, sys\n\nSPEC = [\n${rows}\n]\n\ndef _ok(kind, value):\n    if kind == "port": return value.isdigit() and 1 <= int(value) <= 65535\n    if kind == "int": return re.fullmatch(r"-?\\d+", value) is not None\n    if kind == "bool": return value.lower() in ("true", "false", "1", "0", "yes", "no")\n    if kind == "url": return re.match(r"^[a-z][a-z0-9+.-]*://", value) is not None\n    if kind == "email": return "@" in value and "." in value.split("@")[-1]\n    return True\n\ndef check_env():\n    problems = []\n    for name, kind, required in SPEC:\n        value = os.environ.get(name, "").strip()\n        if not value:\n            if required: problems.append(f"{name} is required but missing or empty")\n        elif not _ok(kind, value):\n            problems.append(f"{name} does not look like a valid {kind}")\n    if problems:\n        print("Environment check failed:\\n- " + "\\n- ".join(problems), file=sys.stderr)\n        raise SystemExit(1)\n`,
    };
  }
  const rows = specs.map(s => `  { name: ${JSON.stringify(s.name)}, type: ${JSON.stringify(s.type)}, required: ${s.required} },`).join('\n');
  return {
    language: lang === 'javascript' ? 'javascript' : 'typescript', variables: specs,
    code: `// env-check.${lang === 'javascript' ? 'js' : 'ts'} — fail fast at boot/build when required env vars are missing or malformed.\n// Zero dependencies. Import and call checkEnv() before the app starts (and in CI/build).\nconst SPEC = [\n${rows}\n]${lang === 'javascript' ? '' : ' as const'};\n\nfunction ok(type${lang === 'javascript' ? '' : ': string'}, value${lang === 'javascript' ? '' : ': string'})${lang === 'javascript' ? '' : ': boolean'} {\n  switch (type) {\n    case 'port': return /^\\d+$/.test(value) && +value >= 1 && +value <= 65535;\n    case 'int': return /^-?\\d+$/.test(value);\n    case 'bool': return /^(true|false|1|0|yes|no)$/i.test(value);\n    case 'url': return /^[a-z][a-z0-9+.-]*:\\/\\//i.test(value);\n    case 'email': return /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(value);\n    default: return true;\n  }\n}\n\nexport function checkEnv(env${lang === 'javascript' ? ' = process.env' : ': Record<string, string | undefined> = process.env'})${lang === 'javascript' ? '' : ': void'} {\n  const problems${lang === 'javascript' ? '' : ': string[]'} = [];\n  for (const { name, type, required } of SPEC) {\n    const value = (env[name] ?? '').trim();\n    if (!value) { if (required) problems.push(\`\${name} is required but missing or empty\`); }\n    else if (!ok(type, value)) problems.push(\`\${name} does not look like a valid \${type}\`);\n  }\n  if (problems.length) throw new Error('Environment check failed:\\n- ' + problems.join('\\n- '));\n}\n`,
  };
}

function compareEnvSets(input = {}) {
  const envs = input.environments || {};
  const names = Object.keys(envs);
  if (names.length < 2) throw new Error('environments must contain at least two named sets, e.g. { production: [...names], preview: [...names] }');
  const sets = Object.fromEntries(names.map(n => [n, new Set((envs[n] || []).map(String))]));
  const all = [...new Set(names.flatMap(n => [...sets[n]]))].sort();
  const drift = all.filter(v => names.some(n => !sets[n].has(v))).map(v => ({
    variable: v,
    present_in: names.filter(n => sets[n].has(v)),
    missing_from: names.filter(n => !sets[n].has(v)),
    secret_like: isSecretLike(v),
    public: isPublicName(v),
  }));
  const usage = input.files ? extractEnvUsage(input.files).map(v => v.name) : [];
  const missing_everywhere = usage.filter(v => !all.includes(v) && !FRAMEWORK_VARS.has(v));
  return {
    environments: Object.fromEntries(names.map(n => [n, [...sets[n]].sort()])),
    drift,
    used_in_code_but_in_no_environment: missing_everywhere,
    verdict: drift.length === 0 && missing_everywhere.length === 0 ? 'IN SYNC' : 'DRIFT',
    note: 'Names only — never pass real secret values to compare environments.',
  };
}

function deployChecklist(input = {}) {
  const host = String(input.host || 'vercel').toLowerCase();
  const audit = input.files ? auditDeployEnv({ files: input.files, env_example: input.env_example, host }) : null;
  const required = audit ? audit.summary.required : (input.variables || []);
  const buildTime = audit ? audit.summary.build_time : required.filter(isPublicName);
  return {
    host,
    required_variables: required,
    build_time_variables: buildTime,
    steps: [
      `Set every required variable in the ${host} production environment: ${required.join(', ') || '(none detected)'}.`,
      buildTime.length ? `Build-time variables (${buildTime.join(', ')}) must exist before the build runs; changing them requires a rebuild/redeploy, not a restart.` : 'No build-time (public-prefixed) variables detected.',
      'Confirm no secret-like name carries a public prefix (NEXT_PUBLIC_/VITE_/REACT_APP_/…) and no secret is passed as a Docker build arg or next.config env value.',
      'Run the generated env validator in the build/boot path so a missing or malformed variable fails the deploy instead of the first user request.',
      'Keep .env.example committed with placeholders only; keep real .env files out of git (.gitignore) and rotate anything that was ever committed.',
      ...(HOST_NOTES[host] || []),
      'After changing any variable, redeploy and verify the live app (not just the dashboard): hit a route that actually uses each integration.',
      'Webhook/API secrets are per-endpoint and per-environment: production must use the production endpoint secret, not the CLI/local one.',
    ],
    audit_score: audit ? audit.score : null,
    open_issues: audit ? audit.issues.filter(i => ['critical', 'serious'].includes(i.severity)) : [],
  };
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage', '__pycache__', '.venv', 'venv', 'vendor', 'target']);
const TEXT_EXT = /\.(js|jsx|ts|tsx|mjs|cjs|py|go|rb|php|rs|java|sh|bash|ya?ml|toml|json)$/i;
function scanDirectory(root) {
  const files = [];
  let envExample = null;
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.git')) walk(path.join(dir, entry.name)); continue; }
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (/^\.env\.(example|sample|template)$/.test(entry.name)) { envExample = fs.readFileSync(full, 'utf8'); continue; }
      if (/^\.env(\.|$)/.test(entry.name)) continue; // never read real env files in a directory scan
      if (!TEXT_EXT.test(entry.name) && entry.name !== 'Dockerfile') continue;
      const stat = fs.statSync(full);
      if (stat.size > 512 * 1024) continue;
      files.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
      if (files.length >= 2000) return;
    }
  };
  walk(root);
  return { files, env_example: envExample };
}

module.exports = { parseEnv, extractEnvUsage, auditDeployEnv, generateEnvExample, generateEnvValidator, compareEnvSets, deployChecklist, scanDirectory, isPublicName, isSecretLike, inferType };
