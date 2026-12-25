# Safe Sync

[Safe Sync](https://safe-sync.wavey.info) lets a team make a change across one or many Safes,
check exactly what it does, and collect signatures without publishing it first.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/1-drift-dark.png">
  <img src="docs/1-drift-light.png" width="700" alt="Five chains differ from Ethereum. BNB Chain is missing an owner and Arbitrum requires one fewer signature.">
</picture>

1. **Prepare.** Paste a Safe address to find it on every chain and see what differs. Match owners and
   thresholds, or run the same calls on each Safe. Safes that already match are skipped.
2. **Check.** Read the decoded calls and simulate them. No wallet needed.
3. **Sign.** Choose **Private via URL** and share the batch as a link that each owner signs and passes on.
   Or create a signing room, where one link collects every signature.
4. **Execute.** Once enough owners have signed, anyone with the link can execute.

**Private means until execution.** Nothing goes to the Safe service. Anyone with the link can read the
batch, though ordinary links can require a separate code. The RPCs you choose see the transaction data.
Rooms store only encrypted data and close after seven days. Private batches skip the Safe queue, so agree
on nonces with the other owners. To run one batch after another, give it a later nonce in **Review**.

To use the public queue in Safe{Wallet}, choose **Safe API**, the default for **Manage owners**.
**Approve on-chain** needs neither a link nor the queue to carry signatures, but each owner pays gas.

Safe Sync can also manage proposers across Safes, and agents can prepare drafts with the
[agent guide](https://safe-sync.wavey.info/llms.txt). The app is one static page that you can run yourself.
Only signing rooms need their own server.

## Develop

Run `bun install` first. The sandbox and integration tests require Anvil.

- `bun run sandbox` starts local chains and a test wallet at http://localhost:8600.
- `bun run dev` serves the app at http://localhost:5173 using live networks.
- `bun test` runs the suite. Set `CHROME` to a Chrome or Chromium executable to include browser tests.
- `bun run build` writes `dist/safe-sync.html` and `dist/llms.txt`.

Vercel serves the committed `dist/` from `main`. Rebuild and commit the output when the app or
[agent guide](docs/agents.md) changes.

See [Worker setup and tests](worker/README.md) for the optional relay. Only room creation
and participation contact it.
