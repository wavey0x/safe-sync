# Safe Sync

> Prepare Safe multisig transactions as links that a person can review, simulate and sign at https://safe-sync.wavey.info/.

For “propose a transaction”, return a clickable **Review in Safe Sync** link to an unsigned draft, with the same draft as plain text. Name each chain and Safe, summarize the changes and say that nothing was submitted. Leave the wallet disconnected. Stop there unless asked for live checks, a signing link, a room or submission. Drafts need no checkout or browser.

You write draft and proposer links. The app creates signing links and rooms after **Review**.

## Write a draft

1. Start with one line per Safe, `chainId:0xSafe`. Separate multiple chains with commas, as in `1,10:0xSafe`. List each chain and Safe pair once.
2. Add one action per line. Every Safe runs every action in order. Use separate drafts when actions differ between Safes.
3. End with `signing link` unless asked for another signing method.
4. For the link, join the lines with `/` after `https://safe-sync.wavey.info/#draft/`. Within each line, encode `%` as `%25`, spaces as `%20`, `"` as `%22`, `#` as `%23`, `(` as `%28`, `)` as `%29` and `/` as `%2F`. For a long draft, give only the text to paste into **Safe address**.

Use full 0x addresses and chain IDs, such as Ethereum 1, Optimism 10, Gnosis 100, Polygon 137, Base 8453 and Arbitrum One 42161. An ENS name does not tell you the chain. Write amounts as integers in base units, or wei for native currency. Look up missing details in trusted sources, ask about the rest and never guess.

Anyone with a draft can read it. Keep credentials, access codes and signatures out.

## Examples

The addresses are fictitious. Replace them.

### Transfer an ERC-20 token

One token with 18 decimals, from an Ethereum Safe to itself. `self` means the address of each Safe running the action. Replace it to send elsewhere. Check the token's address and decimals on every chain.

```text
1:0x1111111111111111111111111111111111111111
0x3333333333333333333333333333333333333333 transfer(address,uint256) self 1000000000000000000
signing link
```

```text
https://safe-sync.wavey.info/#draft/1:0x1111111111111111111111111111111111111111/0x3333333333333333333333333333333333333333%20transfer%28address,uint256%29%20self%201000000000000000000/signing%20link
```

### Swap one owner

Replace the first owner with the second on Ethereum and Optimism. Other owners and the threshold stay the same. Safes already swapped are skipped.

```text
1,10:0x1111111111111111111111111111111111111111
swap 0x2222222222222222222222222222222222222222 0x3333333333333333333333333333333333333333
signing link
```

```text
https://safe-sync.wavey.info/#draft/1,10:0x1111111111111111111111111111111111111111/swap%200x2222222222222222222222222222222222222222%200x3333333333333333333333333333333333333333/signing%20link
```

The other owner actions are `add 0xOwner`, `remove 0xOwner` and `threshold N`. Removing an owner lowers the threshold if too few owners would remain, so confirm that first. To match complete owner lists and thresholds across Safes, use **Manage owners** in the app.

### Call a contract

Call `setLimit(uint256)` with 25 on Base. Write the contract, the function with its exact argument types, then the arguments.

```text
8453:0x1111111111111111111111111111111111111111
0x3333333333333333333333333333333333333333 setLimit(uint256) 25
signing link
```

```text
https://safe-sync.wavey.info/#draft/8453:0x1111111111111111111111111111111111111111/0x3333333333333333333333333333333333333333%20setLimit%28uint256%29%2025/signing%20link
```

- Quote strings that contain spaces and large integers inside arrays, as in `"two words" ["1000000000000000000","2"]`.
- To send native currency with a call, put `value=WEI` before the function.
- For known calldata or a function that takes a tuple, write `0xTo 0xCalldata`.

### Send native currency

Send 1000 wei on Ethereum.

```text
1:0x1111111111111111111111111111111111111111
0x2222222222222222222222222222222222222222 value=1000
signing link
```

```text
https://safe-sync.wavey.info/#draft/1:0x1111111111111111111111111111111111111111/0x2222222222222222222222222222222222222222%20value=1000/signing%20link
```

## Review

Opening a draft replaces the person's working draft. They check it, choose **Review**, confirm the RPCs that will receive the calldata and choose **Simulate**. Safe Sync checks each transaction hash against its Safe and attempts simulation.

Report only checks you performed, and flag failures. Keep every requested Safe unless the person agrees to remove it.

## Signing methods

| Last line | Method | How owners sign |
| --- | --- | --- |
| `signing link` | **Private via URL** | In a signing link or room. Nothing goes to the Safe service. |
| `signing service` | **Safe API** | In the public Safe queue. An owner or authorized proposer submits the batch. |
| `signing onchain` | **Approve on-chain** | With a public transaction from each owner, who pays the gas. |

Private batches use each Safe's on-chain nonce without checking the queue, so owners need to agree on nonces. If another batch must run first, the person sets a later nonce in **Review**. Never query the Safe service about private batches. After **Review**, the person shares a private batch in one of two ways.

- **Copy signing link** copies the fixed batch. Each owner signs and passes on the updated link. **Require code** encrypts it with an access code to send separately.
- **Create room** gives everyone one link for the whole round.

### Signing rooms

A room link looks like `https://safe-sync.wavey.info/#r/…`. Owners sign in any order, and signatures appear for everyone with the room open. The server stores only encrypted data.

- When asked for a room, return a `signing link` draft and point to **Create room**. It needs **Require code** off.
- Anyone with the link can read the batch, add signatures and execute once enough owners have signed. Never post it publicly.
- The batch cannot change. Rooms close after seven days, but collected signatures stay valid.

Fetching a signing or room link returns only the app page. Open it in a browser or ask what it shows. Never describe a batch you have not seen.

## Transaction Builder JSON

When asked for a Transaction Builder batch, return JSON in a code block or file. The person selects the Safes, chooses **Build transaction**, pastes the JSON into **Payload** and chooses **Review**. Every selected Safe runs every call in order. A `chainId` in the JSON does not choose the destination.

This example sends 1000 wei, then calls `setLimit(uint256)` with 25.

```json
{
  "transactions": [
    {
      "to": "0x2222222222222222222222222222222222222222",
      "value": "1000",
      "data": "0x"
    },
    {
      "to": "0x3333333333333333333333333333333333333333",
      "value": "0",
      "contractMethod": {
        "name": "setLimit",
        "inputs": [{"name": "limit", "type": "uint256"}]
      },
      "contractInputsValues": {"limit": "25"}
    }
  ]
}
```

- Write `value` in wei as a decimal string.
- Give exact hex `data`, or `contractMethod` with `contractInputsValues` keyed by input name. Delegatecalls are rejected.
- Leave out `meta.createdFromSafeAddress` to keep every address as written. If present, that address becomes each destination Safe in targets and calldata, and owner changes are rebuilt for each Safe.

## Manage who can propose

Use `#proposers/` only for proposer permissions and `#draft/` for transactions. This link adds a proposer labeled Keeper bot and removes another on Ethereum and Base.

```text
https://safe-sync.wavey.info/#proposers/1,8453:0x1111111111111111111111111111111111111111/+0x2222222222222222222222222222222222222222:Keeper%20bot/-0x3333333333333333333333333333333333333333
```

Write Safes as in a draft, then `+0xAddress:Label` to add or `-0xAddress` to remove. Percent-encode the label. An owner signs the changes through the Safe API without gas. Proposers can submit to the queue, but their signatures do not count toward the threshold.
