# bloodwork — two apps over one clinical agent

**apps/bloodwork** reads Czech lab PDFs: upload, extract, verify, trend.
**apps/chat** is a clinical agent UI. Both talk to **workers/agent**; only
bloodwork talks to **workers/extract**. **apps/portal** (Moje krev, in progress)
adds accounts and storage over the same core — see the plan below.

```
apps/ packages/ workers/   the product
tests/  tools/  docs/      verification · pipeline & scripts · the arguments
data/ samples/             git-ignored patient data
```

Packages are raw TypeScript. Vite, wrangler's esbuild and Vitest compile `.ts`
directly, so there is no build step and no `dist` to go stale.

## Three rules that break something real

1. **Patient data never leaves the machine.** `data/` and `samples/*.pdf` are
   git-ignored, and `.claude/hooks/privacy-guard.mjs` refuses to stage them.
2. **The parsing layer exists twice** and must stay in step: Python in
   `tools/pipeline/src/normalize.py`, TypeScript in `packages/lab-core`, both
   reading `tools/pipeline/tests/parity_cases.json`.
3. **The PDF generators are font-locked.** Never touch
   `tools/pipeline/scripts/_fonts.py` — the demo data must regenerate
   byte-identically or CI's zero-diff check means nothing.

## Commands

```sh
npm test  ·  npm run typecheck  ·  npm run docs:check  ·  npm run build
npm run dev:extract + dev:agent + dev:bloodwork    # one terminal each
```

`npm install` points git at `.githooks/`; pre-push runs `docs:check`.

| For | Read |
|---|---|
| UI rules, Czech copy | [apps](apps/CLAUDE.md) |
| Prompts, tools, profiles | [packages/agent](packages/agent/CLAUDE.md) |
| Parsing, flags, charts | [packages/lab-core](packages/lab-core/CLAUDE.md) |
| Bindings, gate, deploy | [workers](workers/CLAUDE.md) |
| The one AI key, what may leave with it | [docs/openrouter.md](docs/openrouter.md) |
| Which suites cost money | [tests](tests/CLAUDE.md) |
| Demo data, fixtures | [tools/pipeline](tools/pipeline/CLAUDE.md) |
| The invariants, in full | [docs/constraints.md](docs/constraints.md) |
| The chat demo, planned | [docs/plans/chat-demo.md](docs/plans/chat-demo.md) |
| The chat UI second pass | [docs/plans/chat-ui.md](docs/plans/chat-ui.md) |
| The CSM pitch, planned | [docs/plans/csm-demo.md](docs/plans/csm-demo.md) |
| Reading any lab's sheet, planned | [docs/plans/lab-adaptability.md](docs/plans/lab-adaptability.md) |
| Mapping any lab's names, planned | [docs/plans/lab-mapping.md](docs/plans/lab-mapping.md) |
| Model pipeline loop, in progress | [docs/plans/model-loop.md](docs/plans/model-loop.md) |
| The portal, planned | [docs/plans/portal.md](docs/plans/portal.md) |
| The portal going public, planned | [docs/plans/moje-krev-public.md](docs/plans/moje-krev-public.md) |
| The AI context card, planned | [docs/plans/moje-krev-ai-context.md](docs/plans/moje-krev-ai-context.md) |
| Many people, any lab, in progress | [docs/plans/multi-user.md](docs/plans/multi-user.md) |
| Moje krev, run locally | [docs/moje-krev-handoff.md](docs/moje-krev-handoff.md) |
| Moje krev, the steps only Ondřej can do | [docs/moje-krev-go-live.md](docs/moje-krev-go-live.md) |
