# Safe Sync: notes for agents

To use the app, read [the agent guide](https://safe-sync.wavey.info/llms.txt) or its local copy in `docs/agents.md`.

For interface changes, follow the [UI copy](AGENTS.md#ui-copy) and [UI layout](AGENTS.md#ui-layout) rules.

## Checking a change in the browser

- Only for changes you can see: one quick look at the screen that changed. Logic is `bun test`'s job
  (about 3 s). Don't replay flows in the browser to test behavior (signing rounds, queues, who may do what);
  if a test doesn't cover it, add one.
- Use the fast sandbox: `bun run sandbox:fast` (launch configuration `sandbox-fast`). It has no Safe service
  pacing or throttling, and the sandbox wallet answers at once.
- Keep it running. It serves `dist/safe-sync.html` fresh on every request, so `bun run build` and reload.
- Go straight to the screen: `/link` opens a signing link for the sandbox's own batch, and the compose draft
  is already filled in.
- Read the page (text, attributes) rather than looking at screenshots, and wait for a state rather than a
  fixed time. Take one screenshot at the end when the change is visual.
- Slow loading and pacing only show in the normal sandbox (`bun run sandbox`).

## Tests

- When a feature goes, its tests go in the same commit.

## README

Keep the overview and setup instructions short. Skip README edits for routine feature work unless
the existing text would mislead readers. Leave implementation details in the code and tests.

Refresh the screenshot only when the example becomes misleading. `bun run screenshots` captures
all screens in headless Chrome. Commit only the light and dark images used in the README.
