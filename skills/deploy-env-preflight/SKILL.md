---
name: deploy-env-preflight
description: Use when adding an integration or API key, touching environment variables or .env files, preparing a deploy (Vercel/Netlify/Railway/Render/Fly/Docker), or when a variable is undefined in production. Audit the code's actual env reads instead of guessing.
---

# Deploy env preflight

Whenever you add an integration, rename a variable, or prepare a deploy:

1. Run `audit_deploy_env` on the project's source files plus its `.env.example` (or the CLI on the project directory). Never state which variables a deploy needs from memory.
2. Fix critical/serious issues first: a secret-like name with a public prefix (`NEXT_PUBLIC_`, `VITE_`, …) means the value ships to browsers — rename it server-only, move the read to server code, and tell the user to rotate the value. Never fix an `undefined` client variable by adding a public prefix to a secret.
3. Add missing variables to `.env.example` with `generate_env_example` (placeholders only) and wire `generate_env_validator` into boot/build so a missing variable fails the deploy, not the first request.
4. Use `deploy_checklist` for the target host: build-time (public-prefixed) variables must be set before the build and need a redeploy to change; confirm production scope, then verify the live app after deploying.
5. Never print, log, or commit real env values. Compare environments by name only with `compare_env_sets`.
