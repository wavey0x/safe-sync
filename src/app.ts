// UI. Two screens: compose (proposer) and batch (signers and executors, opened from the link).
import { html, nothing, render, type TemplateResult } from 'lit-html'
import { guard } from 'lit-html/directives/guard.js'
import { keyed } from 'lit-html/directives/keyed.js'
import { live } from 'lit-html/directives/live.js'
import { formatEther, getAddress, isAddress, toFunctionSignature, toHex, type AbiParameter, type Address, type Hex } from 'viem'
import { addressKey, AddressColors } from './addressColors'
import { CHAINS } from './chains'
import { LOGO } from './logos'
import { icon, avatar, githubMark } from './icons'
import { warmLinkWorkers } from './linkWorkers'
import {
  allSteps, batchId, batchKey, chainName, chainOf, checkedSafe, client, config, decodeBatch, decodeLink, DEFAULT_DRAFT_SIGNING, delegateHash, delegateTypedData, describe, domainHash, encodeBatch, encodeReviewedBatch, execData,
  executedAt, executionOutcome, type Executed, findSafe, isStale, linesFromTx, linesFromTxBuilder, messageHash, msg, normalizeSig, onchainHash, parseActions, parseDraft, parseDraftPath, parseProposersPath, pickNonce, prepareTarget,
  type ProposerChanges, proposersPath, readSafe, replacementNonce, resolveNames, revertData, revertReason, safeTxHash, settingsFrom, short, sigOwner, SIGNINGS, signingOf, totpNow, txBuilderFrom,
  checkOperation, payloadKey, reviewBatch, reviewSafe, simulate, transactionClient, UnsafeTransaction, validProposerLabel, walletTypedData, ZERO,
  type Action, type Batch, type Found, type NonceChoice, type Prepared, type Queued, type RpcClient, type Signing, type Sim, type Step, type Target, type Tx,
} from './safe'
import * as svc from './service'
import {
  approvals, approveData, approvedSig, encodeSigs, fileText, fixedBatchEncoding, rawSignatureText, findSigned, keepOwners, MAX_FILE, MAX_MESSAGE, MAX_SIGS, mergeSigs, readFile, signaturesFor, signedBatchUrl, type Held, type Merge, type SignedItem,
} from './sharing'
import * as verified from './verified'
import { groupReviews, ownerChange, reviewKeys, startsOwnerList, type Difference, type Review } from './review'
import { ClosedRoom, createRoom, openRoom, ROOM, roomUrl, type RoomProof, type RoomSession } from './rooms'
import { createAccess, openLink, openProof, PRIVATE, privateProofBudget, proofSlot, readAccess, sealLink, sealProof, type Access } from './private'

// ---------------------------------------------------------------- state

type Sig = { owner: Address; sig: Hex; posted: boolean; uploading?: boolean }
type Kind = 'loading' | 'collecting' | 'ready' | 'waiting' | 'executed' | 'blocked' | 'unknown'
type Row = {
  tx: Tx; hash: Hex; sigs: Record<string, Sig>
  preview?: { rpc: RpcClient; result?: Sim | 'queued' }
  room?: { session: RoomSession; index: number }
  privateRow?: { access: Access; index: number; saved: Map<string, Hex> }
  // How this row's approvals are collected, from the batch's link. 'onchain': sigs only ever holds what approvedHashes says.
  mode: Signing
  linkSigner?: string // reserve room for the signature currently being requested, even if a peer link arrives meanwhile
  owners?: Address[]; threshold?: number; chainNonce?: number
  last?: { owners: Address[]; threshold: number } // the last read that succeeded: shown after a failed one, never counted
  reads?: number // reads started: an older one that answers late doesn't overwrite a newer one
  svc: 'loading' | 'ok' | 'none' | 'error' | 'off'; proposed: boolean; svcExecuted?: boolean; svcExecTx?: Hex; readAt: number // off: a link or on-chain batch
  approving?: Record<string, Hex> // on-chain approvals sent from this browser and not yet confirmed: owner (lowercase) → transaction
  unconfirmed?: Record<string, string> // of those, the ones the chain couldn't confirm yet (owner → why): still held, never sent twice
  unsaved?: boolean // this browser couldn't store its signatures: they're only in this page, and in any signed link copied from it
  approvedAt?: bigint; approveCost?: bigint // the block an approval confirmed in, so it's read at or after it; the gas it costs
  trusted?: boolean // false: proposed unsigned, so out of Safe{Wallet}'s queue until an owner signs
  proposer?: Address; proposing?: boolean // proposer: the delegate that proposed it, if one did
  others: { safeTxHash: Hex; isExecuted: boolean }[] // other transactions at the same nonce
  phase?: string; error?: string; fatal?: string; execHash?: Hex; execOk?: boolean; open?: boolean
  executedAs?: Executed | null; checkingExec?: boolean // what the chain says used this nonce, and how it went (null: it can't tell)
  uploadError?: string // a signature or proposal made here that didn't reach the service
  loaded?: Promise<void>; posting?: Promise<void>
}
type RpcAction = 'review' | 'simulate' | 'sign' | 'approve' | 'propose' | 'execute'
type RpcFor = (chainId: number) => RpcClient
type Consent = { action: RpcAction; targets: Target[]; accept: (rpc: RpcFor) => void; warnings?: Row[] }
type PublishConsent = { action: 'publish'; count: number }
type Wallet = { info: { name: string; icon: string; rdns: string }; provider: any }
/** Where the wallet menu opens: under the header's button, under Connect in a signing link's progress card, or in a footer. */
type WalletAt = 'header' | 'card' | 'footer'
type DelegationLookup = { data?: svc.Delegation[]; promise: Promise<void> }
/** Whether the connected wallet can pay to execute: unknown (empty) when the estimate fails, so execution says why. */
type Gas = { low?: boolean; gas?: bigint; need?: bigint; have?: bigint }
/** One owner in the target: `from` is who it started as (none for an added owner), `to` who it becomes (null: removed). */
type OwnerRow = { from?: string; to: string | null; at?: number } // at: when it was replaced, so replacements keep that order
// Copied once from a Safe, then edited independently of discovery and chain selection.
type PickTarget = { owners: OwnerRow[]; threshold: number | null; startedFrom: string; manualReference?: boolean }
type Editor = 'owners' | 'replicate'
type Draft = PickTarget & {
  safes: string[]; mode: Editor // safes: one address per field, first is the main Safe
  excluded: string[] // "chainId:safe" of chains left out
  requested?: Target[] // An imported draft specifies its chains. Never broaden discovery or silently skip a missing Safe.
  source: string
  // "chainId:safe" → the queued transaction to replace there, after the queue unless chosen. Without the Safe service it's
  // the nonce typed in Review, never lower than the Safe's own.
  nonces: Record<string, NonceChoice | number>
  protect?: boolean // an explicit choice for a private batch, never part of the Safe transaction
  signing: Signing // chosen before Review, so preparing a link or on-chain batch never asks the Safe service what's queued
  methods: Partial<Record<Editor, Signing>> // explicit choices and imports belong to their own action
  // The calls a source was read as, kept with it: a reload rebuilds from them without looking the source up again
  // (a Safe{Wallet} link is looked up in the Safe service, which a link or on-chain batch never asks).
  loaded?: { source: string; lines: string; note: string }
}
type Pick = Found & { selected: boolean }
type Appearance = 'system' | 'light' | 'dark'
type Endpoint = 'rpc' | 'service'
type Edit = {
  text: string
  state: 'typing' | 'checking' | 'saved' | 'bad'
  note?: string
  timer?: ReturnType<typeof setTimeout>
  check?: Promise<void>
}
// queue: other transactions queued at or after the on-chain nonce. same: this very transaction is one of them.
type Prep = Prepared & { queue?: Queued[]; same?: boolean; checking?: boolean; rpc?: RpcClient }
type Stage = 1 | 2 | 3 // Safe, Action, Review
/** One Safe's proposers as its Safe service lists them; `list` stays shown while it's read again. */
type ProposerRead = { list?: svc.Delegation[]; error?: string; reading?: boolean }
type Pending = { fragment: string; from: 'link' | 'file'; error?: string }
type PrivatePage = { access: Access; fragment: string; sigs?: string; revision: number; saving?: boolean; error?: boolean }

let storageOk = true
const store = {
  get: <T>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? '') ?? d } catch { return d } },
  set: (k: string, v: unknown): boolean => { try { localStorage.setItem(k, JSON.stringify(v)); return true } catch { storageOk = false; return false } },
}
// Discovery stays private until the user enters an action, including after a private draft left its marker.
const blank = (): Draft => ({ safes: [''], mode: 'owners', owners: [], threshold: null, startedFrom: '', excluded: [], source: '', nonces: {}, signing: DEFAULT_DRAFT_SIGNING, methods: {} })
/** A draft from before the choice existed uses the Safe service. One this version doesn't know stays off it: fail closed. */
const signingIn = (v: unknown): Signing => (v === undefined ? 'service' : SIGNINGS.includes(v as Signing) ? (v as Signing) : 'link')
/** Reads a Safe address out of whatever was pasted: a plain address, chain:0x…, or a Safe{Wallet} link. */
const addressIn = (s: string): Address | undefined => { const m = s.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/); return m ? getAddress(m[0]) : undefined }
/** Drafts saved by older versions kept all Safes in one text field. */
const asDraft = (d: Omit<Partial<Draft>, 'safes'> & { safes?: unknown }): Draft => {
  if (d.signing === 'link' && Object.keys(d).length === 1) return blank()
  const mode = d.mode === 'replicate' ? 'replicate' : 'owners', signing = signingIn(d.signing)
  // An older saved draft has just one method. Preserve it for the action it was saved with.
  const methods: Draft['methods'] = {}
  if (!d.methods || signing !== d.signing) methods[mode] = signing
  else for (const m of ['owners', 'replicate'] as const) if (d.methods[m] !== undefined) methods[m] = signingIn(d.methods[m])
  const safes = typeof d.safes === 'string' ? (d.safes.match(/0x[0-9a-fA-F]{40}/g) ?? []) : Array.isArray(d.safes) ? d.safes.map(String) : []
  const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v : [])
  // Only choices that name the queued transaction to replace: an older draft's plain 'replace' didn't say which, and a
  // typed nonce was for the batch it was typed for.
  const nonces = Object.fromEntries(Object.entries(d.nonces && typeof d.nonces === 'object' ? d.nonces : {}).filter(([, v]) => typeof v === 'string' && /^0x[0-9a-f]{64}$/i.test(v))) as Draft['nonces']
  const l = d.loaded as Draft['loaded'] | undefined
  const loaded = l && typeof l.source === 'string' && typeof l.lines === 'string' && typeof l.note === 'string' ? { source: l.source, lines: l.lines, note: l.note } : undefined
  const requested = list<Target>(d.requested).filter(t => Number.isSafeInteger(t?.chainId) && typeof t.safe === 'string' && isAddress(t.safe))
  return { ...blank(), ...d, mode, safes: safes.length ? safes : [''], owners: list<OwnerRow>(d.owners), excluded: list<string>(d.excluded), requested, nonces, signing, methods, loaded }
}
const keyOf = (f: { chainId: number; safe: string }) => `${f.chainId}:${f.safe}`

const dark = matchMedia('(prefers-color-scheme: dark)')
const motion = matchMedia('(prefers-reduced-motion: reduce)')
const narrow = matchMedia('(max-width: 680px)')
const markUrl = document.querySelector<HTMLLinkElement>('link[rel=icon]')!.href
const sandbox = (window as any).__SANDBOX__ as { fast?: boolean; rpcs: Record<string, string>; settings?: ReturnType<typeof settingsFrom> } | undefined
// Local fixtures have their own finite set of chains. Discovery in the sandbox stays local, even if a default is down.
const builtIn = sandbox?.rpcs ? Object.keys(sandbox.rpcs).map(Number) : CHAINS.map(c => c.id)
const networks = () => [...new Set([...builtIn, ...Object.keys(config.rpc).map(Number)])]

type CopyAction = 'review' | 'proposers' | 'batch' | 'code' | 'link' | 'signature' | 'export'
const S = {
  mode: 'compose' as 'compose' | 'batch' | 'proposers', stage: 1 as Stage,
  d: asDraft(store.get<Partial<Draft>>('safesync:draft', blank())),
  found: [] as Pick[], looking: new Map<string, { count: number; total: number; controller: AbortController }>(),
  previousTarget: null as PickTarget | null, pasteError: -1, ownerCheck: false,
  appearance: store.get<Appearance>('safesync:appearance', 'system'), showKey: false, resetting: false,
  walletError: '', connecting: false,
  lines: '', sourceNote: '', loadingSource: false, importLink: '', protectedSource: false,
  preparing: false, prepared: [] as Prep[], errors: [] as string[], names: {} as Record<string, Address>, link: '',
  linkId: '', linkError: '', dropping: false, linkAccess: undefined as Access | undefined, linkFingerprint: '', linkAlternates: [] as string[],
  pending: null as Pending | null, privatePage: undefined as PrivatePage | undefined, allowLookup: false, rejectedProofs: false,
  showCode: false, showFingerprint: false, showSigners: false,
  // The field that takes signatures sent by someone else is open.
  adding: false,
  // A link batch was signed here and its link hasn't been copied since: the signature is only in this browser.
  // Kept across visits (toSend), so reopening the link says so again.
  toSend: false,
  // Toggle Raw or Decoded. Long lists start fully expanded for signers.
  raw: false, toggledCalls: new Set<number>(),
  batch: null as Batch | null, encoded: '', alternates: [] as string[], id: '', rows: [] as Row[], loadError: '', pasted: '',
  // A link batch: whether the address bar holds every signature here ('behind': too long for it), whether it's updated yet
  // (not before the signatures it was opened with are merged), merges under way, and what the last one did.
  bar: 'ok' as 'ok' | 'behind', urlReady: false, urlLength: 0, merging: 0, mergeNote: '', mergeError: false, mergeAdded: 0,
  wallets: [] as Wallet[], provider: null as any, account: null as Address | null, menu: false as false | WalletAt,
  delegations: {} as Record<string, DelegationLookup>, // keyed "account:chainId"
  signing: false, executing: false, waiting: false, current: null as Row | null, execQueue: new Map<Row, RpcClient>(), gas: {} as Record<string, Gas>, // gas keyed "account:safeTxHash"
  open: new Set<string>(), notice: '', manualCopy: '' as '' | CopyAction, copied: '' as '' | CopyAction | 'saved' | 'file',
  settings: settingsFrom(store.get('safesync:settings', {})), settingsOpen: !!history.state?.settings, settingsChanged: false, closing: false,
  consent: null as Consent | PublishConsent | null,
  edits: {} as Record<string, Edit>, chainQuery: '', customOnly: false, enterChainId: false, openChain: null as number | null, addingChain: null as number | null,
  // The proposers page: its Safes (from its link), and each one's proposers keyed "chainId:safe".
  pSafes: [] as Found[], pErrors: [] as string[], proposers: {} as Record<string, ProposerRead>,
  // The changes made on it, kept in its link until they're done; the proposer being typed; the run that makes them.
  pChanges: { add: [], remove: [] } as ProposerChanges, newProposer: { address: '', label: '' }, proposerRun: '', proposersDone: '',
}

function applyAppearance() {
  if (!['system', 'light', 'dark'].includes(S.appearance)) S.appearance = 'system'
  document.documentElement.dataset.theme = S.appearance === 'system' ? dark.matches ? 'dark' : 'light' : S.appearance
}
applyAppearance()
dark.addEventListener('change', applyAppearance)
// Phones use shorter action labels and stack long call arguments below the function name.
narrow.addEventListener('change', () => {
  if (S.mode !== 'batch' || S.settingsOpen) return
  update()
})

// A sticky action can reveal a field well outside the viewport. Let the browser bring focus into view.
const focusAfterRender = (selector: string) => queueMicrotask(() => document.querySelector<HTMLElement>(selector)?.focus())
let screen = ''
let queued = false
// Network results arrive in bursts. Draw them together before the next paint. A direct interaction
// still renders in the next microtask, before any queued focus, and includes pending progress.
let frame = 0, timer = 0
function updateProgress() {
  if (queued || frame) return
  frame = requestAnimationFrame(update)
  timer = window.setTimeout(update, 100) // animation frames can pause in a background tab
}
verified.events.changed = updateProgress
const update = () => {
  if (frame) { cancelAnimationFrame(frame); clearTimeout(timer); frame = 0 }
  if (queued) return
  queued = true
  queueMicrotask(() => {
    queued = false
    const focused = document.activeElement?.getAttribute('data-focused-transaction')
    render(view(), document.body)
    // A lookup can join or split call groups while a jump destination has focus.
    if (focused && !document.activeElement?.matches(`[data-transactions~="${focused}"]`)) focusGroup(focused)
    const dialog = document.querySelector<HTMLDialogElement>('.rpc-consent')
    if (dialog && !dialog.open) dialog.showModal()
    if (addressMatches.length) syncAddressMatches()
    const next = S.settingsOpen ? 'settings' : S.mode === 'compose' ? String(S.stage) : S.mode
    const heading = document.querySelector<HTMLElement>('main h1')
    const title = next === 'batch' && !S.loadError ? 'Signing batch' : heading?.textContent?.trim()
    const pageTitle = title ? `${title} · Safe Sync` : 'Safe Sync'
    if (document.title !== pageTitle) document.title = pageTitle
    if (screen && next !== screen) {
      if (screen === 'settings') document.querySelector<HTMLElement>('header [aria-label="Settings"]')?.focus({ preventScroll: true })
      else {
        scrollTo(0, 0)
        heading?.focus({ preventScroll: true })
      }
    }
    screen = next
    followProgress()
    if (tipFor) showTip(tipFor)
  })
}

// Follow a new wallet request once. On short screens the request and Pause take priority over the row below.
let following: Row | null = null
function followProgress() {
  const current = (S.signing || S.executing) && !S.settingsOpen ? S.current : null
  if (current === following) return
  following = current
  if (!current) return
  const panel = document.querySelector<HTMLElement>('.sticky')
  if (!panel) return
  const pinned = getComputedStyle(panel).position === 'sticky'
  const target = pinned ? document.querySelector('tr.active') : panel
  target?.scrollIntoView({ block: pinned ? 'nearest' : 'start', behavior: motion.matches ? 'instant' : 'smooth' })
}

// One tooltip for every [data-tip]: shown at once on hover or keyboard focus, fixed to the viewport so a scrolling
// table can't clip it, and kept in step with its element across re-renders.
const tip = Object.assign(document.createElement('div'), { className: 'tip', role: 'tooltip' })
const copyStatus = Object.assign(document.createElement('span'), { className: 'sr-only copy-status', role: 'status' })
document.documentElement.append(tip, copyStatus)
let tipFor: Element | null = null, tipHide = 0
let lastCopy: HTMLElement | null = null, valueTimer = 0

// A match is the full address behind the value or its copy control, never a color, label or abbreviation.
const addressAt = (node: EventTarget | null) => node instanceof Element ? node.closest<HTMLElement>('[data-addr]') : null
let hoveredAddress: HTMLElement | null = null, focusedAddress: HTMLElement | null = null, tappedAddress: HTMLElement | null = null
let addressMatches: HTMLElement[] = []
function syncAddressMatches() {
  // A lookup or a disclosure can add occurrences, replace the active element or reuse a row.
  if (!hoveredAddress?.isConnected) hoveredAddress = null
  if (!focusedAddress?.isConnected) focusedAddress = null
  if (!tappedAddress?.isConnected) tappedAddress = null
  const key = (hoveredAddress ?? focusedAddress ?? tappedAddress)?.dataset.addr
  for (const el of addressMatches) if (!key || el.dataset.addr !== key) el.removeAttribute('data-matched')
  addressMatches = key ? [...document.querySelectorAll<HTMLElement>(`[data-addr="${key}"]`)] : []
  for (const el of addressMatches) el.toggleAttribute('data-matched', true)
}
function pointAtAddress(node: EventTarget | null) {
  const el = addressAt(node)
  if (hoveredAddress === el) return
  hoveredAddress = el
  syncAddressMatches()
}
document.addEventListener('pointerover', e => { if (e.pointerType !== 'touch') pointAtAddress(e.target) })
document.addEventListener('pointerout', e => { if (hoveredAddress) pointAtAddress(e.relatedTarget) })
document.addEventListener('focusin', e => {
  if (!(e.target instanceof Element && e.target.matches(':focus-visible'))) return
  hoveredAddress = null
  focusedAddress = addressAt(e.target)
  syncAddressMatches()
})
document.addEventListener('focusout', () => {
  if (focusedAddress) { focusedAddress = null; syncAddressMatches() }
})
addEventListener('blur', () => { hoveredAddress = focusedAddress = null; syncAddressMatches() })

function showTip(el: Element | null) {
  // The inline check replaces the hint on success. Keep the original hint intact for the next visit.
  tipFor = el?.isConnected && !(el === lastCopy && el.classList.contains('ok')) ? el : null
  const text = tipFor && tipFor === lastCopy ? "Couldn't copy" : tipFor?.getAttribute('data-tip')
  const href = tipFor?.getAttribute('data-tip-href')
  tip.classList.toggle('on', !!text)
  if (!tipFor || !text) return
  // Rebuilt only when it changes, so a re-render doesn't swap the link out from under the pointer.
  const key = `${text}\n${href ?? ''}`
  if (tip.dataset.key !== key) {
    tip.dataset.key = key; tip.textContent = text
    if (href) tip.append('\n', Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener noreferrer', textContent: tipFor.getAttribute('data-tip-more') ?? 'More' }))
    if (href === PAYLOAD_GUIDE.href) tip.append('\n', Object.assign(document.createElement('a'), { href: '/llms.txt', target: '_blank', rel: 'noopener noreferrer', textContent: 'Drafts and agent guide ↗' }))
  }
  tip.classList.toggle('mono', /^0x[0-9a-f]+$/i.test(text)) // addresses and hashes, in full on one line
  tip.classList.toggle('lines', text.includes('\n') || !!href) // a tooltip written in lines keeps them
  tip.classList.toggle('interactive', !!href)
  tip.classList.remove('tall')
  if (tip.offsetHeight > innerHeight - 16) tip.classList.add('tall')
  const a = tipFor.getBoundingClientRect(), t = tip.getBoundingClientRect()
  const above = a.top - t.height - 8, below = a.bottom + 8
  const useTop = above >= 8 || below + t.height > innerHeight - 8 && a.top > innerHeight - a.bottom
  const left = Math.min(Math.max(8, a.left + a.width / 2 - t.width / 2), innerWidth - t.width - 8)
  tip.style.left = `${left}px`
  tip.style.top = `${Math.max(8, Math.min(useTop ? above : below, innerHeight - t.height - 8))}px`
  // The pointer stays on the element even when the tooltip is pushed in from the viewport's edge.
  tip.dataset.side = useTop ? 'above' : 'below'
  tip.style.setProperty('--pointer', `${Math.min(Math.max(10, a.left + a.width / 2 - left), t.width - 10)}px`)
}
const tipTarget = (e: Event) => (e.target instanceof Element ? e.target.closest('[data-tip]') : null)
const inTip = (n: EventTarget | null) => n instanceof Node && tip.contains(n)
/** A tooltip with a link waits a moment as the pointer leaves, long enough to reach the link; on it, it stays. */
function leaveTip() {
  if (!tip.classList.contains('interactive')) return showTip(null)
  clearTimeout(tipHide); tipHide = window.setTimeout(() => showTip(null), 400)
}
document.addEventListener('pointerover', e => {
  if (inTip(e.target)) return clearTimeout(tipHide)
  const el = tipTarget(e)
  if (el) { clearTimeout(tipHide); showTip(el) } else if (tipFor) leaveTip()
})
document.addEventListener('pointerout', e => { if (!e.relatedTarget) showTip(null) })
document.addEventListener('focusin', e => { if (!inTip(e.target)) showTip(tipTarget(e)) })
document.addEventListener('focusout', e => { if (!inTip(e.relatedTarget)) showTip(null) }) // clicking its link keeps it
addEventListener('scroll', e => {
  if (inTip(e.target)) return
  // Focusing a field lower on the page can scroll it into view. Keep a keyboard user's guide link reachable.
  const focused = document.activeElement
  showTip(tipFor?.hasAttribute('data-tip-href') && (focused === tipFor || inTip(focused)) ? tipFor : null)
}, true)
addEventListener('resize', () => showTip(null))
// Put the guide next in the tab order while its tooltip is visible, then resume at the trigger.
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && tipFor) {
    if (tipFor.classList.contains('info')) e.preventDefault()
    if (inTip(e.target) && tipFor instanceof HTMLElement) tipFor.focus({ preventScroll: true })
    showTip(null)
  } else if (e.key === 'Tab' && tipFor instanceof HTMLElement) {
    if (inTip(e.target)) {
      if (e.target instanceof HTMLAnchorElement && (e.shiftKey ? e.target.previousElementSibling : e.target.nextElementSibling)) return
      tipFor.focus({ preventScroll: true })
      if (e.shiftKey) e.preventDefault()
    } else if (e.target === tipFor && !e.shiftKey && tipFor.hasAttribute('data-tip-href')) {
      e.preventDefault(); tip.querySelector('a')?.focus({ preventScroll: true })
    }
  }
})

/** The user's overrides replace each chain's defaults from now on, and are kept in this browser. */
function applySettings() {
  const before = config.rpc
  config.rpc = { ...sandbox?.settings?.rpc, ...S.settings.rpc }
  const changed = (id: number) => config.rpc[id] !== before[id]
  if (S.rows.some(r => changed(r.tx.chainId)) || S.prepared.some(p => changed(p.chainId))) verified.beginReview()
  for (const r of S.rows) if (changed(r.tx.chainId)) r.preview = undefined
  svc.config.service = { ...sandbox?.settings?.service, ...S.settings.service }
  svc.config.apiKey = S.settings.apiKey.trim()
  store.set('safesync:settings', S.settings)
}
applySettings()
// Fail closed: not one Safe service request while a link or on-chain batch is open, or a draft for one is being made,
// whatever code path asks. (The proposers page is about delegates, not a batch.)
svc.config.allowed = () => (S.mode === 'batch' ? !!S.batch && signingOf(S.batch) === 'service' : S.mode !== 'compose' || S.d.signing === 'service')
// `bun run sandbox:fast` (test/sandbox.ts) drops the 1 req/s pacing, which only matters against the real service.
if (sandbox?.fast) svc.config.gapMs = 0

// ---------------------------------------------------------------- compose: which Safes

// Bumped on every edit: results of an older Prepare are discarded, so a link never carries stale transactions.
let run = 0
function edited() {
  run++
  if (S.consent?.action === 'review') S.consent = null
  S.prepared = []; clearLink(); S.preparing = false; S.toggledCalls.clear()
  S.allowLookup = false
  saveDraft(); update()
}
// Private drafts stay in memory. Do not leave raw calldata in localStorage, including when switching from Safe API.
function saveDraft() {
  if (S.d.signing === 'link') {
    if (S.d.mode === 'replicate' && S.d.source) S.protectedSource = true
    store.set('safesync:draft', { signing: 'link' })
    return
  }
  // Switching actions must never autosave a private payload or private owner edits.
  const draft = { ...S.d }
  if (S.protectedSource) { draft.source = ''; draft.loaded = undefined }
  if (draft.mode === 'replicate' && draft.methods.owners === 'link') {
    draft.owners = []; draft.threshold = null; draft.startedFrom = ''; draft.manualReference = undefined
  }
  store.set('safesync:draft', draft)
}

// Keep its progress separate from the results. Partial responses must never choose the reference Safe.
async function lookup(a: Address, grouped = false) {
  if (S.looking.has(a)) return
  const requested = S.d.requested?.filter(t => t.safe === a)
  const ids = requested?.length ? requested.map(t => t.chainId) : networks()
  const progress = { count: 0, total: ids.length, controller: new AbortController() }
  S.looking.set(a, progress)
  S.found = S.found.filter(f => f.safe !== a)
  if (!grouped) edited()
  const res = await findSafe(a, 8000, ids, () => {
    progress.count++
    if (S.looking.get(a) === progress) updateProgress()
  }, progress.controller.signal)
  if (S.looking.get(a) !== progress) return
  S.looking.delete(a)
  const found = requested?.length ? requested.map(t => res.find(f => f.chainId === t.chainId) ?? { ...t, error: 'No Safe found at this address.' }) : res
  if (S.d.safes.some(x => addressIn(x) === a)) S.found.push(...found.map(f => ({ ...f, selected: !!f.state && !S.d.excluded.includes(keyOf(f)) })))
  if (S.looking.size) updateProgress()
  else { startTarget(); edited() }
}

/** The first time Safes are found, their most common owner set becomes the editable target. */
function startTarget() {
  if (S.d.owners.length || S.looking.size) return
  const base = baseOwners()
  if (!base.from) return
  setReference(base.from, false)
}

function setReference(f: Pick, manual: boolean) {
  if (!f.state) return
  S.d.owners = f.state.owners.map(o => ({ from: o, to: o }))
  S.d.threshold = f.state.threshold
  S.d.startedFrom = keyOf(f)
  S.d.manualReference = manual
}

function selectChains(list: Pick[], on: boolean) {
  const excluded = new Set(S.d.excluded)
  for (const f of list) {
    f.selected = on
    if (on) excluded.delete(keyOf(f))
    else excluded.add(keyOf(f))
  }
  S.d.excluded = [...excluded]
  startTarget(); edited()
}

function cancelSearches() {
  for (const progress of S.looking.values()) progress.controller.abort()
  S.looking.clear()
}

function forgetSafe(a: string) {
  S.found = S.found.filter(f => f.safe !== a)
  S.looking.get(a)?.controller.abort()
  S.looking.delete(a)
  S.d.excluded = S.d.excluded.filter(k => !k.endsWith(`:${a}`))
  S.d.requested = S.d.requested?.filter(t => t.safe !== a)
  for (const k of Object.keys(S.d.nonces)) if (k.endsWith(`:${a}`)) delete S.d.nonces[k]
}

function setSafe(i: number, value: string) {
  if (tryDraft(value)) return
  const before = addressIn(S.d.safes[i] ?? '')
  S.pasteError = -1; S.errors = []
  S.d.safes[i] = value
  const after = addressIn(value)
  if (before && before !== after && !S.d.safes.some(x => addressIn(x) === before)) forgetSafe(before)
  // A different main Safe starts a new target.
  if (i === 0 && after !== before) {
    S.d.owners = []; S.d.threshold = null; S.d.startedFrom = ''; S.previousTarget = null; S.ownerCheck = false
  }
  if (after && after !== before && !S.d.safes.some((v, j) => i !== j && addressIn(v) === after)) void lookup(after)
  else { startTarget(); edited() }
}

function removeSafe(i: number) {
  const a = addressIn(S.d.safes[i])
  S.d.safes.splice(i, 1)
  if (a && !S.d.safes.some(x => addressIn(x) === a)) forgetSafe(a)
  S.pasteError = -1; S.errors = []
  startTarget(); edited()
  focusAfterRender(`[data-address="${Math.min(i, S.d.safes.length - 1)}"]`)
}

function lookupAll() {
  const addresses = new Set(S.d.safes.map(addressIn).filter((a): a is Address => !!a && !S.looking.has(a)))
  if (addresses.size) edited() // invalidate the old preparation and save the draft once for the group
  return Promise.all([...addresses].map(a => lookup(a, true)))
}

async function retry(p: Pick) {
  if (!p.error) return
  p.error = undefined; update()
  try { p.state = await readSafe(p.chainId, p.safe); p.selected = !S.d.excluded.includes(keyOf(p)) } catch (e) { p.error = msg(e) }
  if (S.found.includes(p)) { startTarget(); edited(); resume() }
}

const isSelected = (f: Pick) => f.selected && !!f.state
const requestedTargets = () => S.d.requested?.filter(t => !S.d.excluded.includes(keyOf(t))) ?? []
const missingRequested = () => requestedTargets().some(t => !S.found.some(f => keyOf(f) === keyOf(t) && isSelected(f)))
/** Display order follows entered addresses, regardless of which lookup finishes first. */
function orderedSafes(includeExcluded = false) {
  const order = new Map<Address, number>()
  S.d.safes.forEach((s, i) => { const a = addressIn(s); if (a && !order.has(a)) order.set(a, i) })
  return S.found.filter(f => f.state && (includeExcluded || f.selected)).sort((a, b) => (order.get(a.safe) ?? -1) - (order.get(b.safe) ?? -1))
}

const selected = () => orderedSafes()

/** Include missing targets and any Safes explicitly added in the picker. */
function draftScope() {
  const requested = requestedTargets()
  return [...requested, ...selected().filter(f => !requested.some(t => keyOf(t) === keyOf(f)))]
}

/** Compare sets regardless of owner order, then thresholds within the winning set. */
function baseOwners() {
  const sel = selected(), keys = sel.map(f => f.state!.owners.map(a => a.toLowerCase()).sort().join())
  const owners = mostCommon(keys), matches = sel.filter((_, i) => keys[i] === owners.value)
  const threshold = mostCommon(matches.map(f => f.state!.threshold))
  return { from: matches.find(f => f.state!.threshold === threshold.value), total: sel.length, owners, threshold }
}

/** The owner list every Safe should end up with, straight from the stored target. */
function targetOwners() {
  const owners = S.d.owners.flatMap(r => (r.to === null ? [] : [r.to.trim() || r.from || ''])).filter(Boolean)
  const replace = S.d.owners.filter(r => r.from && r.to?.trim() && r.to.trim().toLowerCase() !== r.from.toLowerCase())
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).map(r => [r.from!, r.to!.trim()] as [string, string])
  return { owners, replace, threshold: S.d.threshold ?? 1 }
}

