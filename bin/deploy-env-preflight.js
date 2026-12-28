#!/usr/bin/env node
'use strict';
const fs = require('fs');
const { auditDeployEnv, generateEnvExample, generateEnvValidator, compareEnvSets, deployChecklist, scanDirectory } = require('../src/lib');

const FILES_SCHEMA = { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['content'] }, description: 'Source files to scan for env var reads: [{path, content}]. Names only are reported; values are never echoed.' };
const TOOLS = [
  { name: 'audit_deploy_env', description: 'Preflight a deploy\'s environment variables: scan supplied source files for env reads (JS/TS/Python/Go/Ruby/PHP/Rust/Java/shell), diff against .env.example, flag secret-like names with browser-exposed prefixes (NEXT_PUBLIC_/VITE_/...), secrets in client files or next.config env blocks, real secrets committed in .env.example, required-but-empty vars, DEBUG/TLS-off/localhost hazards. Returns 0-100 score, variable table (exposure, build-time vs runtime, type, required), issues and fixes. Env values are never echoed.',
    inputSchema: { type: 'object', properties: { files: FILES_SCHEMA, env_example: { type: 'string' }, env_file: { type: 'string', description: 'Optional env file text to shape-check (empty/placeholder/hazards). Values are never returned.' }, host: { type: 'string', enum: ['vercel', 'netlify', 'railway', 'render', 'fly', 'docker', 'github-actions'] }, production: { type: 'boolean' } }, required: ['files'] } },
  { name: 'generate_env_example', description: 'Generate a commit-safe .env.example from the variables code actually reads: grouped server-only vs browser-exposed, with type/required/used-in comments and placeholders only. Never copies supplied values.',
    inputSchema: { type: 'object', properties: { files: FILES_SCHEMA, env_example: { type: 'string' } }, required: ['files'] } },
  { name: 'generate_env_validator', description: 'Generate a zero-dependency boot/build-time env validator (TypeScript, JavaScript, or Python) that fails the deploy when required vars are missing, empty, or malformed (port/url/bool/int/email shape checks).',
    inputSchema: { type: 'object', properties: { files: FILES_SCHEMA, env_example: { type: 'string' }, language: { type: 'string', enum: ['typescript', 'javascript', 'python'] } }, required: ['files'] } },
  { name: 'compare_env_sets', description: 'Compare variable NAME sets across environments (production vs preview vs local) and against code usage; report drift. Pass names only, never values.',
    inputSchema: { type: 'object', properties: { environments: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } }, files: FILES_SCHEMA }, required: ['environments'] } },
  { name: 'deploy_checklist', description: 'Host-specific deploy env checklist (Vercel/Netlify/Railway/Render/Fly/Docker/GitHub Actions): required vars, build-time vars that need a rebuild, public-secret and rotation checks, post-deploy verification.',
    inputSchema: { type: 'object', properties: { host: { type: 'string' }, files: FILES_SCHEMA, env_example: { type: 'string' }, variables: { type: 'array', items: { type: 'string' } } } } },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'audit_deploy_env': return auditDeployEnv(args);
    case 'generate_env_example': return generateEnvExample(args);
    case 'generate_env_validator': return generateEnvValidator(args);
    case 'compare_env_sets': return compareEnvSets(args);
    case 'deploy_checklist': return deployChecklist(args);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

function runCli(argv) {
  const dir = argv.find(a => !a.startsWith('--')) || '.';
  const host = (argv.find(a => a.startsWith('--host=')) || '').split('=')[1];
  const failOn = (argv.find(a => a.startsWith('--fail-on=')) || '').split('=')[1];
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) { console.error(`Usage: deploy-env-preflight <project-dir> [--host=vercel] [--fail-on=serious] [--generate-example] [--generate-validator=typescript]`); process.exit(2); }
  const { files, env_example } = scanDirectory(dir);
  if (argv.includes('--generate-example')) { console.log(generateEnvExample({ files, env_example }).env_example); return; }
  const genVal = argv.find(a => a.startsWith('--generate-validator'));
  if (genVal) { console.log(generateEnvValidator({ files, env_example, language: genVal.split('=')[1] || 'typescript' }).code); return; }
  const result = auditDeployEnv({ files, env_example, host });
  console.log(JSON.stringify(result, null, 2));
  if (failOn) {
    const order = ['minor', 'moderate', 'serious', 'critical'];
    if (result.issues.some(i => order.indexOf(i.severity) >= order.indexOf(failOn))) process.exit(1);
  }
}

function runMcp() {
  process.stdout.on('error', () => process.exit(0));
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async chunk => {
    buf += chunk; let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const reply = obj => process.stdout.write(JSON.stringify(obj) + '\n');
      if (msg.method === 'initialize') reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'deploy-env-preflight-mcp', version: '0.1.0' } } });
      else if (msg.method === 'tools/list') reply({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
      else if (msg.method === 'tools/call') {
        try { const out = await callTool(msg.params.name, msg.params.arguments || {});
          reply({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } });
        } catch (e) { reply({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: `Error: ${e.message}` }] } }); }
      }
      else if (msg.method === 'ping') reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.id !== undefined && !String(msg.method || '').startsWith('notifications/'))
        reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  });
}

if (process.argv.length > 2) { try { runCli(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); } }
else runMcp();
