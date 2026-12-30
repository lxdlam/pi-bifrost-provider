# AGENTS.md

Guidance for AI agents working in this repository. Human contributors: see [README.md](./README.md).

## What this is

A single-file [pi](https://pi.dev) provider extension (`index.ts`) for the [Bifrost](https://docs.getbifrost.ai/overview) LLM gateway. It discovers models from Bifrost's OpenAI-compatible endpoint and routes chat completions through it. There is no build step; the package ships TypeScript source directly.

## Commands

```bash
npm run check            # Biome lint/format + tsc --noEmit — must pass before any commit
npm test                 # full suite in mock mode (no network, no processes)
npm run test:integration # same suite against a real Bifrost + aimock fixture (needs network for npx)
npm run fixture          # keep the integration fixture running for manual testing
```

Always run `npm run check` and `npm test` before committing. Run `test:integration` when you touched anything on the request path (URL building, headers, streaming) — mock mode alone can miss real-gateway behavior. Both modes run the same `*.test.ts` files; backend-aware tests switch on `BIFROST_TEST_MODE`.

## Required: AI disclosure for AI-involved contributions

This repo's contribution policy (README § "AI policy and usage disclosure") requires every AI-involved contribution — a pull request or an issue — to disclose:

1. **Nature of involvement** — AI-assisted (human-driven with AI help) or agent-generated (agent did the work).
2. **The model used** — e.g. `claude-fable-5`.
3. **The agent harness / tooling** — e.g. Claude Code, Cursor, Copilot Workspace.

Disclose it at least once, somewhere a reviewer finds it easily: the PR description, the issue body, or a commit message (a trailer line is enough). It does not have to be repeated everywhere: a PR whose description carries the disclosure needs no per-commit trailers, so don't report a commit without one as a policy violation. The PR description is the usual place; example footer:

```markdown
## AI disclosure
- Involvement: agent-generated, human-reviewed
- Model: claude-fable-5
- Harness: Claude Code
```

Including the initial prompt or conversation history is encouraged but optional. Do not omit the disclosure — all changes receive human review, and undisclosed AI involvement violates repo policy.

## Code style

- Enforced by Biome (`biome.json`): tabs, double quotes, semicolons, trailing commas, 120-column lines. Don't hand-format; run `npx biome check --write <file>`.
- Strict TypeScript; `tsc --noEmit` must stay clean. No `any` without a modeled shape — upstream response types are modeled as deep-optional interfaces (`BifrostModel`) and narrowed with helpers (`nonEmpty`, `positiveInteger`).
- Comments document contracts and constraints only, not narration of the code.

## Contracts that are easy to break

These are documented inline in `index.ts` — read the comment at the site before changing:

- **`bifrostHeaders` uses `Authorization: null` as an active suppression sentinel** (keyless instances must not send pi's default Authorization header). Omission ≠ null. Raw `fetch` callers must filter nulls out.
- **`catalog` is the provider's single live model list.** The returned provider overrides `getModels` to read it, because `createProvider`'s own `getModels` is a snapshot taken at creation (pi-ai 1.x) and would hide every model restored, discovered at `/login`, or refreshed later. `replaceCatalog` must still mutate the array in place (`splice`): `createProvider` also keeps it by reference as its baseline.
- **models.json pins are honored only while pi accepts the file.** `readOverrides` parses but never validates — pi's schema changes between releases, and a copy of it drifts. pi's verdict reaches the extension through `ctx.modelRegistry.getError()` at `session_start`; `dropRejectedOverrides` then drops the pins and announces the notices they withheld. Don't reintroduce a local schema check.
- **Startup model discovery is best-effort.** The extension entry point must never throw on a down Bifrost; it warns on stderr and registers the provider anyway so `/login`-persisted models and `refreshModels` can recover.
- **`pricePerMillion` heuristically converts per-token prices** (values ≤ 0.01 are multiplied by 1e6). Changing the threshold silently corrupts pricing for real catalogs — don't touch without tests covering both units.
- **URL normalization** (`normalizeBifrostUrl`) accepts instance URLs, `/openai` mounts, and existing `/v1` bases, and strips trailing endpoint paths. New URL behavior needs cases in the "normalizes Bifrost instance and API URLs" test.
- **Credential precedence**: stored `/login` credentials > CLI flags > environment. A credential that carries its own URL "owns" its config — ambient fallbacks must not leak into it (see `credentialConfig`).
- **Session headers ride on the wrapped `bifrostCompletionsApi()`** (passed to `createProvider({ api })`), which sets `x-bf-session-id` and `x-session-id` and normalizes `sessionId` (see `withBifrostSessionHeader`). The compat `sendSessionAffinityHeaders` path is not enough on its own: the adapter skips it when cache retention is `"none"`. Swapping back to a bare `openAICompletionsApi()` silently stops the session headers from reaching Bifrost, so multi-turn logs lose grouping and session affinity; only the mock streaming tests would notice.

## Testing conventions

- Tests use `node:test` + `node:assert/strict`, run via `tsx` by `test/run-tests.ts` (which discovers `test/**/*.test.ts`). Add tests next to the existing ones in `test/provider.test.ts`; new files need the `.test.ts` suffix.
- Mock HTTP by passing a `fetch` implementation through the options that `fetchBifrostModels` / `createBifrostProvider` / stream options accept — never patch globals.
- Integration fixture knobs (ports, hosts, package pins, timeouts) are env vars documented in README § Testing.

## CI

- `ci.yml`: check + mock tests on every push/PR.
- `pr-triage.yml`: on every new outside PR, assigns the repository owner and approves the held CI runs if the change is substantive and touches only `index.ts`, `*.test.ts`, root Markdown and `LICENSE`. It runs on `workflow_run` with a write token: never check out or execute PR code there. Its `workflows:` list must match the `name:` of the PR workflows.
- `release.yml`: runs on pushes to `master` only. `npm run release -- x.y.z` opens a release PR and pushes the `vx.y.z` tag, but the tag alone releases nothing; once the PR is merged, the workflow publishes to npm and creates the GitHub release if the `package.json` version has a tag and is not yet published. Don't add a tag trigger — that publishes unreviewed PR commits.
- `integration.yml`: daily canary (03:00 UTC) against the **latest published** `@maximhq/bifrost`. A red canary with green CI means an upstream Bifrost change broke the provider — fix the provider or pin/report upstream; don't silence the workflow.