const validOwner = (s: string) => isAddress(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/i.test(s)

// The same checks drive field feedback and Review. A half-entered swap must not silently keep the old owner.
function ownerIssues(t: ReturnType<typeof targetOwners>) {
  const rows = new Map<number, string>(), seen = new Map<string, number>()
  S.d.owners.forEach(({ from, to }, i) => {
    if (to === null) return
    const value = to.trim(), key = value.toLowerCase()
    if (!value) rows.set(i, 'Enter an address or undo this change.')
    else if (!validOwner(value)) rows.set(i, 'Use a 0x address or name.eth.')
    else if (seen.has(key)) rows.set(from === to ? seen.get(key)! : i, 'Already in the owner list.')
    else seen.set(key, i)
  })
  const threshold = !t.owners.length ? 'Keep at least one owner.' : t.threshold < 1 || t.threshold > t.owners.length
    ? `Choose a threshold between 1 and ${t.owners.length}.` : ''
  return { rows, threshold }
}

// ---------------------------------------------------------------- compose: stages

function chooseAction(mode: Editor) {
  S.d.mode = mode
  S.d.signing = S.d.methods[mode] ?? (mode === 'owners' ? 'service' : DEFAULT_DRAFT_SIGNING)
}

/** Action needs a selected Safe; Review also needs a complete change. */
const reachable = (n: Stage) => n === 1 || (canContinue() && (n === 2 || !actionsFor().errors.length))

/** Each move is a browser history entry, so the browser's Back and Forward step through the stages too. */
function goTo(n: Stage) {
  if (n === 3) {
    const a = actionsFor()
    if (a.errors.length) {
      if (S.stage === 2 && S.d.mode === 'owners') {
        S.ownerCheck = true; update()
        queueMicrotask(() => document.querySelector<HTMLElement>('main [aria-invalid=true]')?.focus())
      } else { S.errors = a.errors; update() }
      return
    }
  }
  if (n > 1 && !canContinue()) return
  // Stepping back to the stage we came from is the browser's Back, so history doesn't fill with repeats.
  if (n < S.stage && history.state?.prev === n) return history.back()
  if (S.stage === 1 && n > 1) { chooseAction(S.d.mode); saveDraft() }
  history.pushState({ stage: n, prev: S.stage }, '', location.pathname + location.search)
  if (n === 3 && S.stage !== 3) verified.beginReview()
  S.stage = n; S.errors = []
  if (n === 2) restoreSource()
  resume(); update()
}

/** Once the Safes are found (again): no Safe selected sends you back to Safe, and Review builds its results. */
function resume() {
  if (S.settingsOpen || S.mode !== 'compose' || S.looking.size) return
  if (S.stage > 1 && missingRequested()) { S.stage = 2; history.replaceState({ stage: 2 }, '', location.pathname + location.search); update() }
  else if (S.stage > 1 && !selected().length) { S.stage = 1; history.replaceState({ stage: 1 }, '', location.pathname + location.search); update() }
  else if (S.stage === 3 && !S.prepared.length && !S.preparing && !S.consent) requestRpc('review', selected(), prepare)
}

// ---------------------------------------------------------------- compose: replicate a transaction

// A complete draft replaces the selection too. A signing link or action-only payload keeps it.
function tryDraft(input: string) {
  const text = input.trim()
  if (text.startsWith('{')) return false
  // A local copy can open the public room URL without navigating to the hosted app
  // or retaining the bearer secret in a saved draft.
  const roomLink = /^(?:https?:\/\/[^#\s]+)?#(r\/[\w-]*)$/.exec(text)
  if (roomLink) {
    location.hash = roomLink[1]
    return true
  }
  const link = /^(?:https?:\/\/[^#\s]+)?#(draft\/.*)$/.exec(text)
  if (link) openDraft(parseDraftPath(link[1]))
  else if (text.includes('\n') && (S.stage === 1 || /^\s*(?:[a-z0-9,-]+:\s*0x|signing(?:\s|$))/im.test(text))) openDraft(parseDraft(text))
  else return false
  return true
}

function pasteDraft(e: ClipboardEvent) {
  // A single-line address field would otherwise lose the line breaks before its input event.
  if (tryDraft(e.clipboardData?.getData('text/plain') ?? '')) e.preventDefault()
}

function openDraft({ targets, lines, signing, errors }: ReturnType<typeof parseDraft>, fromLink = false) {
  if (sandbox && targets.some(t => !networks().includes(t.chainId))) errors.push('Use a chain configured in this sandbox.')
  // A failed paste keeps the saved draft but must not leave its old calls ready for Review.
  sourceRead++; S.loadingSource = false; S.lines = ''; S.sourceNote = ''
  if (errors.length) {
    S.errors = ['Draft not imported. Your previous draft is unchanged.', ...errors]
    if (fromLink) {
      S.mode = 'compose'; S.stage = 1
      history.replaceState({ stage: 1 }, '', location.pathname + location.search)
      if (!S.found.length) void lookupAll()
    }
    return update()
  }
  cancelSearches()
  S.d = { ...blank(), safes: [...new Set(targets.map(t => t.safe))], requested: targets, mode: 'replicate', source: lines, signing, methods: { replicate: signing } }
  S.previousTarget = null; S.ownerCheck = false; S.pasteError = -1; S.found = []; S.names = {}; S.open.clear()
  S.errors = []; S.importLink = ''; S.protectedSource = false
  // Consume the fragment once. Returning from Review must keep edits made after opening the link.
  const url = location.pathname + location.search
  if (fromLink) history.replaceState({ stage: 2 }, '', url)
  else if (S.stage === 1) history.pushState({ stage: 2, prev: 1 }, '', url)
  S.mode = 'compose'; S.stage = 2
  void lookupAll()
  void loadSource()
}

function builderSource({ txs }: Batch) {
  txs.forEach(checkOperation)
  if (new Set(txs.map(payloadKey)).size !== 1)
    throw new Error('This batch has different calls across Safes. Choose a link with one shared set of calls.')
  return txBuilderFrom(txs[0])
}

function restoreSource() {
  if (S.stage > 1 && S.d.mode === 'replicate' && (S.d.source || S.importLink) && !S.lines) return loadSource()
}

let sourceRead = 0
async function loadSource(credential?: string) {
  const read = ++sourceRead, draft = S.d, src = draft.source.trim(), signing = draft.signing, fragment = S.importLink
  const encrypted = fragment.startsWith(PRIVATE)
  // A late response belongs to the draft, editor and approval method that requested it.
  const current = () => read === sourceRead && S.mode === 'compose' && S.stage > 1 &&
    S.d === draft && draft.mode === 'replicate' && draft.signing === signing && draft.source.trim() === src && fragment === S.importLink
  S.loadingSource = false
  if (encrypted && (!credential || signing !== 'link')) return update()
  if (!fragment && !src) { S.lines = ''; S.sourceNote = ''; S.errors = []; update(); return }
  if (!fragment && S.d.loaded?.source === src) { S.lines = S.d.loaded.lines; S.sourceNote = S.d.loaded.note; S.errors = []; return edited() }
  S.loadingSource = true; update()
  try {
    if (fragment) {
      const { batch } = await readSigningLink(fragment, encrypted ? await readAccess(credential!) : undefined)
      if (!current()) return
      // Import the calls alone. The proposer has already chosen the destination Safes and signing method.
      const source = builderSource(batch)
      const j = JSON.parse(source)
      S.lines = linesFromTxBuilder(j)
      S.sourceNote = `${plural(j.transactions.length, 'call')} from Safe Sync`
      S.d.source = source
      S.protectedSource = encrypted
      if (encrypted) S.d.protect = true
      S.importLink = ''
    } else if (src.startsWith('{')) {
      const j = JSON.parse(src)
      S.lines = linesFromTxBuilder(j)
      S.sourceNote = `${plural(j.transactions.length, 'call')} from a Transaction Builder file`
    } else if (!/^https?:\/\//i.test(src) && !/^[a-z0-9-]+:0x[0-9a-f]{64}$/i.test(src)) {
      const { actions, errors } = parseActions(src)
      if (errors.length || !actions.length) throw new Error(errors.join('\n') || 'Include at least one action.')
      S.lines = src
      S.sourceNote = plural(actions.length, 'action')
    } else {
      const hashes = src.match(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g)
      const hash = hashes?.length === 1 ? hashes[0] as Hex : undefined
      const chain = chainOf(src.match(/safe=([a-z0-9-]+):/i)?.[1] ?? src.match(/^([a-z0-9-]+):0x/i)?.[1] ?? '')
      if (!hash || !chain) throw new Error('Paste a Safe Sync link, a Safe{Wallet} transaction link or Transaction Builder JSON')
      if (S.d.signing !== 'service') throw new Error("A Safe{Wallet} link is looked up in the Safe service, which this batch doesn't use: paste Transaction Builder JSON instead")
      const t = await svc.getTx(chain.id, hash)
      if (!current()) return
      if (!t) throw new Error('That transaction isn\'t in the Safe Transaction Service')
      const addresses = src.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []
      if (addresses.some(a => !eq(a, t.safe))) throw new Error('This link names a different Safe from the transaction')
      S.lines = linesFromTx(t)
      S.sourceNote = `From ${chain.name} ${short(t.safe)}, nonce ${t.nonce}`
    }
    S.errors = []; S.d.loaded = { source: S.d.source.trim(), lines: S.lines, note: S.sourceNote }
  } catch (e) {
    if (!current()) return
    if (!encrypted) S.importLink = ''
    S.lines = ''; S.sourceNote = ''; S.errors = [msg(e)]
  }
  finally { if (read === sourceRead) { S.loadingSource = false; update() } }
  edited()
}

// ---------------------------------------------------------------- proposers

// Proposers (Safe{Wallet} delegates) live in each chain's Safe service, not on chain: an owner adds or removes one with
// a signature, no transaction, and one signature serves every chain (delegateTypedData). Their page is a link of its own,
// #proposers/eth,base:0xSafe/+0xNew:Label, that carries the changes made on it too: whoever makes them, owner or not, can
// send it to an owner, who opens it and applies them with one click.
const eq = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
const owns = (f: Found, a?: Address | null) => !!f.state?.owners.some(o => eq(o, a))
/** The page's Safes that are read and have a Safe service: the only ones that can have proposers. */
const withService = () => S.pSafes.filter(f => f.state && svc.serviceUrl(f.chainId))
const proposersLink = (targets: Target[], changes?: ProposerChanges) => `${base()}#${proposersPath(targets, changes)}`

/** Opens a proposers link. Safes this page already found aren't read again. */
function openProposers(path: string) {
  const { targets, changes, errors } = parseProposersPath(path)
  S.mode = 'proposers'; S.pErrors = errors; S.errors = []; S.copied = S.manualCopy = ''
  // Never offer a partial set of changes from an invalid link.
  S.pChanges = errors.length ? { add: [], remove: [] } : changes
  S.newProposer = { address: '', label: '' }; S.proposersDone = S.proposerRun = ''
  S.pSafes = errors.length ? [] : targets.map(t => S.found.find(f => keyOf(f) === keyOf(t) && f.state) ?? { ...t })
  for (const f of S.pSafes) if (!f.state) readOne(f)
  loadProposers(true)
  update(); scrollTo(0, 0)
}
/** The Safe's owners on one chain: who may add a proposer, and whose proposers count. */
function readOne(f: Found) {
  f.error = undefined; update()
  readSafe(f.chainId, f.safe).then(st => { f.state = st }, e => { f.error = msg(e) }).finally(update)
}

// When a change last landed in a Safe's list: a read that started before it is older than what's shown, so it's dropped.
const changedAt: Record<string, number> = {}
function readProposers(f: Found) {
  const k = keyOf(f), at = Date.now()
  S.proposers[k] = { list: S.proposers[k]?.list, reading: true }
  const land = (p: ProposerRead) => { S.proposers[k] = (changedAt[k] ?? 0) >= at ? { list: S.proposers[k]?.list } : p }
  return svc.proposers(f.chainId, f.safe).then(list => land({ list }), e => land({ error: msg(e) })).finally(update)
}
/** Each Safe's proposers, while its owners are read: again on the way in, the last list shown meanwhile. */
function loadProposers(again = false) { for (const f of S.pSafes) if (svc.serviceUrl(f.chainId) && (again || !S.proposers[keyOf(f)])) readProposers(f) }

/** As the service decides: named by a current owner, not expired. Any other can't propose, so it isn't shown. */
const proposersOf = (f: Found) => (S.proposers[keyOf(f)]?.list ?? []).filter(d => owns(f, d.delegator) && (!d.expiryDate || Date.parse(d.expiryDate) > Date.now()))

type ProposerRow = { delegate: Address; label: string; by: Address[]; on: Found[]; missing: Found[]; change?: 'add' | 'remove' }
/** Every proposer of the page's Safes, with the Safes it isn't one of yet: the most widespread first. */
function proposerRows(): ProposerRow[] {
  const read = withService().filter(f => S.proposers[keyOf(f)]?.list)
  const rows = new Map<string, { delegate: Address; labels: string[]; by: Address[]; on: Found[] }>()
  for (const f of read) for (const d of proposersOf(f)) {
    const r = rows.get(d.delegate.toLowerCase()) ?? { delegate: getAddress(d.delegate), labels: [], by: [], on: [] }
    r.labels.push(d.label)
    if (!r.by.some(b => eq(b, d.delegator))) r.by.push(d.delegator)
    if (!r.on.includes(f)) r.on.push(f)
    rows.set(d.delegate.toLowerCase(), r)
  }
  return [...rows.values()].map(r => ({ ...r, label: mostCommon(r.labels.filter(Boolean)).value ?? '', missing: read.filter(f => !r.on.includes(f)) }))
    .sort((a, b) => b.on.length - a.on.length || a.label.localeCompare(b.label))
}

const typedProposer = () => { const a = S.newProposer.address.trim(); return isAddress(a) ? getAddress(a) : undefined }
/** The typed proposer, once it can be added: a new address with its label. One that's listed is marked on its row instead. */
const typedAdd = () => { const delegate = typedProposer(), label = S.newProposer.label.trim(); return delegate && label && validProposerLabel(label) && !proposerRows().some(r => eq(r.delegate, delegate)) ? { delegate, label } : undefined }
/** The changes, with the typed proposer among them: what the link carries and the button applies. */
const changes = (): ProposerChanges => { const t = typedAdd(), add = S.pChanges.add; return { ...S.pChanges, add: t && !add.some(a => eq(a.delegate, t.delegate)) ? [...add, t] : add } }

/** Every proposer listed with its change, and the ones being added that aren't a proposer anywhere yet, last. */
function pageRows(typed = false): ProposerRow[] {
  const rows = proposerRows(), read = withService().filter(f => S.proposers[keyOf(f)]?.list), { add, remove } = typed ? changes() : S.pChanges
  for (const a of add) if (!rows.some(r => eq(r.delegate, a.delegate))) rows.push({ delegate: a.delegate, label: a.label, by: [], on: [], missing: read })
  return rows.map(r => ({ ...r, change: remove.some(d => eq(d, r.delegate)) ? 'remove' : add.some(a => eq(a.delegate, r.delegate)) && r.missing.length ? 'add' : undefined }))
}

/** The link is the page: each change goes into it, so a reload keeps it and Copy link sends it. */
function proposersChanged() {
  S.errors = []; S.proposersDone = ''; S.copied = S.manualCopy = ''
  history.replaceState(history.state, '', proposersLink(S.pSafes, changes())); update()
}
/** Marks a proposer to add everywhere it's missing, or to remove, or (no change) neither. */
function markProposer(r: ProposerRow, change?: 'add' | 'remove') {
  S.pChanges = { add: S.pChanges.add.filter(a => !eq(a.delegate, r.delegate)), remove: S.pChanges.remove.filter(d => !eq(d, r.delegate)) }
  if (change === 'add') S.pChanges.add.push({ delegate: r.delegate, label: r.label })
  if (change === 'remove') S.pChanges.remove.push(r.delegate)
  proposersChanged()
}
/** A typed address that's listed already goes onto its row; a new one goes in as a row of its own once it has a label. */
function enterProposer(commit = false) {
  const d = typedProposer(), row = d && pageRows().find(r => eq(r.delegate, d)), t = typedAdd()
  if (row?.missing.length) markProposer(row, 'add')
  else if (commit && t && !row) S.pChanges.add.push(t)
  else return proposersChanged()
  S.newProposer = { address: '', label: '' }; proposersChanged()
}

type ProposerOp = { delegate: Address; label: string | null; f: Found } // label null: remove
/**
 * What the connected wallet can do of the changes, and how many Safes are left for another owner: only an owner adds a
 * proposer, and only the owner who added it (or the proposer itself) removes it.
 */
function proposerPlan(rows: ProposerRow[]) {
  const ops: ProposerOp[] = []
  let left = 0
  for (const r of rows) {
    const safes = r.change === 'add' ? r.missing.filter(f => owns(f, S.account))
      : r.change === 'remove' ? r.on.filter(f => proposersOf(f).some(d => eq(d.delegate, r.delegate) && (eq(d.delegator, S.account) || eq(d.delegate, S.account)))) : []
    ops.push(...safes.map(f => ({ delegate: r.delegate, label: r.change === 'add' ? r.label || 'Proposer' : null, f })))
    left += r.change === 'add' ? r.missing.length - safes.length
      : r.change === 'remove' ? r.on.filter(f => proposersOf(f).some(d => eq(d.delegate, r.delegate) && !eq(d.delegator, S.account) && !eq(d.delegate, S.account))).length : 0
  }
  return { ops, left, adds: rows.filter(r => r.change === 'add'), removes: rows.filter(r => r.change === 'remove') }
}

/** Safe's delegate signature omits the Safe, chain and action. Use it only in the run the owner confirmed. */
async function delegateSig(account: Address, delegate: Address, current: () => boolean): Promise<Hex> {
  const totp = totpNow()
  const sig = normalizeSig(await ask(() => S.provider.request({ method: 'eth_signTypedData_v4', params: [account, delegateTypedData(delegate, totp)] }), current))
  if (!eq(await sigOwner(delegateHash(delegate, totp), sig), account)) throw new Error('The wallet returned a signature for a different account or message')
  return sig
}

/**
 * Makes every change the wallet can: one signature per proposer, then each chain's Safe service in parallel (each service
 * host keeps its own pace), each Safe's list changing as its service answers. A change done everywhere leaves the link;
 * what's left for another owner stays in it.
 */
async function applyProposers() {
  if (S.mode !== 'proposers' || S.pErrors.length || !S.account || S.waiting || S.proposerRun) return
  enterProposer(true)
  const account = S.account!, { ops } = proposerPlan(pageRows()), delegates = [...new Set(ops.map(o => o.delegate))], sigs: Record<string, Hex> = {}
  const safes = S.pSafes, url = location.href, provider = S.provider, my = ++session
  const current = () => S.mode === 'proposers' && !S.settingsOpen && S.pSafes === safes && location.href === url
    && session === my && S.account === account && S.provider === provider
  const finish = (errors: string[]) => {
    if (S.pSafes === safes) {
      S.proposerRun = ''
      if (S.mode === 'proposers') S.errors = errors
      update()
    }
  }
  const errors = new Set<string>()
  try {
    for (const [i, d] of delegates.entries()) {
      S.proposerRun = delegates.length > 1 ? `Confirm ${i + 1} of ${delegates.length} in your wallet` : 'Confirm in your wallet'; update()
      sigs[d] = await delegateSig(account, d, current)
      if (!current()) throw new Stopped()
    }
  } catch (e) { return finish([rejected(e) ? 'The request was rejected in your wallet.' : msg(e)]) }
  const verb = ops.every(o => o.label !== null) ? 'Adding' : ops.every(o => o.label === null) ? 'Removing' : 'Updating'
  let done = 0
  const tick = () => { if (current()) { S.proposerRun = `${verb} ${done} of ${ops.length}…`; update() } }
  tick()
  await Promise.all(ops.map(async ({ delegate, label, f }) => {
    const k = keyOf(f), signature = sigs[delegate]
    try {
      if (label !== null) {
        await svc.addProposer(f.chainId, { safe: f.safe, delegate, delegator: account, label, signature }, current)
        const list = (S.proposers[k]?.list ?? []).filter(d => !(eq(d.delegate, delegate) && eq(d.delegator, account)))
        S.proposers[k] = { list: [...list, { safe: f.safe, delegate, delegator: account, label, expiryDate: null }] }; changedAt[k] = Date.now()
      } else {
        for (const d of proposersOf(f).filter(d => eq(d.delegate, delegate) && (eq(d.delegator, account) || eq(delegate, account)))) {
          await svc.removeProposer(f.chainId, { safe: f.safe, delegate, delegator: d.delegator, signature }, current)
          S.proposers[k] = { list: (S.proposers[k]?.list ?? []).filter(x => x !== d) }; changedAt[k] = Date.now()
        }
      }
    } catch (e) { errors.add(`${chainName(f.chainId)}: ${msg(e)}`) }
    done++; tick()
  }))
  if (!current()) return finish(['The wallet or page changed. Refresh to check which proposer changes completed.'])
  const after = proposerRows()
  S.pChanges = {
    add: S.pChanges.add.filter(a => { const r = after.find(r => eq(r.delegate, a.delegate)); return !r || r.missing.length }),
    remove: S.pChanges.remove.filter(d => after.some(r => eq(r.delegate, d))),
  }
  S.proposerRun = ''; proposersChanged(); S.errors = [...errors]
  if (!errors.size && !S.pChanges.add.length && !S.pChanges.remove.length) {
    S.proposersDone = verb === 'Adding' ? 'Added ✓' : verb === 'Removing' ? 'Removed ✓' : 'Done ✓'
    setTimeout(() => { S.proposersDone = ''; update() }, 2500)
  }
  update()
}

// ---------------------------------------------------------------- compose: prepare and share

function actionsFor(): { actions: Action[]; errors: string[] } {
  if (S.d.mode === 'replicate') return S.lines ? parseActions(S.lines) : { actions: [], errors: ['Load a transaction to replicate first.'] }
  const t = targetOwners(), issues = ownerIssues(t)
  const errors = [...new Set(issues.rows.values())]
  if (issues.threshold) errors.push(issues.threshold)
  return { actions: [{ kind: 'sync', owners: t.owners, threshold: t.threshold, replace: t.replace }], errors }
}

async function prepare(rpc: RpcFor) {
  const my = ++run
  const targets = selected().map(f => ({ chainId: f.chainId, safe: f.safe }))
  const a = actionsFor()
  S.errors = [...a.errors]
  if (!targets.length) S.errors.push('Find and select at least one Safe.')
  S.prepared = []; clearLink()
  if (S.errors.length) return update()
  S.preparing = true; update()
  try {
    const names = await resolveNames(a.actions)
    if (my !== run) return
    S.names = names
    S.prepared = targets.map(x => ({ ...x, notes: [] }))
    update()
    await Promise.all(targets.map((x, i) => prepareOne(x, i, my, a.actions, names, rpc(x.chainId))))
  } catch (e) { if (my === run) S.errors.push(msg(e)) }
  if (my === run) { S.preparing = false; update(); void buildLink() }
}

/**
 * Builds one Safe's transaction. What's already queued decides its nonce, so nothing queued is replaced unless chosen.
 * A link or on-chain batch doesn't ask the Safe service: it takes the Safe's on-chain nonce, or a later one typed in Review.
 */
async function prepareOne(x: Target, i: number, my: number, actions: Action[], names: Record<string, Address>, rpc: RpcClient) {
  let queue: Queued[] = []
  const chosen = S.d.nonces[keyOf(x)]
  const p: Prep = await prepareTarget(x, actions, names, S.d.signing !== 'service' ? async tx => Math.max(tx.nonce, typeof chosen === 'number' ? chosen : 0) : async tx => {
    // A chain without a Safe service has no queue to read: the on-chain nonce it is.
    if (svc.serviceUrl(tx.chainId)) queue = await svc.queued(tx.chainId, tx.safe, tx.nonce).catch(e => { throw new Error(`Couldn't read the queue: ${msg(e)}`) })
    return pickNonce(tx, queue, typeof chosen === 'string' ? chosen : 'after').nonce
  }, rpc, S.prepared.length === 1 ? warmLinkWorkers : undefined)
  if (my !== run) return
  p.rpc = rpc
  p.queue = queue; p.same = !!p.tx && queue.some(q => q.nonce === p.tx!.nonce && q.safeTxHash.toLowerCase() === p.hash)
  S.prepared[i] = p; updateProgress()
}

function retryPrepare(i: number) {
  const rpc = S.prepared[i].rpc!
  const x = { chainId: S.prepared[i].chainId, safe: S.prepared[i].safe } // only the target: nothing from the failed try carries over
  verified.refreshSafe(x.chainId, x.safe)
  S.prepared[i] = { ...x, notes: [] }; clearLink(); update()
  void prepareOne(x, i, run, actionsFor().actions, S.names, rpc).then(buildLink)
}

/** Something other than this transaction is queued, so the proposer picks: go after it, or replace one of them. */
const queuedAhead = (p: Prep) => !!p.tx && !p.error && !p.same && !!p.queue?.length

function chooseNonce(p: Prep, choice: NonceChoice) {
  if (!queuedAhead(p)) return
  if (choice === 'after') delete S.d.nonces[keyOf(p)]; else S.d.nonces[keyOf(p)] = choice
  void useNonce(p, replacementNonce(p.state!.nonce, p.queue!, choice))
}

/** Anything but a nonce the Safe can still use puts back the one in use. */
function typeNonce(p: Prep, field: HTMLInputElement) {
  const nonce = /^\d+$/.test(field.value.trim()) ? Number(field.value) : NaN
  const ok = Number.isSafeInteger(nonce) && nonce >= p.state!.nonce
  field.value = String(ok ? nonce : p.tx!.nonce)
  if (!ok) return
  if (nonce === p.state!.nonce) delete S.d.nonces[keyOf(p)]; else S.d.nonces[keyOf(p)] = nonce
  void useNonce(p, nonce)
}

/** Redoes only this Safe: its nonce, hash and on-chain hash check. The link is made again afterwards. */
async function useNonce(p: Prep, nonce: number) {
  saveDraft()
  if (nonce === p.tx!.nonce) return update()
  const tx = { ...p.tx!, nonce }, hash = safeTxHash(tx)
  p.tx = tx; p.hash = hash; p.checking = true; clearLink(); update()
  const onchain = await onchainHash(tx, p.rpc!).catch(e => e)
  if (p.tx !== tx) return // chosen again meanwhile
  p.checking = false
  if (onchain !== hash) p.error = typeof onchain === 'string' ? `Hash mismatch: local ${hash}, on-chain ${onchain}` : `Couldn't check the hash: ${msg(onchain)}`
  update(); void buildLink()
}

const prepKind = (p: Prep) => (p.error ? 'attention' : p.skip ? 'synced' : p.tx && !p.checking ? 'ready' : 'loading')

/** A draft's Safes for these Safes on these chains: every other chain a Safe is found on is left out. */
function onlyOn(on: { chainId: number; safe: string }[]) {
  const safes = [...new Set(on.map(t => t.safe))], keys = new Set(on.map(keyOf))
  const chains = networks()
  return { safes, excluded: safes.flatMap(safe => chains.map(chainId => keyOf({ chainId, safe })).filter(k => !keys.has(k))) }
}

const LONG_TIP = 'Exceeds Telegram’s 4,096 characters. Drop the complete file on Safe Sync to open it.'
/** The link as a text file. A file is only a link too long to paste: dropping it on the page opens it like the link. */
function saveFile(url: string, id: string) {
  const text = url.includes('#proposers/') ? url : fileText(url)
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: url.includes('#' + PRIVATE) ? 'safe-sync-private.txt' : `safe-sync-${id}.txt` })
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}

/** The batch Review has ready, as its link and fingerprint. */
async function linkNow() {
  const txs = S.prepared.filter(p => prepKind(p) === 'ready').map(p => p.tx!)
  const signing = S.d.signing === 'service' ? {} : { signing: S.d.signing } // in the link's header, which decides
  const batch = reviewBatch({ title: '', created: Date.now(), txs, labels: {}, src: null, ...signing })
  const protect = batch.signing === 'link' && S.d.protect === true
  const { encoded: shortest, alternates } = await encodeReviewedBatch(batch, undefined, MAX_MESSAGE)
  const encoded = protect ? fixedBatchEncoding(txs.length, shortest, alternates,
    body => privateProofBudget(MAX_MESSAGE - base().length - 1, body)) : shortest
  const access = protect ? await createAccess(encoded) : undefined
  const fragment = access ? await sealLink(access, encoded) : encoded
  return { link: `${base()}#${fragment}`, id: batchId(batch), access, alternates: protect ? [] : alternates, fingerprint: batchKey(batch) }
}
// Prepare one link for both sharing and opening. A change (including a nonce choice) supersedes an encode in flight.
let linkRevision = 0
let creatingRoom = false, roomError = ''

async function startRoom() {
  if (creatingRoom || !S.link || S.linkAccess || S.d.signing !== 'link') return
  const revision = linkRevision, link = S.link
  creatingRoom = true; roomError = ''; update()
  try {
    const secret = await createRoom(link.split('#')[1])
    if (revision === linkRevision && S.link === link && S.mode === 'compose' && S.stage === 3)
      location.hash = ROOM + secret
  } catch (e) {
    if (revision === linkRevision) roomError = msg(e)
  } finally { creatingRoom = false; update() }
}
function clearLink() {
  roomError = ''
  linkRevision++
  S.link = ''; S.linkId = ''; S.linkError = ''; S.copied = S.manualCopy = ''
  S.linkAccess = undefined; S.linkFingerprint = ''; S.linkAlternates = []; S.showCode = false
}
async function buildLink() {
  if (S.preparing || !S.prepared.some(p => prepKind(p) === 'ready') || S.prepared.some(p => prepKind(p) === 'loading')) return
  if (S.d.requested?.length && S.prepared.some(p => p.error)) {
    S.linkError = 'Retry the failed checks or go back to Safe and deselect those targets.'
    return update()
  }
  const revision = ++linkRevision
  try {
    const { link, id, access, fingerprint, alternates } = await linkNow()
    if (revision !== linkRevision) return
    S.link = link; S.linkId = id; S.linkAccess = access; S.linkFingerprint = fingerprint; S.linkAlternates = alternates
  } catch (e) {
    if (revision !== linkRevision) return
    S.linkError = msg(e)
  }
  update()
}
let copyTimer = 0, writeRevision = 0
/** Stay in the click's user gesture. A slower, earlier attempt must never announce the latest copy. */
async function writeClipboard(text: string) {
  const revision = ++writeRevision
  if (lastCopy) clearValueCopy()
  if (S.copied) { S.copied = ''; update() }
  let ok = false
  try { await navigator.clipboard.writeText(text); ok = true } catch { /* also unavailable outside a secure context */ }
  return revision === writeRevision ? ok : undefined
}
function shared(what: CopyAction | 'saved' | 'file') {
  if (what === 'link' || what === 'signature' || what === 'file') toSend(false)
  clearTimeout(copyTimer)
  S.manualCopy = ''; S.copied = what; update()
  copyTimer = window.setTimeout(() => { S.copied = ''; update() }, 1600)
}

function saveLink() {
  if (S.link) { saveFile(S.link, S.linkId); shared('saved') }
}

/** The credential is deliberately separate from Copy link and Save as file. Only show the private code on request. */
function accessTools(access: Access) {
  return S.showCode ? html`<div class="row code-fallback">
    <input readonly autocomplete="off" spellcheck="false" class="mono small" aria-label="Private access code" .value=${access.code} @focus=${(e: any) => e.target.select()}>
    <button class="ghost" @click=${() => { S.showCode = false; update() }}>Hide code</button>
  </div>` : html`<button class="ghost text-btn" aria-label="Copy access code" aria-description="Keep this code to reopen the link. Share it separately." @click=${() => copyAction('code')}>
    ${copyLabel('code', 'Copy access code', 'lock')}
  </button>`
}

// ---------------------------------------------------------------- batch

// Signatures are kept per safeTxHash, so they carry over when a batch is edited into a new link. A link batch's are kept
// under keys of their own, one per signer, so the same transaction in an ordinary link never finds them (nor uploads
// them), and two tabs adding different signers never overwrite each other. On-chain approvals aren't kept: only the chain
// says who approved. What this browser sent and the chain hasn't confirmed yet is, so a reload goes on waiting for it
// instead of approving twice.
const sigKey = (r: { hash: Hex }) => `safesync:sig:${r.hash}`
// The one way across: a private batch's signatures, once its owner chose to publish them.
const published = new Map<Hex, Row['sigs']>()
const proofPrefix = 'safesync:link-proof:'
const proofKey = (h: Hex, owner: string) => `${proofPrefix}${h}:${owner}`
const oldProofKey = (h: Hex) => `safesync:link-sig:${h}` // where an earlier version kept a link batch's signatures: still read
/** Keeps a row's signatures in this browser. When it won't store them, the row says so: they're only in this page. */
function saveSigs(r: Row) {
  if (r.mode === 'service') r.unsaved = !store.set(sigKey(r), Object.fromEntries(Object.entries(r.sigs).map(([k, s]) => [k, { owner: s.owner, sig: s.sig }])))
  if (r.mode !== 'link' || r.room) return
  // Encrypted batches never read or write a plaintext proof, even for the very same Safe transaction.
  const local = r.privateRow
  if (local) {
    for (const [owner, { sig }] of Object.entries(r.sigs)) {
      if (local.saved.get(owner) === sig) continue
      local.saved.set(owner, sig)
      const key = proofSlot(local.access, local.index, owner)
      void sealProof(local.access, local.index, sig).then(ciphertext => {
        if (local.saved.get(owner) === sig && !store.set(key, ciphertext)) throw new Error('Not saved')
      }).catch(() => { local.saved.delete(owner); r.unsaved = true; update() })
    }
    return
  }
  // Each signer's own key, written only if it holds nothing or a signature that sorts after this one (the one every
  // browser keeps): a tab that reads the other's change never writes it back, so tabs settle instead of echoing.
  let ok = true
  for (const [k, x] of Object.entries(r.sigs)) {
    const had = store.get<string>(proofKey(r.hash, k), '')
    if (had !== x.sig && !(/^0x[0-9a-f]{130}$/.test(had) && had < x.sig)) ok = store.set(proofKey(r.hash, k), x.sig) && ok
  }
  r.unsaved = !ok
}
/** Stored signatures these rows haven't already recovered, from any tab or an earlier visit. */
async function keptSigs(rows: Row[], changed?: Set<string>): Promise<[number, Hex][]> {
  const lock = rows[0]?.privateRow?.access
  if (lock) {
    let keys: string[] = []
    try { keys = changed ? [...changed] : Object.keys(localStorage) } catch {}
    const saved = keys.filter(k => k.startsWith(lock.storage)).slice(0, MAX_SIGS)
    const entries = await Promise.all(saved.map(k => openProof(lock, store.get(k, '')).catch(() => undefined)))
    return entries.filter((x): x is [number, Hex] => !!x && x[0] < rows.length && !Object.values(rows[x[0]].sigs).some(s => s.sig === x[1]))
  }
  // Index once, even when the same transaction is in several rows. A peer tab tells us which
  // keys changed, so only opening a batch or returning to the tab needs a full scan.
  const keys = new Map<string, string[]>(rows.map(r => [r.hash, []]))
  try {
    for (const k of changed ?? Object.keys(localStorage)) {
      if (!k.startsWith(proofPrefix)) continue
      const end = k.indexOf(':', proofPrefix.length)
      if (end > 0) keys.get(k.slice(proofPrefix.length, end))?.push(k)
    }
  } catch {}
  return rows.flatMap((r, i) => {
    const own = keys.get(r.hash)!, legacy = oldProofKey(r.hash)
    const old = !changed || changed.has(legacy) ? store.get<Record<string, { sig?: unknown }>>(legacy, {}) : {}
    if (!own.length && !Object.keys(old).length) return []
    const known = new Set<string>(Object.values(r.sigs).map(x => x.sig))
    const stored = [
      ...own.map(k => store.get<unknown>(k, '')),
      ...Object.values(old).map(x => x?.sig),
    ]
    return stored
      .filter((x): x is Hex => typeof x === 'string' && /^0x[0-9a-fA-F]{130}$/.test(x))
      .filter(sig => !known.has(sig.toLowerCase()))
      .map((sig): [number, Hex] => [i, sig])
  })
}
// On-chain approvals sent from this browser and not confirmed yet, per safeTxHash: owner (lowercase) → transaction. Each
// change reads the store first, so two pages of one batch (or a batch opened again) don't undo each other's.
const approvingKey = (h: Hex) => `safesync:approving:${h}`
const sentApprovals = (h: Hex) => Object.fromEntries(Object.entries(store.get<Record<string, Hex>>(approvingKey(h), {})).filter(([, t]) => /^0x[0-9a-f]{64}$/i.test(t)))
function holdApproval(r: Row, owner: string, tx: Hex) {
  r.approving = { ...r.approving, [owner]: tx }
  if (!store.set(approvingKey(r.hash), { ...sentApprovals(r.hash), [owner]: tx })) r.error = "Sent, but this browser couldn't save that it was: don't approve again before it confirms"
}
function releaseApproval(r: Row, owner: string, tx: Hex) {
  if (r.approving?.[owner] === tx) delete r.approving[owner]
  if (r.unconfirmed) delete r.unconfirmed[owner]
  const all = sentApprovals(r.hash)
  if (all[owner] === tx) { delete all[owner]; store.set(approvingKey(r.hash), all) }
}

// Each link opened gets an id: work begun for an earlier one (its decode, a merge, a wallet run) stops instead of landing
// on this one. What a wallet already returned still goes to the row it was asked for. `shown`: the id of the batch on
// screen, so nothing updates the address bar for it once another link is being opened.
let opened = 0, shown = 0, shownUrl = ''
const onPage = () => S.mode === 'batch' && !!S.batch && shown === opened && location.href === shownUrl
// Browser history can refer back to a large file without putting its contents in the URL or in persistent storage.
const filePages = new Map<string, string>()
let activeFile: string | undefined

// A room never reads or publishes the browser's stash of ordinary link signatures.
let room: RoomSession | undefined
function leaveRoom() {
  clearTimeout(room?.timer)
  room = undefined
}

async function mergeRoom(list: RoomProof[]) {
  if (!list.length) return
  await mergeInto(async () => ({ lists: [list], problems: [] }), m => {
    if (m.invalid || m.notOwner) S.rejectedProofs = true
    return undefined
  })
}

// A poll first observes any writes whose acknowledgement was lost. Retry the rest
// only on a scheduled or manual check, never in a tight loop after a successful POST.
async function pollRoom(page: RoomSession, retry = true) {
  const here = () => room === page && onPage()
  if (!here() || page.reading || page.closed || (page.synced && document.hidden)) return
  clearTimeout(page.timer)
  page.reading = true
  try {
    const list = await page.read()
    if (!here()) return
    await mergeRoom(list)
    if (!here()) return
    page.synced = true; page.error = undefined
    if (retry && page.pending.size) {
      const records = [...page.pending].filter(x => !page.sending.has(x)).slice(0, 8)
      const sent = await Promise.all(records.map(record => page.send(record)))
      if (here() && sent.some(Boolean)) {
        const echo = await page.read()
        if (here()) await mergeRoom(echo)
      }
    }
  } catch (e) {
    page.error = msg(e)
    if (e instanceof ClosedRoom) page.closed = true
  } finally {
    page.reading = false
    if (here()) {
      if (!page.closed) page.timer = window.setTimeout(() => pollRoom(page), 5000)
      update()
    }
  }
}

async function uploadRoom(page: RoomSession, row: number, sig: Hex) {
  let record: string
  try { record = await page.enqueue(row, sig) }
  catch {
    page.sealFailed = true
    update()
    return
  }
  update()
  // A wallet can finish after navigation. Leave the signature queued for its original room.
  if (room !== page || !onPage()) return
  void page.send(record).then(sent => {
    if (sent) void pollRoom(page, false)
    if (room === page) update()
  })
}

/** Use identical format and signature checks for opening a signing page and importing its calls. */
async function readSigningLink(fragment: string, access?: Access) {
  if (fragment.length > MAX_FILE) throw new Error('Link too long')
  const dot = fragment.indexOf('.')
  const { batch: given, sigs: signed } = access ? await openLink(access, fragment)
    : { batch: dot < 0 ? fragment : fragment.slice(0, dot), sigs: dot < 0 ? undefined : fragment.slice(dot + 1) }
  const { batch: decoded, legacy } = await decodeLink(given), batch = reviewBatch(decoded), mode = signingOf(batch)
  if (mode !== 'link' && (access || signed !== undefined)) throw new Error('Wrong signature collection method')
  if (signed !== undefined) {
    const proofs = await signaturesFor(batch, { sigs: signed })
    if (!proofs.length || proofs.some(([i]) => !batch.txs[i])) throw new Error('Invalid signature rows')
  }
  return { given, signed, decoded, legacy, batch, mode }
}

/** One-click batches open directly. Encrypted batches must authenticate before any transaction leaves this tab.
 * The creator still has the code for the exact link built here. A different link never inherits that unlock.
 * `kept`: the rows on the page, when it opens the same transactions another way (publishing). The page then changes
 * once, when the batch is ready, and keeps what it has decoded and read. */
async function openBatch(fragment: string, from: 'link' | 'file' = 'link', credential?: string, kept?: Row[]) {
  S.consent = null
  // A kept page stays the open one, lookups and all, until its replacement is ready.
  let my = kept ? opened : ++opened
  const url = location.href, current = () => my === opened && location.href === url
  const before = S.batch, details = !!kept && S.showFingerprint
  const clear = () => {
    leaveRoom()
    stop()
    const previous = document.querySelector<HTMLInputElement>('#batch-credential')
    if (previous) previous.value = ''
    S.mode = 'batch'; S.batch = null; S.rows = []; S.pending = null; S.privatePage = undefined; S.rejectedProofs = false
    S.errors = []; S.loadError = ''; S.encoded = ''; S.alternates = []; S.id = ''; S.current = null; S.urlReady = false
    S.pasted = ''; S.manualCopy = ''; S.allowLookup = S.showCode = false
    S.showFingerprint = S.showSigners = false; S.menu = false
  }
  if (!kept) clear()
  const own = from === 'link' && S.link === `${base()}#${fragment}`
  const encrypted = fragment.startsWith(PRIVATE)
  const prompt = (error?: string) => {
    if (!current()) return
    S.pending = { fragment, from, error }
    update()
  }
  if (encrypted && !credential && !own) return prompt()
  try {
    const access = encrypted ? own && S.linkAccess ? S.linkAccess : await readAccess(credential ?? '') : undefined
    const proposal = fragment.startsWith(ROOM) ? await openRoom(fragment.slice(ROOM.length)) : undefined
    if (!current()) return
    const { given, signed, decoded, legacy, batch: read, mode } = await readSigningLink(proposal?.batch ?? fragment, access)
    if (proposal && (mode !== 'link' || signed !== undefined)) throw new Error('Invalid room batch')
    if (own && batchKey(read) !== S.linkFingerprint) throw new Error('This link no longer matches your review')
    if (!current()) return
    // Access codes bind the original bytes. Our own link was already optimized at Review.
    // For other links, always strip sender-supplied presentation and draft data before sharing.
    const hasExtras = legacy || decoded.title || decoded.src !== null || Object.keys(decoded.labels).length
    const { encoded, alternates } = access || proposal || own ? { encoded: given, alternates: own && !access ? S.linkAlternates : [] }
      : await encodeReviewedBatch(read, hasExtras ? undefined : given, MAX_MESSAGE)
    if (!current()) return
    const saved = await proposal?.session.restore()
    if (!current()) return
    // Nothing awaits from here to the new rows, so a kept page is never drawn empty.
    if (kept) { my = ++opened; clear(); S.showFingerprint = details }
    const hashes = read.txs.map(safeTxHash), was = (i: number) => kept?.[i]?.hash === hashes[i] ? kept[i] : undefined
    // The same transaction objects and colors keep the review as it is drawn. Both batches stay frozen.
    const txs = Object.freeze(read.txs.map((tx, i) => was(i)?.tx ?? tx)) as Tx[]
    const batch = kept ? Object.freeze({ ...read, txs }) : read
    const colors = kept && before ? palettes.get(before) : undefined
    if (colors) palettes.set(batch, colors)
    room = proposal?.session
    if (access) S.privatePage = { access, fragment, sigs: signed, revision: 0 }
    activeFile = from !== 'file' && !location.hash && typeof history.state?.file === 'string' ? history.state.file : undefined
    S.batch = batch; S.encoded = encoded; S.alternates = alternates; S.id = batchId(batch); S.mode = 'batch'; S.loadError = ''; S.notice = ''
    S.bar = 'ok'; S.urlReady = false; S.mergeNote = ''; S.mergeError = false; S.mergeAdded = 0; S.pasted = ''; S.adding = false; S.toSend = !room && store.get(unsentKey(), false); S.manualCopy = S.copied = ''; shown = my; lastRead = Date.now()
    // A kept page is the same review going on: its proxies are not resolved again.
    if (!kept) { S.toggledCalls.clear(); verified.beginReview() }
    S.rows = batch.txs.map((tx, index) => {
      const hash = hashes[index], r: Row = { tx, hash, mode, sigs: {}, svc: 'loading', proposed: false, readAt: 0, others: [] }
      // What was read and signed stays in view while the Safe is read again. Signatures were verified when they came in.
      const k = was(index)
      if (k) Object.assign(r, { owners: k.owners, threshold: k.threshold, chainNonce: k.chainNonce, last: k.last, preview: k.preview, open: k.open,
        sigs: Object.fromEntries(Object.entries(k.sigs).map(([owner, x]) => [owner, { owner: x.owner, sig: x.sig, posted: false }])) })
      if (room) r.room = { session: room, index }
      if (access) r.privateRow = { access, index, saved: new Map() }
      if (mode === 'onchain') r.approving = sentApprovals(hash)
      return r
    })
    if (from === 'file') {
      try { history.pushState(null, '', `${base()}#${fragment}`) }
      catch {
        activeFile = crypto.getRandomValues(new Uint32Array(4)).join('-')
        filePages.set(activeFile, fragment)
        history.pushState({ file: activeFile }, '', base()); S.bar = 'behind'
      }
    }
    shownUrl = location.href
    // The button that published is gone: focus goes to the control of the details it was in.
    if (kept) focusAfterRender('.verify-toggle')
    if (mode !== 'link') reconnect()
    S.rows.forEach(r => (r.loaded = loadRow(r)))
    if (room) {
      const page = room
      await mergeRoom(saved ?? [])
      if (room !== page || !onPage()) return
      S.urlReady = true; S.urlLength = signedUrl().length
      void pollRoom(page)
    } else if (mode === 'link') {
      // The link's signatures, then what this browser kept: one merge each, and then the address bar holds them all.
      const rows = S.rows
      addSigned(signed === undefined ? [] : [{ sigs: signed }], false)
        .then(() => S.rows === rows ? addKept() : undefined)
        .then(() => { if (S.rows === rows) { S.urlReady = true; syncUrl(); update() } })
    }
  } catch (e) {
    if (my !== opened) return
    if (encrypted && !own) return prompt(msg(e))
    if (kept) { my = ++opened; clear() }
    S.batch = null; S.rows = []; S.loadError = fragment.startsWith(ROOM) ? msg(e) : `This ${from === 'file' ? 'file' : 'link'} is not a valid batch: ${msg(e)}`; S.mode = 'batch'
  }
  update()
}

function failedCheck(r: Row, e: unknown) {
  r.owners = r.threshold = r.chainNonce = undefined
  if (e instanceof UnsafeTransaction) r.fatal = e.message
  r.error = r.fatal ?? `Couldn't read the chain: ${msg(e)}`
}

async function loadRow(r: Row) {
  const seq = (r.reads = (r.reads ?? 0) + 1)
  try {
    if (r.mode === 'service' && seq === 1) {
      const stored = { ...store.get<Record<string, { owner: Address; sig: Hex }>>(sigKey(r), {}), ...published.get(r.hash) }
      for (const [k, s] of Object.entries(stored)) {
        const owner = await sigOwner(r.hash, s?.sig).catch(() => undefined)
        if (owner && owner.toLowerCase() === k && typeof s.owner === 'string' && eq(s.owner, owner))
          r.sigs[k] = { owner, sig: s.sig, posted: false }
      }
    }
    const st = await reviewSafe(r.tx, r.hash)
    if (seq !== r.reads) return // a newer read of this row answers instead
    if (r.preview?.result === 'queued' && st.nonce >= r.tx.nonce) r.preview = undefined
    r.fatal = undefined
    r.owners = st.owners; r.threshold = st.threshold; r.chainNonce = st.nonce; r.last = { owners: st.owners, threshold: st.threshold }
  } catch (e) {
    if (seq !== r.reads) return
    failedCheck(r, e)
    if (r.fatal) { r.svc = 'off'; update(); return }
  }
  updateProgress()
  if (r.mode === 'onchain') {
    // Without the approvals the count means nothing: the row can't be read, rather than show none and invite approving again.
    if (r.owners) await readApprovals(r).catch(e => { r.error = `Couldn't read approvals: ${msg(e)}`; r.owners = r.threshold = r.chainNonce = undefined })
    else r.sigs = {}
    // Approvals sent from here: once the Safe counts one it's done; until then it's followed to its receipt (after a reload too).
    for (const [owner, tx] of Object.entries(r.approving ?? {})) r.sigs[owner] ? releaseApproval(r, owner, tx) : watchApproval(r, owner, tx)
    r.svc = 'off'
  } else if (r.mode === 'link') {
    // Link proofs enter this row only after recovery over r.hash in mergeSigs or signAll, including
    // those from storage. The new information here is ownership. Check it again on every read.
    if (r.owners) {
      const held: Held = new Map(Object.entries(r.sigs).map(([k, x]) => [k, { owner: x.owner, sig: x.sig }]))
      if (keepOwners(r.owners, held)) {
        for (const k of Object.keys(r.sigs)) if (!held.has(k)) delete r.sigs[k]
        if (onPage() && S.rows.includes(r)) { S.rejectedProofs = true; syncUrl() }
      }
    }
    r.svc = 'off'
  }
  else if (svc.serviceUrl(r.tx.chainId)) await readService(r)
  else r.svc = 'none'
  // The nonce is used and the service doesn't say by this transaction: the Safe's own events do (a service can lag).
  if (r.chainNonce !== undefined && r.chainNonce > r.tx.nonce && !r.svcExecuted && !r.execOk) {
    r.checkingExec = true; updateProgress()
    r.executedAs = (await executedAt(r.tx.chainId, r.tx.safe, r.tx.nonce, (S.batch?.created ?? 0) - 86_400_000).catch(() => undefined)) ?? null
    r.checkingExec = false
  }
  saveSigs(r); updateProgress()
  // Outbox: anything signed here that the service doesn't have yet is (re)uploaded.
  if (r.svc === 'ok' && needsWork(r)) for (const s of validSigs(r)) if (!s.posted) post(r, s)
  findDelegations()
}

/** Read trusted transactions at this nonce and our own proposal, even when still unsigned. */
async function readService(r: Row) {
  if (r.mode !== 'service') return
  try {
    const all = await svc.atNonce(r.tx.chainId, r.tx.safe, r.tx.nonce, r.hash)
    const t = all.find(x => x.safeTxHash.toLowerCase() === r.hash.toLowerCase())
    // Anyone can post an unsigned proposal, so only a trusted (or executed) competitor counts.
    r.others = all.filter(x => x !== t && (x.trusted || x.isExecuted)).map(x => ({ safeTxHash: x.safeTxHash, isExecuted: x.isExecuted }))
    // A service can point to a receipt. Only the Safe's event for this hash can prove execution.
    const mined = t?.isExecuted && t.transactionHash && /^0x[\da-f]{64}$/i.test(t.transactionHash)
      ? await client(r.tx.chainId).getTransactionReceipt({ hash: t.transactionHash }).catch(() => undefined) : undefined
    r.svcExecuted = !!mined && executionOutcome(mined, r.tx.safe, r.hash) === 'success'
    r.svcExecTx = r.svcExecuted ? mined?.transactionHash : undefined
    r.proposed = !!t; r.trusted = t?.trusted; r.readAt = Date.now(); r.svc = 'ok'
    r.proposer = t?.proposedByDelegate ?? undefined
    // The service is the truth: a local signature counts as uploaded only if the service has it
    // (a proposal can be deleted in Safe{Wallet}; an upload can fail after the device signed).
    const confirmed = t ? await svc.verifiedConfirmations(t) : new Map()
    for (const [k, s] of Object.entries(r.sigs)) s.posted = confirmed.has(k)
    for (const [k, s] of confirmed) r.sigs[k] = { ...s, posted: true }
  } catch (e) { r.svc = 'error'; r.error = `Safe service: ${msg(e)}` }
}

/**
 * On-chain approvals count only as the Safe reports them, for this exact hash and its current owners: the approved-hash
 * entries execution needs are built from that read alone. A read that fails leaves nothing counted, and throws.
 */
async function readApprovals(r: Row) {
  r.sigs = {}
  if (!r.owners) throw new Error("the Safe's owners couldn't be read")
  const approved = await approvals(r.tx.chainId, r.tx.safe, r.hash, r.owners, r.approvedAt)
  r.sigs = Object.fromEntries(approved.map(o => [o.toLowerCase(), { owner: o, sig: approvedSig(o), posted: false }]))
}

/**
 * The Safe as it is right before a decision: its owners, threshold and nonce, and on-chain approvals where they count.
 * Without the service, a read that fails leaves nothing of the earlier one to act on.
 */
async function fresh(r: Row, rpc: RpcClient) {
  try {
    const st = await checkedSafe(r.tx, r.hash, rpc)
    r.owners = st.owners; r.threshold = st.threshold; r.chainNonce = st.nonce; r.last = { owners: st.owners, threshold: st.threshold }
    if (r.mode === 'onchain') await readApprovals(r)
  } catch (e) {
    failedCheck(r, e)
    throw e
  }
}

/** Reads a row again, keeping what it says needs attention. */
function reload(r: Row) { r.svc = 'loading'; r.loaded = loadRow(r); update() }

/**
 * Follows an approval this browser sent until its receipt, once per transaction however many pages of its batch hold it:
 * each row holding it hears the end. Mined (or replaced by another transaction of the account's, whose receipt comes
 * instead), it's let go and the Safe read again, and only that read counts it. Not seen in time, or the RPC failing,
 * proves nothing: it stays held, so it isn't sent twice, and the row says so. Refresh looks again; if the wallet shows it
 * was dropped, Approve again lets it go.
 */
const receipts = new Map<Hex, Promise<{ status: 'success' | 'reverted'; blockNumber: bigint }>>()
function watchApproval(r: Row, owner: string, tx: Hex, justSent = false) {
  const c = client(r.tx.chainId)
  let wait = receipts.get(tx)
  if (!wait) {
    receipts.set(tx, (wait = c.waitForTransactionReceipt({ hash: tx, timeout: 600_000 })))
    wait.catch(() => {}).finally(() => receipts.delete(tx))
  }
  // Followed again (a reload, Refresh): an RPC that doesn't know the transaction at all may never see it mined, so the
  // row says so at once. Not right after sending, when an RPC may not have it yet.
  if (!justSent) c.getTransaction({ hash: tx }).catch(e => {
    if (/could not be found/i.test(msg(e)) && r.approving?.[owner] === tx) r.unconfirmed = { ...r.unconfirmed, [owner]: "the RPC doesn't know this transaction" }, update()
  })
  wait.then(rc => {
    if (r.approving?.[owner] !== tx) return // let go of meanwhile
    if (rc.status === 'success') r.approvedAt = rc.blockNumber > (r.approvedAt ?? 0n) ? rc.blockNumber : r.approvedAt
    else r.error = 'The approval transaction reverted: approve again'
    releaseApproval(r, owner, tx); reload(r)
  }, e => {
    if (r.approving?.[owner] !== tx) return
    r.unconfirmed = { ...r.unconfirmed, [owner]: /timed? ?out/i.test(msg(e)) ? 'not confirmed after 10 minutes' : msg(e) }; update()
  })
}
/** The account's approval on a row is gone for good (dropped or replaced, as its wallet shows): it may approve again. */
function letGo(r: Row) {
  const owner = S.account?.toLowerCase(), tx = owner && r.approving?.[owner]
  if (tx) releaseApproval(r, owner, tx)
  update()
}

// ---- signed links (link batches)

// Never forward query parameters (including any tracking values or secrets) in a signing link.
const base = () => location.origin + location.pathname
/** Every signature here, verified or waiting for its owner check, as the signatures part of a link. */
const proofs = (rows: Row[]) => rows.flatMap((r, i) => Object.values(r.sigs).map(x => ({ i, owner: x.owner, sig: x.sig })))
/** The link for the reviewed batch and every signature, the same in any browser. */
function signedUrl(): string {
  if (room) return roomUrl(room.secret)
  if (S.privatePage) return `${base()}#${S.privatePage.fragment}`
  return signedBatchUrl(`${base()}#`, S.batch!, proofs(S.rows), S.encoded, S.alternates)
}
const shareReady = () => onPage() && S.urlReady && !S.merging && !S.privatePage?.saving && !S.privatePage?.error
/**
 * Puts what's here in the address bar, in place of the link that was there (Back still leaves the page, and the page
 * stays where it is). Too long for it, the address bar keeps what it had, and the page says so.
 */
async function syncUrl() {
  if (room || !onPage() || S.batch?.signing !== 'link' || !S.urlReady) return
  // Keep copy, download and manual fallback disabled until the latest signature set has been encrypted.
  // Slow encryption for a previous snapshot must never overwrite a newer one or update another page.
  const page = S.privatePage
  if (page) {
    const budget = privateProofBudget(MAX_MESSAGE - base().length - 1, S.encoded)
    const all = proofs(S.rows), sigs = all.length ? encodeSigs(S.batch, all, budget) : undefined
    const rev = ++page.revision
    page.error = false
    if (page.sigs !== sigs) {
      page.saving = true; S.manualCopy = S.copied = ''; update()
      try {
        const fragment = await sealLink(page.access, S.encoded, sigs)
        if (!onPage() || S.privatePage !== page || rev !== page.revision) return
        page.fragment = fragment; page.sigs = sigs
      } catch {
        if (rev === page.revision) { page.saving = false; page.error = true; update() }
        return
      }
    }
    page.saving = false
  }
  const url = signedUrl()
  if (url !== location.href) S.copied = ''
  S.urlLength = url.length
  if (url.length > MAX_MESSAGE && S.manualCopy === 'link') S.manualCopy = ''
  if (activeFile) filePages.set(activeFile, url.slice(url.indexOf('#') + 1))
  if (location.href !== url) {
    try { history.replaceState(history.state, '', url) } catch { /* This browser cannot update the address bar. */ }
  }
  shownUrl = location.href
  S.bar = location.href === url ? 'ok' : 'behind'
  update()
}

/** Read the current value both at click time and after the browser answers the permission prompt. */
function copyValue(action: CopyAction): string {
  switch (action) {
    case 'review': return S.mode === 'compose' && S.stage === 3 ? S.link : ''
    case 'proposers': return S.mode === 'proposers' && !S.pErrors.length ? proposersLink(S.pSafes, changes()) : ''
    case 'code': return (S.mode === 'batch' ? S.privatePage?.access : S.linkAccess)?.code ?? ''
    case 'batch': return onPage() && signingOf(S.batch!) !== 'link' ? `${base()}#${S.encoded}` : ''
    case 'export': return onPage() ? exportSigs() : ''
    case 'link': return shareReady() ? signedUrl() : ''
    case 'signature': return shareReady() && !S.privatePage ? rawSignatureText(S.batch!, proofs(S.rows)) : ''
  }
}
async function copyAction(action: CopyAction) {
  const text = copyValue(action), batch = S.batch
  if (!text || (action !== 'signature' && action !== 'export' && text.length > MAX_MESSAGE)) return
  const ok = await writeClipboard(text)
  if (ok === undefined || batch !== S.batch || text !== copyValue(action)) return
  if (ok) return shared(action)
  S.copied = ''
  if (action === 'code') S.showCode = true
  else S.manualCopy = action
  update()
  focusAfterRender(action === 'code' ? '.code-fallback input' : '.manual-copy')
}
const unsentKey = () => `safesync:unsent:${S.privatePage?.access.storage ?? S.id}`
function toSend(on: boolean) { if (!room && S.toSend !== on) { S.toSend = on; store.set(unsentKey(), on) } }
/** A signature made here that nobody else has yet: its link hasn't been copied since, and there is still something to execute. */
const owed = () => room ? room.sealFailed || !!room.pending.size && room.unsaved : S.toSend && S.mode === 'batch' && !!S.batch && signingOf(S.batch) === 'link' && S.rows.some(r => status(r).kind !== 'executed')
/** The same complete snapshot Copy link takes, as a file: for a link too long to paste. */
function saveSigned() {
  if (!S.batch || !shareReady()) return
  saveFile(signedUrl(), S.id); shared('file')
}

/**
 * The one merge for a link batch: a link opened, links or a file added, signatures this browser kept, another tab's.
 * One at a time, into the rows it started from and dropped if another link opens meanwhile. A pending chain read
 * leaves that row’s proofs available to share while its owner check is pending. What's merged is kept
 * in this browser and put in the address bar; `say` makes the feedback below the paste field (none: nothing shown):
 * how many were added, said in green, and whatever else there is to say (nothing new, or what was wrong).
 */
let merging: Promise<unknown> = Promise.resolve()
function mergeInto(collect: (b: Batch, rows: Row[]) => Promise<{ lists: [number, Hex][][]; problems: string[] }>, say: (m: Merge, rows: Row[], problems: string[]) => { added: number; note: string } | undefined, current = () => true): Promise<boolean> {
  const b = S.batch, rows = S.rows, at = opened
  const here = () => onPage() && at === opened && S.batch === b && S.rows === rows
  if (!b || signingOf(b) !== 'link') return Promise.resolve(false)
  S.merging++; update()
  const run = merging.then(async () => {
    if (!here()) return false
    const { lists, problems } = await collect(b, rows)
    if (!here()) return false
    const held: Held[] = rows.map(r => new Map(Object.entries(r.sigs).map(([k, x]) => [k, { owner: x.owner, sig: x.sig }])))
    const total = await mergeSigs(rows.map(r => r.hash), rows.map(r => r.owners), held, lists.length === 1 ? lists[0] : lists.flat(), b)
    if (!here()) return false
    // A Safe may finish reading while signatures are being recovered. Its latest known owners decide what stays.
    rows.forEach((r, i) => { if (r.owners) keepOwners(r.owners, held[i]) })
    const verifiedOrPending = total.added.filter(a => held[a.i].has(a.owner.toLowerCase()))
    total.notOwner += total.added.length - verifiedOrPending.length
    total.added = verifiedOrPending
    const size = rows.reduce((n, r, i) => {
      const owners = new Set([...Object.keys(r.sigs), ...held[i].keys()])
      if (r.linkSigner) owners.add(r.linkSigner)
      return n + owners.size
    }, 0)
    if (size > MAX_SIGS) {
      if (current()) { S.mergeError = true; S.mergeAdded = 0; S.mergeNote = `Limit of ${MAX_SIGS} signatures per batch. Your existing signatures are still here.` }
      return false
    }
    // Added to what the rows hold now, never in place of it: a signature made meanwhile stays.
    let dirty = false
    rows.forEach((r, i) => {
      let changed = false
      for (const [k, x] of held[i]) if (!r.sigs[k] || x.sig < r.sigs[k].sig) { r.sigs[k] = { ...x, posted: false }; changed = true }
      if (changed) { saveSigs(r); dirty = true }
    })
    if (dirty) syncUrl()
    const said = say(total, rows, problems)
    const accepted = !problems.length && !total.notOwner && !total.invalid
    if (said !== undefined && current()) { S.mergeAdded = said.added; S.mergeNote = said.note; S.mergeError = !accepted }
    return accepted
  }).finally(() => { S.merging--; update() })
  merging = run.catch(() => {})
  return run
}
/** Signed links, bundles or a batch file's contents: for this very batch only, each checked. */
const addSigned = (items: SignedItem[], say = true, current = () => true) => mergeInto(async (b, rows) => {
  const lists: [number, Hex][][] = [], problems = new Set<string>()
  const lock = rows[0]?.privateRow?.access
  for (const item of items) {
    try {
      const encrypted = item.batch?.startsWith(PRIVATE)
      if (encrypted && !lock) throw new Error('Open the private link with its access code.')
      if (lock && item.batch && !encrypted) throw new Error('Use an encrypted link for this private batch.')
      const proof = encrypted ? await openLink(lock!, item.batch!) : item
      lists.push(await signaturesFor(b, proof, rows.map(r => r.owners)))
    } catch (e) { problems.add(msg(e)) }
  }
  return { lists, problems: [...problems] }
}, (m, _rows, problems) => {
  const notes = [...problems]
  if (!say && (m.invalid || m.notOwner || problems.length)) S.rejectedProofs = true
  if (m.invalid) notes.push('Invalid signature')
  // A bare signature says nothing of what it signs: one made for another transaction (a replacement at the same nonce,
  // say) recovers to an address that owns nothing here, exactly as a stranger's does.
  if (m.notOwner) notes.push("Not a current owner's signature for this batch. Check which batch it's for")
  const added = say ? m.added.length : 0
  if (say && !added && !notes.length) notes.push(m.duplicate ? 'Already included' : 'No new signatures')
  return added || notes.length ? { added, note: notes.join(' · ') } : undefined
}, current)
/** Start the merge as soon as a stored proof is seen, so Copy link waits for it too. */
function addKept(changed?: Set<string>) {
  if (room || !onPage() || S.batch?.signing !== 'link') return
  return mergeInto(async (_, rows) => ({ lists: [await keptSigs(rows, changed)], problems: [] }), () => undefined)
}
const peerChanges = new WeakMap<Row[], Set<string>>()
window.addEventListener('storage', ({ key }) => {
  if (room || !key || S.mode !== 'batch' || S.batch?.signing !== 'link') return
  const rows = S.rows
  if (S.privatePage ? !key.startsWith(S.privatePage.access.storage) : !rows.some(r => key.startsWith(proofKey(r.hash, '')) || key === oldProofKey(r.hash))) return
  const pending = peerChanges.get(rows)
  if (pending) return void pending.add(key)
  const keys = new Set([key])
  peerChanges.set(rows, keys)
  // Block Copy link immediately, but collect a burst of peer writes together before recovering.
  void mergeInto(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
    peerChanges.delete(rows)
    return { lists: [await keptSigs(rows, keys)], problems: [] }
  }, () => undefined)
})
window.addEventListener('focus', () => { if (room) void pollRoom(room) })
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  if (room) void pollRoom(room)
  else addKept()
  // No service tells a link batch what changed while its tab was away (an execution, a new owner): coming back reads its
  // Safes again. Each Safe's row reads it again on demand, and signing or executing always reads first.
  const away = S.mode === 'batch' && !!S.batch && signingOf(S.batch) === 'link' && !S.settingsOpen && !(S.signing || S.executing || S.waiting)
  if (away && Date.now() - lastRead > 60_000) refresh()
})
let lastRead = 0

