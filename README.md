# Deploy Env Preflight MCP

Check a deploy's **environment variables** before they break production — or leak.

AI agents now write the code, add the integration, and tell you to "just set the env var". The failures are silent and specific:

- Code reads `OPENAI_API_KEY`, `.env.example` never mentions it, production doesn't have it. First user request fails.
- A key comes back `undefined` in a client component, so someone (often an AI editor) renames it `NEXT_PUBLIC_OPENAI_API_KEY` — and now the secret is inlined into JavaScript every visitor downloads.
- A `NEXT_PUBLIC_` / `VITE_` value was set after the build, or only in Preview. It stays wrong until a rebuild nobody triggers.
- A real secret sits in `.env.example`, committed and shared.

This tool scans the code for the variables it **actually reads**, diffs them against `.env.example`, classifies each one (server-only vs browser-exposed, build-time vs runtime, secret-like, required, type), and returns a 0–100 score with fixes. It also generates a commit-safe `.env.example` and a zero-dependency boot validator that fails the deploy instead of the first request.

**Values are never echoed.** Env files are shape-checked (empty / placeholder / hazard) in memory; reports contain names, booleans, and locations only. Directory scans never read real `.env` files at all.

Zero dependencies. No API key. Works as an MCP server, a Claude Code plugin, and a CLI/CI gate.

## Why

- Env/secrets management is a paid, per-seat market: Doppler Team is $21/user/month, Infisical Pro $20/identity/month (annual) — teams pay to stop `.env` chaos. This covers the audit + contract layer for free, inside your agent, before you need a secrets platform.
- The expensive mistakes are naming and timing mistakes, not storage mistakes: public prefixes publish secrets, build-time inlining freezes values, and per-environment scoping hides missing variables until production traffic arrives.

## Install

### Claude Code plugin

```
/plugin marketplace add kshnice7-hue/deploy-env-preflight-mcp
/plugin install deploy-env-preflight@deploy-env-preflight-marketplace
```

The bundled skill tells the agent to run the preflight whenever it adds an integration, touches env vars, or prepares a deploy — and to generate the validator instead of hoping the host is configured.

### MCP server (any client)

```
claude mcp add deploy-env-preflight -- npx -y deploy-env-preflight-mcp
```

### CLI / CI gate

```
npx deploy-env-preflight-mcp ./my-app --host=vercel --fail-on=serious
npx deploy-env-preflight-mcp ./my-app --generate-example > .env.example
npx deploy-env-preflight-mcp ./my-app --generate-validator=typescript > src/env-check.ts
```

Exit code 1 when an issue at or above the threshold is found — drop it into CI so a new undocumented variable or public-prefixed secret fails loudly.

## Tools

| Tool | What it does |
|---|---|
| `audit_deploy_env` | Scan source files for env reads (JS/TS, Python, Go, Ruby, PHP, Rust, Java, shell/YAML/Dockerfile), diff vs `.env.example`, flag public-prefixed secrets, secrets in `'use client'` files or `next.config` env blocks, real secrets in `.env.example`, required-but-empty vars, `DEBUG=true`, `NODE_TLS_REJECT_UNAUTHORIZED=0`, localhost URLs in prod → score + variable table + fixes |
| `generate_env_example` | Commit-safe `.env.example` from actual code usage: server-only vs browser-exposed groups, type/required/used-in comments, placeholders only |
| `generate_env_validator` | Zero-dependency boot/build validator (TypeScript / JavaScript / Python): required, non-empty, and shape checks (port, URL, bool, int, email) |
| `compare_env_sets` | Diff variable **name** sets across production / preview / local and against code usage; report drift |
| `deploy_checklist` | Host-specific checklist (Vercel, Netlify, Railway, Render, Fly, Docker, GitHub Actions): required vars, build-time vars needing a rebuild, rotation and verification steps |

Publishable/anon keys are not flagged as secrets: `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` pass; `NEXT_PUBLIC_OPENAI_API_KEY` does not, and the fix says to rotate — a deployed public secret is a published secret.

## Honest scope

Static analysis of supplied files. Dynamic access (`process.env[someVar]`), variables injected by the framework/host, and the real state of your host dashboard are not seen — compare name sets with `compare_env_sets` for that. Secret-like detection is name- and pattern-based; a renamed secret can be missed and an oddly named public value can be flagged. This is an engineering check, not a secrets manager and not a security audit.

## Sibling tools

- [plugin-preflight-mcp](https://github.com/kshnice7-hue/plugin-preflight-mcp) — pre-install security audit for MCP servers and Claude Code plugins
- [privacy-cookie-audit-mcp](https://github.com/kshnice7-hue/privacy-cookie-audit-mcp) — trackers, cookies, consent signals, policy links
- [email-auth-audit-mcp](https://github.com/kshnice7-hue/email-auth-audit-mcp) — SPF/DKIM/DMARC audit
- [a11y-audit-mcp](https://github.com/kshnice7-hue/a11y-audit-mcp) — WCAG 2.1 AA accessibility audit
- [ai-visibility-audit-mcp](https://github.com/kshnice7-hue/ai-visibility-audit-mcp) — AI-search (GEO) readiness audit
- [social-post-preflight-mcp](https://github.com/kshnice7-hue/social-post-preflight-mcp) — social post checks before publishing

## License

MIT
