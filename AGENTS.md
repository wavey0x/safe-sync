# Safe Sync

For requests to prepare or propose a transaction, start with [docs/agents.md](docs/agents.md), the source of `/llms.txt`. Return a private, unsigned `#draft/` link ending in `/signing%20link` unless the user requests another method. Leave the wallet disconnected. Skip the build and browser check. Safe Sync runs live checks when the reviewer chooses **Review**.

For changes to the app, see [CLAUDE.md](CLAUDE.md) and the [development notes](README.md#develop). After editing the guide, run `bun run build` and `bun test test/agents.test.ts`. Keep the published `dist/llms.txt` in sync.

## UI copy

Don’t narrate the screen. Put the action where it applies. Use familiar icons with accessible names when their meaning is clear.

## UI layout

- Cut before adding. Rarely used actions go behind ⓘ, not on the main screen.
- Say a thing once. No heading that restates what’s under it.
- Put each action beneath its step. Only the next action stands out.
- Use one line where it fits. Don’t box a single item.
- Line up edges and icons across cards.
- Give an icon one meaning. The cloud is always the Safe API.
- Keep one layout for every signing mode, on desktop and phone.
- `test/ui.test.ts` checks alignment and overflow. Extend it when a layout changes.