let pasteId = 0
async function pasteSigned() {
  const text = S.pasted.trim(), batch = S.batch
  if (!text) return
  const id = ++pasteId, current = () => batch === S.batch && id === pasteId
  try {
    const items = findSigned(text)
    if (!items.length) throw new Error('Paste a Safe Sync link or a raw signature.')
    // Untagged signatures need current owners. Leave the merge queue free for peers' signed links while RPCs respond.
    if (items.some(item => item.raw?.some(r => !r.hash))) {
      const reads = S.rows.filter(r => r.svc === 'loading' && !r.owners).map(r => r.loaded)
      if (reads.length) {
        S.mergeError = false; S.mergeAdded = 0; S.mergeNote = 'Checking Safe owners…'; update()
        await Promise.allSettled(reads)
        if (batch !== S.batch || S.mode !== 'batch') return
      }
    }
    const accepted = await addSigned(items, true, current)
    if (accepted && current() && S.pasted.trim() === text) { S.pasted = ''; S.adding = false }
  } catch (e) { if (current()) { S.mergeNote = msg(e); S.mergeError = true; S.mergeAdded = 0 } }
  update()
}
/** Opens the field for signatures someone sent, or closes it and forgets what was in it. */
function addSignatures() {
  S.adding = !(S.adding || !!S.pasted.trim())
  if (!S.adding) { pasteId++; S.pasted = ''; S.mergeNote = ''; S.mergeError = false; S.mergeAdded = 0 }
  update()
  if (S.adding) queueMicrotask(() => document.querySelector<HTMLTextAreaElement>('.signature-input textarea')?.focus())
  else focusAfterRender('.signed-head .tool')
}
function signatureInput(e: InputEvent) {
  pasteId++
  S.pasted = (e.target as HTMLTextAreaElement).value
  S.mergeNote = ''; S.mergeAdded = 0
  // Some phone keyboards insert their clipboard as one text replacement.
  const bulkText = (e.inputType === 'insertText' || e.inputType === 'insertReplacementText') && (e.data?.length ?? 0) >= 100
  if (e.inputType === 'insertFromPaste' || e.inputType === 'insertFromDrop' || bulkText) void pasteSigned()
  else update()
}
/** A paste is a complete submission. Typing and assistive input can also submit with Enter or the arrow. */
function receivePaste(e: ClipboardEvent) {
  const text = e.clipboardData?.getData('text/plain')
  if (!text) return
  e.preventDefault()
  S.pasted = text
  void pasteSigned()
}
/**
 * A batch file's text, dropped on the page: its batch opens. When that's the link batch already on screen, its signatures
 * are added instead, as if its link were pasted.
 */
async function openText(text: string) {
  function leaveCurrent() {
    if (S.signing || S.executing || S.waiting || S.proposerRun) throw new Error('Finish or pause this batch before opening another')
    if (S.settingsOpen) settingsClosed(false)
  }
  // Proposer files contain a single URL. Only route the fragment locally, never navigate to a supplied host.
  const proposer = /^https?:\/\/[^\s#]+#(proposers\/[^\s#]+)$/.exec(text)?.[1]
  if (proposer) {
    leaveCurrent()
    history.pushState(null, '', `${base()}#${proposer}`)
    return route()
  }
  const { batch, sigs } = readFile(text), here = S.mode === 'batch' && !S.settingsOpen ? S.batch : null
  if (here && S.privatePage && batch.startsWith(PRIVATE)) {
    await addSigned([{ batch }])
    return
  }
  if (here && signingOf(here) === 'link' && (batch === S.encoded || await decodeBatch(batch).then(b => batchKey(b) === batchKey(here), () => false))) {
    if (S.batch === here) await addSigned([sigs === undefined ? { batch } : { batch, sigs }])
    return
  }
  leaveCurrent()
  await openBatch(sigs ? `${batch}.${sigs}` : batch, 'file')
}
/** Where a file that didn't open says why: on the batch shown, or among Build's errors. */
function fileProblem(e: unknown) {
  if (S.mode === 'batch' && S.batch) S.notice = msg(e); else S.errors = [msg(e)]
  update()
}
// A batch file dropped anywhere on the page opens. Only files: dragged text and links stay the browser's own.
const inBuilder = () => !S.settingsOpen && S.mode === 'compose' && S.stage === 2 && S.d.mode === 'replicate'
function setSource(source: string) {
  if (tryDraft(source)) return
  // Keep the incoming link (including signatures) out of the saved draft, even during decoding.
  sourceRead++
  S.d.loaded = undefined; S.d.source = ''; S.importLink = ''
  S.lines = ''; S.sourceNote = ''; S.errors = []; S.loadingSource = false
  const text = source.trim()
  if (!text) S.protectedSource = false
  if (!text.startsWith('{') && text.includes('#') && !parseActions(text).actions.length) {
    try {
      const { batch, sigs } = readFile(text)
      S.importLink = sigs ? `${batch}.${sigs}` : batch
    } catch (e) { S.errors = [msg(e)]; return edited() }
  } else if (text.startsWith('ss1-')) {
    S.errors = ['Paste the protected link first, then enter its access code.']
    return edited()
  } else {
    // A link pasted next to existing JSON shouldn't be written to disk as part of a malformed draft.
    if (/#(?:(?:private|r)\/)?[\w-]{16}|ss1-[\w-]{86}/.test(text)) S.protectedSource = true
    S.d.source = source
  }
  edited(); void loadSource()
  if (S.importLink.startsWith(PRIVATE)) focusAfterRender('#source-code')
}
type ImportKind = 'batch' | 'json' | 'signatures'
async function handleFile(file: File, kind: ImportKind | 'drop') {
  const batch = S.batch
  try {
    if (file.size > MAX_FILE) throw new Error('That file is too large to be a Safe Sync batch')
    const text = (await file.text()).trim()
    if (kind === 'signatures') {
      if (batch !== S.batch || S.mode !== 'batch' || !S.adding || S.pasted.trim()) return
      const item = readFile(text)
      const id = ++pasteId, current = () => batch === S.batch && id === pasteId
      if (await addSigned([item], true, current) && current()) { S.adding = false; S.pasted = ''; update() }
      return
    }
    if (kind === 'json' || (kind === 'drop' && inBuilder() && text.startsWith('{'))) {
      if (!inBuilder()) return
      if (!text.startsWith('{')) throw new Error('Choose a Transaction Builder JSON file.')
      return setSource(text)
    }
    await openText(text)
  } catch (e) {
    if (kind !== 'signatures') fileProblem(e)
    else if (batch === S.batch) { S.mergeNote = msg(e); S.mergeError = true; S.mergeAdded = 0; update() }
  }
}
/** Use the system picker on demand, including on devices without drag and drop. */
function chooseFile(kind: ImportKind) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: kind === 'json' ? '.json,application/json' : '.txt,text/plain' })
  input.onchange = () => { if (input.files?.[0]) void handleFile(input.files[0], kind) }
  input.click()
}
const dragsFile = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files')
let dragDepth = 0
function dragging(on: boolean) {
  if (!on) dragDepth = 0
  if (S.dropping !== on) { S.dropping = on; update() }
}
window.addEventListener('dragenter', e => { if (dragsFile(e)) { e.preventDefault(); dragDepth++; dragging(true) } })
window.addEventListener('dragover', e => { if (dragsFile(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy' } })
window.addEventListener('dragleave', e => { if (dragsFile(e) && --dragDepth <= 0) dragging(false) })
window.addEventListener('drop', e => {
  if (!dragsFile(e)) return
  e.preventDefault(); dragging(false)
  const f = e.dataTransfer!.files[0]
  if (f) void handleFile(f, 'drop')
})
const currentServiceRow = (r: Row) => onPage() && r.mode === 'service' && !r.fatal && S.rows.includes(r)
function post(r: Row, s: Sig) {
  const current = () => currentServiceRow(r) && isOwner(r, s.owner)
  if (!current()) return
  s.uploading = true
  r.posting = (r.posting ?? Promise.resolve()).then(async () => {
    if (s.posted || !current()) return void (s.uploading = false)
    try {
      await svc.submit(r.tx, r.hash, s.owner, s.sig, r.proposed, current)
      // It counts as uploaded once the service lists it, not just because the upload was accepted.
      if (current()) await readService(r)
      if (r.svc !== 'ok') s.posted = true // accepted, though it couldn't be read back just now
      r.uploadError = s.posted ? undefined : "Signed, but the Safe service doesn't list it. It's saved in this browser: Retry upload."
    } catch (e) { r.uploadError = `Signed but not uploaded: ${msg(e)}. It's saved in this browser and uploads again on your next visit, or with Retry upload.` }
    s.uploading = false; update()
  })
}

/**
 * A proposer's signature only creates the proposal, so it isn't kept: a failed proposal is simply proposed again.
 * It counts once the service lists it as proposed by this proposer.
 */
function postProposal(r: Row, from: Address, sig: Hex) {
  const current = () => currentServiceRow(r) && S.account === from && isDelegate(r, from)
  if (!current()) return
  r.proposing = true
  r.posting = (r.posting ?? Promise.resolve()).then(async () => {
    try {
      await svc.propose(r.tx, r.hash, from, sig, current)
      if (current()) await readService(r)
      if (r.svc !== 'ok') r.proposer = from // accepted, though it couldn't be read back just now
      r.uploadError = r.proposer?.toLowerCase() === from.toLowerCase() ? undefined : "Proposed, but the Safe service doesn't list it. Propose again to retry."
    } catch (e) { r.uploadError = `Not proposed: ${msg(e)}. Propose again to retry.` }
    r.proposing = false; update()
  })
}

// Proposers are the delegates an owner named in Safe{Wallet}: they propose signed, and their signature never counts.
// Anyone else only views the link. Looked up once per account and chain, only where the account might propose.
const needsDelegations = (r: Row, a: Address) => r.svc === 'ok' && (!r.proposed || r.trusted === false) && !isOwner(r, a) && needsWork(r)
const delegationFor = (r: Row, a: Address) => r.mode === 'service' ? S.delegations[`${a}:${r.tx.chainId}`] : undefined
function checkingDelegation(r: Row) {
  if (!S.account) return false
  const lookup = delegationFor(r, S.account)
  return !!lookup && !lookup.data && needsDelegations(r, S.account)
}
function lookupDelegations(chainId: number, account: Address): DelegationLookup {
  const key = `${account}:${chainId}`
  if (S.delegations[key]) return S.delegations[key]
  const lookup: DelegationLookup = {
    promise: svc.delegations(chainId, account).then(data => { lookup.data = data }, e => {
      if (S.delegations[key] !== lookup) return
      if (!onPage() || S.account !== account || !S.rows.some(r => delegationFor(r, account) === lookup && needsDelegations(r, account))) {
        delete S.delegations[key]
        return
      }
      lookup.data = []; S.notice = `Couldn't check whether you're a proposer on ${chainName(chainId)}: ${msg(e)}`
    }).finally(update),
  }
  S.delegations[key] = lookup
  return lookup
}
function findDelegations() {
  const a = S.account
  if (!a) return
  for (const r of S.rows) if (needsDelegations(r, a)) lookupDelegations(r.tx.chainId, a)
}
// As the service decides: for this Safe or all of the delegator's, named by a current owner, not expired.
const isDelegate = (r: Row, a: Address) => !!delegationFor(r, a)?.data?.some(d =>
  (!d.safe || d.safe.toLowerCase() === r.tx.safe.toLowerCase()) && isOwner(r, d.delegator) && (!d.expiryDate || Date.parse(d.expiryDate) > Date.now()))

const isOwner = (r: Row, a?: Address | null) => !!a && !!r.owners?.some(o => o.toLowerCase() === a.toLowerCase())
const validSigs = (r: Row) => Object.values(r.sigs).filter(s => isOwner(r, s.owner))
function status(r: Row): { kind: Kind; text: string; detail?: string } {
  if (r.fatal) return { kind: 'blocked', text: 'Verification failed', detail: r.fatal }
  if (r.chainNonce === undefined) {
    const held = Object.keys(r.sigs).length, last = r.last ? ` Last read: ${r.last.owners.filter(o => r.sigs[o.toLowerCase()]).length} of ${r.last.threshold}, not counted now.` : ''
    if (!r.error && !(r.mode === 'link' && held)) return { kind: 'loading', text: 'loading…' }
    return r.mode === 'link' && held
      ? { kind: 'unknown', text: 'owner check pending', detail: `${plural(held, 'signature')} here wait for this Safe's owners to be read: they don't count until then. ↻ reads it again.${last}` }
      : { kind: 'unknown', text: "couldn't read the chain", detail: `${r.error}.${last}` }
  }
  if (r.chainNonce > r.tx.nonce) {
    const ran = r.executedAs?.hash.toLowerCase() === r.hash.toLowerCase() // the Safe's events say this transaction used the nonce
    if (r.svcExecuted || r.execOk || (ran && r.executedAs!.ok)) return { kind: 'executed', text: 'executed' }
    if (r.svc === 'loading' || r.execHash || r.checkingExec) return { kind: 'loading', text: 'checking…' }
    if (ran) return { kind: 'blocked', text: `executed and failed: nonce ${r.tx.nonce} is used`, detail: 'The Safe ran this transaction and reported ExecutionFailure: none of it took effect, and its nonce is spent' }
    if (r.executedAs || r.others.some(o => o.isExecuted)) return { kind: 'blocked', text: `nonce ${r.tx.nonce} was used by another transaction` }
    return { kind: 'unknown', text: `Nonce ${r.tx.nonce} used`, detail: "Couldn't verify which transaction used this nonce." }
  }
  if (r.execHash) return { kind: 'waiting', text: 'executing…' }
  const n = validSigs(r).length, t = r.threshold!
  if (n >= t) return r.chainNonce === r.tx.nonce ? { kind: 'ready', text: 'ready to execute' } : { kind: 'waiting', text: `signed; nonce ${r.chainNonce} must execute first` }
  // Short in the row's badge ("2/5", sigCount); the tooltip spells it out.
  const detail = r.proposed && r.trusted === false ? 'Proposed unsigned: Safe{Wallet} lists it once an owner signs' : `${n === 0 && r.proposed ? 'Proposed, ' : ''}${n} of ${t} ${r.mode === 'onchain' ? 'approvals on-chain' : 'signatures'}`
  return { kind: 'collecting', text: `${n}/${t}`, detail }
}
const needsWork = (r: Row) => ['collecting', 'ready', 'waiting'].includes(status(r).kind)
const loadingRow = (r: Row) => status(r).kind === 'loading' || r.svc === 'loading'
const mine = (r: Row) => !!S.account && !!r.sigs[S.account.toLowerCase()]
/** An on-chain approval the account sent from here that the chain hasn't confirmed yet: not sent again meanwhile. */
const approving = (r: Row) => !!S.account && !!r.approving?.[S.account.toLowerCase()]
const canSign = (r: Row) => isOwner(r, S.account) && !mine(r) && !approving(r) && status(r).kind === 'collecting'
/** A proposer, on a transaction nobody has proposed yet (or only unsigned: a proposer's signed proposal makes it trusted). */
const canPropose = (r: Row) => !!S.account && r.svc === 'ok' && !r.proposing && !isOwner(r, S.account) && isDelegate(r, S.account)
  && (!r.proposed || r.trusted === false) && status(r).kind === 'collecting'
const proposedByMe = (r: Row) => !!S.account && !isOwner(r, S.account) && (!!r.proposing || r.proposer?.toLowerCase() === S.account.toLowerCase())

// ---------------------------------------------------------------- wallet

// A private draft or signing link opens without asking a remembered wallet for its accounts.
// Wait for a batch to decode before deciding, including when a provider announces itself early.
const canReconnect = () => !S.account && !S.connecting && (S.mode === 'batch'
  ? !!S.batch && signingOf(S.batch) !== 'link'
  : S.mode === 'proposers' || S.d.signing !== 'link')
function reconnect() {
  if (!canReconnect()) return
  const w = S.wallets.find(w => w.info.rdns === store.get('safesync:wallet', ''))
  if (!w) return
  const url = location.href
  w.provider.request({ method: 'eth_accounts' }).then((a: string[]) => {
    if (a?.[0] && location.href === url && canReconnect()) use(w.provider, a[0])
  }, () => {})
}
window.addEventListener('eip6963:announceProvider', (e: any) => {
  const w: Wallet = e.detail
  if (S.wallets.some(x => x.info.rdns === w.info.rdns)) return
  S.wallets.push(w)
  // The wallet used last time reconnects quietly, if it still shares an account without asking.
  if (w.info.rdns === store.get('safesync:wallet', '')) reconnect()
  update()
})

let unlisten = () => {}
/** Starts using a wallet's account, and follows the account the wallet switches to. */
function use(provider: any, account: string) {
  unlisten()
  const changed = (a: string[]) => {
    if (S.consent && S.consent.action !== 'simulate' && S.consent.action !== 'review') S.consent = null
    S.account = a[0] ? getAddress(a[0]) : null
    S.menu = false
    if (S.signing || S.executing || S.proposerRun) stop('Wallet account changed, so I stopped.')
    findDelegations(); update()
  }
  provider.on?.('accountsChanged', changed)
  unlisten = () => provider.removeListener?.('accountsChanged', changed)
  // Wallets may return lowercase addresses; the Safe service rejects anything not checksummed.
  S.provider = provider; S.account = getAddress(account); S.menu = false
  findDelegations(); update()
}

/** Connects the only wallet there is; with several (or none), opens the menu to pick from, under the button clicked. */
async function connect(w?: Wallet, at: WalletAt = 'header') {
  if (S.connecting) return
  const wallet = w ?? (S.wallets.length === 1 ? S.wallets[0] : undefined)
  const provider = wallet?.provider ?? (S.wallets.length ? undefined : (window as any).ethereum)
  if (!provider) return toggleMenu(at)
  S.menu = false; S.walletError = ''; S.connecting = true; update()
  try {
    const [account] = await provider.request({ method: 'eth_requestAccounts' })
    if (!account) throw new Error('No account was shared by this wallet.')
    use(provider, account)
    store.set('safesync:wallet', wallet?.info.rdns ?? '')
  } catch (e) { S.walletError = rejected(e) ? 'Wallet connection cancelled.' : msg(e) }
  finally { S.connecting = false; update() }
}

function disconnect() {
  const provider = S.provider
  stop(); unlisten(); unlisten = () => {}
  S.account = S.provider = null; S.delegations = {}; S.menu = false
  store.set('safesync:wallet', '')
  // Wallets that support it forget this site as well, so the next Connect asks again.
  provider?.request?.({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => {})
  update()
  focusAfterRender('.wallet .connect')
}

function toggleMenu(at: WalletAt) {
  S.menu = S.menu === at ? false : at
  update()
  if (S.menu) focusAfterRender('.menu [role=menuitem]')
}
function closeMenu() {
  const at = S.menu
  S.menu = false; update()
  focusAfterRender(`[data-menu="${at}"] > button`)
}
function dismissMenu(e: Event) {
  if (S.menu && !(e.target as Element).closest?.(`[data-menu="${S.menu}"]`)) { S.menu = false; update() }
}
document.addEventListener('click', dismissMenu)
document.addEventListener('focusin', dismissMenu)
document.addEventListener('keydown', e => {
  if (!S.menu) return
  if (e.key === 'Escape' || e.key === 'Tab') {
    // Escape returns to the trigger. Tab continues from it in the usual direction.
    if (e.key === 'Escape') e.preventDefault()
    closeMenu()
  } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
    const items = [...document.querySelectorAll<HTMLElement>('.menu [role=menuitem]')]
    if (!items.length) return
    e.preventDefault()
    const i = items.indexOf(document.activeElement as HTMLElement)
    items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + items.length + (e.key === 'ArrowUp' ? -1 : 1)) % items.length].focus()
  }
})

/** Switches the wallet to chain `id` (adding it if the wallet lacks it), checking `ok` before each request. */
async function ensureChain(id: number, ok: () => boolean = () => true) {
  const p = S.provider, req = (method: string, params?: unknown[]) => { if (!ok()) throw new Stopped(); return p.request({ method, params }) }
  if (Number(await req('eth_chainId')) === id) return
  try {
    await req('wallet_switchEthereumChain', [{ chainId: toHex(id) }])
  } catch (e: any) {
    if (e instanceof Stopped || (e?.code !== 4902 && !/unrecogni[sz]ed|not added|unknown chain|not supported/i.test(msg(e)))) throw e
    const c = chainOf(id)!
    await req('wallet_addEthereumChain', [{ chainId: toHex(id), chainName: c.name, nativeCurrency: { name: c.symbol, symbol: c.symbol, decimals: 18 }, rpcUrls: c.rpcs, blockExplorerUrls: c.explorer ? [c.explorer] : undefined }])
    if (Number(await req('eth_chainId')) !== id) await req('wallet_switchEthereumChain', [{ chainId: toHex(id) }])
  }
}
/** Right before sending: the wallet is on the row's chain (a wallet can switch by itself, or refuse quietly). */
async function onChain(id: number, ok: () => boolean) {
  if (!ok()) throw new Stopped()
  if (Number(await S.provider.request({ method: 'eth_chainId' })) !== id) throw new Error(`The wallet isn't on ${chainName(id)}`)
}

const rejected = (e: any) => e?.code === 4001 || e?.cause?.code === 4001 || /reject|denied|cancel/i.test(msg(e))

// Each run gets an id; Pause bumps it, so an older run that wakes up after a pending request stops.
let session = 0
// While the wallet asks, the card shows the request alone.
const closeDetails = () => { S.showFingerprint = S.showCode = false }
function stop(notice = '') { session++; S.signing = S.executing = false; S.execQueue.clear(); S.notice = notice; update() }
/** A run that stopped between its checks and the wallet: nothing more is asked. */
class Stopped extends Error { constructor() { super('Stopped') } }
/**
 * Starts a wallet run. `running` holds while it may go on: not paused or replaced by another run, the same account and
 * wallet, the same link open. It is checked after every wait and right before each wallet request.
 */
function startRun() {
  const my = ++session, account = S.account!, provider = S.provider, b = S.batch, at = opened
  return { my, account, running: () => onPage() && !S.settingsOpen && my === session && S.account === account && S.provider === provider && S.batch === b && at === opened }
}
/**
 * One wallet request at a time, made only if `ok` still holds; while it is pending the start buttons stay disabled, even
 * after Pause.
 */
async function ask<T>(f: () => Promise<T>, ok: () => boolean = () => true): Promise<T> {
  if (!ok()) throw new Stopped()
  S.waiting = true; update()
  try { return await f() } finally { S.waiting = false; update() }
}

function requestSign() {
  // Only the rows counted by the button. A slow chain that loads later needs a new decision.
  const rows = S.rows.filter(r => canSign(r) || canPropose(r))
  if (!rows.length || S.signing || S.executing || S.waiting || simulating()) return
  const action = rows[0].mode === 'onchain' ? 'approve' : rows.every(canPropose) ? 'propose' : 'sign'
  const start = (rpc: RpcFor) => action === 'approve' ? approveAll(rows, rpc) : signAll(rows, rpc)
  // An explicit preview already authorized verification of these exact calls at the same endpoint.
  if (rows.every(simulated)) {
    const approved = new Map(rows.map(r => [r.tx.chainId, r.preview!.rpc]))
    return void start(id => approved.get(id)!)
  }
  requestRpc(action, rows.map(r => r.tx), start, rows)
}

async function signAll(rows: Row[], rpc: RpcFor) {
  const { my, account, running } = startRun(), stopped = () => !running()
  S.signing = true; S.notice = ''; S.mergeNote = ''; S.mergeError = false; S.mergeAdded = 0 // what the last paste said is about the last paste
  closeDetails(); update()
  // An owner signs; a proposer signs only to propose what nobody has proposed yet.
  const todo = (r: Row) => canSign(r) || canPropose(r)
  for (const r of rows) {
    if (stopped()) break
    if (loadingRow(r)) { S.current = r; r.phase = 'waiting for this Safe to load'; update() }
    await r.loaded
    if (stopped()) break
    if (needsDelegations(r, account)) {
      S.current = r; r.phase = 'checking proposer access'; update()
      await lookupDelegations(r.tx.chainId, account).promise
    }
    r.phase = undefined
    if (stopped()) break
    if (!todo(r)) continue
    S.current = r
    try {
      // Fresh reads right before involving the wallet: skip anything executed, completed or proposed meanwhile.
      r.phase = 'checking'; update()
      if (r.mode === 'service' && r.svc !== 'none' && Date.now() - r.readAt > 30_000) await readService(r)
      if (stopped() || !todo(r)) continue
      r.phase = 'switching network'; update()
      await ask(() => ensureChain(r.tx.chainId, running), running)
      if (stopped()) break
      r.phase = 'checking'; update()
      await fresh(r, rpc(r.tx.chainId))
      if (stopped() || !todo(r)) continue
      await onChain(r.tx.chainId, running)
      if (r.mode === 'link') {
        if (!running()) break
        if (r.sigs[account.toLowerCase()]) continue
        if (proofs(S.rows).length >= MAX_SIGS) throw new Error(`This batch already holds its limit of ${MAX_SIGS} signatures`)
        r.linkSigner = account.toLowerCase()
      }
      r.phase = 'confirm in your wallet'; update()
      const sig = normalizeSig(await ask(() => S.provider.request({ method: 'eth_signTypedData_v4', params: [account, walletTypedData(r.tx)] }), running))
      if ((await sigOwner(r.hash, sig))?.toLowerCase() !== account.toLowerCase()) throw new Error('The wallet returned a signature for a different account or message')
      r.error = undefined
      if (r.mode === 'service' && !isOwner(r, account)) { postProposal(r, account, sig); continue }
      if (r.mode === 'link' && r.owners && !isOwner(r, account)) { r.error = 'This account is no longer an owner'; continue }
      // Kept even if Pause was pressed while the wallet was open: it is a valid signature.
      const previous = r.sigs[account.toLowerCase()]
      if (r.mode === 'link' && previous && previous.sig <= sig.toLowerCase()) continue
      const s = (r.sigs[account.toLowerCase()] = { owner: account, sig: (r.mode === 'link' ? sig.toLowerCase() : sig) as Hex, posted: false })
      saveSigs(r)
      if (r.room) await uploadRoom(r.room.session, r.room.index, s.sig)
      else if (r.mode === 'link' && onPage() && S.rows.includes(r)) { toSend(true); syncUrl() }
      if (r.mode === 'service' && svc.serviceUrl(r.tx.chainId)) post(r, s)
    } catch (e) {
      if (e instanceof Stopped) break
      if (rejected(e)) stop('Paused: the request was rejected in your wallet.')
      else r.error = msg(e)
    } finally { r.linkSigner = undefined; r.phase = undefined; update() }
  }
  done(my)
}

/**
 * On-chain approvals: one approveHash transaction per Safe, each on its own network. The Safe is read again before
 * switching networks and again right before the wallet, so nothing approved, executed or no longer owned is sent, and
 * an approval already on its way isn't sent twice. A row that fails, or is rejected, says so and stays to do.
 */
async function approveAll(rows: Row[], rpc: RpcFor) {
  const { my, account, running } = startRun(), stopped = () => !running(), owner = account.toLowerCase()
  S.signing = true; S.notice = ''; closeDetails(); update()
  for (const r of rows) {
    if (stopped()) break
    if (loadingRow(r)) { S.current = r; r.phase = 'waiting for this Safe to load'; update() }
    await r.loaded
    r.phase = undefined
    if (stopped()) break
    if (!canSign(r)) continue
    S.current = r; r.error = undefined
    try {
      r.phase = 'checking'; update()
      const c = rpc(r.tx.chainId)
      await fresh(r, c)
      if (stopped() || !canSign(r)) continue
      r.phase = 'switching network'; update()
      await ask(() => ensureChain(r.tx.chainId, running), running)
      r.phase = 'checking'; update()
      await fresh(r, c)
      if (stopped() || !canSign(r)) continue
      const data = approveData(r.hash)
      const [gas, price] = await Promise.all([c.estimateGas({ account, to: r.tx.safe, data }), c.getGasPrice()])
      r.approveCost = gas * price
      // Sent meanwhile from another page of this batch: followed here instead of sent twice.
      const sent = sentApprovals(r.hash)[owner]
      if (sent) { r.approving = { ...r.approving, [owner]: sent }; watchApproval(r, owner, sent); continue }
      await onChain(r.tx.chainId, running)
      r.phase = 'confirm in your wallet'; update()
      const tx: Hex = await ask(() => S.provider.request({ method: 'eth_sendTransaction', params: [{ from: account, to: r.tx.safe, data, gas: toHex((gas * 13n) / 10n) }] }), running)
      // Sent is sent, even if the run stopped while the wallet was open: it's held on its own row and followed there.
      holdApproval(r, owner, tx); watchApproval(r, owner, tx, true)
    } catch (e) {
      if (e instanceof Stopped) break
      if (rejected(e)) { r.error = 'Rejected in your wallet'; stop('Paused: the request was rejected in your wallet.') }
      else r.error = /insufficient funds/i.test(msg(e)) ? 'Insufficient gas balance for approval' : msg(e)
    } finally { r.phase = undefined; update() }
  }
  done(my)
}

/** A run that ends (or was paused) clears its marker, unless a newer run has taken over. */
function done(my: number) {
  if (my === session) S.signing = S.executing = false
  if (!S.signing && !S.executing) S.current = null
  update()
}

/** What executing costs, against the wallet's balance: the estimate with a margin, at the chain's gas price. */
async function gasCheck(r: Row, account: Address, c: RpcClient, data: Hex): Promise<Gas> {
  const [gas, price, have] = await Promise.all([
    c.estimateGas({ account, to: r.tx.safe, data }).catch(e => { if (/insufficient funds/i.test(msg(e))) return null; throw e }),
    c.getGasPrice(), c.getBalance({ address: account })])
  if (gas === null) return { low: true, have }
  const need = ((gas * 13n) / 10n) * price
  return { low: have < need, gas, need, have }
}
// An estimate includes the signatures. Only estimate at execution, never on page load or wallet connection.
const gasOf = (r: Row): Gas => S.gas[`${S.account}:${r.hash}`.toLowerCase()] ?? {}
/** Ready, and the wallet has the gas: what Queue all executions takes. */
const executable = (r: Row) => status(r).kind === 'ready' && !!S.account && !gasOf(r).low
/**
 * A link batch whose Safes are read and all have every signature they need: executing is what's left, until each is
 * executed (and after, when it was here).
 */
function fullySigned() {
  if (!S.batch || signingOf(S.batch) !== 'link' || !S.rows.length) return false
  const kinds = S.rows.map(r => status(r).kind)
  return kinds.every(k => k === 'ready' || k === 'waiting' || k === 'executed') && (kinds.some(k => k !== 'executed') || S.rows.some(r => r.execOk))
}

/** Executions wait their turn: the wallet gets one at a time, each on its own network. */
function queueExecutions(rows: Row[]) {
  requestRpc('execute', rows.map(r => r.tx), rpc => {
    for (const r of rows) if (r !== S.current && executable(r)) S.execQueue.set(r, rpc(r.tx.chainId))
    S.notice = ''
    if (!S.executing) runExecutions()
    update()
  }, rows)
}
async function runExecutions() {
  const { my, account, running } = startRun(), stopped = () => !running()
  S.executing = true; update()
  while (S.execQueue.size && !stopped()) {
    const [r, c] = S.execQueue.entries().next().value!
    S.execQueue.delete(r)
    if (status(r).kind !== 'ready') continue
    S.current = r
    try {
      // Only what the chain says now enables execution: the owners, threshold and nonce, and on-chain approvals.
      r.phase = 'checking'; update()
      await fresh(r, c)
      if (stopped() || status(r).kind !== 'ready') continue
      const data = execData(r.tx, validSigs(r), r.threshold!)
      r.phase = 'simulating'; update()
      try {
        const response = await c.call({ account, to: r.tx.safe, data })
        if (response.data !== toHex(1n, { size: 32 })) throw new Error('The Safe did not report success')
      } catch (e) {
        const d = revertData(e); throw new Error(`Execution would fail: ${d ? revertReason(d) : msg(e)}`)
      }
      // Checked again: an earlier execution on this chain may have spent the gas. Short, it stays out (its row says so).
      if (stopped()) break
      const g = (S.gas[`${account}:${r.hash}`.toLowerCase()] = await gasCheck(r, account, c, data))
      if (g.low) continue
      r.phase = 'switching network'; update()
      await ask(() => ensureChain(r.tx.chainId, running), running)
      if (stopped()) break
      await fresh(r, c)
      if (stopped() || status(r).kind !== 'ready') continue
      if (execData(r.tx, validSigs(r), r.threshold!) !== data) throw new Error('Approvals changed. Review and execute again.')
      r.phase = 'confirm in your wallet'; update()
      await onChain(r.tx.chainId, running)
      r.execHash = await ask(() => S.provider.request({ method: 'eth_sendTransaction', params: [{ from: account, to: r.tx.safe, data, gas: toHex((g.gas! * 13n) / 10n) }] }), running)
      // Only the Safe's own ExecutionSuccess for this hash counts as executed; a broadcast hash or a receipt alone doesn't.
      c.waitForTransactionReceipt({ hash: r.execHash! }).then(rc => {
        const outcome = executionOutcome(rc, r.tx.safe, r.hash)
        if (outcome === 'success') r.execOk = true, r.chainNonce = r.tx.nonce + 1
        else {
          r.error = outcome === 'failure' ? 'Execution reverted' : "The transaction went through, but the Safe didn't report executing this one"
          r.execHash = undefined; reload(r)
        }
        update()
      }, e => { r.error = msg(e); r.execHash = undefined; update() })
    } catch (e) {
      if (e instanceof Stopped) break
      if (rejected(e)) stop('Paused: the request was rejected in your wallet.')
      else r.error = msg(e)
    } finally { r.phase = undefined; update() }
  }
  done(my)
}

// Signatures the Safe service doesn't hold (no service on the chain, or upload failed) can be shared as a bundle.
const unshared = (r: Row) => (r.svc === 'loading' || !needsWork(r) ? [] : Object.values(r.sigs).filter(s => r.svc !== 'ok' || !s.posted))
const exportSigs = () => `safesync-sigs:${btoa(JSON.stringify(S.rows.flatMap(r => unshared(r).map(s => [r.hash, s.sig]))))}`

async function importSigs() {
  const rows = S.rows, current = () => onPage() && rows === S.rows && rows[0]?.mode === 'service'
  if (!current()) return
  let added = 0, count = 0
  try {
    if (S.pasted.length > MAX_FILE) throw new Error('Signature bundle too long')
    for (const m of S.pasted.matchAll(/safesync-sigs:([A-Za-z0-9+/=]+)/g)) {
      for (const [hash, sig] of JSON.parse(atob(m[1])) as [Hex, Hex][]) {
        if (++count > MAX_SIGS) throw new Error('Too many signatures')
        const r = rows.find(r => r.hash === hash)
        const owner = r && (await sigOwner(hash, sig).catch(() => undefined))
        if (!current()) return
        if (!r || !owner || !isOwner(r, owner) || r.sigs[owner.toLowerCase()]) continue
        const s = (r.sigs[owner.toLowerCase()] = { owner, sig, posted: false })
        saveSigs(r); added++
        if (r.svc === 'ok' && needsWork(r)) post(r, s)
      }
    }
    S.notice = `Added ${plural(added, 'signature')}.`; S.pasted = ''
  } catch (e) { S.notice = `Could not read signatures: ${msg(e)}` }
  update()
}

/** Reads one Safe again: its chain state and (an ordinary link's) one Safe service request, instead of one per Safe in the link. */
function refreshRow(r: Row) {
  verified.refreshSafe(r.tx.chainId, r.tx.safe)
  for (const k of Object.keys(S.gas)) if (k.endsWith(r.hash.toLowerCase())) delete S.gas[k]
  r.error = r.uploadError = r.unconfirmed = undefined; r.svc = 'loading'; r.loaded = loadRow(r); update()
}
function refresh() {
  if (room) void pollRoom(room)
  S.delegations = {}; lastRead = Date.now()
  S.rows.forEach(refreshRow)
}

// ---------------------------------------------------------------- view helpers

/** Keep the button, its accessible name and its dimensions stable while the icon and label change. */
function copyLabel(action: CopyAction, label: string, glyph: 'link' | 'lock' | 'signature' = 'link') {
  const complete = S.copied === action
  return html`<span class="copy-face" aria-hidden="true" data-label=${label}>
    ${keyed(complete ? writeRevision : 0, html`<span class=${complete ? 'copy-confirm' : nothing}>${icon(complete ? 'check' : glyph)}${complete ? 'Copied!' : label}</span>`)}
  </span>`
}
function manualLink(action: 'review' | 'batch' | 'proposers', url: string) {
  return S.manualCopy === action && url ? html`<label><span class="small" role="status">Clipboard unavailable. Copy the selected link.</span>
    <input readonly class="manual-copy mono small" aria-label=${action === 'proposers' ? 'Proposer link' : 'Signing link'} .value=${live(url)} @focus=${(e: any) => e.target.select()}></label>` : nothing
}
/**
 * A copy button that answers with a check (or turns red) for a moment. The feedback lives on the button itself, so only
 * the one clicked answers, wherever else the same address shows.
 */
function clearValueCopy() {
  clearTimeout(valueTimer)
  lastCopy?.classList.remove('ok', 'failed')
  if (lastCopy && tipFor === lastCopy) showTip(null)
  lastCopy = null
  if (tappedAddress) { tappedAddress = null; syncAddressMatches() }
  copyStatus.textContent = ''
}
const copyClick = (text: string) => async (e: Event) => {
  e.stopPropagation() // rows open and close on click
  const b = e.currentTarget as HTMLElement
  const again = lastCopy === b
  const ok = await writeClipboard(text)
  if (ok === undefined || !b.isConnected) return
  if (again) void b.offsetWidth // restart the check on a second click
  lastCopy = b
  b.classList.add(ok ? 'ok' : 'failed')
  if (ok && ((e instanceof PointerEvent && e.pointerType === 'touch') || matchMedia('(hover: none)').matches)) {
    tappedAddress = addressAt(b)
    syncAddressMatches()
  }
  if (!ok || tipFor === b) showTip(ok ? null : b)
  copyStatus.textContent = ok ? 'Copied!' : "Couldn't copy"
  valueTimer = window.setTimeout(clearValueCopy, 1600)
}
function copyButton(text: string, label = 'Copy address') {
  return html`<button class="ghost copy" aria-label=${label} data-tip=${label} @click=${copyClick(text)}>
    ${icon('copy')}${icon('check')}
  </button>`
}
// Palette lifetime follows the batch or preparation, including while Settings covers the review.
const palettes = new WeakMap<Batch | Prep[], AddressColors>()
function reviewColors() {
  const review = S.batch ?? S.prepared
  let colors = palettes.get(review)
  if (!colors) palettes.set(review, colors = new AddressColors())
  return colors
}
function addressStyle(key?: Address) {
  return key ? `--address-hue:${reviewColors().hue(key)}` : nothing
}

/** A long value in full, with a copy button after it. */
function copyable(v: string, label: string) {
  const key = addressKey(v)
  return html`<span data-addr=${key ?? nothing}><span class="mono wrap" style=${addressStyle(key)}>${v}</span>${copyButton(v, label)}</span>`
}
/** A row's open/close toggle: a chevron that turns down when open. The click doesn't also reach the row's own toggle. */
const disclose = (open: boolean, label: string, toggle: () => void) => html`<button class="ghost disclose" aria-expanded=${open}
  aria-label=${label} @click=${(e: Event) => { e.stopPropagation(); toggle() }}>
  ${icon('next')}
</button>`
/** An address: short, the full one in its tooltip, with a copy button and its label (an ENS name) if it has one. */
const addr = (a: string, labels: Record<string, string> = S.batch?.labels ?? {}, cls = 'mono') =>
  html`<span class="addr" data-addr=${addressKey(a) ?? nothing}><span class=${cls} data-tip=${a} tabindex="0">${short(a)}</span>${copyButton(a)}</span>${labels[a.toLowerCase()] ? html` <span class="label">(${labels[a.toLowerCase()]})</span>` : nothing}`
// Give small screens one natural break between the two halves without changing the copied address.
const fullAddress = (a: string) => html`${a.slice(0, 22)}<wbr>${a.slice(22)}`
/** Only signer chips abbreviate the address. The whole chip copies the full value. */
const tapAddr = (a: string, labels: Record<string, string>, format: 'full' | 'signer' = 'full') => {
  const key = addressKey(a), tip = format === 'signer' ? a : undefined
  return html`<button class="tap" data-addr=${key ?? nothing} style=${tip ? nothing : addressStyle(key)} aria-label=${`Copy ${tip ? short(a) : a}`} aria-description=${tip ?? nothing} data-tip=${tip ?? nothing}
    @click=${copyClick(a)}>${tip ? html`${avatar(a)}${short(a)}` : fullAddress(a)}</button>${labels[a.toLowerCase()] ? html` <span class="label">(${labels[a.toLowerCase()]})</span>` : nothing}`
}
/** Custom chains keep the same space for an icon as the built-in networks. */
const logo = (id: number) => LOGO[id] ? html`<img class="logo" src=${LOGO[id]} alt="">` : html`<span class="logo fallback-logo" aria-hidden="true">${icon('chain')}</span>`
const chainChip = (id: number) => html`<span class="chip" data-tip=${chainName(id)}>${logo(id)}${chainOf(id)?.short ?? id}</span>`
/** A Safe in Safe{Wallet}, or (no service on the chain, or a batch that keeps off it: `app` false) in the explorer. */
const safeLink = (tx: { chainId: number; safe: string }, hash?: string, app = true) => {
  const c = chainOf(tx.chainId), s = app ? c?.service : undefined
  if (s) return `${s.app}/${hash ? `transactions/tx?safe=${s.prefix}:${tx.safe}&id=multisig_${tx.safe}_${hash}` : `transactions/queue?safe=${s.prefix}:${tx.safe}`}`
  return c?.explorer ? `${c.explorer}/address/${tx.safe}` : undefined
}
/** A Safe API batch on one Safe, in Safe{Wallet}: its transaction once listed there, else the Safe's queue. Each row links its own. */
function walletLink() {
  const [r] = S.rows, { chainId, safe } = r.tx
  if (!chainOf(chainId)?.service || S.rows.some(x => x.tx.chainId !== chainId || !eq(x.tx.safe, safe))) return nothing
  return html`<a class="button ghost" href=${safeLink(r.tx, S.rows.length === 1 && r.proposed ? r.hash : undefined)!} target="_blank" rel="noopener">
    ${icon('external')}Open in Safe{Wallet}</a>`
}
/** A Safe's address in a list: opens its Safe{Wallet} transaction queue (or the explorer), with a copy button. */
function safeAddr(chainId: number, safe: string, labels: Record<string, string>, app = true) {
  const link = safeLink({ chainId, safe }, undefined, app)
  return html`<span class="addr" data-addr=${addressKey(safe) ?? nothing}>
    ${link ? html`<a class="mono" href=${link} target="_blank" rel="noopener" data-tip=${safe} @click=${(e: Event) => e.stopPropagation()}>${short(safe)}</a>` : html`<span class="mono" data-tip=${safe}>${short(safe)}</span>`}
    ${copyButton(safe)}
    ${labels[safe.toLowerCase()] ? html`<span class="label">(${labels[safe.toLowerCase()]})</span>` : nothing}
  </span>`
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
/** Keep small amounts exact. Custom RPCs have no configured currency or decimals. */
function gasAmount(v: bigint, chainId: number) {
  const chain = CHAINS.find(c => c.id === chainId)
  return !chain || (v > 0n && v < 10n ** 12n) ? `${v} wei` : `${formatEther(v)} ${chain.symbol}`
}
/** A status mark: what it means is its tooltip, and what a screen reader says. */
const mark = (cls: string, tip: string, glyph = '') => html`<span class=${`ico ${cls}`} role="img" aria-label=${tip} data-tip=${tip}>${glyph}</span>`
// Two kinds of waiting: work that blocks the next step spins on that step's own (disabled) button and says what it is
// waiting for; background work is a quiet line that blocks nothing.
const waitButton = (text: string) => html`<button class="primary" disabled><i class="spin"></i>${text}</button>`
const busyLine = (text: string) => html`<span class="small busy"><i class="spin"></i>${text}</span>`
const progressBar = (done: number, total: number, label: string) => html`<div class="bar" role="progressbar" aria-label=${label}
  aria-valuemin="0" aria-valuemax=${total} aria-valuenow=${done}><i style=${`width:${total ? done / total * 100 : 0}%`}></i></div>`
const fmt = ([t, n]: [number, number]) => `${t}-of-${n}`
/** A call Safe Sync couldn't decode: what's left to check it by. */
const SELECTOR_TIP = "Not decoded: no verified ABI explains these exact bytes. Check the selector, target and bytes yourself."

// ---- verified contracts (Sourcify)

// Access-code batches keep Sourcify lookups opt-in after Review. A room decodes on open, as an ordinary link does.
const lookupAllowed = () => S.allowLookup || (S.mode === 'batch' ? !S.privatePage : S.d.signing !== 'link')
verified.events.active = () => lookupAllowed() && (S.mode === 'batch' ? onPage() : S.mode === 'compose' && S.stage === 3)
// A transaction's payload is fixed once it reaches Review. A nonce change creates a new tx.
// Wallet, signature and network progress mustn't unpack every MultiSend and re-decode every ABI.
const reviews = new WeakMap<Tx, Review & { deferred: boolean; current: () => boolean }>()
const inspectedCalls = new WeakMap<Tx, string>()
function reviewOf(tx: Tx) {
  const previous = reviews.get(tx)
  if (previous?.current()) return previous
  const allowed = lookupAllowed()
  const { explain, current } = verified.observe(tx.chainId, tx.safe)
  const list = describe(tx, explain)
  const requested = new Set<string>()
  let deferred = false
  for (const s of allSteps(list)) {
    if (s.look?.state === 'idle') {
      const to = s.target, key = s.op + to + s.data.slice(0, 10)
      // Use fresh local ABIs even before consent. A cache miss must not start a network request.
      if (!requested.has(key)) verified.want(tx.chainId, to, s.data, allowed, s.op === 0 ? tx.safe : undefined)
      requested.add(key)
    }
    if (!allowed && s.look && s.look.state !== 'final') {
      // One choice covers every call, so only the first offers it.
      s.look = { state: 'deferred', why: 'No cached ABI for this call. Choose Decode to look it up.', offer: !deferred }
      deferred = true
    }
  }
  const result = { ...reviewKeys(tx, list), deferred, current: () => allowed === lookupAllowed() && current() }
  reviews.set(tx, result)
  return result
}
const retryLookup = (s: Step, tx: Tx) => verified.lookup(tx.chainId, s.target, s.data, lookupAllowed(), true, s.op === 0 ? tx.safe : undefined)
const lookupChoice = () => html`<button class="ghost text-btn" aria-label="Decode with Sourcify" data-tip="Sourcify receives only chain IDs and contract addresses. For a missing Safe proxy, your RPC may be asked for code and storage."
  @click=${() => { S.allowLookup = true; verified.beginReview(); update() }}>Decode</button>`
const decoding = (s: Step) => s.look?.state === 'idle' || s.look?.state === 'loading'
/** "exact match": Sourcify matched the deployed code including its metadata; "match": all but the metadata. */
const matchText = (m: verified.Match) => m === 'exact_match' ? 'Exact match' : 'Match (metadata differs)'
// The target is already shown with the call. When a proxy adds a second address, show both side by side with their names.
function contractRef(c: verified.Origin['called'], proxy: boolean) {
  const label = c.name && proxy ? `${c.name} ${short(c.address)}` : c.name || short(c.address)
  return html`<button class="tap contract-ref" data-addr=${addressKey(c.address) ?? nothing} aria-label=${`Copy ${label} address`} aria-description=${c.address}
    data-tip=${c.address} @click=${copyClick(c.address)}>${label}</button>`
}
const clock = (t: number) => `${new Date(t).toISOString().slice(11, 16)} UTC`
/** Sourcify's page has the source. How closely it matched the deployed code is a detail of that link. */
const sourceLink = (c: verified.Contract) => html`<a href=${verified.repoLink(c.chainId, c.address)} target="_blank" rel="noopener noreferrer"
  aria-label=${`${c.name || short(c.address)} on Sourcify`} data-tip=${`Verified source · ${matchText(c.match)}`}>Sourcify ↗</a>`
/** Whose verified ABI decoded a call. */
function originView(o: verified.Origin) {
  const used = o.onchain ? o.impl : o.impl ?? o.called
  return html`<div class="small origin">
    ${o.impl ? html`<div><span>Proxy</span>${contractRef(o.called, true)}
      ${o.onchain ? html`<span data-tip=${`Runtime hash ${o.onchain.runtimeHash} · Implementation in slot 0`}>Resolved on-chain at block ${o.onchain.blockNumber.toString()}</span>`
        : html`<span data-tip=${`Sourcify · ${matchText(o.called.match)}`}>Resolved ${clock(o.impl.asOf)}</span>`}</div>` : nothing}
    <div>${o.impl ? html`<span>Implementation</span>` : nothing}${contractRef(used, !!o.impl)}${sourceLink(used)}</div>
  </div>`
}
// The full row already lists every input type. Inline details use the ABI signature, including tuple components.
function selectorView(s: Step, inline = false) {
  return html`<div class="call-encoding mono muted">
    ${inline ? html`<span class="abi-signature">${toFunctionSignature({
      type: 'function', name: s.fn, inputs: s.args.map(a => a.param), outputs: [], stateMutability: 'nonpayable',
    })}</span>` : nothing}
    <span><span data-tip="Function selector"><span class="sr-only">Selector </span>${s.data.slice(0, 10)}</span> · ${inline
      ? byteDisclosure(s.data, 'argument') : html`<span class="nowrap">${(s.data.length - 2) / 2} bytes${copyButton(s.data, 'Copy bytes')}</span>`}</span>
  </div>`
}

type DifferenceView = Difference & { scope: Tx[] }
const variantScope = (txs: Tx[], d: DifferenceView) => txs.map(tx => transactionLabel(tx, d.scope, true)).join(' + ')
function differenceValues(d: DifferenceView, labels: Record<string, string>) {
  return html`<span class="difference-values">${d.variants.map(({ txs, step }) => {
    const arg = step.args[d.arg]
    return html`<span class="variant"><span class="variant-label">${variantScope(txs, d)}</span>
      <b>${argView(arg.param, arg.value, { labels })}</b></span>`
  })}</span>`
}

/** An owner change leaves out the previous owner when every transaction has the same one. */
const omitsPrevious = (s: Step, safe: string | undefined, showPrevious: boolean, d?: DifferenceView) =>
  !showPrevious && ['swapOwner', 'removeOwner'].includes(ownerChange(s, safe) ?? '') && (!d || s.args[d.arg].name === '_threshold')

/** Only what the call's own line leaves out: its exact encoding and whose ABI decoded it. Several transactions each keep their own evidence. */
function verification(s: Step, path: string, txs: Tx[], labels: Record<string, string>, showPrevious: boolean, d?: DifferenceView) {
  const o = s.from
  if (!o) return {}
  const tx = txs[0], safe = path.includes('.') ? undefined : tx.safe, count = txs.length, single = S.mode === 'batch' && S.rows.length === 1
  const used = o.impl ?? o.called
  const tip = d ? `Same verified function for all ${count} transactions. Argument values differ.`
    : count > 1 ? `Verified ABI · Function verified for all ${count} transactions. See each transaction for its source.`
    : `Verified ABI · ${used.name || short(used.address)}${o.impl ? ' (implementation)' : ''}${o.onchain ? ' · Safe proxy resolved on-chain' : ''}`
  const open = inspectedCalls.get(tx) === path
  const toggle = () => {
    if (open) inspectedCalls.delete(tx)
    else inspectedCalls.set(tx, path)
    showTip(null)
    update()
  }
  return {
    mark: html`<button class="verified" aria-label=${`Verified ABI for ${s.fn}, call ${path}`} aria-expanded=${open}
      data-tip=${open ? nothing : tip} @click=${toggle}>✓${icon('down')}</button>`,
    details: open ? html`<div class="call-verification">
      ${(d?.variants ?? [{ txs, step: s }]).map(({ txs, step }) => html`
        ${d ? html`<b class="small variant-label">${variantScope(txs, d)}</b>` : nothing}
        ${selectorView(step, true)}
      `)}
      ${omitsPrevious(s, safe, showPrevious, d) ? html`<div class="previous-owner"><span class="muted">${s.args[0].name}</span> ${tapAddr(String(s.args[0].value), labels)}${
        startsOwnerList(s, safe) ? html` <span class="small muted owner-start">Start of owner list</span>` : nothing}</div>` : nothing}
      ${single ? originView(o) : nothing}
    </div>` : nothing,
  }
}

// Keep disclosure local to the displayed call. Wallet updates and arriving ABIs leave the choice alone.
function toggleDisclosure(e: Event) {
  const button = e.currentTarget as HTMLButtonElement
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'))
}
function byteDisclosure(data: string, kind: 'argument' | 'transaction', open = false) {
  const count = (data.length - 2) / 2, transaction = kind === 'transaction'
  return keyed(data, html`<span class=${transaction ? 'transaction-data' : 'argument-bytes'}>
    <button class="fold bytes-toggle" aria-expanded=${open} @click=${toggleDisclosure}>${count === 1 ? '1 byte' : `${count.toLocaleString('en-US')} bytes`}${icon('next')}</button>${copyButton(data, transaction ? 'Copy data' : 'Copy bytes')}
    <span class="unknown-bytes mono wrap" tabindex="0" role="group" aria-label=${transaction ? 'Transaction data' : 'Argument bytes'}>${data}</span>
  </span>`)
}
type ArgCtx = { safe?: string; labels: Record<string, string>; full?: boolean; showBytes?: boolean }
/** An argument's exact value, by its ABI type: arrays and tuples keep their structure, integers stay exact. */
function argView(p: AbiParameter, v: unknown, c: ArgCtx): unknown {
  const arr = p.type.match(/^(.*)\[\d*\]$/)
  if (arr) {
    const items = Array.isArray(v) ? v : [], inner = { ...p, type: arr[1] } as AbiParameter, max = c.full || S.mode === 'batch' ? 500 : 8
    return html`<span class="arr">[${items.slice(0, max).map((x, i) => html`${i ? ', ' : ''}${argView(inner, x, c)}`)}${items.length > max ? html`${max ? ', ' : ''}<span class="warn">… ${items.length - max} more. Check Raw for the complete calldata.</span>` : nothing}]</span>`
  }
  if (p.type === 'tuple') {
    const comps = (p as { components: readonly AbiParameter[] }).components
    return html`<span class="tuple">(${comps.map((cp, i) => html`${i ? ', ' : ''}${cp.name ? html`<span class="muted">${cp.name}</span> ` : nothing}${argView(cp, Array.isArray(v) ? v[i] : (v as any)?.[cp.name ?? ''], c)}`)})</span>`
  }
  const s = String(v)
  if (p.type === 'address') {
    if (!c.full) return tapAddr(s, c.labels)
    const key = addressKey(s)
    return html`<span class="addr" data-addr=${key ?? nothing}><span class="mono wrap" style=${addressStyle(key)}>${fullAddress(s)}</span>${copyButton(s)}</span>${c.labels[s.toLowerCase()] ? html` <span class="label">(${c.labels[s.toLowerCase()]})</span>` : nothing}`
  }
  if (p.type === 'string') return html`<bdi class="mono wrap">${JSON.stringify(s).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`)}</bdi>`
  if (p.type === 'bytes' && s.length > 66 && !c.full) return byteDisclosure(s, 'argument', c.showBytes)
  return html`<span class="mono wrap">${s}</span>`
}

function argumentsView(s: Step, c: ArgCtx, d?: DifferenceView) {
  return html`<dl class="args">${s.args.map((a, i) => !c.full && s.nested?.index === i ? nothing : html`
    <dt>${a.name}${c.full ? html` <span class="small">${a.param.type}</span>` : nothing}</dt>
    <dd>${d?.arg === i ? differenceValues(d, c.labels) : argView(a.param, a.value, c)}${!i && startsOwnerList(s, c.safe) ? html` <span class="muted owner-start">Start of owner list</span>` : nothing}</dd>`)}
  </dl>
  ${s.predictedAddress ? html`<div class="prediction"><span class="muted">Predicted address</span> <span>${argView({ type: 'address' }, s.predictedAddress, c)}</span></div>` : nothing}`
}

const failurePolicy = (s: Step) => s.allowFailure === undefined ? nothing : html` <span class="muted">allowFailure</span> ${String(s.allowFailure)}`

/** Every decoded field, for the technical view: exact values, where an ABI came from, and the bytes of anything not decoded. */
function steps(tx: Tx, labels: Record<string, string>, retryInDetails = false, list = reviewOf(tx).list, path = ''): TemplateResult {
  const c: ArgCtx = { safe: path ? undefined : tx.safe, labels, full: true }
  return html`<ol class="steps">${list.map((s, n) => html`<li>
    ${s.raw ? html`${decoding(s) ? busyLine('Decoding…') : html`<b class=${s.look?.state === 'deferred' ? 'muted' : 'bad'} data-tip=${s.look?.why ?? SELECTOR_TIP}>Not decoded</b>`} <span class="muted">selector</span> <span class="mono">${s.raw.slice(0, 10)}</span>` : html`<span class="fn">${s.fn}</span>`}
    <span class="muted">on</span> <b>${argView({ type: 'address' }, s.target, c)}</b>
    ${s.op === 1 ? html`<span class="bad"> DELEGATECALL</span>` : nothing}
    ${s.value ? html` <span class="muted">with</span> ${s.value.toString()} wei` : nothing}
    ${failurePolicy(s)}
    ${s.args.length ? argumentsView(s, c) : nothing}
    ${s.from ? html`${selectorView(s)}${originView(s.from)}` : nothing}
    ${s.raw ? html`<div class="small">${s.look && !decoding(s) ? html`<div class=${s.look.state === 'error' ? 'warn' : 'muted'}>${s.look.why}
        ${retryInDetails && s.look.state === 'error' ? html`<button class="ghost" @click=${() => retryLookup(s, tx)}>Retry lookup</button>` : nothing}</div>` : nothing}<span class="muted">${(s.raw.length - 2) / 2} bytes</span>${copyButton(s.raw, 'Copy bytes')}<div class="mono wrap">${s.raw}</div></div>`
      : nothing}
    ${s.nestedError ? html`<div class="warn">${s.nestedError}</div>` : nothing}
    ${s.nested ? steps(tx, labels, retryInDetails, s.nested.calls, `${path}${n}.`) : nothing}
  </li>`)}</ol>`
}

/** What one Safe's transaction does, as exact steps: the detail behind each row. */
const actionsView = (tx: Tx, labels: Record<string, string>, retryInDetails: boolean) => html`<div class="actions-detail">
  ${steps(tx, labels, retryInDetails)}
  ${tx.operation === 1 ? html`<div class="muted small">DELEGATECALL to MultiSendCallOnly ${argView({ type: 'address' }, tx.to, { safe: tx.safe, labels, full: true })}</div>` : nothing}
</div>`

// Identity follows the immutable transaction, even when a new lookup moves it to a different group.
const reviewIds = new WeakMap<Tx, string>()
let nextReviewId = 0
function reviewId(tx: Tx) {
  if (!reviewIds.has(tx)) reviewIds.set(tx, String(++nextReviewId))
  return reviewIds.get(tx)!
}
function transactionLabel(tx: Tx, scope: Target[], compact = false) {
  const chain = scope.filter(t => t.chainId === tx.chainId)
  if (compact && chain.length === 1) return chainName(tx.chainId)
  const multiple = chain.some(t => t.safe !== tx.safe)
  return `${networkName(tx.chainId)}${multiple ? ' · ' + tx.safe : ''} · nonce ${tx.nonce}`
}
function focusReview(target: HTMLElement | null) {
  if (!target) return
  target.focus({ preventScroll: true })
  const bar = document.querySelector<HTMLElement>('.sticky')
  const gap = bar && getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight + 24 : 12
  // A second jump or a regrouping can interrupt a smooth scroll and leave focus behind the sticky controls.
  scrollTo({ top: scrollY + target.getBoundingClientRect().top - gap, behavior: 'instant' })
}
function focusGroup(id: string) {
  const group = document.querySelector<HTMLElement>(`.change[data-transactions~="${id}"]`)
  if (group) group.dataset.focusedTransaction = id
  focusReview(group)
}
function viewCalls(tx: Tx, raw: boolean) {
  S.raw = raw
  update()
  queueMicrotask(() => focusGroup(reviewId(tx)))
}
const transactionsJump = () => html`<button class="ghost text-btn transactions-jump" aria-controls="transactions-heading"
  @click=${() => focusReview(document.getElementById('transactions-heading'))}>Transactions${icon('jump')}</button>`

/** A network row owns the evidence for its calls. Combine repeated sources, retaining the exact call positions. */
function evidence(tx: Tx, single = false) {
  const records = new Map<string, { s: Step; paths: string[] }>()
  const visit = (list: Step[], prefix = '') => list.forEach((s, index) => {
    const path = prefix + (index + 1), o = s.from
    if (o || s.raw) {
      const key = o ? `${o.called.address}:${o.impl?.address ?? ''}:${o.onchain?.runtimeHash ?? ''}` : `${s.target}:${s.look?.why}`
      const entry = records.get(key)
      if (entry) entry.paths.push(path)
      else records.set(key, { s, paths: [path] })
    }
    if (s.nested) visit(s.nested.calls, path + '.')
  })
  if (!single) visit(reviewOf(tx).list)
  return html`<div class="evidence">
    <div class="row">
      <button class="ghost text-btn view-calls" @click=${() => viewCalls(tx, false)}>${icon('jump')}View calls</button>
      <button class="ghost text-btn view-raw" @click=${() => viewCalls(tx, true)}>View raw</button>
      <span class="small muted">${(tx.data.length - 2) / 2} bytes${copyButton(tx.data, 'Copy data')}</span>
    </div>
    ${[...records.values()].map(({ s, paths }) => html`<div class="proof">
      <span class="small muted">${paths.length === 1 ? 'Call' : 'Calls'} ${paths.join(', ')}</span>
      ${s.from ? originView(s.from) : html`<span class="small wrap">${s.look?.why ?? SELECTOR_TIP}
        ${s.look?.state === 'error' ? html`<button class="ghost text-btn" @click=${() => retryLookup(s, tx)}>Retry lookup</button>` : nothing}</span>`}
    </div>`)}
  </div>`
}

/** When folded, keep unresolved descendants visible without making the parent's check speak for them. */
function nestedToggle(name: string, calls: Step[]) {
  let unknown = 0, pending = 0
  for (const child of allSteps(calls)) {
    if (decoding(child)) pending++
    else if (child.raw || child.nestedError) unknown++
  }
  const label = [name, plural(calls.length, 'call'), unknown && `${unknown} unknown`, pending && `${pending} decoding`].filter(Boolean).join(', ')
  return html`<button class="fold call-toggle" aria-label=${label} aria-expanded="true" @click=${toggleDisclosure}>
    ${icon('next')}<span class="fn">${name}</span>${unknown ? html`<span class="fold-status warn" aria-hidden="true">${icon('alert')}${unknown}</span>` : nothing}${pending ? html`<i class="fold-status spin"></i>` : nothing}
  </button>`
}

function ownerSummary(s: Step, name: NonNullable<ReturnType<typeof ownerChange>>, labels: Record<string, string>, mark: TemplateResult, showPrevious: boolean, d?: DifferenceView) {
  const owner = (i: number) => html`<span class="owner-value"><span class="sr-only">${s.args[i].name}</span>${tapAddr(String(s.args[i].value), labels)}</span>`
  const swap = name === 'swapOwner'
  return html`<div class="owner-change">
    <span class="fn">${name}</span>
    <div class="owner-values">
      ${swap ? html`<div class="owner-swap">${owner(1)}<span class="muted" aria-hidden="true">→</span>${owner(2)}</div>`
        : html`${name === 'changeThreshold' ? nothing : owner(name === 'removeOwner' ? 1 : 0)}
          <span class="threshold"><span class="muted">Threshold</span> ${d ? differenceValues(d, labels) : html`<b>${String(s.args.at(-1)!.value)}</b>`}</span>`}
      ${showPrevious && (swap || name === 'removeOwner') ? html`<span class="previous-owner"><span class="muted">prevOwner</span> ${owner(0)}</span>` : nothing}
    </div>
    ${mark}
  </div>`
}

function callSummary(s: Step, labels: Record<string, string>, safe: string | undefined, mark: TemplateResult | undefined, showPrevious: boolean, d?: DifferenceView, lookup?: TemplateResult) {
  const name = ownerChange(s, safe)
  if (name && mark && (!d || s.args[d.arg].name === '_threshold')) return ownerSummary(s, name, labels, mark, showPrevious, d)
  const value = s.value ? html` <span class="muted">with</span> ${s.value.toString()} wei` : nothing
  const operation = s.op === 1 ? html`<b class="bad">Delegatecall</b> ` : nothing
  const c: ArgCtx = { safe, labels, showBytes: !!s.nestedError }
  const [arg] = s.args
  const stacked = S.mode === 'batch' && narrow.matches && arg?.param.type === 'address'
  const expanded = !!d || s.args.length > 1 || !s.nested && arg && (stacked || arg.param.type.includes('[') || arg.param.type === 'tuple'
    || typeof arg.value === 'string' && arg.value.length > 66)
  const call = s.raw
    ? html`${decoding(s) ? busyLine(s.op === 1 ? 'Decoding delegatecall…' : 'Decoding…')
      : s.look?.state === 'deferred' ? html`<b class=${s.op === 1 ? 'bad' : 'muted'} data-tip=${s.look.why}>${s.op === 1 ? 'Delegatecall · not decoded' : 'Not decoded'}</b>`
      : html`<b class=${s.look?.state === 'error' ? 'warn' : 'bad undecoded'} data-tip=${s.look?.why ?? SELECTOR_TIP}>${s.op === 1 ? 'Unknown delegatecall' : 'Unknown call'}</b>`}
      ${decoding(s) ? nothing : html`${lookup}${copyButton(s.raw, 'Copy bytes')}
        <div class="unknown-bytes mono wrap" tabindex="0" role="group" aria-label="Call data">${s.raw}</div>`}`
    : s.nested ? html`${operation}${nestedToggle(s.fn, s.nested.calls)}`
    : html`${operation}<span class="fn">${s.fn}</span>${expanded ? nothing
        : arg ? html`(<span class="muted">${arg.name}</span> ${argView(arg.param, arg.value, c)})` : s.from ? '()' : nothing}`
  return html`${call}${value}${failurePolicy(s)}${mark}
    ${s.nestedError ? html`<span class="warn">${s.nestedError}</span>` : nothing}${expanded ? argumentsView(s, c, d) : nothing}`
}

/** Number children within their parent, independently of the signed outer list and its call count. */
function callList(list: Step[], txs: Tx[], labels: Record<string, string>, sharedTarget: boolean,
  { parent = '', showPrevious = false, difference }: { parent?: string; showPrevious?: boolean; difference?: DifferenceView } = {}): TemplateResult {
  const numbered = !!parent || list.length > 1
  return html`<ol class=${parent ? 'inner-calls' : numbered ? 'calls' : 'calls single'}>${list.map((s, i) => {
    const path = parent + (i + 1)
    const d = difference?.index === i ? difference : undefined
    const { mark, details } = verification(s, path, txs, labels, showPrevious, d)
    const lookup = s.look?.state === 'error' ? html`<button class="ghost text-btn" @click=${() => txs.forEach(tx => void retryLookup(s, tx))}>Retry lookup</button>`
      : s.look?.offer ? lookupChoice() : undefined
    return html`<li class=${d ? 'difference' : nothing} tabindex=${d ? '-1' : nothing}>
      ${numbered ? html`<span class="n" aria-hidden="true">${i + 1}</span>` : nothing}
      <div class="call">
        <div class="call-line">${callSummary(s, labels, parent ? undefined : txs[0].safe, mark, showPrevious, d, lookup)}</div>
        ${sharedTarget ? nothing : html`<div class="on"><span class="muted">on</span> <span>${tapAddr(s.target, labels)}</span></div>`}
        ${details}
        ${s.nested ? callList(s.nested.calls, txs, labels, s.fn === 'multicall', { parent: path + '.' }) : nothing}
      </div>
    </li>`
  })}</ol>`
}

/** Ties go to the first value encountered, including when selecting a reference Safe. */
function mostCommon<T>(xs: T[]) {
  const counts = new Map<T, number>()
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1)
  let value: T | undefined, count = 0, tied = false
  for (const [x, n] of counts) {
    if (n > count) { value = x; count = n; tied = false }
    else if (n === count) tied = true
  }
  return { value, count, tied }
}

/** The composer can fold long lists. Signers start with every call visible. */
const CALLS_FOLD = 8, CALLS_SHOWN = 5

// Preview the unsigned payload from the Safe's context. Execution separately checks the signed envelope.
const simulating = () => S.rows.some(r => r.preview && !r.preview.result)
const simulated = (r: Row) => r.preview?.result && r.preview.result !== 'queued' && r.preview.result.ok
const previewable = (r: Row) => !r.fatal && !r.execHash && (r.chainNonce === undefined || r.chainNonce <= r.tx.nonce)
function wouldRevert(r: Row) {
  const s = r.preview?.result
  return s && s !== 'queued' && !s.ok && s.definite && previewable(r)
}
function revertSummary(rows: Row[]) {
  if (rows.length !== 1) return `${rows.length} transactions would revert`
  const s = rows[0].preview?.result
  const reason = s && s !== 'queued' && !s.ok && s.error !== 'reverted without reason' ? short(s.error, 96) : ''
  return html`<span>Would revert${reason ? html` · <bdi>${reason}</bdi>` : nothing}</span>`
}

function simulateCalls() {
  const rows = S.rows.filter(previewable)
  requestRpc('simulate', rows.map(r => r.tx), rpc => {
    const jobs = rows.map(r => {
      const preview: NonNullable<Row['preview']> = { rpc: rpc(r.tx.chainId) }
      r.preview = preview
      return { r, preview }
    })
    // Limit concurrent Safe reads. Replacing a row, its RPC or its preview retires the old job.
    async function worker() {
      for (let job; (job = jobs.shift());) {
        const { r, preview } = job
        const current = () => onPage() && S.rows.includes(r) && r.preview === preview
        if (!current()) continue
        try {
          const state = await checkedSafe(r.tx, r.hash, preview.rpc)
          if (!current()) continue
          if (state.nonce > r.tx.nonce) { r.preview = undefined; refreshRow(r); continue }
          preview.result = state.nonce < r.tx.nonce ? 'queued' : await simulate(r.tx, preview.rpc)
        } catch (e) {
          if (!current()) continue
          if (e instanceof UnsafeTransaction) failedCheck(r, e)
          preview.result = { ok: false, definite: false, error: 'Simulation unavailable' }
        }
        if (current()) updateProgress()
      }
    }
    for (let i = 0; i < Math.min(4, rows.length); i++) void worker()
  })
}

function simulationAction() {
  const rows = S.rows.filter(previewable)
  if (!rows.length) return nothing
  const busy = simulating()
  const passed = rows.filter(simulated).length
  const retry = rows.some(r => r.preview)
  const result = passed === rows.length ? { text: 'Simulation Successful', mark: icon('check'), tone: 'good' }
    : rows.every(wouldRevert) ? { text: 'Simulation Reverted', mark: icon('close'), tone: 'bad' } : null
  const label = result ? `${result.text}. Simulate again` : retry && !busy ? 'Simulate again' : nothing
  return html`<button class=${`ghost text-btn simulate ${result?.tone ?? ''}`} aria-haspopup="dialog" aria-label=${label} aria-live="polite"
    ?disabled=${busy || S.signing || S.executing || S.waiting} @click=${simulateCalls}>
    ${busy ? busyLine('Simulating') : result ? html`${result.mark}${result.text}`
      : retry && rows.length > 1 ? html`${icon('refresh')} ${passed}/${rows.length} passed`
      : html`${icon(retry ? 'refresh' : 'play')} Simulate`}
  </button>`
}

function simulationNote(r: Row) {
  const s = r.preview?.result
  if (!s || !previewable(r)) return nothing
  if (s === 'queued') return html`<div class="small muted">Pending earlier transactions</div>`
  if (s.ok || (s.definite && S.rows.length === 1)) return nothing // The single result is above the switch. Its reason stays beside Sign.
  return html`<div class=${s.definite ? 'small bad wrap' : 'small warn'} role="status">
    ${s.definite ? revertSummary([r]) : 'Simulation unavailable'}
  </div>`
}

/**
 * Review the ordered calls together when their decoded fields match: one line a call, numbered, in one face. The contract
 * they're made on is said once, above them, when they share it. Each transaction also has its exact details.
 */
function reviewView(txs: Tx[], labels: Record<string, string>) {
  // Recheck each review for expiry and lookup changes. Skip the whole list's templates and
  // DOM walk on unrelated wallet, signature and progress updates, even for an expanded list.
  const reviewed = txs.map(reviewOf)
  const labelSource = S.mode === 'batch' ? labels : S.names // composer labels are derived from the resolved names
  // Both the composer and the signing page check the deployed MultiSendCallOnly code.
  const checked = S.mode === 'batch' ? S.rows.filter(r => r.tx.operation === 1 && r.owners).map(r => r.tx) : txs.filter(tx => tx.operation === 1)
  const inspected = txs.map(tx => inspectedCalls.get(tx))
  const partial = S.mode === 'compose' && txs.length < S.prepared.length
  const calls = guard([labelSource, S.mode, S.raw, partial, narrow.matches, ...inspected, ...S.toggledCalls, ...reviewed, ...checked],
    () => reviewContent(txs, labels, reviewed, new Set(checked), partial))
  const view = (raw: boolean, label: string) => html`<button class=${S.raw === raw ? 'seg on' : 'seg'} aria-pressed=${S.raw === raw} @click=${() => { S.raw = raw; update() }}>${label}</button>`
  return html`<section class=${S.mode === 'batch' ? 'card review-calls' : 'review-calls'} aria-labelledby="calls-heading">
    <h2 id="calls-heading" class="sr-only">Contract calls</h2>
    <div class="calls-tools">
      ${S.mode === 'batch' ? simulationAction() : nothing}
      <span class="segs mini" role="group" aria-label="Show calls as">${view(false, 'Decoded')}${view(true, 'Raw')}</span>
    </div>
    ${S.mode === 'batch' && S.rows.length === 1 ? simulationNote(S.rows[0]) : nothing}
    ${calls}
  </section>`
}
function reviewContent(txs: Tx[], labels: Record<string, string>, reviewed: ReturnType<typeof reviewOf>[], checked: Set<Tx>, partial: boolean) {
  const groups = groupReviews(txs, reviewed, S.raw)
  const targets = new Set<Address>()
  for (const [i, tx] of txs.entries()) {
    targets.add(tx.safe).add(tx.to)
    for (const step of allSteps(reviewed[i].list)) targets.add(step.target)
  }
  reviewColors().reserve(targets)
  const safes = new Set(txs.map(tx => tx.safe))
  const repeated = new Set(txs.map(keyOf)).size < txs.length
  const scoped = groups.length > 1 || safes.size > 1 || repeated || partial
  const groupViews = groups.map((g, gi) => {
    const n = g.list.length, one = n > 0 && g.list.every(s => s.target === g.list[0].target)
    const tx = g.txs[0], whole = n <= CALLS_FOLD || (S.mode === 'batch') !== S.toggledCalls.has(gi)
    const difference = g.difference && { ...g.difference, scope: txs }
    const folded = difference && !whole && difference.index >= CALLS_SHOWN
    const toggle = () => {
      if (S.toggledCalls.has(gi)) S.toggledCalls.delete(gi)
      else S.toggledCalls.add(gi)
      update()
    }
    const showDifference = () => {
      if (folded) toggle()
      queueMicrotask(() => focusReview(document.querySelector(`.change[data-transactions~="${reviewId(tx)}"] .difference`)))
    }
    const target = S.raw ? tx.to : one ? g.list[0].target : undefined
    const operation = tx.operation === 1 ? `DELEGATECALL${g.txs.every(t => checked.has(t)) ? ' to MultiSendCallOnly' : ''}` : 'CALL'
    const hidden = !S.raw && !whole ? [...allSteps(g.list.slice(CALLS_SHOWN))] : []
    const unverified = hidden.filter(s => s.nestedError || s.raw && !decoding(s)).length
    const scopes = new Map<string, Tx[]>()
    for (const tx of g.txs) {
      if (!scopes.has(tx.safe)) scopes.set(tx.safe, [])
      scopes.get(tx.safe)!.push(tx)
    }
    const self = target && safes.size === 1 && target === tx.safe
    return html`<div class=${groups.length > 1 ? 'change' : 'change only'} tabindex="-1" role="group" aria-label=${S.raw ? 'Raw transaction data' : plural(n, 'call')}
        data-transactions=${g.txs.map(reviewId).join(' ')}>
      ${g.conflict ? html`<strong class="warn">Different decodings</strong>` : nothing}
      ${difference ? html`<div class="difference-note small">
        <button class="ghost text-btn" @click=${showDifference}>Call ${difference.index + 1} differs${icon('jump')}</button>
        ${folded ? html`<span class="fn">${g.list[difference.index].fn}</span>
          <span class="muted">${g.list[difference.index].args[difference.arg].name}</span>${differenceValues(difference, labels)}` : nothing}
      </div>` : nothing}
      ${S.raw && g.txs.some(t => reviewOf(t).unresolved) ? html`<div class="small warn">Unverified calls · ${g.txs.filter(t => reviewOf(t).unresolved).map(t => transactionLabel(t, txs)).join(', ')}</div>` : nothing}
      ${S.mode === 'batch' && !target && !scoped ? nothing : html`<div class="calls-head">
        <span class="grow">${!S.raw && groups.length === 1 && !repeated && target
          ? html`<span class="muted edge">To</span>${self ? 'This Safe' : tapAddr(target, labels)}`
          : html`<b>${S.raw ? `${operation} · ${tx.value} wei` : plural(n, 'call')}</b>${self ? ' on Safe' : target ? html` <span class="muted">on</span> ${tapAddr(target, labels)}` : nothing}`}</span>
        ${scoped ? html`<div class="targets">${[...scopes].map(([safe, rows]) => html`
          ${safes.size > 1 ? html`<span class="target-safe">${tapAddr(safe, labels)}</span>` : nothing}
          <span class="chips">${rows.map(tx => repeated ? html`<span>${chainChip(tx.chainId)} nonce ${tx.nonce}</span>` : chainChip(tx.chainId))}</span>
        `)}</div>` : nothing}
      </div>`}
      ${!S.raw && tx.operation === 1 ? html`<div class="delegate small muted">
        <span>${operation} <span class="nowrap">· ${tx.value} wei</span></span>
        ${tapAddr(tx.to, labels)}
      </div>` : nothing}
      ${S.raw ? html`<div class="calls raw-payload mono"><span class="wrap">${tx.data}</span>${copyButton(tx.data, 'Copy calldata')}</div>
        ${S.mode === 'batch' && S.batch && signingOf(S.batch) === 'service' ? html`<a class="small" href=${`https://safe.eth.sh/calldata-decoder?calldata=${encodeURIComponent(tx.data)}`} target="_blank" rel="noopener noreferrer">View on ETH.sh ↗</a>` : nothing}`
        : keyed(tx, callList(whole ? g.list : g.list.slice(0, CALLS_SHOWN), g.txs, labels, one, { showPrevious: groups.length > 1, difference }))}
      ${unverified ? html`<span class="small warn">${unverified} unverified in hidden calls</span>` : hidden.some(decoding) ? busyLine('Decoding hidden calls…') : nothing}
      ${!S.raw && n > CALLS_FOLD ? html`<button class="more-calls" aria-expanded=${whole} @click=${toggle}>${icon('down')}${whole ? 'Show fewer' : `Show ${n - CALLS_SHOWN} more calls`}</button>` : nothing}
    </div>`
  })
  return html`
    <div class="call-sources">
      <span class="muted edge">From</span>
      <div>${[...safes].map(a => tapAddr(a, {}))}</div>
    </div>
    ${groupViews}`
}

/** Use a shared function name or call count only when it describes every transaction in the batch. */
function titleFor(txs: Tx[]): string {
  const safes = new Set(txs.map(keyOf)).size
  const scope = safes > 1 ? ` on ${plural(safes, 'Safe')}` : ''
  if (safes !== txs.length) return plural(txs.length, 'transaction') + scope
  const actions = new Set(txs.map(tx => {
    const calls = reviewOf(tx).list
    return calls.length === 1 && calls[0].from && !calls[0].op ? `Call ${calls[0].fn}` : plural(calls.length, 'call')
  }))
  return (actions.size === 1 ? [...actions][0] : 'Transactions') + scope
}

/** Use familiar network names in controls, and preserve the chain's registered name and ID in details. */
const displayNames: Record<number, string> = {
  1: 'Ethereum', 10: 'Optimism', 56: 'BNB Chain', 250: 'Fantom', 1088: 'Metis', 4663: 'Robinhood',
  42161: 'Arbitrum', 43114: 'Avalanche', 84532: 'Base Sepolia', 747474: 'Katana', 11155111: 'ETH Sepolia',
}
const networkName = (id: number) => displayNames[id] ?? chainName(id).replace(/ Mainnet$/, '')

// A compact map of local chain marks. The orbit animates only while there is a lookup in progress.
const networkMap = html`<div class="network-map" aria-hidden="true">
  <svg viewBox="0 0 380 120" fill="none">
    <path d="M190 60H143C101 60 119 20 76 20H26M190 60H4M190 60H143C101 60 119 100 76 100H26"/>
    <path d="M190 60H237C279 60 261 20 304 20H354M190 60H376M190 60H237C279 60 261 100 304 100H354"/>
  </svg>
  ${[1, 42161, 137, 10, 8453, 100].map(id => html`<span class="node">${logo(id)}</span>`)}
  <img class="hub" alt="" src=${markUrl}>
</div>`

async function pasteSafe(i: number) {
  const old = S.d.safes[i]
  try {
    const value = (await navigator.clipboard.readText()).trim()
    if (S.d.safes[i] !== old) return
    if (value) setSafe(i, value)
    else { S.pasteError = i; update() }
  } catch { S.pasteError = i; update() }
  focusAfterRender(`[data-address="${i}"]`)
}

function addSafe() {
  const i = S.d.safes.push('') - 1
  edited()
  focusAfterRender(`[data-address="${i}"]`)
}

/** The comparison is against a Safe as read, before edits to the draft's target. */
function differences(f: Pick, reference?: Pick) {
  const base = reference?.state, here = f.state
  if (!here || !base) return
  const extra = here.owners.filter(a => !base.owners.some(b => eq(a, b)))
  const missing = base.owners.filter(a => !here.owners.some(b => eq(a, b)))
  const threshold = here.threshold !== base.threshold
  if (!extra.length && !missing.length && !threshold) return
  const reason = [extra.length || missing.length ? 'owners' : '', threshold ? 'threshold' : ''].filter(Boolean).join(' and ')
  return { extra, missing, threshold, reason }
}

function referenceReason(reference?: Pick) {
  if (!reference || S.looking.size || S.d.manualReference) return ''
  const { from, total, owners, threshold } = baseOwners()
  if (reference !== from) return 'The draft keeps its original reference when the selection changes.'
  if (total < 2) return ''
  const name = networkName(reference.chainId)
  const count = owners.count !== total ? `${owners.count} of ${total}` : total === 2 ? 'Both' : `All ${total}`
  if (threshold.count === owners.count) return owners.tied
    ? `Owner sets tie. ${name} has the first set listed.`
    : `${count} selected Safes share the same owners and threshold. ${name} is the first match.`
  const set = owners.tied ? 'Owner sets tie, so the first set listed takes priority.' : `${count} selected Safes share these owners.`
  return threshold.tied ? `${set} Thresholds tie, so the first match is ${name}.` : `${set} ${name} is first with the most common threshold among them.`
}

function pickedChains(ok: Pick[], reference?: Pick) {
  const items = ok.map(f => ({ f, diff: differences(f, reference) }))
  const diffCount = items.filter(x => x.diff).length, n = ok.filter(f => f.selected).length
  const all = n === ok.length
  return html`<div class="chain-group">
    ${ok.length > 1 ? html`<div class="chain-tools">
      <strong aria-live="polite">${n} of ${plural(ok.length, 'chain')}</strong>
      <button class="ghost text-btn" @click=${() => selectChains(ok, !all)}>${all ? 'Clear all' : 'Select all'}</button>
    </div>` : nothing}
    <div class="chips network-grid">${items.map(({ f, diff }) => {
      const state = f.state!, title = `${chainName(f.chainId)}, ${fmt([state.threshold, state.owners.length])}${diff ? ', different ' + diff.reason : ''}`
      return html`<button class=${`pick network ${f.selected ? 'on' : ''} ${diff ? 'drift' : ''}`} aria-pressed=${f.selected} aria-description=${`${state.threshold} signatures required from ${state.owners.length} owners`}
        data-tip=${title} @click=${() => selectChains([f], !f.selected)}>
        ${logo(f.chainId)}<span class="network-text"><span>${networkName(f.chainId)}</span>
          <span class="network-count"><span>${state.threshold}/${state.owners.length}</span> ${diff ? html`${icon('alert')}<span class="sr-only">Different ${diff.reason}</span>` : nothing}</span>
        </span><span class="tick">${f.selected ? icon('check') : nothing}</span>
      </button>`
    })}</div>
    ${diffCount && reference ? html`<details class="comparison">
      <summary>${icon('alert')} ${plural(diffCount, 'chain')} differ${diffCount === 1 ? 's' : ''} from ${networkName(reference.chainId)} ${icon('down')}</summary>
      <div class="compare-rows">
        <div class="compare-base">Reference ${chainChip(reference.chainId)} ${addr(reference.safe, {})} <span>${reference.state!.threshold} of ${reference.state!.owners.length}</span></div>
        ${items.map(({ f, diff }) => !diff ? nothing : html`<div class="delta">${chainChip(f.chainId)}
          <div>
            ${diff.threshold ? html`<div>Threshold <span><b>${f.state!.threshold}</b> <span class="muted">instead of ${reference.state!.threshold}</span></span></div>` : nothing}
            ${diff.missing.length ? html`<div>Missing <span class="chips">${diff.missing.map(a => addr(a, {}))}</span></div>` : nothing}
            ${diff.extra.length ? html`<div>Only here <span class="chips">${diff.extra.map(a => addr(a, {}))}</span></div>` : nothing}
          </div></div>`)}
      </div>
    </details>` : ok.length > 1 && reference ? html`<div class="matched">${icon('check')} Owners and threshold match</div>` : nothing}
  </div>`
}

function unavailableChains(list: Pick[]) {
  const waiting = list.some(f => !f.error)
  return html`<details class="unavailable">
    <summary>${icon('alert')} ${plural(list.length, 'chain')} unavailable ${icon('down')}</summary>
    <div class="chips">${list.map(f => html`<button class="pick unreachable" ?disabled=${!f.error}
      data-tip=${`${chainName(f.chainId)} · ${f.error ?? 'Checking…'}`} aria-label=${`Retry ${networkName(f.chainId)}`} @click=${() => retry(f)}>
      ${logo(f.chainId)}${networkName(f.chainId)}${!f.error ? html`<i class="spin"></i>` : icon(isStale(f.error) ? 'clock' : 'refresh')}
    </button>`)}
    ${list.length > 1 ? html`<button class="ghost text-btn" ?disabled=${waiting} @click=${() => list.forEach(retry)}>Retry all</button>` : nothing}</div>
  </details>`
}

function targetError(f: Pick) {
  const excluded = S.d.excluded.includes(keyOf(f))
  return html`<div class="row small" role="status">
    <span class=${excluded ? 'muted' : 'bad'}>${networkName(f.chainId)} · ${excluded ? 'Excluded' : f.error ?? 'Checking…'}</span>
    ${!excluded ? html`<button class="ghost text-btn" ?disabled=${!f.error} @click=${() => retry(f)}>Retry</button>` : nothing}
    <button class="ghost text-btn" ?disabled=${!f.error} @click=${() => selectChains([f], excluded)}>${excluded ? 'Include' : 'Exclude'}</button>
  </div>`
}

const searching = () => !!S.looking.size || S.found.some(f => !f.state && !f.error)
function canContinue() {
  if (searching() || missingRequested() || !S.found.some(isSelected)) return false
  const seen = new Set<Address>()
  for (const s of S.d.safes) if (s.trim()) {
    const a = addressIn(s)
    if (!a || seen.has(a)) return false
    seen.add(a)
  }
  return true
}

// Keep the actual input (and its full clipboard value). At rest long addresses wrap, including the last digits.
const addressText = (value?: string) => value && isAddress(value) ? html`<span aria-hidden="true" class="mono readout">${value.slice(0, 21)}<wbr>${value.slice(21)}</span>` : nothing

function safesBody() {
  const reference = S.found.find(f => keyOf(f) === S.d.startedFrom && f.state) ?? (S.looking.size ? undefined : baseOwners().from)
  const seen = new Set<Address>(), found = new Map<Address, Pick[]>()
  for (const f of S.found) {
    if (!found.has(f.safe)) found.set(f.safe, [])
    found.get(f.safe)!.push(f)
  }
  const block = (raw: string, i: number) => {
    const a = addressIn(raw), list = a && found.get(a) || [], ok = list.filter(f => f.state), bad = list.filter(f => !f.state)
    const scan = a && S.looking.get(a), repeat = a && seen.has(a)
    if (a) seen.add(a)
    const hint = repeat ? 'This address is already listed.' : raw.trim() && !a ? 'Enter a complete 0x address or Safe link.'
      : a && !scan && !ok.length ? bad.length ? 'No Safe found on the chains that responded.' : 'No Safe found at this address.'
      : S.pasteError === i ? 'Paste the address directly into the field.' : ''
    return html`<div class="found">
      <div class=${`field safe-input ${hint ? 'invalid' : ''}`}>
        ${a ? avatar(a) : icon('search')}
        <span class="address-entry grow"><input data-address=${i} class="mono" spellcheck="false" autocomplete="off" autocapitalize="off" enterkeyhint="go"
          placeholder=${i ? 'Address or link' : 'Safe address or link'} aria-label=${i ? 'Another Safe address' : 'Safe address'}
          aria-invalid=${!!hint && S.pasteError !== i} aria-describedby=${hint ? `hint-${i}` : nothing}
          .value=${live(raw)} @paste=${pasteDraft} @input=${(e: any) => setSafe(i, e.target.value)}
          @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !e.isComposing && canContinue()) goTo(2) }}>
          ${addressText(a)}</span>
        ${a ? copyButton(a) : nothing}
        ${!raw ? html`<button class="paste" @click=${() => pasteSafe(i)}>${icon('paste')}Paste</button>` : nothing}
        ${i ? html`<button class="ghost icon-btn danger" aria-label="Remove this address" data-tip="Remove this address" @click=${() => removeSafe(i)}>${icon('trash')}</button>`
        : raw ? html`<button class="ghost icon-btn" aria-label="Clear address" data-tip="Clear address" @click=${() => { setSafe(0, ''); focusAfterRender('[data-address="0"]') }}>${icon('close')}</button>` : nothing}
      </div>
      ${hint ? html`<div id=${`hint-${i}`} class="small bad" role="status">${hint}</div>` : nothing}
      ${scan && !repeat ? html`<div class="scan">
        <div class="row small"><span class="grow busy"><i class="spin"></i>Checking chains</span><span class="muted">${scan.count} / ${scan.total}</span></div>
        ${progressBar(scan.count, scan.total, 'Chains checked')}
      </div>` : nothing}
      ${!repeat && ok.length ? pickedChains(ok, reference) : nothing}
      ${!repeat && bad.length ? S.d.requested?.some(t => t.safe === a) ? bad.map(targetError) : unavailableChains(bad) : nothing}
    </div>`
  }
  const reason = reference && S.found.some(f => differences(f, reference)) && referenceReason(reference)
  return html`${S.d.safes.map(block)}${reason ? html`<p class="reference-reason small muted">${reason}</p>` : nothing}`
}

/** Keep focus on a single option while browsing. Only activating it replaces draft edits. */
function referencePicker(references: Pick[], current: Pick | undefined, reason: string, choose: (f: Pick) => void) {
  // Expand colliding abbreviations, while the same address on several networks stays compact.
  const addresses = new Map<string, Address | null>()
  for (const { safe } of references) {
    const label = short(safe).toLowerCase()
    addresses.set(label, addresses.has(label) && addresses.get(label) !== safe ? null : safe)
  }
  const menu = () => document.getElementById('reference-options')!
  const close = (restore = true) => {
    const list = menu()
    if (!list || list.hidden) return
    const button = list.previousElementSibling as HTMLButtonElement
    button.setAttribute('aria-expanded', 'false')
    list.hidden = true
    if (restore) button.focus({ preventScroll: true })
  }
  const move = (key = '') => {
    const list = menu(), button = list.previousElementSibling as HTMLButtonElement
    const options = [...list.querySelectorAll<HTMLButtonElement>('[role=option]')]
    const active = options.indexOf(document.activeElement as HTMLButtonElement)
    let i = active < 0 ? Math.max(0, references.findIndex(f => f === current)) : active
    if (list.hidden) {
      const { top, bottom } = button.getBoundingClientRect(), below = innerHeight - bottom
      list.hidden = false
      button.setAttribute('aria-expanded', 'true')
      const above = below < Math.min(list.scrollHeight, 320) + 12 && top > below
      list.classList.toggle('above', above)
      list.style.maxHeight = `min(320px, ${Math.max(84, (above ? top : below) - 12)}px)`
    }
    if (key === 'Home') i = 0
    else if (key === 'End') i = options.length - 1
    else if (key.length === 1) {
      for (let n = 1; n <= options.length; n++) {
        const next = (i + n) % options.length
        if (networkName(references[next].chainId).toLowerCase().startsWith(key.toLowerCase())) { i = next; break }
      }
    } else if (active >= 0) i = (i + (key === 'ArrowUp' ? -1 : 1) + options.length) % options.length
    options[i].focus({ preventScroll: true })
    options[i].scrollIntoView({ block: 'nearest' })
  }
  const keydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault()
      close()
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key) || (!e.ctrlKey && !e.metaKey && /^[a-z0-9]$/i.test(e.key))) {
      e.preventDefault(); move(e.key)
    }
  }
  const choice = (f: Pick) => html`<span class="reference-choice">
    ${logo(f.chainId)}
    <span class="grow">
      <span>${networkName(f.chainId)}${f.selected ? '' : ' (excluded)'}</span>
      <span class="mono muted">${addresses.get(short(f.safe).toLowerCase()) ? short(f.safe) : f.safe}</span>
    </span>
    <span class="small muted nowrap">${f.state!.threshold} of ${f.state!.owners.length}</span>
  </span>`
  return html`<span class="reference-picker" @keydown=${keydown}
    @focusout=${(e: FocusEvent) => { if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) close(false) }}>
    <button class="select field reference-select" aria-label="Reference Safe" ?disabled=${!references.length}
      aria-describedby=${reason ? 'reference-value reference-reason' : 'reference-value'}
      aria-haspopup="listbox" aria-controls="reference-options" aria-expanded="false"
      @mousedown=${(e: MouseEvent) => e.preventDefault()} @click=${() => menu().hidden ? move() : close()}>
      <span class="grow" id="reference-value">${current ? choice(current) : S.looking.size ? 'Loading reference…' : S.d.startedFrom ? 'Saved reference (unavailable)' : 'Choose a Safe'}</span>
      ${icon('down')}
    </button>
    <span id="reference-options" role="listbox" aria-label="Reference Safe" hidden>
      ${references.map(f => html`<button role="option" tabindex="-1" aria-selected=${f === current}
        aria-label=${`${networkName(f.chainId)}, ${f.safe}, ${f.state!.threshold} of ${f.state!.owners.length}${f.selected ? '' : ', excluded'}`}
        @mousedown=${(e: MouseEvent) => e.preventDefault()} @click=${() => { close(); choose(f) }}>
        ${choice(f)}${icon('check')}
      </button>`)}
    </span>
  </span>`
}

function ownersEditor() {
  const t = targetOwners(), references = orderedSafes(true), current = references.find(f => keyOf(f) === S.d.startedFrom)
  const reason = referenceReason(current)
  const { rows, threshold } = ownerIssues(t)
  const changed = () => { S.previousTarget = null; S.errors = []; edited() }
  const changeReference = (f: Pick) => {
    if (f === current) return
    const { owners, threshold, startedFrom, manualReference } = S.d
    S.previousTarget = { owners, threshold, startedFrom, manualReference }
    S.errors = []; S.ownerCheck = false; setReference(f, true); edited()
  }
  const undo = (r: OwnerRow, i: number) => {
    if (r.from) Object.assign(r, { to: r.from, at: undefined })
    else S.d.owners.splice(i, 1)
    changed()
    focusAfterRender(r.from ? `[data-swap="${i}"]` : '.add-owner')
  }
  const add = () => {
    const i = S.d.owners.push({ to: '' }) - 1
    changed()
    queueMicrotask(() => document.querySelector<HTMLInputElement>(`[data-owner="${i}"]`)?.focus())
  }
  const swap = (r: OwnerRow, i: number) => {
    r.to = ''; r.at = Date.now(); changed()
    queueMicrotask(() => document.querySelector<HTMLInputElement>(`[data-owner="${i}"]`)?.focus())
  }
  const row = (r: OwnerRow, i: number) => {
    const removed = r.to === null, editing = !removed && r.to !== r.from
    const issue = (r.to?.trim() || S.ownerCheck) && rows.get(i)
    const person = r.from && short(r.from)
    return html`<div class=${`owner ${removed ? 'removed' : editing ? 'editing' : ''} ${!r.from ? 'new-owner' : ''}`}>
      ${r.from ? html`<span class="person">${avatar(r.from)}${addr(r.from, {}, removed ? 'mono gone' : 'mono')}</span>` : nothing}
      ${editing ? html`<div class="swap">${icon(r.from ? 'submit' : 'plus')}
        <div class="grow">
          <span class="address-entry"><input class="mono" data-owner=${i} placeholder="Address or name.eth" spellcheck="false" autocomplete="off" autocapitalize="off"
            aria-label=${person ? `New owner for ${person}` : 'Owner to add'} aria-invalid=${!!issue} aria-describedby=${issue ? `owner-error-${i}` : nothing}
            .value=${live(r.to ?? '')} @input=${(e: any) => { r.to = e.target.value; changed() }}
            @keydown=${(e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) undo(r, i) }}>
            ${addressText(r.to?.trim())}</span>
          ${issue ? html`<div class="bad small" role="status" id=${`owner-error-${i}`}>${issue}</div>` : nothing}
        </div>
      </div>` : nothing}
      ${removed ? html`<span class="small bad">Removed</span>` : nothing}
      <span class="actions">
        ${editing || removed ? html`<button class="ghost" data-undo=${i} aria-label=${person ? `Undo change to ${person}` : 'Undo adding owner'}
          @click=${() => undo(r, i)}>${icon('undo')}Undo</button>`
        : html`<button class="ghost icon-btn" data-swap=${i} data-tip="Swap owner" aria-label=${`Swap ${person}`}
            @click=${() => swap(r, i)}>${icon('swap')}</button>
          <button class="ghost icon-btn danger" data-tip="Remove owner" aria-label=${`Remove ${person}`}
            @click=${() => { r.to = null; changed(); focusAfterRender(`[data-undo="${i}"]`) }}>${icon('trash')}</button>`}
      </span>
    </div>`
  }
  return html`
    <div class="reference">
      <div>
        <div class="field-name">Reference Safe${info('Copies the owners and threshold into your draft. The default uses the most common owner set, then its most common threshold. Ties go to the first listed Safe.')}
          ${S.previousTarget ? html`<button class="ghost undo-reference" aria-label="Undo reference change"
            @click=${() => { Object.assign(S.d, S.previousTarget); changed(); focusAfterRender('.reference-select') }}>${icon('undo')}Undo</button>` : nothing}
        </div>
        ${referencePicker(references, current, reason, changeReference)}
      </div>
      <label class="check">
        <span class="field-name">Threshold</span>
        <span class="select"><select aria-label="Threshold" aria-invalid=${!!threshold} aria-describedby=${threshold ? 'threshold-error' : nothing}
          @change=${(e: any) => { S.d.threshold = Number(e.target.value); changed() }}>
          ${Array.from({ length: Math.max(t.owners.length, t.threshold) }, (_, i) => html`<option .selected=${i + 1 === t.threshold} value=${i + 1} ?disabled=${i >= t.owners.length}>${i + 1} of ${t.owners.length}</option>`)}
        </select>${icon('down')}</span>
      </label>
    </div>
    ${reason ? html`<p id="reference-reason" class="reference-reason small muted">${reason}</p>` : nothing}
    ${threshold ? html`<div role="status" id="threshold-error" class="small bad threshold-error">${threshold}</div>` : nothing}
    <div class="roster">
      <div class="title-row"><h2>Owners <span class="total">${t.owners.length}</span></h2>
        <button class="ghost text-btn add-owner" @click=${add}>${icon('plus')}Add owner</button></div>
      <div class="owners">${S.d.owners.map(row)}</div>
    </div>`
}

const PAYLOAD_TIP = `Paste one action per line. A draft with chain:0xSafe lines replaces the current selection and signing method. A signing link imports only its calls.

Transaction Builder JSON, as Safe{Wallet}'s Transaction Builder saves it:
{"transactions": [{"to": "0x…", "value": "0", "data": "0x…"}]}

To make one, open Transaction Builder from New transaction in Safe{Wallet}, add the calls, and download the batch. A script can write the same file.`
const PAYLOAD_GUIDE = { href: 'https://help.safe.global/en/articles/40841-transaction-builder', text: 'Transaction Builder guide ↗' }

/** The payload to repeat on each selected Safe. */
function replicateEditor() {
  const placeholder = S.d.signing === 'service' ? 'Draft, Safe Sync link, Safe{Wallet} transaction link or Transaction Builder JSON' : 'Draft, Safe Sync link or Transaction Builder JSON'
  const unlock = () => {
    const input = document.querySelector<HTMLInputElement>('#source-code')
    if (!input || S.loadingSource) return
    const code = input.value.trim()
    if (!code) return input.focus()
    input.value = ''
    void loadSource(code)
  }
  return html`
    <div class="title-row">
      <h2 class="choice-label payload-label">Payload${info(PAYLOAD_TIP, PAYLOAD_GUIDE)}</h2>
      <button class="ghost text-btn" @click=${() => chooseFile('json')}>${icon('upload')}Import JSON</button>
    </div>
    <div class="payload">
      ${S.importLink.startsWith(PRIVATE) ? html`<div class="row unlock-source">
        ${S.d.signing === 'link' ? html`<input id="source-code" class="mono" type="password" autocomplete="off" spellcheck="false"
          aria-label="Access code" placeholder="Access code" maxlength="128" @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') unlock() }}>
          <button ?disabled=${S.loadingSource} @click=${unlock}>${icon('lock')}Unlock</button>`
          : html`<span class="grow small" role="status">Choose Private via URL to unlock this link.</span>`}
        <button class="ghost icon-btn" aria-label="Cancel import" data-tip="Cancel import" @click=${() => {
          setSource(''); focusAfterRender('.payload textarea')
        }}>${icon('close')}</button>
      </div>` : html`<textarea rows="6" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="Transaction to copy" placeholder=${placeholder}
        .value=${live(S.d.source)} @paste=${pasteDraft} @input=${(e: any) => setSource(e.target.value)}></textarea>`}
      ${S.lines ? html`<div class="small good" role="status">${icon('check')} ${S.sourceNote}</div>` : nothing}
    </div>`
}

/** Who's named, then where: "not on" the few chains it's missing from (amber, like a drifted chain), or "only on" the few it's on. */
function proposerCoverage(r: ProposerRow) {
  if (!r.missing.length) return html`<span class="where muted small">On ${plural(r.on.length, 'Safe')}</span>`
  // With more than one Safe address, a chain can appear twice: its tooltip says which Safe.
  const of = new Set(withService().map(f => f.safe)).size > 1 ? (f: Found) => ` of ${short(f.safe)}` : () => ''
  const chips = (list: Found[], cls: string, tip: (f: Found) => string) => list.map(f => html`<span class=${cls} data-tip=${tip(f)}>${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId}</span>`)
  return r.on.length < r.missing.length
    ? html`<span class="where"><span class="muted small">Only on</span>${chips(r.on, 'chip', f => `A proposer${of(f)} on ${chainName(f.chainId)}`)}</span>`
    : html`<span class="where"><span class="muted small">Missing on</span>${chips(r.missing, 'chip missing', f => `Not a proposer${of(f)} on ${chainName(f.chainId)}${S.account && !owns(f, S.account) ? ", and you're not an owner there" : ''}`)}</span>`
}

/**
 * The page's Safes, one line per address: a chain chip each, dimmed without a Safe service (no proposers there), spinning
 * while its owners are read, and ↻ if they couldn't be.
 */
function proposerSafes() {
  const chip = (f: Found) => {
    const name = html`${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId}`
    if (f.error) return html`<button class="pick unreachable" data-tip=${`Couldn't read this Safe: ${f.error}. Click to try again.`} @click=${() => readOne(f)}>${name}${icon('refresh')}</button>`
    if (!f.state) return html`<span class="chip" data-tip=${`Reading ${chainName(f.chainId)}…`}><i class="spin"></i> ${chainOf(f.chainId)?.short ?? f.chainId}</span>`
    if (!svc.serviceUrl(f.chainId)) return html`<span class="chip off" data-tip=${`${chainName(f.chainId)} has no Safe service, so no proposers`}>${name}</span>`
    return html`<span class="chip" data-tip=${`${chainName(f.chainId)}, ${fmt([f.state.threshold, f.state.owners.length])}`}>${name}</span>`
  }
  return safeChips(S.pSafes, chip)
}

function safeChips<T extends Target>(targets: T[], chip: (t: T) => TemplateResult) {
  return html`<div class="p-safes">${[...new Set(targets.map(t => t.safe))].map(safe => html`
    <div class="spaced">
      <span class="person">${avatar(safe)}${tapAddr(safe, {})}</span>
      <span class="chips">${targets.filter(t => t.safe === safe).map(chip)}</span>
    </div>`)}</div>`
}

function draftSafes() {
  return safeChips(draftScope(), t => {
    const f = S.found.find(f => keyOf(f) === keyOf(t))
    if (f && !f.state) return targetError(f)
    return html`<span class="chip">${f ? logo(t.chainId) : html`<i class="spin"></i>`}${networkName(t.chainId)}</span>`
  })
}

/**
 * Each proposer with where it is and its change: Add to the Safes it's missing from, or Remove, both just marked until
 * the footer's button makes them. Then a row to type a new one in.
 */
function proposersEditor(rows: ProposerRow[]) {
  const safes = withService(), busy = !!S.proposerRun
  const unread = S.pSafes.filter(f => { if (!svc.serviceUrl(f.chainId) || f.error) return false; const p = S.proposers[keyOf(f)]; return !f.state || !p || (p.reading && !p.list && !p.error) })
  const failed = safes.filter(f => S.proposers[keyOf(f)]?.error), total = S.pSafes.filter(f => svc.serviceUrl(f.chainId) && !f.error).length
  const by = (r: ProposerRow) => `Added by\n${r.by.join('\n')}`
  const typedText = S.newProposer.address.trim(), delegate = typedProposer()
  const commit = () => {
    if (delegate && !S.newProposer.label.trim()) return focusAfterRender('[aria-label="Its label"]')
    enterProposer(true); focusAfterRender('[aria-label="Proposer to add"]')
  }
  const enter = (e: KeyboardEvent) => { if (e.key === 'Enter' && !e.isComposing && !busy) commit() }
  if (!S.pSafes.some(f => svc.serviceUrl(f.chainId))) return html`<p class="notice">None of these chains has a Safe service for managing proposers.</p>`
  return html`
    <div class="roster">
      <div class="title-row"><h2>Proposers <span class="total">${rows.length}</span></h2>
        ${unread.length ? busyLine(`Reading proposers on ${total - unread.length} of ${total} Safes`)
        : !rows.length && !failed.length && safes.length ? html`<span class="small muted">No proposers yet</span>` : nothing}
      </div>
      <div class="owners">${rows.map(r => html`<div class="owner proposer">
        <span class="person who-addr">${avatar(r.delegate)}${addr(r.delegate, {}, r.change === 'remove' ? 'mono gone' : 'mono')}</span>
        <span class="who"><bdi class=${r.change === 'remove' ? 'muted' : ''} tabindex=${r.by.length ? 0 : nothing}
          data-tip=${r.by.length ? by(r) : nothing} aria-description=${r.by.length ? by(r) : nothing}>${r.label && validProposerLabel(r.label) ? r.label : html`<span class="muted">No label</span>`}</bdi>
          ${r.change ? html`<span class="delegate-address mono wrap">${r.delegate}</span>` : nothing}</span>
        ${r.change === 'add' ? html`<span class="where good small">${icon('plus')}Adding to ${plural(r.missing.length, 'Safe')}</span>`
        : r.change === 'remove' ? html`<span class="where bad small">${icon('minus')}Removing from ${plural(r.on.length, 'Safe')}</span>`
        : proposerCoverage(r)}
        <span class="actions">${r.change ? html`<button class="ghost" ?disabled=${busy} @click=${() => markProposer(r)}>${icon('undo')}Undo</button>` : html`
          ${r.missing.length ? html`<button class="ghost" ?disabled=${busy} @click=${() => markProposer(r, 'add')}>${icon('plus')}Add to ${r.missing.length}</button>` : nothing}
          <button class="ghost danger" aria-label=${`Remove ${short(r.delegate)}`} ?disabled=${busy} @click=${() => markProposer(r, 'remove')}>${icon('trash')}<span>Remove</span></button>`}</span>
      </div>`)}
      </div>
      <div class="adding">
        <span class="address-entry"><input class="mono" ?disabled=${busy} spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="Proposer address, 0x…" aria-label="Proposer to add" aria-invalid=${!!typedText && !delegate}
          .value=${live(S.newProposer.address)} @input=${(e: any) => { S.newProposer.address = e.target.value; enterProposer() }} @keydown=${enter}>
          ${addressText(delegate)}</span>
        <input class="label-input" ?disabled=${busy} maxlength="50" placeholder="Label" aria-label="Its label"
          .value=${live(S.newProposer.label)} @input=${(e: any) => { S.newProposer.label = e.target.value; enterProposer() }} @keydown=${enter}>
        <button ?disabled=${!typedAdd() || busy} @click=${commit}>${icon('plus')}Add</button>
      </div>
      ${typedText && !delegate ? html`<div class="small bad" role="status">Enter a complete 0x address.</div>` : nothing}
      ${!validProposerLabel(S.newProposer.label) ? html`<div class="small bad" role="status">Use a label without hidden control characters.</div>` : nothing}
      ${delegate && rows.some(r => eq(r.delegate, delegate)) ? html`<div class="small muted" role="status">Already in the proposer list.</div>` : nothing}
    </div>
    ${failed.length ? html`<div class="chips">${failed.map(f => html`<button class="pick unreachable" data-tip=${`Couldn't read its proposers: ${S.proposers[keyOf(f)]?.error}. Click to try again.`} @click=${() => readProposers(f)}>${logo(f.chainId)}${chainOf(f.chainId)?.short ?? f.chainId}${icon('refresh')}</button>`)}</div>` : nothing}`
}

/** Makes the changes: needs a wallet that can make some of them, and every Safe read. Nothing to do, nothing shown. */
function proposerAction() {
  if (S.proposersDone) return html`<button class="primary" disabled>${S.proposersDone}</button>`
  if (S.proposerRun) return waitButton(S.proposerRun)
  const { ops, left, adds, removes } = proposerPlan(pageRows(true))
  if (!adds.length && !removes.length) return nothing
  if (!S.account) return 'connect' as const
  if (S.pSafes.some(f => !f.error && (!f.state || (svc.serviceUrl(f.chainId) && !S.proposers[keyOf(f)]?.list && !S.proposers[keyOf(f)]?.error)))) return waitButton('Reading proposers…')
  if (!ops.length) return adds.length
    ? html`<span class="muted" data-tip="Copy the link for an owner">Not an owner</span>`
    : html`<span class="muted" data-tip="Only the owner who added it, or the proposer, can remove it">Added by another owner</span>`
  const a = new Set(ops.filter(o => o.label !== null).map(o => o.delegate)).size, r = new Set(ops.filter(o => o.label === null).map(o => o.delegate)).size
  return html`<button class="primary" data-tip=${left ? `${plural(left, 'Safe')} left for another owner` : nothing} @click=${applyProposers}>${
    a && r ? `Add ${a}, remove ${r}` : a ? `Add ${plural(a, 'proposer')}` : `Remove ${plural(r, 'proposer')}`}</button>`
}

const STAGES = ['Safe', 'Action', 'Review']
/**
 * Where a batch being made is: Safe, Action, Review. Manage proposers is Action too (`proposers`): Safe leaves it with
 * its Safes, and it has no Review, since each change is made from there.
 */
function stageBar(stage: Stage, proposers = false) {
  return html`<nav class="stages" aria-label="Steps">${STAGES.map((label, i) => {
    const n = (i + 1) as Stage
    return html`${i ? html`<span class=${`stage-line ${n <= stage ? 'done' : ''}`}></span>` : nothing}
      <button class=${`stage ${n === stage ? 'on' : n < stage ? 'done' : ''}`} aria-current=${n === stage ? 'step' : nothing}
        ?disabled=${proposers ? n > stage : n > stage && !reachable(n)} @click=${() => n !== stage && (proposers ? leaveProposers(1) : goTo(n))}><span class="stage-n"><span>${n}</span>${n < stage ? icon('check') : nothing}</span>${label}</button>`
  })}</nav>`
}
const footer = (back: 1 | 2, next: TemplateResult) =>
  html`<div class="footer"><button class="ghost back" @click=${() => goTo(back)}>← Back</button><span class="grow"></span>${next}</div>`
const errorList = () => (S.errors.length ? html`<div class="errors" role="alert">${S.errors.map(e => html`<div>${e}</div>`)}</div>` : nothing)

const initial = () => S.d.safes.length === 1 && !S.found.some(f => f.state)
function safeStage() {
  const n = S.found.filter(isSelected).length, welcome = initial()
  return html`<section class=${`card discovery ${welcome ? 'welcome' : ''} ${S.looking.size ? 'scanning' : ''}`}>
    ${welcome ? html`<div class="intro">
      ${networkMap}
      <h1 tabindex="-1">Find your Safe</h1>
      <p class="muted">Check and sign changes across ${networks().length} chains, privately or through the Safe queue.</p>
    </div>` : html`<div class="title-row">
      <h1 tabindex="-1">Select Safes</h1>
      <div class="row discovery-tools">
        <button class="ghost icon-btn" aria-label="Import batch" data-tip="Import batch" @click=${() => chooseFile('batch')}>${icon('upload')}</button>
        <button class="ghost text-btn" ?disabled=${searching()} data-tip="Rescan" aria-label="Rescan" @click=${lookupAll}>${icon('refresh')}<span>Rescan</span></button>
      </div>
    </div>`}
    ${safesBody()}
    ${errorList()}
    ${welcome ? html`<div class="import-line"><button class="ghost" data-tip="Open a saved Safe Sync link or drop its file here" @click=${() => chooseFile('batch')}>${icon('upload')}Import batch</button></div>`
    : html`<div class="footer">
      <button class="ghost add-address" @click=${addSafe}>${icon('plus')}Another address</button>
      <span class="grow"></span>
      <button class="primary" ?disabled=${!canContinue()} @click=${() => goTo(2)}><span>Continue${n ? html`<span class="continue-count"> with ${plural(n, 'Safe')}</span>` : nothing}</span>${icon('submit')}</button>
    </div>`}
  </section>`
}

/**
 * Manage proposers is Action for its Safes, on a page of its own. Leaving it for Safe, or for Action as another type,
 * goes on with those Safes: opened from Action, the draft it came from; a link opened on its own becomes the draft,
 * unless the draft is already for these Safes. Back to Action where it was opened from is the browser's Back.
 */
function leaveProposers(stage: 1 | 2, mode?: Draft['mode']) {
  const lower = (s: string) => s.toLowerCase(), mine = new Set(S.d.safes.map(s => addressIn(s)).filter(Boolean).map(a => lower(a!)))
  // Opened from Action, its Safes are always among the draft's (some of the draft's may be left out entirely).
  const out = new Set(S.d.excluded.map(lower))
  const same = S.pSafes.every(f => mine.has(lower(f.safe)) && !out.has(lower(keyOf(f))))
  const changed = !same || (mode && mode !== S.d.mode)
  if (!same) {
    cancelSearches(); S.previousTarget = null; S.ownerCheck = false
    S.d = { ...blank(), ...onlyOn(S.pSafes) }
    S.found = []; S.lines = ''; S.sourceNote = ''; S.importLink = ''; S.protectedSource = false
  }
  if (mode) chooseAction(mode)
  S.errors = []
  if (changed) edited()
  if (stage === 2 && same && history.state?.proposers) return history.back()
  history.pushState({ stage }, '', location.pathname + location.search); route()
}
/**
 * Manage proposers, as Action shows it (the steps say so too): the same two rows, then its Safes, their proposers, and
 * its own link, with the changes in it, to send to an owner.
 */
function proposersView(action: ReturnType<typeof proposerAction>) {
  const pending = changes(), url = proposersLink(S.pSafes, pending)
  return html`<section class="card action-card proposers-card">
    ${choicesView()}
    ${S.pErrors.length ? html`<div class="errors" role="alert">${S.pErrors.map(e => html`<div>${e}</div>`)}</div>` : nothing}
    ${proposerSafes()}
    ${S.pSafes.length ? proposersEditor(pageRows()) : nothing}
    ${errorList()}
    ${manualLink('proposers', url)}
    <div class="footer"><button class="ghost back" @click=${() => leaveProposers(1)}>← Back</button><span class="grow"></span>
      ${url.length > MAX_MESSAGE
        ? html`<button data-tip=${LONG_TIP} @click=${() => saveFile(url, 'proposers')}>${icon('download')}Save as file</button>`
        : html`<button aria-label="Copy link" ?disabled=${!!S.pErrors.length} @click=${() => copyAction('proposers')}>${copyLabel('proposers', 'Copy link')}</button>`}
      ${action === 'connect' ? walletButton('footer') : action}</div>
  </section>`
}

// Keep the external service and gas requirements visible. Link privacy belongs in Batch details.
const SIGNING_TEXT: Record<Signing, { label: string; about: string; status?: string; signer?: string }> = {
  service: { label: 'Safe API',
    about: 'Sign without gas. Proposals and signatures go to the Safe Transaction Service and can be viewed by others in Safe{Wallet}.' },
  link: { label: 'Private via URL',
    about: 'Nothing goes to the Safe service. Anyone with the link can read it unless you require a code in Review. Your RPC sees calldata. Ordinary links and rooms look up contract addresses on Sourcify.',
    signer: 'The link carries signatures. Anyone with enough signatures can execute. Your RPC sees calldata. Sourcify receives chain IDs and contract addresses.' },
  onchain: { label: 'Approve on-chain', status: 'On-chain',
    about: "Each signer sends an approveHash transaction to each Safe and pays its gas. Approvals are public and stay on-chain, so anyone can count them. Nothing goes to the Safe service.",
    signer: 'Each approval is public and costs gas. Safe Sync reads approvals directly from the Safe.' },
}
const how = (m: Signing, encrypted = false) => icon(m === 'service' ? 'cloud' : m === 'onchain' ? 'cube' : encrypted ? 'lock' : 'link')
const ROOM_TIP = 'Anyone with this link can read the batch and execute at quorum. Your RPC sees calldata. Sourcify sees contract addresses.'
const PROTECTED_TIP = 'Share the access code separately from the link. Your RPC sees calldata. Sourcify receives chain IDs and contract addresses only if you choose to look them up.'
const NONCE_TIP = "Each Safe's on-chain nonce is used unless you change it. What's queued in the Safe service isn't checked: agree on nonces with the other owners."
const PROPOSERS_TIP = 'The Safe API manages proposers. An owner signs each change without sending a transaction.'

/**
 * Action's two rows, three choices each, in line: what the batch does, and how its signatures are collected. Manage
 * owners and Build transaction pick the editor shown beneath at once. Manage proposers is a page of its own for these
 * Safes, its link carrying them and its changes; it reads the Safe API whatever this draft's choice, nothing before it's
 * opened, and there the Safe API is the only way. Leaving it returns here with the selection and draft as they were.
 * The way signatures are collected is chosen once, before Review builds anything: Back from Review changes it, and
 * Review builds again.
 */
function choicesView() {
  const proposers = S.mode === 'proposers'
  const pick = (m: Draft['mode']) => {
    if (proposers) return leaveProposers(2, m)
    if (S.d.mode !== m) {
      chooseAction(m); S.errors = []; edited() // the other editor's complaint doesn't carry over
      // A source kept from before shows as read, as on a reload. Only the Safe API draft may look a link up.
      restoreSource()
    }
  }
  const set = (m: Signing) => {
    S.d.methods[S.d.mode] = m
    if (S.d.signing === m) return saveDraft()
    S.d.signing = m; S.errors = []; edited(); resume()
    restoreSource()
  }
  const on = (yes: boolean) => (yes ? 'seg on' : 'seg')
  // Keep the icon and both lines on the same baselines in every column, including the link.
  const words = (label: string) => {
    const [first, ...rest] = label.split(' ')
    return html`<span class="choice-text">${first} <span>${rest.join(' ')}</span></span>`
  }
  const mode = (m: Draft['mode'], label: string) => html`<button class=${on(!proposers && S.d.mode === m)} aria-pressed=${!proposers && S.d.mode === m} @click=${() => pick(m)}>${icon(m === 'owners' ? 'owners' : 'braces')}${words(label)}</button>`
  const scope = proposers ? S.pSafes : draftScope()
  const link = proposers ? '' : proposersLink(scope)
  const toProposers = (e: MouseEvent) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return // a new tab or window opens the link as it is
    e.preventDefault(); history.pushState({ proposers: true }, '', link); route()
  }
  return html`<div class="title-row">
    <h1 tabindex="-1">Configure action</h1>
    <span class="scope" data-tip=${scope.map(f => networkName(f.chainId)).join(', ')}>
      <span class="logos">${[...new Set(scope.map(f => f.chainId))].slice(0, 4).map(logo)}</span>
      ${S.looking.size && !proposers ? busyLine('Loading Safes…') : plural(scope.length, 'Safe')}
    </span>
  </div>
  <div class="choices">
    <span class="choice-label">Type</span>
    <span class="segs" role="group" aria-label="Type">${mode('owners', 'Manage owners')}${proposers
      ? html`<button class="seg on" aria-pressed="true">${icon('proposers')}${words('Manage proposers')}</button>`
      : html`<a class="button seg" href=${link} @click=${toProposers}>${icon('proposers')}${words('Manage proposers')}</a>`}${mode('replicate', 'Build transaction')}</span>
    <span class="choice-label">Signature collection</span>
    ${proposers ? html`<span class="fixed-method method small">${how('service')}${SIGNING_TEXT.service.label}${info(PROPOSERS_TIP)}</span>`
      : html`<span class="segs signing" role="group" aria-label="Signature collection">${SIGNINGS.map(m => html`
        <button class=${on(S.d.signing === m)} aria-pressed=${S.d.signing === m} data-tip=${SIGNING_TEXT[m].about}
          @click=${() => set(m)}>${how(m)}${words(SIGNING_TEXT[m].label)}</button>`)}</span>`}
  </div>`
}

function changeStage() {
  return html`<section class="card action-card">
    ${choicesView()}
    ${S.d.requested?.length ? draftSafes() : nothing}
    ${S.d.mode === 'owners' ? ownersEditor() : replicateEditor()}
    ${errorList()}
    ${footer(1, S.looking.size ? waitButton('Checking Safes…') : S.d.mode === 'replicate' && S.loadingSource ? waitButton('Loading the transaction…')
      : html`<button class="primary" ?disabled=${!canContinue() || S.d.mode === 'replicate' && !S.lines} @click=${() => goTo(3)}>Review ${plural(draftScope().length, 'Safe')}${icon('submit')}</button>`)}
  </section>`
}

// The menu, queue row and Keep/Replace controls share one ordered list. A retry replaces the whole
// preparation, including its owners and queue. An ABI arriving can change an existing label.
type QueueItem = { q: Queued; parts: string[]; text: string; signed: number }
const queues = new WeakMap<Prep, { items: QueueItem[]; byNonce: Map<number, QueueItem[]>; current: () => boolean }>()
function queueDetails(p: Prep) {
  const cached = queues.get(p)
  if (cached?.current()) return cached
  const { explain, current } = verified.observe(p.chainId)
  const owners = new Set(p.state!.owners.map(o => o.toLowerCase()))
  const byNonce = new Map<number, QueueItem[]>()
  function summary(q: Queued) {
    const calls = describe(q, explain), [s] = calls
    const direct = calls.length === 1 && s.data === q.data
    let name = direct ? s.from ? s.fn : q.data.slice(0, 10) : plural(calls.length, 'call')
    if (direct && s.from && s.args.length && s.args.length <= 2 && s.args.every(a => /^(address|bool|u?int\d*)$/.test(a.param.type))) {
      name += `(${s.args.map(a => a.param.type === 'address' ? short(String(a.value)) : String(a.value)).join(', ')})`
    }
    const parts = [name, short(q.to)]
    if (q.operation) parts.unshift('DELEGATECALL')
    if (q.value !== '0' || q.data === '0x') parts.push(`${q.value} wei`)
    return parts
  }
  const items = [...p.queue!].sort((a, b) => a.nonce - b.nonce).map(q => {
    const parts = summary(q)
    const item = { q, parts, get text() { return parts.join(' · ') }, signed: q.signers.filter(s => owners.has(s.toLowerCase())).length }
    if (!byNonce.has(q.nonce)) byNonce.set(q.nonce, [])
    byNonce.get(q.nonce)!.push(item)
    return item
  })
  // For competing proposals even a decoded name and a shortened address can coincide.
  for (const sameNonce of byNonce.values()) if (new Set(sameNonce.map(x => x.text)).size < sameNonce.length) {
    for (const item of sameNonce) item.parts.push(short(item.q.safeTxHash))
  }
  const result = { items, byNonce, current }
  queues.set(p, result)
  return result
}

/**
 * After the queue (the default) or in place of one queued transaction: the proposer's call, per Safe. The row shows only
 * the nonce (amber when replacing); the select laid invisibly over it lists every choice with what it replaces.
 */
function nonceSelect(p: Prep) {
  const { byNonce } = queueDetails(p), out = byNonce.get(p.tx!.nonce) ?? []
  const after = replacementNonce(p.state!.nonce, p.queue!, 'after')
  const said = (qs: QueueItem[]) => qs.map(x => `${x.text} (${x.signed}/${p.state!.threshold})`).join(' and ')
  return html`<span class=${`pick-nonce ${out.length ? 'warn' : ''}`} data-tip=${out.length ? `Replaces ${said(out)} at nonce ${p.tx!.nonce}` : 'After what\'s queued, or replace one of them'} @click=${(e: Event) => e.stopPropagation()}>
    <span class="nonce-prefix">nonce </span>${p.tx!.nonce}
    <select aria-label=${`Nonce on ${chainName(p.chainId)}`} @change=${(e: any) => chooseNonce(p, e.target.value)}>
      <option value="after" .selected=${!out.length}>Nonce ${after}: after the queue</option>
      ${[...byNonce].map(([n, qs]) => html`<option value=${qs[0].q.safeTxHash} .selected=${n === p.tx!.nonce}>Nonce ${n}: replace ${said(qs)}</option>`)}
    </select>
  </span>`
}

/**
 * What's queued on a Safe, beside the nonce this transaction takes: each one's nonce, what it does and its signatures
 * (amber once it has enough to execute), struck through when this transaction takes its place. Opens in Safe{Wallet}.
 */
function queueView(p: Prep) {
  const t = p.state!.threshold
  return html`<span class="queue">${queueDetails(p).items.map(({ q, parts, signed: n }) => {
    const out = q.nonce === p.tx!.nonce
    const tip = `${q.operation ? 'DELEGATECALL' : 'CALL'} ${q.to}\n${q.value} wei · ${q.data.slice(0, 10)}\nsafeTxHash ${q.safeTxHash}\n${n} of ${t} signatures.${out ? ` This transaction replaces it${n >= t ? ', but anyone can execute it first' : ''}.` : n >= t ? ' Anyone can execute it.' : ''}`
    const url = safeLink(p, q.safeTxHash)
    const detail = html`<span class="mono">${q.nonce}</span><span class="queued-call">${parts.map(x => html`<span>${x}</span>`)}</span><span class=${`mono ${n >= t ? 'warn' : ''}`}>${n}/${t}</span>`
    return url ? html`<a class=${out ? 'out' : ''} href=${url} target="_blank" rel="noopener" data-tip=${tip} @click=${(e: Event) => e.stopPropagation()}>${detail}</a>`
      : html`<span class=${out ? 'out' : ''} data-tip=${tip} tabindex="0">${detail}</span>`
  })}</span>`
}

/** Bulk choices need one unambiguous nonce per Safe and the same payload on every row. */
function queueBar(flagged: Prep[]) {
  const groups = new Map<string, { p: Prep; q: Queued; text: string }[]>()
  for (const p of flagged) {
    for (const { q, text } of queueDetails(p).items) {
      const group = groups.get(q.payload) ?? []
      group.push({ p, q, text })
      groups.set(q.payload, group)
    }
  }
  const shared = [...groups.values()].filter(group => group.length > 1)
  return shared.map(all => {
    const { text } = all[0]
    // If a menu must choose between competing proposals or repeated nonces, don't guess for the user.
    if (new Set(all.map(x => x.p)).size !== all.length || all.some(x => queueDetails(x.p).byNonce.get(x.q.nonce)!.length !== 1)) return nothing
    // Even exact matches shouldn't produce contradictory or indistinguishable bulk controls.
    if (all.some(x => x.text !== text) || shared.some(other => other !== all && other[0].text === text)) return nothing
    const out = all.filter(({ p, q }) => q.nonce === p.tx!.nonce)
    const where = all.map(({ p, q }) => `${chainName(p.chainId)} · ${p.safe} · #${q.nonce}`).join('\n')
    return html`<div class="row queue-bar"><span class="grow wrap" data-tip=${where} tabindex="0">Queued on ${plural(all.length, 'Safe')}: <b>${text}</b></span><span class="segs mini" role="group" aria-label=${`Queued ${text}`}>
      <button aria-pressed=${!out.length} class=${out.length ? 'seg' : 'seg on'} @click=${() => out.forEach(({ p }) => chooseNonce(p, 'after'))}>Keep</button>
      <button aria-pressed=${out.length === all.length} class=${out.length === all.length ? 'seg on' : 'seg'} @click=${() => all.forEach(({ p, q }) => { if (p.tx!.nonce !== q.nonce) chooseNonce(p, q.safeTxHash) })}>Replace</button>
    </span></div>`
  })
}

function networkCell(id: number, compact = false, link?: string) {
  const name = networkName(id), short = compact && chainOf(id)?.short
  const network = html`<span class="chain-name" data-tip=${`${chainName(id)} · ID ${id}`}>${logo(id)}${short && short.length < name.length
    ? html`<span class="network-full">${name}</span><abbr title=${name}>${short.toUpperCase()}</abbr>` : name}</span>`
  return link ? html`<a class="network-link" href=${link} target="_blank" rel="noopener noreferrer" aria-label=${`Open Safe on ${chainName(id)}`}
    @click=${(e: Event) => e.stopPropagation()}>${network}</a>` : network
}
const columns = (status?: string, shared = false) => html`<thead><tr>
  <th scope="col" class="ico-cell"><span class="sr-only">Status</span></th><th scope="col">Network</th>
  ${shared ? nothing : html`<th scope="col">Safe</th>`}<th scope="col" class="nonce-col">Nonce</th>
  ${status ? html`<th scope="col">${status}</th>` : nothing}
  <th scope="col"><span class="sr-only">Actions</span></th>
</tr></thead>`
/** Without the Safe service nothing says what's queued, so a batch that must wait for another gets its nonce by hand. */
function nonceField(p: Prep) {
  const next = p.state!.nonce, nonce = String(p.tx!.nonce)
  return html`<label class="pick-nonce typed" data-tip=${p.tx!.nonce > next ? `Nonce ${next} must execute first` : 'Enter a later nonce to run after another transaction'} @click=${(e: Event) => e.stopPropagation()}>
    <span class="nonce-prefix">nonce </span><input inputmode="numeric" autocomplete="off" size=${nonce.length + 1} aria-label=${`Nonce on ${chainName(p.chainId)}`}
      .value=${nonce} @change=${(e: any) => typeNonce(p, e.target)}></label>`
}

const nonceText = (nonce: number) => html`<span class="muted mono nonce" data-tip="The Safe nonce this transaction is signed for"><span class="nonce-prefix">nonce </span>${nonce}</span>`

// A successful simulation is counted in the summary. The table only needs an extra column for exceptions or notes.
function preflightNote(p: Prep, i: number) {
  const k = prepKind(p)
  const status = p.error ? html`<span class="bad">${p.error}</span> <button class="ghost retry" aria-label="Try again" data-tip="Try again"
      @click=${(e: Event) => { e.stopPropagation(); retryPrepare(i) }}>${icon('refresh')}</button>`
    : k === 'loading' ? html`<span class="muted">Checking…</span>`
    : k === 'synced' ? html`<span class="muted">Already in sync</span>`
    : queuedAhead(p) ? queueView(p) : p.same ? html`<span class="muted">Already queued · signatures included</span>`
    : nothing
  const warning = k === 'ready' && p.sim && !p.sim.ok ? p.sim.error : ''
  const review = k === 'ready' && reviewOf(p.tx!)
  const unresolved = review && !review.deferred && review.unresolved
  if (!warning && !p.notes.length && !unresolved) return status
  return html`${status}${warning ? html`<div class="warn">${warning}</div>` : nothing}
    ${unresolved ? html`<div class="warn">${unresolved} unverified</div>` : nothing}
    ${p.notes.length ? html`<div class=${p.notes.some(x => x.startsWith('⚠')) ? 'warn' : 'muted'}>${p.notes.join(' · ')}</div>` : nothing}`
}

function preparationRow(p: Prep, labels: Record<string, string>, shared: boolean, note?: ReturnType<typeof preflightNote>) {
  const k = prepKind(p), key = keyOf(p), open = !!p.tx && S.open.has(key)
  const toggle = () => { if (!p.tx) return; open ? S.open.delete(key) : S.open.add(key); update() }
  const gas = p.sim?.ok ? p.sim.gas.toLocaleString('en-US') : ''
  const ready = gas ? `Ready for signatures · Simulation passed · Estimated gas ${gas}` : 'Ready for signatures'
  return html`<tr class=${p.tx ? 'click' : ''} @click=${toggle}>
    <td class="ico-cell">${k === 'ready' ? mark('prepared', ready, '✓') : k === 'synced' ? mark('idle', 'Already in sync', '–')
      : k === 'attention' ? mark('warn', p.error ?? 'Needs attention', '!') : mark('load', 'Checking this Safe…')}</td>
    <td>${networkCell(p.chainId, false, shared ? safeLink(p, undefined, S.d.signing === 'service') : undefined)}</td>
    ${shared ? nothing : html`<td class="safe-cell">${safeAddr(p.chainId, p.safe, labels, S.d.signing === 'service')}</td>`}
    <td class="nonce-cell">${queuedAhead(p) ? nonceSelect(p) : !p.tx ? nothing : S.d.signing !== 'service' && !p.error ? nonceField(p) : nonceText(p.tx.nonce)}</td>
    ${note === undefined ? nothing : html`<td class="grow-cell small">${note}</td>`}
    <td class="row-actions">${p.tx ? disclose(open, `Details for ${transactionLabel(p.tx, S.prepared, true)}`, toggle) : nothing}</td>
  </tr>
  ${open ? html`<tr class="details"><td colspan=${(note === undefined ? 5 : 6) - Number(shared)}>
    ${k !== 'ready' && !lookupAllowed() && p.tx!.data.length >= 10 ? lookupChoice() : nothing}
    ${k !== 'ready' ? actionsView(p.tx!, labels, true) : nothing}
    <div class="kv">
      <span>Network</span><span>${chainName(p.chainId)} (chain ${p.chainId})</span>
      <span>Safe</span>${copyable(p.safe, 'Copy address')}
      <span>Nonce</span><span class="mono">${p.tx!.nonce}</span>
      <span>To</span>${copyable(p.tx!.to, 'Copy address')}
      <span>Operation</span><span>${p.tx!.operation ? 'DELEGATECALL' : 'CALL'} · ${p.tx!.value} wei</span>
      ${k !== 'ready' ? html`<span>Data</span>${byteDisclosure(p.tx!.data, 'transaction')}` : nothing}
      ${gas ? html`<span>Simulation</span><span>Passed · Estimated gas ${gas}</span>` : nothing}
      ${p.hash ? html`<span>safeTxHash</span>${copyable(p.hash, 'Copy safeTxHash')}` : nothing}
    </div>
    ${k === 'ready' ? evidence(p.tx!) : nothing}
  </td></tr>` : nothing}`
}

function reviewStage() {
  const count = (k: string) => S.prepared.filter(p => prepKind(p) === k).length
  const ready = S.prepared.filter(p => prepKind(p) === 'ready'), synced = count('synced'), attention = count('attention'), loading = count('loading')
  const shared = !!ready.length && S.prepared.every(p => p.safe === ready[0].safe)
  const simulated = ready.filter(p => p.sim?.ok).length
  const notes = S.prepared.map(preflightNote), showNotes = notes.some(note => note !== nothing)
  const labels = Object.fromEntries(Object.entries(S.names).map(([n, a]) => [a.toLowerCase(), n]))
  const flagged = S.prepared.filter(queuedAhead), mode = S.d.signing, viaService = mode === 'service'
  const long = S.link.length > MAX_MESSAGE, checking = S.preparing || S.looking.size || loading
  return html`<section class="card review-card">
    <div class="title-row">
      <h1 tabindex="-1">Review batch</h1>
      <span class="review-method small">${how(mode, S.d.protect)}<b>${SIGNING_TEXT[mode].label}</b>
        ${mode === 'onchain' ? html`<span class="muted">· gas required</span>` : nothing}${viaService ? nothing : info(NONCE_TIP)}
        ${mode === 'link' ? html`<label class="protect" data-tip="Encrypt this batch. Keep the access code and share it separately from the link.">
          <input type="checkbox" id="protect-link" .checked=${S.d.protect === true} @change=${(e: Event) => {
            S.d.protect = (e.target as HTMLInputElement).checked
            clearLink(); void buildLink(); update()
          }}>Require code
        </label>` : nothing}
      </span>
    </div>
    ${S.prepared.length ? html`<div class="summary" role="status">
      ${ready.length ? html`<span class="good">${icon('check')}${ready.length} ready to sign</span>` : nothing}
      ${simulated ? html`<span class="muted">${simulated === S.prepared.length ? (simulated === 1 ? 'Simulation passed' : 'All simulated') : `${simulated} simulated`}</span>` : nothing}
      ${synced ? html`<span class=${synced === S.prepared.length ? 'good' : 'muted'}>${icon(synced === S.prepared.length ? 'check' : 'minus')}${synced} already in sync</span>` : nothing}
      ${attention ? html`<span class="bad">${icon('alert')}${attention} need${attention === 1 ? 's' : ''} attention</span>` : nothing}
      ${loading ? busyLine(`${loading} checking…`) : nothing}
      ${ready.length ? transactionsJump() : nothing}
    </div>` : nothing}
    ${ready.length ? reviewView(ready.map(p => p.tx!), labels) : nothing}
    ${flagged.length > 1 ? queueBar(flagged) : nothing}
    ${S.prepared.length ? html`<div class="scroll"><table id="transactions-heading" tabindex="-1" class=${`list transactions${shared ? ' shared-safe' : ''}`} aria-label="Checks by Safe">
      ${columns(showNotes ? 'Preflight' : undefined, shared)}
      <tbody>${S.prepared.map((p, i) => preparationRow(p, labels, shared, showNotes ? notes[i] : undefined))}</tbody>
    </table></div>` : nothing}
    ${mode === 'link' && S.link && !S.linkAccess && !checking ? html`
      <div class="row small room-choice">
        <div class="grow"><b>Collect signatures in one link</b>${info('Open for seven days. Anyone with the link can read the batch and execute at quorum.')}</div>
        <button ?disabled=${creatingRoom} @click=${startRoom}>${icon('room')}${creatingRoom ? 'Creating…' : 'Create room'}</button>
      </div>
      ${roomError ? html`<div role="alert" class="errors">Could not create room. ${roomError}</div>` : nothing}
    ` : nothing}
    ${manualLink('review', S.link)}
    ${errorList()}
    ${S.linkError ? html`<div class="errors" role="alert">Could not create the link. ${S.linkError}</div>` : nothing}
    ${footer(2, html`
      ${checking ? waitButton(S.prepared.length ? `Building ${S.prepared.length - loading} of ${S.prepared.length}…` : 'Reading every Safe…')
      : !S.link ? (ready.length && !S.linkError ? waitButton('Creating link…') : nothing)
      : html`<div class="share-review">
        <a class="button" href=${S.link} data-tip=${viaService ? 'Open the signing page to sign or propose this batch in Safe{Wallet}' : 'Open the signing page'}>
          ${viaService ? 'Propose now' : mode === 'onchain' ? 'Approve now' : 'Sign now'}${icon('submit')}</a>
        ${S.linkAccess ? accessTools(S.linkAccess) : nothing}
        ${long ? html`<button class="primary" data-tip=${LONG_TIP} @click=${saveLink}>${icon(S.copied === 'saved' ? 'check' : 'download')}Save as file</button>`
          : html`<button class="primary" aria-label="Copy signing link" @click=${() => copyAction('review')}>${copyLabel('review', 'Copy signing link')}</button>`}
        <span class="sr-only" role="status">${S.copied === 'review' ? 'Signing link copied' : S.copied === 'saved' ? 'Batch saved' : ''}</span>
      </div>`}`)}
  </section>`
}

const composeView = () => html`${stageBar(S.stage)}${S.stage === 1 ? safeStage() : S.stage === 2 ? changeStage() : reviewStage()}`

// ---------------------------------------------------------------- batch view

/**
 * The connected account's checklist: ✓ the Safe service has your signature or proposal (or the Safe executed it: done
 * for everyone), ○ it needs you, – nothing for you to do (anyone who isn't an owner or proposer only views the link). A dashed
 * ring is yours but not in the Safe service yet (yellow: the upload failed), ! is a problem, a thin spinner still
 * loading. The details are in each mark's tooltip.
 */
/** The transaction that executed a Safe's row, when known: sent from this page, or read from its events or the service. */
function execTx(r: Row): Hex | undefined {
  if (r.execOk && r.execHash) return r.execHash
  if (r.executedAs?.ok && r.executedAs.hash.toLowerCase() === r.hash.toLowerCase()) return r.executedAs.tx
  return r.svcExecTx
}
/** Keep the hash copyable even when it also links to an explorer. */
function txLink(r: Row, tx = execTx(r)) {
  const explorer = chainOf(r.tx.chainId)?.explorer
  if (!tx) return nothing
  return html`<span class="tx-link" data-tx=${tx}>${explorer
    ? html`<a class="mono" data-tip=${tx} aria-label=${`View transaction ${tx}`} href=${`${explorer.replace(/\/$/, '')}/tx/${tx}`}
        target="_blank" rel="noopener noreferrer" @click=${(e: Event) => e.stopPropagation()}>${short(tx)}${icon('external')}</a>`
    : html`<span class="mono" data-tip=${tx} tabindex="0">${short(tx)}</span>`}${copyButton(tx, 'Copy transaction hash')}</span>`
}
/** Every Safe executed: one check, drawn once, and nothing left to connect, sign or share. One Safe links its transaction here; several, on their rows. */
function executedView() {
  const one = S.rows.length === 1
  return html`<div class="executed" role="status">
    <svg class="big-check" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-15"/></svg>
    <div class="stack"><b>${one ? 'Executed' : `Executed all ${S.rows.length}`}</b>${one ? txLink(S.rows[0]) : nothing}</div>
  </div>`
}

function rowIcon(r: Row, st: ReturnType<typeof status>, single = false) {
  if (r === S.current) return mark('now', r.phase ?? 'Working on this Safe')
  if (st.kind === 'executed') return single ? nothing : mark('done', 'Executed', '✓') // done for everyone, whoever signed
  if (r.execHash) return mark('load', 'Executing…')
  if (st.kind === 'blocked') return mark('warn', st.detail ?? st.text, '!')
  if (r.uploadError) return mark('pending failed', r.uploadError)
  if (r.error) return mark('warn', r.error, '!')
  if (loadingRow(r)) return mark('load', 'Reading this Safe…')
  if (checkingDelegation(r)) return mark('load', 'Checking whether you can propose this…')
  if (!S.account) return nothing
  if (r.proposing || (mine(r) && r.sigs[S.account.toLowerCase()].uploading)) return mark('pending', 'Uploading to the Safe service…')
  if (approving(r)) return r.unconfirmed?.[S.account.toLowerCase()] ? mark('pending failed', `Approval sent, not confirmed: ${r.unconfirmed[S.account.toLowerCase()]}`)
    : mark('pending', 'Approval sent: waiting for the chain to confirm it')
  if (mine(r) && r.svc === 'ok' && !r.sigs[S.account.toLowerCase()].posted) return mark('pending', 'Signed, not in the Safe service yet')
  if (single) return nothing // the steps say the rest
  if (mine(r)) return mark('done', r.mode === 'onchain' ? 'You approved this on-chain' : 'You signed this', '✓')
  if (proposedByMe(r)) return mark('done', 'You proposed this', '✓')
  if (canSign(r)) return mark('todo', r.mode === 'onchain' ? 'Needs your approval' : 'Needs your signature')
  if (canPropose(r)) return mark('todo', 'Not proposed yet: you can, as a proposer')
  return mark('idle', 'Nothing for you to do', '–')
}
const KIND_CLASS: Record<Kind, string> = { loading: 'muted', collecting: '', ready: 'good', waiting: 'muted', executed: 'good', blocked: 'bad', unknown: 'warn' }
/** A Safe's transaction queue in its wallet app, on chains with a Safe service. */
const queueLink = (tx: { chainId: number; safe: string }) => { const s = chainOf(tx.chainId)?.service; return s && `${s.app}/transactions/queue?safe=${s.prefix}:${tx.safe}` }
/**
 * "2/5" over one dash per signature the threshold needs, filled as they come in; outlined once proposed, before anyone signs.
 * Opens the Safe's queue, where there is one.
 */
function sigCount(r: Row, st: ReturnType<typeof status>) {
  const n = validSigs(r).length, t = r.threshold!, queue = r.mode === 'service' && queueLink(r.tx)
  const tally = `${n} of ${t} ${r.mode === 'onchain' ? 'approvals' : 'signatures'}`
  const cls = n === 0 && r.proposed ? 'count proposed' : n >= t ? 'count full' : 'count', style = `--t: ${t}`
  const body = html`${st.text}<span class="dashes" aria-hidden="true">${Array.from({ length: t }, (_, i) => html`<i class=${i < n ? 'on' : ''}></i>`)}</span>`
  return queue
    ? html`<a class=${cls} aria-label=${`Open queue · ${tally}`} style=${style} href=${queue} target="_blank" rel="noopener" data-tip=${st.detail ?? nothing} @click=${(e: Event) => e.stopPropagation()}>${body}</a>`
    : html`<span class=${cls} role="img" aria-label=${tally} style=${style} data-tip=${st.detail ?? nothing}>${body}</span>`
}


/**
 * A Safe at its threshold keeps its own Execute unless the card's Execute step
 * stands for it. A single link transaction already shows its tally beside the signers.
 */
function readyCell(r: Row, st: ReturnType<typeof status>, own: boolean, single: boolean) {
  const n = validSigs(r).length, t = r.threshold!
  const count = single ? nothing // the Execute step says it
    : sigCount(r, { ...st, text: `${n}/${t}`, detail: `${n} of ${t} ${r.mode === 'onchain' ? 'approvals on-chain' : 'signatures'}: ready to execute` })
  if (S.execQueue.has(r)) return html`${count} <i class="small muted">queued</i>`
  if (!S.account) return count
  const g = gasOf(r), chain = r.tx.chainId
  return html`${single && g.low ? nothing : count}${own ? html` <button class="exec" ?disabled=${g.low || S.signing || simulating()}
    @click=${(e: Event) => { e.stopPropagation(); queueExecutions([r]) }}>Execute</button>` : nothing}${g.low ? html`<div class="small warn wrap"
    tabindex=${g.need !== undefined ? 0 : nothing} data-tip=${g.need !== undefined ? `Needs about ${gasAmount(g.need, chain)} for gas` : nothing}>Low gas${g.have === undefined ? '' : ` · ${gasAmount(g.have, chain)}`}</div>` : nothing}`
}

/** What's worth knowing but not worth a sentence on the page: an icon, the sentence in its tooltip. */
const info = (tip: string, more?: { href: string; text: string }) => html`<button class="info" aria-label=${tip}
  data-tip=${tip} data-tip-href=${more?.href ?? nothing} data-tip-more=${more?.text ?? nothing}
  @click=${(e: Event) => showTip(e.currentTarget as HTMLElement)}>${icon('info')}</button>`

type StepAt = 'todo' | 'now' | 'done'
/** A step's number, a check once it's done. */
const stepMark = (n: number, state: StepAt) => html`<span class=${`step-n ${state}`} aria-hidden="true">${state === 'done' ? '✓' : n}</span>`
const SHARE_TIP = 'Signing sends nothing: your signature is only in this link and this browser. Send the link to the other signers, privately if the batch is private.'

/** The step names, and what each says once it's done. */
const STEP_DONE = { Connect: 'Connected', Sign: 'Signed', Approve: 'Approved', Propose: 'Proposed', Share: 'Share', Execute: 'Execute' }
/** What an owner or proposer does here. Only a link that carries its signatures needs sharing afterwards. */
type Flow = { name: 'Sign' | 'Approve' | 'Propose'; sign: StepAt; share?: StepAt; action: unknown }
type FlowStep = { name: keyof typeof STEP_DONE; state: StepAt; note?: string }

function workflow(steps: FlowStep[]) {
  return html`<ol aria-label="Progress" class="flow-stages">
    ${steps.map(({ name, state, note }, i) => html`<li class=${state} aria-current=${state === 'now' ? 'step' : nothing}>
      ${stepMark(i + 1, state)}
      <span class="step-label">${state === 'done' ? STEP_DONE[name] : name}</span>
      ${note ? html`<span class="step-note small muted" role="status">${note}</span>` : nothing}
      ${state === 'done' && name === 'Share' ? html`<span class="sr-only"> complete</span>` : nothing}
    </li>`)}
  </ol>`
}

const heldSignatures = () => S.rows.reduce((n, r) => n + Object.keys(r.sigs).length, 0)
function signaturesOnly(held: number) {
  if (!held || S.privatePage) return nothing
  const label = held === 1 ? 'Copy signature only' : 'Copy signatures only'
  return html`<button class="ghost" aria-label=${label} ?disabled=${!shareReady()} @click=${() => copyAction('signature')}>
    ${copyLabel('signature', label, 'signature')}
  </button>`
}

const saveBackup = () => saveFile(signedBatchUrl(base() + '#', S.batch!, proofs(S.rows), S.encoded, []), S.id)
const backupButton = () => html`<button ?disabled=${!shareReady()} @click=${saveBackup}>${icon('download')}Download backup</button>`

/**
 * What publishing would move to the Safe API, and why it can't yet. It doesn't wait for a signature: the Safe API lists a
 * transaction once an owner signs it or a proposer proposes it, and who may propose is only asked on its own page.
 */
function publishable() {
  const rows = S.rows.filter(needsWork), off = rows.find(r => !svc.serviceUrl(r.tx.chainId))
  const why = off ? `${chainName(off.tx.chainId)} has no Safe API`
    : S.rows.some(r => !r.fatal && r.chainNonce === undefined) ? 'Every Safe must be read first' : undefined
  return { rows, why, ready: rows.length > 0 && !why && onPage() && !S.signing && !S.executing && !S.merging }
}
function publishButton() {
  const { rows, why, ready } = publishable()
  return rows.length ? html`<button class="ghost" data-tip=${why ?? nothing} aria-description=${why ?? nothing} ?disabled=${!ready}
    @click=${() => { S.consent = { action: 'publish', count: rows.length }; update() }}>${icon('cloud')}Publish to Safe API</button>` : nothing
}
/** Opens the same transactions as a Safe API batch, whose page uploads the signatures. Going back returns to this one. */
async function publish() {
  const { signing: _, ...batch } = S.batch!, rows = S.rows
  const encoded = await encodeBatch(batch)
  if (S.rows !== rows || !onPage()) return
  for (const r of rows) published.set(r.hash, { ...r.sigs })
  toSend(false)
  await openBatch(encoded, 'file', undefined, rows)
}

/** A room shares by itself. It only takes space on the page when a signature might not reach the others. */
function roomNotice(page: RoomSession) {
  const waiting = page.pending.size, problem = page.error ?? (waiting ? page.uploadError : undefined)
  const risk = page.sealFailed || page.closed || waiting > 0 && page.unsaved
  if (!problem && !risk) return nothing
  const text = [!waiting || page.closed ? problem : '', page.sealFailed ? 'Signature not shared' : waiting ? `${plural(waiting, 'signature')} not shared` : '', risk && (waiting || page.sealFailed) ? 'Keep this tab open' : '']
  return html`<div class="notice row room-notice" role="status">
    <span class="grow" data-tip=${waiting && !risk ? 'Saved in this browser' : nothing}>${text.filter(Boolean).map(t => t!.replace(/\.$/, '')).join('. ')}</span>
    ${page.closed ? nothing : html`<button ?disabled=${page.reading} @click=${() => pollRoom(page)}>Retry</button>`}
    ${risk ? backupButton() : nothing}
  </div>`
}
/** What became of a signature made here, once there is one. */
const roomProgress = () => !room || room.closed || room.sealFailed || room.error || room.pending.size && room.uploadError ? ''
  : room.pending.size ? 'Sharing…' : room.shared ? 'Shared' : ''

/** Passing the batch on. It's the Share step's action while there is one, and otherwise a tool beside the title. */
function shareState() {
  const held = !room && heldSignatures() > 0, long = S.urlReady && S.urlLength > MAX_MESSAGE
  return { held, long, complete: S.copied === (long ? 'file' : 'link'),
    confirmation: room ? 'Room link copied' : long ? (held ? 'Signed file saved' : 'File saved') : held ? 'Signed link copied' : 'Link copied' }
}
function shareButton(step?: StepAt, full = false) {
  const { held, long, complete, confirmation } = shareState()
  const short = long ? 'Save file' : 'Copy link'
  const label = !full ? short : long ? (held ? 'Save signed file' : 'Save as file') : held ? 'Copy signed link' : short
  const feedback = full ? confirmation : long ? 'File saved' : 'Link copied'
  return html`<button class=${`share-action${step ? '' : ' ghost text-btn'}${complete ? ' good' : step === 'now' ? ' glint' : ''}`}
    aria-label=${!full && held ? `${label} with signatures` : label}
    data-tip=${long && !complete ? LONG_TIP : nothing} ?disabled=${!shareReady()} @click=${long ? saveSigned : () => copyAction('link')}>
    ${long ? html`${icon(complete ? 'check' : 'download')}<span data-alt=${complete ? label : feedback}>${complete ? feedback : label}</span>` : copyLabel('link', label)}
  </button>`
}
function shareStatus() {
  const { complete, confirmation } = shareState()
  return html`<span class="sr-only share-status" role="status">${complete ? confirmation : S.copied === 'signature' ? 'Signature data copied' : ''}</span>`
}

/** The steps, each with its action beneath its own name. On a phone the actions share a row below them. */
function signaturePanel({ flow, execute, note }: { flow?: Flow; execute?: TemplateResult; note?: string }) {
  const steps: FlowStep[] = [{ name: 'Connect', state: S.account ? 'done' : 'now' }]
  const action = !S.account ? walletButton('card', true) : execute ?? flow?.action
  // Beside the button while there is one, then beside the step it finished.
  const settled = !action && note
  if (flow) steps.push({ name: flow.name, state: flow.sign, note: settled || undefined })
  if (flow?.share) steps.push({ name: 'Share', state: flow.share })
  if (execute) steps.push({ name: 'Execute', state: S.account ? 'now' : 'todo' })
  return html`<div class="workflow" style=${`--steps: ${steps.length}`}>
    ${workflow(steps)}
    ${action || flow?.share ? html`<div class="flow-buttons">
      ${action ? html`<div class=${S.account ? 'flow-act second' : 'flow-act'}>${action}${note ? html`<span class="small muted" role="status">${note}</span>` : nothing}</div>` : nothing}
      ${flow?.share ? shareButton(flow.share, !action) : nothing}
    </div>` : nothing}
    ${flow?.share ? shareStatus() : nothing}
  </div>`
}

/**
 * A single transaction has one tally. For several, count distinct signers here and
 * keep each threshold on its own row. Owners may have signed only a subset.
 */
function signersHead(mode: Signing, identity?: TemplateResult, statusLine?: TemplateResult, more?: TemplateResult) {
  const rows = S.rows, labels = S.batch?.labels ?? {}, adding = S.adding || !!S.pasted.trim()
  const pending = rows.reduce((n, r) => n + (r.owners ? 0 : Object.keys(r.sigs).length), 0)
  const by = new Map<string, { owner: string; n: number }>()
  for (const r of rows) {
    const sigs = validSigs(r)
    for (const x of sigs) {
      const k = x.owner.toLowerCase(), had = by.get(k)
      if (had) had.n++
      else by.set(k, { owner: x.owner, n: 1 })
    }
  }
  const expanded = S.showSigners
  const count = pending && rows.length === 1 ? `${pending} pending` : !by.size && rows.some(r => r.threshold === undefined) ? 'Signatures'
    : rows.length === 1 ? `${by.size} of ${rows[0].threshold} ${mode === 'onchain' ? 'approved' : 'signed'}` : plural(by.size, 'signer')
  const signers = by.size ? html`<span id="signers" class="signers" role="group" aria-label="Signed by" aria-live="polite" ?hidden=${!expanded}>
    ${expanded ? [...by].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, x]) =>
      html`<span class="signer">${tapAddr(x.owner, labels, 'signer')}${x.n < rows.length ? html`<span class="muted small" data-tip=${`Signed ${x.n} of ${rows.length} transactions`}>${x.n}/${rows.length}</span>` : nothing}</span>`) : nothing}
  </span>` : nothing
  const addLabel = adding ? 'Cancel' : 'Add signatures'
  return html`<div class="signed-by">
    <div class="signer-line">
      ${identity}
      <div class="signed-head">
        <span class="signature-counts" aria-live="polite">${by.size
          ? html`<button class="ghost signer-toggle" aria-expanded=${expanded} aria-controls="signers"
            @click=${() => { S.showSigners = !S.showSigners; update() }}>${count}${icon('down')}</button>`
          : count}</span>
        ${mode === 'link' && !rows.every(r => status(r).kind === 'executed') ? html`<button class=${adding ? 'ghost tool on' : 'ghost tool'} aria-expanded=${adding} aria-label=${addLabel}
          data-tip=${adding ? 'Cancel' : room ? 'Add signatures. They stay in this tab.' : 'Add signatures from a link'}
          @click=${addSignatures}>${icon('plus')}</button>` : nothing}
        ${more}
      </div>
    </div>
    ${statusLine}
    ${signers}
    ${pending && rows.length > 1 ? html`<span class="small warn">Owner check pending · ${plural(pending, 'signature')}</span>` : nothing}
    ${adding ? html`<div class="signature-input">
      ${icon('paste')}
      <textarea rows="1" aria-label="Paste a link or signature" placeholder="Paste a link or signature" autocapitalize="off" autocomplete="off" spellcheck="false" .value=${live(S.pasted)}
        @paste=${receivePaste}
        @input=${signatureInput}
        @keydown=${(e: KeyboardEvent) => { if (e.key === 'Escape') addSignatures(); else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void pasteSigned() } }}></textarea>
      ${S.pasted.trim() ? html`<button class="ghost submit-sigs" aria-label="Add" data-tip="Add" @click=${pasteSigned}>${icon('submit')}</button>`
      : html`<button class="ghost icon-btn" aria-label="Import signatures from a batch file" data-tip="Import signatures from a batch file" @click=${() => chooseFile('signatures')}>${icon('upload')}</button>`}
    </div>` : nothing}
    <div class="sync-status small" role="status">${S.merging ? busyLine('Syncing…') : html`${S.mergeAdded ? html`<span class="merge-note good">✓ ${plural(S.mergeAdded, 'signature')} added</span>` : nothing}${S.mergeNote ? html`<span class=${S.mergeError ? 'merge-note bad' : 'merge-note'}>${S.mergeNote}</span>` : nothing}`}</div>
  </div>`
}

// Only collapse the workflow once every owner list is known and every Safe still needs signatures.
// Even a non-owner can execute a ready transaction.
function nonOwnerWhileCollecting() {
  return !!S.account && !S.signing && !S.executing && !S.waiting && S.rows.length > 0 &&
    S.rows.every(r => r.svc !== 'loading' && r.owners?.length && !isOwner(r, S.account) && status(r).kind === 'collecting')
}

function signerNote(r: Row, viewer: boolean) {
  if (!S.account || canSign(r) || canPropose(r)) return
  if (approving(r)) return 'Confirming approval'
  if (mine(r) || proposedByMe(r)) return
  if (r.proposed) return 'Already proposed'
  if (!viewer) return 'Not an owner'
}

function progressView(role: 'participant' | 'viewer' | undefined) {
  // An owner's work is signing (or approving on-chain: sent counts as done, the chain confirms it); a proposer's is
  // proposing what nobody has proposed yet.
  const mode = S.batch ? signingOf(S.batch) : 'service', onchain = mode === 'onchain'
  const [sign, signing] = onchain ? ['approve', 'Approving'] : ['sign', 'Signing']
  const isDone = (r: Row) => mine(r) || approving(r)
  const signs = S.account ? S.rows.filter(r => isDone(r) || canSign(r)) : []
  const proposals = S.account ? S.rows.filter(r => proposedByMe(r) || canPropose(r)) : []
  const yours = [...signs, ...proposals]
  const signed = signs.filter(isDone).length, proposed = proposals.filter(proposedByMe).length
  const done = signed + proposed, remaining = yours.length - done
  const both = signs.length > 0 && proposals.length > 0
  const scope = remaining < S.rows.length ? ` of ${S.rows.length}` : ''
  const action = [signs.length - signed && `${sign} ${signs.length - signed}`, proposals.length - proposed && `propose ${proposals.length - proposed}`].filter(Boolean).join(', ').replace(/^./, c => c.toUpperCase()) + scope
  const working = both ? 'Signing and proposing' : proposals.length ? 'Proposing' : signing
  const singleSign = S.rows.length === 1 && !S.waiting
  const confirming = S.rows.filter(approving).length
  const reading = S.rows.filter(loadingRow).length, read = S.rows.length - reading
  const lookingUp = S.rows.some(checkingDelegation)
  const waitText = reading ? `Reading ${read} of ${S.rows.length} Safes` : lookingUp ? 'Checking proposer access…' : ''
  // Nothing found for you yet, and still reading: too early to say there's nothing, so the card shows the reading line alone.
  const undecided = !yours.length && !!waitText
  const queueable = S.rows.filter(r => executable(r) && r !== S.current && !S.execQueue.has(r))
  const executed = S.rows.filter(r => status(r).kind === 'executed').length
  const busy = S.signing || S.executing || S.waiting || simulating()
  const pending = (r: Row) => (r.svc === 'ok' ? unshared(r) : [])
  const uploading = S.rows.reduce((n, r) => n + pending(r).filter(x => x.uploading).length, 0) + S.rows.filter(r => r.proposing).length
  const notUploaded = S.rows.reduce((n, r) => n + pending(r).filter(x => !x.uploading).length, 0)
  const manual = S.rows.filter(r => r.svc === 'none' && needsWork(r) && Object.keys(r.sigs).length)
  // The steps are the same for every method: connect, sign, and for a link that carries signatures the one that's missed,
  // sharing it.
  // Shown before a wallet is connected too, while signatures are still wanted: most who open a signing link then are
  // there to sign.
  // Signatures are wanted while a Safe has fewer than its threshold, or will be: one still being read whose link held no
  // signature for it. A Safe read before its link's signatures count could be either, so the steps wait for it.
  const wanted = S.rows.some(r => { const k = status(r).kind; return k === 'collecting' || ((k === 'loading' || k === 'unknown') && !Object.keys(r.sigs).length) })
  const execStep = fullySigned()
  const stepped = !execStep && (yours.length > 0 || wanted && (!S.account || undecided))
  const ready = S.rows.filter(r => status(r).kind === 'ready').length
  const cur = S.current
  const signingNow = cur ? html`<div class="current">
        <div class="spaced" role="status">${networkCell(cur.tx.chainId)}${onchain ? nothing : addr(cur.tx.safe)}${nonceText(cur.tx.nonce)}<span class="muted">${cur.phase ?? ''}</span></div>
        ${onchain ? html`<div class="hashes"><span class="muted">From</span><span>${S.account && tapAddr(S.account, {})}</span></div>
          <div class="hashes"><span class="muted">To</span><span>${tapAddr(cur.tx.safe, {})}</span></div>` : nothing}
        <div class="hashes"><span class="muted">safeTxHash</span><span class="mono">${cur.hash}</span></div>
        ${cur.mode === 'onchain' ? html`
        <div class="hashes"><span class="muted">Transaction</span><span><span class="fn">approveHash</span>(safeTxHash)
          <span class="muted"> · Public on-chain${cur.approveCost !== undefined ? ` · Gas ≈ ${gasAmount(cur.approveCost, cur.tx.chainId)}` : ''}</span></span></div>
        <div class="hashes"><span class="muted">what it approves</span>${steps(cur.tx, S.batch?.labels ?? {})}</div>` : html`
        <div class="hashes"><span class="muted">domain hash</span><span class="mono">${domainHash(cur.tx)}</span></div>
        <div class="hashes"><span class="muted">message hash</span><span class="mono">${messageHash(cur.tx)}</span></div>`}
      </div>` : nothing
  const name = signs.length || !proposals.length ? onchain ? 'Approve' : 'Sign' : 'Propose'
  const complete = yours.length > 0 && !remaining
  const flow: Flow | undefined = !stepped ? undefined : {
    name, sign: !S.account ? 'todo' : complete ? 'done' : 'now',
    share: mode !== 'link' || room ? undefined : !complete ? 'todo' : owed() ? 'now' : 'done',
    action: S.signing ? html`<button @click=${() => stop()}>Pause</button>`
      : !complete ? html`<button class="glint" aria-label=${singleSign ? `${name} transaction` : nothing} @click=${requestSign} ?disabled=${busy || undecided}>
        ${icon('signature')}${S.waiting ? 'Waiting for wallet…' : singleSign || undecided ? name : action}</button>`
      : mode === 'link' || !notUploaded && !manual.length ? undefined : html`
        ${notUploaded ? html`<button @click=${refresh}>Retry upload (${notUploaded})</button>` : nothing}
        ${manual.length ? html`<button aria-label="Copy signatures" @click=${() => copyAction('export')}>${copyLabel('export', 'Copy signatures', 'signature')}${manual.map(r => chainChip(r.tx.chainId))}</button>` : nothing}`,
  }
  // What to know about the step goes beside its action.
  const note = !S.account ? (!flow && ready ? `${ready} ready to execute` : '') : S.signing ? `${working} ${Math.min(done + 1, yours.length)} of ${yours.length}`
    : !flow ? (room?.pending.size ? roomProgress() : '')
    : [complete && done < S.rows.length && `${done} of ${S.rows.length}`,
      done && (room ? roomProgress() : confirming ? 'Confirming…' : uploading && !notUploaded && 'Uploading…')].filter(Boolean).join(' · ')
  // Fully signed: executing is what's left, for anyone with a wallet and gas. The step stands for every Safe that can go
  // now; one at a time, each on its own network.
  const allExecuted = executed > 0 && executed === S.rows.length
  const offerQueue = !execStep && !S.signing && queueable.length > 0
  const exec = !execStep || allExecuted ? undefined
      : S.executing ? html`${busyLine('Executing…')}<button @click=${() => stop()}>Stop</button>`
      : !queueable.length && S.rows.some(r => r.execHash) ? busyLine('Executing…')
      : html`<button class=${queueable.length && !busy ? 'glint' : nothing} ?disabled=${!queueable.length || busy}
          data-tip=${queueable.length ? nothing : 'Nothing can execute yet: each Safe\'s row says why'}
          @click=${() => queueExecutions(queueable)}>${S.waiting ? 'Waiting for wallet…' : `Execute${queueable.length > 1 ? ` ${queueable.length}` : ''}`}</button>`
  return { shares: !!flow?.share, finished: allExecuted,
  bar: allExecuted ? executedView() : flow || exec || !S.account ? signaturePanel({ flow, execute: exec, note })
    : undecided ? nothing
    : role === 'participant' ? html`<div class="muted small" role="status">Nothing left for you to ${sign}</div>`
    : role === 'viewer' ? html`<div class="muted small" role="status">Not an owner</div>` : nothing,
  below: html`${!allExecuted && S.signing ? signingNow : nothing}
  ${!allExecuted && (waitText || executed || offerQueue || (!exec && S.executing)) ? html`<div class="row small execution-row">
    <div class="grow stack">
      ${waitText ? busyLine(waitText) : nothing}
      ${executed ? html`<span class="muted">Executed ${executed} of ${S.rows.length}</span>` : nothing}
    </div>
    ${offerQueue ? html`<button ?disabled=${simulating()} @click=${() => queueExecutions(queueable)}>Queue all executions</button>` : nothing}
    ${S.executing && !exec ? html`<button @click=${() => stop()}>Stop</button>` : nothing}
  </div>` : nothing}
  ${progressNotes(mode)}` }
}

function progressNotes(mode: Signing) {
  const failed = S.rows.filter(wouldRevert)
  const long = S.urlReady && S.urlLength > MAX_MESSAGE
  return html`${failed.length ? html`<div class="errors" role="alert">${revertSummary(failed)}</div>` : nothing}
  ${room ? roomNotice(room) : nothing}
  ${S.privatePage?.error ? html`<div class="errors" role="alert">Could not encrypt the updated link. Keep this tab open. <button @click=${syncUrl}>Try again</button></div>` : nothing}
  ${mode === 'link' && !long && S.bar === 'behind' ? html`<span class="small warn">Use Copy link to include all signatures. The address bar is out of date.</span>` : nothing}
  ${mode === 'link' && S.rows.some(r => r.unsaved && Object.keys(r.sigs).length) ? html`<span class="small warn">Storage unavailable. ${long ? 'Save the file' : 'Copy the link'} before closing.</span>` : nothing}
  ${!storageOk ? html`<div class="notice">This browser can't save signatures</div>` : nothing}
  ${S.notice ? html`<div class="notice" role="status">${S.notice}</div>` : nothing}
  ${S.manualCopy === 'export' || mode === 'link' && (S.manualCopy === 'link' || S.manualCopy === 'signature') ? html`<div class="row small"><span class="grow">Clipboard unavailable. Select and copy the text below.</span>
    <button class="ghost icon-btn" aria-label="Dismiss manual copy" @click=${() => { S.manualCopy = ''; update() }}>${icon('close')}</button></div><textarea readonly class="manual-copy" aria-label="Text to copy" .value=${copyValue(S.manualCopy)} @focus=${(e: Event) => (e.target as HTMLTextAreaElement).select()} @copy=${() => { if (mode === 'link') toSend(false); update() }}></textarea>` : nothing}`
}

/** The code is checked locally. The locked screen has no access to transaction details. */
function pendingView(p: Pending) {
  const submit = () => {
    const input = document.querySelector<HTMLInputElement>('#batch-credential')
    if (!input || S.pending !== p) return
    const value = input.value.trim()
    if (!value) return input.focus()
    input.value = ''
    void openBatch(p.fragment, p.from, value)
  }
  return html`<section class="card verify-batch">
    <h1 tabindex="-1">Unlock private batch</h1>
    <label>Access code
      <input id="batch-credential" class="mono" type="password" autocomplete="off" spellcheck="false" autocapitalize="none"
        aria-label="Access code" placeholder="ss1-…" maxlength="128" @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') submit() }}>
    </label>
    ${p.error ? html`<div class="errors" role="alert">${p.error}</div>` : nothing}
    <div class="row"><button class="primary" @click=${submit}>${icon('lock')}Unlock batch</button>
      <button class="ghost" @click=${home}>Cancel</button></div>
    ${errorList()}
  </section>`
}

// The URL fragment holds the batch. Move focus without navigating or changing that fragment.
function batchView() {
  if (S.pending) return pendingView(S.pending)
  if (S.loadError) return html`<section class="card invalid-batch">
    <h1 tabindex="-1">Cannot open batch</h1><div class="errors" role="alert">${S.loadError}</div>
    ${errorList()}<div class="row"><button class="primary" @click=${home}>New batch</button>
      <button @click=${() => chooseFile('batch')}>${icon('upload')}Import batch</button></div>
  </section>`
  if (!S.batch) return html`<section class="card">${busyLine('Checking batch…')}</section>`
  const b = S.batch, mode = signingOf(b), method = SIGNING_TEXT[mode]
  const compact = S.rows.length === 1
  const about = S.privatePage ? PROTECTED_TIP : method.signer ?? method.about
  const url = mode === 'link' ? '' : `${base()}#${S.encoded}`
  const title = titleFor(b.txs)
  const toggleDetails = () => { S.showFingerprint = !S.showFingerprint; S.showCode = false; update() }
  const escapeDetails = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !S.showFingerprint) return
    toggleDetails()
    focusAfterRender('.verify-toggle')
  }
  const own = !fullySigned() || S.rows.filter(x => status(x).kind === 'ready').length >= 2
  const shared = b.txs.every(tx => tx.safe === b.txs[0].safe)
  const role = S.account && S.rows.some(r => isOwner(r, S.account) || isDelegate(r, S.account!) || proposedByMe(r))
    ? 'participant' : nonOwnerWhileCollecting() ? 'viewer' : undefined
  const records = S.rows.map(r => signingRecord(r, b, own, compact, shared, role === 'viewer'))
  const progress = progressView(role)
  // Every method has the same tools in the same place. The link moves into the steps while signatures travel in it.
  const kind = room ? 'Room' : url ? method.status ?? method.label : ''
  const tools = html`<div class="batch-tools">
    ${!url ? progress.shares || progress.finished ? nothing : html`${shareButton()}${shareStatus()}`
      : url.length > MAX_MESSAGE
        ? html`<button class="ghost text-btn batch-copy" aria-label="Save as file" data-tip=${LONG_TIP} @click=${() => saveFile(url, S.id)}>${icon('download')}<span class="wide">Save as file</span></button>`
        : html`<button class="ghost text-btn batch-copy" aria-label="Copy link" @click=${() => copyAction('batch')}>${copyLabel('batch', 'Copy link')}</button>`}
    ${url ? html`<button class="ghost icon-btn" aria-label="Refresh" data-tip="Read every Safe again" @click=${refresh}
      ?disabled=${S.signing || S.executing || S.waiting}>${icon('refresh')}</button>` : nothing}
    ${S.privatePage ? html`<span class="muted" role="img" aria-label="Protected by an access code" data-tip="Protected by an access code">${icon('lock')}</span>` : nothing}
    <button class="ghost icon-btn verify-toggle" aria-label=${`${kind || 'Batch'} details`} aria-expanded=${S.showFingerprint} aria-controls="batch-verification"
      aria-description=${room ? ROOM_TIP : nothing} data-tip=${room ? ROOM_TIP : kind || S.showFingerprint ? nothing : 'Batch details'} @click=${toggleDetails}>${kind ? html`<span>${kind}</span>` : nothing}${icon('info')}</button>
  </div>`
  return html`
  <section class="card batch sticky" aria-label="Batch progress" @keydown=${escapeDetails}>
    <h1 class="sr-only" tabindex="-1">${title}</h1>
    <div class="batch-head">${progress.bar}${tools}</div>
    <div id="batch-verification" ?hidden=${!S.showFingerprint}>
      <span class="method small">${room ? icon('room') : how(mode, !!S.privatePage)}${room ? 'Room' : method.label}</span>
      ${room ? nothing : html`<p class="small muted">${about}</p>`}
      ${mode === 'link' && !room ? html`<p class="small muted">${S.urlReady && S.urlLength > MAX_MESSAGE ? LONG_TIP : SHARE_TIP}</p>` : nothing}
      <div class="kv">
        ${room ? html`<span>Expires</span><span>${new Date(room.expires).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>` : nothing}
        <span>Batch fingerprint</span><span><button class="ghost fingerprint" aria-label=${`Copy full fingerprint for ${S.id}`} data-tip="Copy full fingerprint"
          @click=${copyClick(batchKey(b))}>${S.id}${icon('copy')}${icon('check')}</button></span>
      </div>
      ${!S.showFingerprint ? nothing : mode === 'link' ? html`<div class="batch-actions">
        ${S.privatePage ? accessTools(S.privatePage.access) : signaturesOnly(heldSignatures())}${publishButton()}
      </div>` : mode === 'service' ? html`<div class="batch-actions">${walletLink()}</div>` : nothing}
    </div>
    ${manualLink('batch', url)}
    ${S.rejectedProofs ? html`<div class="errors" role="alert">Excluded signatures that don't match this transaction or its current owners.</div>` : nothing}
    ${progress.below}
  </section>

  ${reviewView(b.txs, b.labels)}

  <section aria-label="Transactions" class=${compact ? 'card checklist single-link' : 'card checklist'}>
    ${compact ? records[0].row : html`
      ${mode === 'link' ? signersHead(mode, html`<h2>Transactions</h2>`) : html`<h2>Transactions</h2>`}
      <div class="scroll"><table class=${`list transactions${shared ? ' shared-safe' : ''}`} aria-label="Transactions by Safe">
        ${columns(mode === 'onchain' ? 'Approvals' : 'Signatures', shared)}
        <tbody>${records.map(record => record.row)}</tbody>
      </table></div>`}
    ${records[0]?.footer}
  </section>`
}

// Multiple transactions need their own inspection rows. One transaction already has its calls on screen.
function signingRecord(r: Row, b: Batch, own: boolean, compact: boolean, shared: boolean, viewer: boolean) {
  const multiple = S.rows.length > 1
  const mode = signingOf(b), app = mode === 'service'
  const st = status(r)
  const link = safeLink(r.tx, r.proposed ? r.hash : undefined, app)
  // While a Safe is being read, its count and conflicts may be about to change, so they wait (its mark spins).
  const reading = loadingRow(r) && r !== S.current
  const conflict = !reading && r.others.some(o => !o.isExecuted) && needsWork(r)
  const conflictText = `Another transaction is queued at nonce ${r.tx.nonce}`
  const identity = transactionLabel(r.tx, b.txs, true)
  const eligibility = multiple && st.kind === 'collecting' && signerNote(r, viewer)
  const review = multiple && reviewOf(r.tx)
  const toggle = () => { r.open = !r.open; update() }
  const retry = compact && (st.kind === 'blocked' || st.kind === 'unknown' || st.kind === 'waiting' || conflict
    || (st.kind === 'ready' && S.account && gasOf(r).low))
  const reread = html`<button class="ghost refresh" aria-label=${compact ? `Refresh ${identity}` : `Read ${identity} again`}
    data-tip="Read this Safe again" ?disabled=${reading || S.signing || S.executing || S.waiting}
    @click=${(e: Event) => { e.stopPropagation(); refreshRow(r) }}>${icon('refresh')}${compact ? 'Refresh' : nothing}</button>`
  const network = networkCell(r.tx.chainId, compact, shared ? safeLink(r.tx, undefined, app) : undefined)
  const safe = shared ? nothing : safeAddr(r.tx.chainId, r.tx.safe, b.labels, app)
  const nonce = nonceText(r.tx.nonce)
  const state = html`
    ${reading && st.kind !== 'unknown' ? nothing : r === S.current && r.phase ? html`<i class="small">${r.phase}…</i>`
    : st.kind === 'collecting' ? (compact ? nothing : sigCount(r, st)) : st.kind === 'ready' ? readyCell(r, st, own, compact)
    : st.kind === 'executed' ? (multiple ? txLink(r) : nothing) : r.execHash ? html`<i class="small muted">${st.text}</i>`
    : st.kind === 'waiting' && !compact ? html`${sigCount(r, { ...st, text: `${validSigs(r).length}/${r.threshold}` })}<div class="small muted">Nonce ${r.chainNonce} must execute first</div>`
    : html`<span class=${KIND_CLASS[st.kind]} data-tip=${st.detail ?? nothing}>${st.text}</span>`}
    ${conflict ? html`<span class="small warn aside" role="img" aria-label=${conflictText} data-tip=${conflictText}>${icon('alert')}</span>` : nothing}
    ${retry ? reread : nothing}
    ${S.account && r.unconfirmed?.[S.account.toLowerCase()] ? html`<div class="small"><span class="warn">Your approval isn't confirmed: ${r.unconfirmed[S.account.toLowerCase()]}.</span>
      Refresh looks again. <button class="ghost" data-tip="Only if your wallet shows the approval was dropped or replaced: approving again costs gas again" @click=${(e: Event) => { e.stopPropagation(); letGo(r) }}>It was dropped: approve again</button></div>` : nothing}`
  const details = !r.open ? nothing : html`
    <div class="kv">
      <span>Network</span><span>${chainName(r.tx.chainId)} <span class="muted">(chain ${r.tx.chainId})</span></span>
      <span>Safe</span>${copyable(r.tx.safe, 'Copy address')}
      <span>Nonce</span><span><span class="mono">${r.tx.nonce}</span>${conflict ? html` <span class="warn">Another transaction is queued at this nonce</span>` : nothing}
        ${st.kind === 'unknown' && r.chainNonce !== undefined && r.chainNonce > r.tx.nonce ? html` <span class="warn">${st.detail}</span>` : nothing}</span>
      <span>To</span>${copyable(r.tx.to, 'Copy address')}
      ${compact && mode === 'link' ? nothing /* the card's head lists them */ : html`<span>${mode === 'onchain' ? 'Approved by' : 'Signed by'}</span><span class="signers">${!validSigs(r).length ? '—' : validSigs(r).map(x => html`<span class="signer">${tapAddr(x.owner, b.labels, 'signer')}${r.svc === 'ok' && !x.posted ? html` <span class="warn">not uploaded</span>` : nothing}</span>`)}</span>`}
      ${r.preview?.result ? html`<span>Simulation</span><span>${r.preview.result === 'queued' ? 'Pending earlier transactions' : r.preview.result.ok ? 'Passed' : r.preview.result.error}</span>` : nothing}
      <span>safeTxHash</span>${copyable(r.hash, 'Copy safeTxHash')}
      <span>Value</span><span class="mono">${r.tx.value} wei</span>
      <span>Operation</span><span>${r.tx.operation === 1 ? 'DELEGATECALL (1)' : 'CALL (0)'}${r.tx.operation === 1 && r.owners ? ' · MultiSendCallOnly' : ''}</span>
      <span>Gas and refund</span><span class="fields">${['safeTxGas', 'baseGas', 'gasPrice'].map(k =>
        html`<span><span class="muted">${k}</span> <span class="mono">0</span></span>`)}</span>
      <span>gasToken</span>${copyable(ZERO, 'Copy gas token address')}
      <span>refundReceiver</span>${copyable(ZERO, 'Copy refund receiver address')}
      <span>Domain hash</span>${copyable(domainHash(r.tx), 'Copy domain hash')}
      <span>Message hash</span>${copyable(messageHash(r.tx), 'Copy message hash')}
      ${r.svc === 'none' && needsWork(r) ? html`<span>Add signatures</span><span class="row">
        <textarea class="grow mono small" rows="1" aria-label="Paste signatures" placeholder="Signatures copied from another signer" .value=${live(S.pasted)} @input=${(e: any) => { S.pasted = e.target.value; update() }}></textarea>
        <button @click=${importSigs} ?disabled=${!S.pasted.trim()}>Add</button>
      </span>` : nothing}
      ${r.execHash && !execTx(r) ? html`<span>Execution</span>${txLink(r, r.execHash)}` : nothing}
      ${link ? html`<span>Open in</span><span><a href=${link} target="_blank" rel="noopener">${app && chainOf(r.tx.chainId)?.service ? 'Safe{Wallet}' : 'explorer'}</a></span>` : nothing}
    </div>
    ${evidence(r.tx, !multiple)}`

  const footer = multiple || !r.open ? undefined : html`<div id="transaction-fields" class="transaction-details">
    ${details}${retry ? nothing : reread}
  </div>`
  const row = compact ? html`<div class="transactions">
    ${signersHead(mode, html`<div class="identity">${rowIcon(r, st, true)}${network}${safe}${nonce}</div>`, html`<div class="single-state">${state}</div>`,
      disclose(!!r.open, 'Transaction details', toggle))}
  </div>` : html`<tr class=${`${multiple ? 'click' : ''} ${r === S.current ? 'active' : ''} ${st.kind === 'executed' ? 'done' : ''}`}
    @click=${multiple ? toggle : nothing}>
    <td class="ico-cell">${rowIcon(r, st)}</td>
    <td>${network}</td>
    ${shared ? nothing : html`<td class="safe-cell">${safe}</td>`}
    <td class="nonce-cell" @click=${(e: Event) => e.stopPropagation()}>${nonce}</td>
    <td class="grow-cell">${state}
      ${eligibility ? html`<div class="small muted">${eligibility}</div>` : nothing}
      ${review && review.unresolved ? html`<div class="small warn">${review.unresolved} unverified</div>`
        : review && review.pending ? busyLine('Decoding…') : nothing}
      ${multiple && !(st.kind === 'waiting' && r.preview?.result === 'queued') ? simulationNote(r) : nothing}
    </td>
    <td class="row-actions">${reread}${multiple ? disclose(!!r.open, `Details for ${identity}`, toggle) : nothing}</td>
  </tr>
  ${multiple && r.open ? html`<tr class="details"><td colspan=${shared ? 5 : 6}>${details}</td></tr>` : nothing}`
  return { row, footer }
}

// ---------------------------------------------------------------- transaction data consent

function requestRpc(action: RpcAction, targets: Target[], accept: Consent['accept'], warnings?: Row[]) {
  if (!targets.length || S.consent) return
  S.consent = { action, targets, accept, warnings }
  update()
}

function cancelConsent() {
  const review = S.consent?.action === 'review'
  S.consent = null
  document.querySelector<HTMLDialogElement>('.rpc-consent')?.close()
  if (review) goTo(2)
  update()
}

function editRpc(id: number) {
  // Keep the pending action, but rebuild its list of destinations on return.
  document.querySelector<HTMLDialogElement>('.rpc-consent')?.close()
  openSettings()
  S.openChain = id
  if (!networks().includes(id)) S.addingChain = id
  focusAfterRender(`#rpc-${id}`)
}

function rpcDialog(prompt: Consent) {
  const { action, targets } = prompt
  const review = action === 'review', preview = review || action === 'simulate'
  const privateLink = (review ? S.d.signing : S.batch && signingOf(S.batch)) === 'link'
  const endpoints = [...new Set(targets.map(t => t.chainId))].map(id => {
    const url = chainOf(id)?.rpcs[0]
    // A URL can contain API keys. Only expose the hostname and non-default port.
    try { if (url) return { id, url, host: new URL(url).host } } catch { /* edit in Settings */ }
    return { id, url: '', host: '' }
  })
  const verb = { review: 'Simulate', simulate: 'Simulate', sign: 'Sign', approve: 'Approve', propose: 'Propose', execute: 'Execute' }[action]
  const dest = endpoints.length === 1 ? 'This RPC' : 'Each RPC'
  const warning = prompt.warnings?.filter(wouldRevert) ?? []
  const description = !privateLink
    ? action === 'execute' ? `${dest} receives the signed Safe transaction for simulation and gas estimation before you confirm in your wallet.` : ''
    : preview
    ? html`<strong>Privacy warning:</strong> A simulation will send calldata to the listed ${endpoints.length === 1 ? 'RPC' : 'RPCs'}. Providers can log calldata. Signatures are never sent.`
    : action === 'execute' ? `${dest} can log calldata and Safe signatures before you confirm in your wallet.`
    : `${dest} can log calldata during verification. No Safe signatures are sent.`
  const title = review ? `Review ${plural(targets.length, 'Safe')}` : `${verb} ${targets.length === 1 ? 'transaction' : plural(targets.length, 'transaction')}`
  const blocked = !endpoints.length || endpoints.some(e => !e.host) || (review && S.looking.size > 0)
  const confirm = () => {
    if (blocked || S.consent !== prompt || S.settingsOpen || (!review && !onPage())) return
    if (endpoints.some(e => e.url !== chainOf(e.id)?.rpcs[0])) return update()
    const clients = new Map(endpoints.map(e => [e.id, transactionClient(e.id, e.url)]))
    S.consent = null
    document.querySelector<HTMLDialogElement>('.rpc-consent')?.close()
    prompt.accept(id => {
      const rpc = clients.get(id)
      if (!rpc) throw new Error('RPC not confirmed')
      return rpc
    })
    update()
  }
  return html`<dialog class="rpc-consent" aria-labelledby="rpc-title" aria-describedby=${description ? 'rpc-note' : nothing} @cancel=${cancelConsent}>
    <h2 id="rpc-title">${title}?</h2>
    ${description ? html`<p id="rpc-note" class=${privateLink ? 'warn' : 'muted'}>${description}</p>` : nothing}
    ${warning.length ? html`<div class="errors" role="alert">${revertSummary(warning)}</div>` : nothing}
    <div class="rpc-list">${endpoints.map(({ id, host }) => html`<div class="rpc-destination">
      ${logo(id)}<span>${networkName(id)}</span><bdi class="mono">${host || 'Not set'}</bdi>
      <button class="ghost icon-btn" aria-label=${`Edit ${networkName(id)} RPC`} @click=${() => editRpc(id)}>${icon('edit')}</button>
    </div>`)}
    </div>
    <div class="row">
      <button class="ghost" autofocus @click=${cancelConsent}>Cancel</button>
      <button class=${warning.length ? 'bad-btn' : 'primary'} ?disabled=${blocked} @click=${confirm}>
        ${warning.length ? `${verb} anyway` : verb}
      </button>
    </div>
  </dialog>`
}

/** Leaving a private batch's privacy behind takes a second, deliberate click: Cancel has the focus. */
function publishDialog(prompt: PublishConsent) {
  const confirm = () => {
    if (S.consent !== prompt || !publishable().ready) return
    S.consent = null
    document.querySelector<HTMLDialogElement>('.rpc-consent')?.close()
    void publish()
  }
  // With no signature to upload, nothing is listed until the Safe API's page signs or proposes.
  const held = publishable().rows.some(r => validSigs(r).length)
  return html`<dialog class="rpc-consent" aria-labelledby="publish-title" aria-describedby="publish-note" @cancel=${cancelConsent}>
    <h2 id="publish-title">Publish ${prompt.count > 1 ? `${prompt.count} transactions ` : ''}to Safe API?</h2>
    <p id="publish-note" class="warn"><strong>${held ? 'This' : 'Signing or proposing there'} can't be undone.</strong> Anyone can then read this batch, and execute it once enough owners sign.</p>
    <div class="row">
      <button class="ghost" autofocus @click=${cancelConsent}>Cancel</button>
      <button class="bad-btn" ?disabled=${!publishable().ready} @click=${confirm}>${icon('cloud')}Publish</button>
    </div>
  </dialog>`
}

// ---------------------------------------------------------------- settings & shell

/** Tries an endpoint from this browser, so CORS is tested for real. Returns what's wrong, or nothing. */
async function tryUrl(url: string, init: RequestInit, wrong: (j: any) => string | undefined): Promise<string | undefined> {
  const invalid = 'Enter a complete HTTP or HTTPS URL.'
  if (!/^https?:\/\/[^\s/]+/.test(url) || /\s/.test(url)) return invalid
  try { new URL(url) } catch { return invalid }
  if (location.protocol === 'https:' && url.startsWith('http:') && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) return 'Use https:// (this page is https, so the browser blocks http://)'
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000), credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' })
    return res.ok ? wrong(await res.json().catch(() => null)) : `It answered ${res.status}`
  } catch (e) { return (e as Error).name === 'TimeoutError' ? 'No answer in 8 seconds' : 'No answer: unreachable, or the browser blocked it (CORS)' }
}
const checkRpc = (url: string, id: number) => tryUrl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) },
  j => (j?.result === undefined ? 'Not a JSON-RPC endpoint' : Number(j.result) !== id ? `That's chain ${Number(j.result)}, not ${id}` : undefined))
const checkService = (url: string) => tryUrl(`${url}/api/v1/about/`, {}, j => (j?.name === 'Safe Transaction Service' ? undefined : 'Not a Safe Transaction Service'))

/** The endpoint a chain uses unless overridden. */
const defaultEndpoint = (kind: Endpoint, id: number) => {
  if (sandbox?.settings) return sandbox.settings[kind][id]
  const c = CHAINS.find(c => c.id === id)
  return kind === 'rpc' ? c?.rpcs[0] : c?.service?.url
}
function discardEdit(key: string) {
  clearTimeout(S.edits[key]?.timer)
  delete S.edits[key]
}
function clearEdits() {
  for (const key of Object.keys(S.edits)) discardEdit(key)
  S.edits = {}
}

function typed(kind: Endpoint, id: number, text: string) {
  const key = `${kind}:${id}`, edit: Edit = { text, state: 'typing' }
  discardEdit(key)
  S.edits[key] = edit
  if (/^https?:\/\/\S+/.test(text.trim())) edit.timer = setTimeout(() => saveEndpoint(key), 700)
  update()
}
/** Blur and Enter also save, including a cleared URL. Only the latest edit can commit a check. */
function saveEndpoint(key: string) {
  const edit = S.edits[key]
  if (!edit || edit.state !== 'typing') return
  clearTimeout(edit.timer)
  const [name, chain] = key.split(':'), kind = name as Endpoint, id = Number(chain)
  const url = kind === 'service' ? edit.text.trim().replace(/\/+$/, '').replace(/\/api$/, '') : edit.text.trim()
  if (!url || url === defaultEndpoint(kind, id)) {
    if (S.settings[kind][id] !== undefined) {
      delete S.settings[kind][id]; applySettings(); S.settingsChanged = true
    }
    discardEdit(key); update(); return
  }
  if (url === S.settings[kind][id]) { discardEdit(key); update(); return }
  edit.state = 'checking'
  edit.check = (kind === 'rpc' ? checkRpc(url, id) : checkService(url)).then(wrong => {
    if (S.edits[key] !== edit) return
    if (wrong) { edit.state = 'bad'; edit.note = wrong }
    else {
      S.settings[kind][id] = url; applySettings(); S.settingsChanged = true
      edit.state = 'saved'; edit.text = url
    }
    update()
  })
  update()
}

function resetChain(id: number) {
  delete S.settings.rpc[id]; delete S.settings.service[id]
  discardEdit(`rpc:${id}`); discardEdit(`service:${id}`)
  if (!builtIn.includes(id)) S.openChain = S.addingChain = null
  if (!Object.keys(S.settings.rpc).length && !Object.keys(S.settings.service).length) S.customOnly = false
  applySettings(); S.settingsChanged = true; update()
}
function resetAllChains() {
  clearEdits(); S.closing = false
  S.settings.rpc = {}; S.settings.service = {}; S.addingChain = S.openChain = null
  S.customOnly = S.resetting = false; S.chainQuery = ''
  applySettings(); S.settingsChanged = true; update()
  focusAfterRender('#chain-search')
}

/** Settings is a history entry, so the browser's Back closes it too. */
function openSettings() {
  history.pushState({ ...history.state, settings: true }, '', location.href)
  S.settingsOpen = true; S.settingsChanged = false; update()
}
/** Wait only for current edits. Reveal a failed check even if its chain has since been folded or filtered out. */
async function closeSettings() {
  if (S.closing || !S.settingsOpen) return
  const edits = S.edits
  for (const key of Object.keys(edits)) saveEndpoint(key)
  const checks = Object.values(edits).filter(e => e.state === 'checking').map(e => e.check)
  if (checks.length) {
    S.closing = true; update(); await Promise.all(checks)
    if (S.edits !== edits || !S.settingsOpen) return
    S.closing = false; update()
    if (Object.values(edits).some(e => e.state === 'checking' || e.state === 'typing')) return
  }
  const bad = Object.entries(edits).find(([, e]) => e.state === 'bad')
  if (bad) {
    const [kind, id] = bad[0].split(':')
    S.enterChainId = S.customOnly = false; S.chainQuery = ''; S.openChain = Number(id); update()
    queueMicrotask(() => document.getElementById(`${kind}-${id}`)?.focus())
    return
  }
  if (history.state?.settings) history.back(); else settingsClosed()
}
// Escape clears search, then dismisses a confirmation or the page.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || !S.settingsOpen) return
  if (S.resetting) { S.resetting = false; update(); focusAfterRender('.reset-all'); return }
  if (e.target instanceof HTMLInputElement && e.target.id === 'chain-search' && (S.chainQuery || S.enterChainId)) {
    e.preventDefault(); S.chainQuery = ''; S.enterChainId = false; update(); return
  }
  void closeSettings()
})
function settingsClosed(refreshData = true) {
  S.settingsOpen = S.closing = S.showKey = S.resetting = S.customOnly = S.enterChainId = false
  S.chainQuery = ''; S.openChain = S.addingChain = null; clearEdits()
  if (refreshData && S.settingsChanged) {
    if (S.mode === 'batch') refresh()
    else if (S.mode === 'proposers') loadProposers(true)
    else {
      cancelSearches()
      lookupAll().then(resume)
    }
  }
  S.settingsChanged = false; update()
}

function endpointField(kind: Endpoint, id: number) {
  const key = `${kind}:${id}`, field = `${kind}-${id}`, e = S.edits[key]
  const value = S.settings[kind][id] ?? defaultEndpoint(kind, id) ?? ''
  const error = e?.state === 'bad'
  return html`<div class="endpoint">
    <label for=${field}>${kind === 'rpc' ? 'RPC' : 'Safe Transaction Service'}</label>
    <input id=${field} class="mono" type="url" spellcheck="false" autocomplete="off" placeholder=${kind === 'rpc' ? 'https://…' : 'None'}
      aria-invalid=${error} aria-describedby=${error ? `${field}-status` : nothing}
      .value=${live(e?.text ?? value)} @input=${(ev: InputEvent) => typed(kind, id, (ev.target as HTMLInputElement).value)}
      @blur=${() => saveEndpoint(key)} @keydown=${(ev: KeyboardEvent) => { if (ev.key === 'Enter') saveEndpoint(key) }}>
    <div class="endpoint-status" id=${`${field}-status`} role="status">${e?.state === 'checking'
      ? html`<span class="busy"><i class="spin"></i>Checking…</span>`
      : error ? html`<span class="bad">${e.note}</span><button class="ghost text-btn" @click=${() => {
        discardEdit(key); update(); focusAfterRender(`#${field}`)
      }}>${icon('undo')}Discard</button>`
      : e?.state === 'saved' ? html`<span class="good">${icon('check')} Saved</span>` : nothing}</div>
  </div>`
}

function appearanceButton(mode: Appearance, label: string) {
  const on = S.appearance === mode
  return html`<button class=${on ? 'seg on' : 'seg'} aria-pressed=${on} @click=${() => {
    S.appearance = mode; store.set('safesync:appearance', mode); applyAppearance(); update()
  }}>${icon(mode === 'system' ? mode : mode === 'dark' ? 'moon' : 'sun')}${label}</button>`
}

function settingsChain(id: number, custom: boolean) {
  const c = CHAINS.find(c => c.id === id), open = S.openChain === id, name = networkName(id)
  const extra = !builtIn.includes(id)
  const error = [S.edits[`rpc:${id}`], S.edits[`service:${id}`]].some(e => e?.state === 'bad')
  return html`<li>
    <button class="chain-toggle" aria-expanded=${open}
      @click=${() => { S.openChain = open ? null : id; update() }}>
      ${logo(id)}
      <span class="grow">${name} ${c ? html`<span class="muted chain-id">${c.short} · ${id}</span>` : nothing}</span>
      ${error ? html`<span class="bad">${icon('alert')}<span class="sr-only">Check URL</span></span>`
      : custom ? html`<span class="badge">${extra ? 'Added' : 'Custom'}</span>` : nothing}
      ${icon('next')}
    </button>
    ${open ? html`<div class="chain-fields">
      ${endpointField('rpc', id)}
      ${endpointField('service', id)}
      ${custom || extra ? html`<button class="ghost text-btn" @click=${() => resetChain(id)}>
        ${extra ? html`${icon('trash')}${custom ? 'Remove chain' : 'Cancel'}` : html`${icon('undo')}Restore defaults`}
      </button>` : nothing}
    </div>` : nothing}
  </li>`
}

function settingsView() {
  const custom = (id: number) => !!(S.settings.rpc[id] || S.settings.service[id])
  const ids = [...new Set([...networks(), ...Object.keys(S.settings.service).map(Number), ...(S.addingChain ? [S.addingChain] : [])])]
  const q = S.chainQuery.trim().toLowerCase(), customized = ids.filter(custom).length
  const matches = (id: number) => {
    const c = CHAINS.find(c => c.id === id)
    return !q || String(id) === q || !S.enterChainId && [networkName(id), c?.short, c?.name].some(s => s?.toLowerCase().includes(q))
  }
  const shown = ids.filter(id => matches(id) && (!S.customOnly || !customized || custom(id) || id === S.addingChain))
  const addable = /^[1-9]\d*$/.test(q) && Number.isSafeInteger(Number(q)) && !ids.includes(Number(q))
  const add = () => {
    S.addingChain = S.openChain = Number(q); S.customOnly = S.enterChainId = false
    update(); focusAfterRender(`#rpc-${Number(q)}`)
  }
  return html`<section class="card settings">
    <div class="title-row settings-head">
      <h1 tabindex="-1">Settings</h1>
      <button class="ghost icon-btn close" aria-label="Close settings" data-tip=${S.closing ? 'Checking your last change…' : 'Close (Esc)'} ?disabled=${S.closing} @click=${closeSettings}>
        ${S.closing ? html`<i class="spin"></i>` : icon('close')}
      </button>
    </div>
    <div class="setting">
      <h2>Appearance</h2>
      <div class="segs" role="group" aria-label="Appearance">
        ${appearanceButton('system', 'System')}${appearanceButton('light', 'Light')}${appearanceButton('dark', 'Dark')}
      </div>
    </div>
    <div class="setting">
      <span class="setting-title"><label for="safe-key">Safe API key</label>
        ${info('Optional. Raises the Safe service rate limit. Saved in this browser and sent only to api.safe.global.')}</span>
      <div class="field">
        <input id="safe-key" type=${S.showKey ? 'text' : 'password'} spellcheck="false" autocomplete="off" placeholder="Optional"
          .value=${live(S.settings.apiKey)} @input=${(e: InputEvent) => { S.settings.apiKey = (e.target as HTMLInputElement).value; applySettings(); S.settingsChanged = true; update() }}>
        <button class="ghost icon-btn" aria-label=${S.showKey ? 'Hide API key' : 'Show API key'} @click=${() => { S.showKey = !S.showKey; update() }}>
          ${icon(S.showKey ? 'hidden' : 'eye')}</button>
      </div>
    </div>
    ${!storageOk ? html`<div class="notice" role="status">Browser storage is unavailable. Changes will last only while this page stays open.</div>` : nothing}
    <section class="chain-settings">
      <div class="title-row">
        <h2>Chains <span class="muted">${ids.length}</span></h2>
        <button class="ghost text-btn" @click=${() => {
          S.enterChainId = !S.enterChainId; S.chainQuery = ''; S.customOnly = false; S.resetting = false
          update(); focusAfterRender('#chain-search')
        }}>${S.enterChainId ? 'Cancel' : html`${icon('plus')}Add chain`}</button>
      </div>
      <div class="chain-filters">
        <div class="field grow">${icon(S.enterChainId ? 'chain' : 'search')}
          <input id="chain-search" type="search" inputmode=${S.enterChainId ? 'numeric' : 'search'} autocomplete="off" spellcheck="false"
            placeholder=${S.enterChainId ? 'New chain ID' : 'Name or chain ID'} aria-label=${S.enterChainId ? 'New chain ID' : 'Search chains'}
            .value=${live(S.chainQuery)} @input=${(e: InputEvent) => { S.chainQuery = (e.target as HTMLInputElement).value; update() }}
            @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && addable) add() }}>
        </div>
        ${customized && !S.enterChainId ? html`<button class=${S.customOnly ? 'pick on' : 'pick'} aria-pressed=${S.customOnly}
          @click=${() => { S.customOnly = !S.customOnly; update() }}>Customized ${customized}</button>` : nothing}
      </div>
      ${addable ? html`<button class="add-chain" @click=${add}>${icon('plus')}Add chain ${q}</button>`
      : S.enterChainId && !q ? nothing
      : !shown.length ? html`<div class="empty-chains muted" role="status">${S.enterChainId ? 'Enter a positive numeric chain ID.' : 'No matching chains'}</div>`
      : html`<ul class="settings-list">${shown.map(id => settingsChain(id, custom(id)))}</ul>`}
      ${customized && !S.enterChainId ? html`<div class="reset-chains">${S.resetting
        ? html`<span>Reset ${plural(customized, 'customized chain')}?</span>
          <button class="ghost cancel-reset" @click=${() => { S.resetting = false; update(); focusAfterRender('.reset-all') }}>Cancel</button>
          <button class="bad-btn" @click=${resetAllChains}>Reset all</button>`
        : html`<button class="ghost reset-all" @click=${() => { S.resetting = true; update(); focusAfterRender('.cancel-reset') }}>${icon('undo')}Reset all chains</button>`}
      </div>` : nothing}
    </section>
  </section>`
}

function walletMenu() {
  const a = S.account
  if (!a && !S.wallets.length) return html`<div class="menu" role="status"><div class="muted small">No browser wallet found</div></div>`
  return html`<div class="menu" role="menu" aria-label="Wallet">${a
    ? html`<button class="ghost copy-account" role="menuitem" aria-label=${`Copy address ${short(a)}`} aria-description=${a}
        @click=${copyClick(a)}>${avatar(a)}<span class="mono">${fullAddress(a)}</span>${icon('copy')}${icon('check')}</button>
      <button class="ghost danger" role="menuitem" @click=${disconnect}>${icon('disconnect')}Disconnect</button>`
    : S.wallets.map(w => html`<button class="ghost" role="menuitem" @click=${() => connect(w)}><img src=${w.info.icon} alt="">${w.info.name}</button>`)}</div>`
}

/** Connect where the action is. Once connected, the account always lives in the header. */
function walletButton(at: WalletAt = 'header', compact = false) {
  const open = S.menu === at, choose = S.wallets.length > 1
  return html`<span class=${at === 'card' ? 'wallet in-card' : 'wallet'} data-menu=${at}>
    ${S.account
      ? html`<button class="account" aria-label=${`Connected wallet ${short(S.account)}`} aria-haspopup="menu" aria-expanded=${open} @click=${() => toggleMenu(at)}>
          ${avatar(S.account)}<span class="mono">${short(S.account)}</span>${icon('down')}</button>`
      : html`<button class=${at === 'header' ? 'connect' : 'glint connect'} aria-haspopup=${choose ? 'menu' : nothing} aria-expanded=${choose || open ? open : nothing} ?disabled=${S.connecting}
          aria-label=${compact && !S.connecting ? 'Connect wallet' : nothing}
          @click=${() => connect(undefined, at)}>${S.connecting ? html`<i class="spin"></i>Connecting…` : html`${icon('wallet')}${compact ? 'Connect' : 'Connect wallet'}`}</button>`}
    ${open ? walletMenu() : nothing}
  </span>`
}

function home(e: MouseEvent) {
  if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  if (S.settingsOpen) return void closeSettings()
  if (S.mode === 'compose') return void (S.stage > 1 ? goTo(1) : document.querySelector<HTMLInputElement>('[data-address="0"]')?.focus())
  if (S.mode === 'proposers') return leaveProposers(1)
  history.pushState({ stage: 1 }, '', location.pathname + location.search); route()
}

function view(): TemplateResult {
  const wide = !S.settingsOpen && (S.mode === 'batch' || S.mode === 'compose' && S.stage === 3)
  const welcome = !S.settingsOpen && S.mode === 'compose' && S.stage === 1 && initial()
  const batch = !S.settingsOpen && S.mode === 'batch' && S.batch
  const proposal = !S.settingsOpen && S.mode === 'proposers' && S.pSafes.length ? proposerAction() : nothing
  const inPanel = proposal === 'connect' || !S.account && batch && S.rows.some(r => status(r).kind !== 'executed')
  const headerWallet = !inPanel && (S.mode !== 'batch' || !!S.batch)
  // Tapping the page dismisses the menu without activating a partially covered action.
  const headerMenuOpen = headerWallet && S.menu === 'header'
  const settings = S.settingsOpen ? nothing : html`<button class="ghost icon-btn" aria-label="Settings" data-tip="Settings" @click=${openSettings}>${icon('settings')}</button>`
  return html`
  ${headerMenuOpen ? html`<div class="wallet-backdrop" aria-hidden="true" @click=${closeMenu}></div>` : nothing}
  <header><div class="topbar">
    <a class="brand" aria-label="Safe Sync" href=${location.pathname + location.search} @click=${home}><img src=${markUrl} width="34" height="34" alt=""><span>Safe Sync</span></a>
    ${headerWallet ? walletButton() : nothing}
    <div class="topbar-tools">
      <a class="button ghost icon-btn" href="https://github.com/wavey0x/safe-sync" target="_blank" rel="noopener noreferrer"
        aria-label="Safe Sync on GitHub (opens in a new tab)" data-tip="Safe Sync on GitHub">${githubMark}</a>
      ${settings}
    </div>
  </div></header>
  ${S.walletError ? html`<div class="wallet-error" role="alert">${icon('alert')}<span class="grow">${S.walletError}</span>
    <button class="ghost icon-btn" aria-label="Dismiss wallet error" @click=${() => { S.walletError = ''; update() }}>${icon('close')}</button></div>` : nothing}
  <main class=${wide ? 'wide' : welcome ? 'start' : ''} ?inert=${headerMenuOpen}>
    ${S.settingsOpen ? settingsView() : S.mode === 'batch' ? batchView() : S.mode === 'proposers' ? html`${stageBar(2, true)}${proposersView(proposal)}` : composeView()}
  </main>
  ${!S.consent || S.settingsOpen ? nothing : S.consent.action === 'publish' ? publishDialog(S.consent) : rpcDialog(S.consent)}
  <span class="sr-only" role="status">${S.copied === 'batch' || S.copied === 'proposers' ? 'Link copied' : S.copied === 'code' ? 'Access code copied' : S.copied === 'export' ? 'Signatures copied' : ''}</span>
  ${S.dropping ? html`<div class="drop-over" aria-hidden="true"><span>${icon('upload')}${inBuilder() ? 'Drop JSON or a batch file' : 'Drop to open'}</span></div>` : nothing}`
}

function route() {
  const h = location.hash.slice(1)
  const file = !h && typeof history.state?.file === 'string' ? history.state.file : undefined
  if (file && file === activeFile && S.mode === 'batch') return update()
  if (h || history.state?.stage !== 3 || S.consent?.action !== 'review') S.consent = null
  if (file && filePages.has(file)) return void openBatch(filePages.get(file)!)
  activeFile = undefined
  if (S.mode === 'batch') {
    opened++; stop(); leaveRoom()
    S.privatePage = undefined; S.pending = null; S.batch = null; S.rows = []; S.showCode = false
    S.encoded = ''; S.alternates = []; S.pasted = ''; S.copied = S.manualCopy = ''; S.allowLookup = false
  }
  if (h.startsWith('draft/')) return openDraft(parseDraftPath(h), true)
  if (h.startsWith('proposers')) return void openProposers(h)
  if (h) return void openBatch(h)
  // Back and Forward can enter Review without goTo(). Closing Settings keeps the same review.
  if (history.state?.stage === 3 && (S.mode !== 'compose' || S.stage !== 3)) verified.beginReview()
  S.mode = 'compose'; S.errors = file ? ['Drop your saved batch file on the page again to resume.'] : []
  S.stage = ([1, 2, 3].includes(history.state?.stage) ? history.state.stage : 1) as Stage
  update()
  Promise.all([S.found.length ? null : lookupAll(), restoreSource()]).then(resume)
}

// ---- the latest build

const busy = () => S.signing || S.executing || S.waiting || S.proposerRun || S.rows.some(r => r.proposing) || owed()
/** What a reload would lose: a private draft is never stored, nor is a page this browser gave no address of its own. */
const onlyHere = () => S.d.signing === 'link' && S.d.safes.some(s => s.trim()) || S.protectedSource || filePages.size > 0
let updating: AbortController | undefined
/**
 * A tab keeps running the build it loaded: another link pasted into it only changes what follows the #. The link opens
 * at once, and again in the newer build if there is one, unless someone has already started using the page.
 * The request is the one any visit makes. It never holds the link.
 */
async function openInLatest(link: string) {
  updating?.abort()
  const check = updating = new AbortController(), { signal } = check, timer = setTimeout(() => check.abort(), 5000)
  try {
    const id = /<meta name="build" content="(\w+)">/, res = await fetch(base(), { cache: 'no-cache', signal })
    const latest = res.ok ? id.exec(await res.text())?.[1] : undefined
    if (!latest || latest === document.querySelector<HTMLMetaElement>('meta[name=build]')?.content || signal.aborted || busy()) return
    // Opening a draft takes it out of the address.
    history.replaceState(null, '', link)
    location.reload()
  } catch { /* Offline, or a local file: this build goes on. */ } finally { clearTimeout(timer) }
}
for (const e of ['click', 'keydown', 'paste', 'drop']) window.addEventListener(e, () => updating?.abort(), true)

// Leaving a link fires both events: each one handles its own direction, so a move routes once.
window.addEventListener('hashchange', () => {
  if (!location.hash) return
  const link = location.href, stay = busy() || onlyHere()
  route()
  if (!stay) void openInLatest(link)
})
window.addEventListener('popstate', () => {
  updating?.abort()
  if (S.settingsOpen && !history.state?.settings) settingsClosed()
  S.settingsOpen = !!history.state?.settings
  if (!location.hash) route(); else update()
})
// Signatures are kept in localStorage and re-uploaded on the next visit; only warn mid-session, while a proposal
// (whose signature isn't kept) is still uploading, or while a link batch's signature made here hasn't been copied:
// nobody else has it until its link is sent.
window.addEventListener('beforeunload', e => { if (busy()) e.preventDefault() })
route()
// Establish the draft or batch mode before a wallet can answer synchronously.
window.dispatchEvent(new Event('eip6963:requestProvider'))
