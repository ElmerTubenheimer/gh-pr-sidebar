import { atom, read, update } from 'claude-code'
import type {
  ModelCompleteRequest,
  ModelCompleteResult,
  ProcessRunInit,
  ProcessRunResult,
  Register,
} from 'claude-code'

import type {
  PrPanelCheck,
  PrPanelCi,
  PrPanelComment,
  PrPanelDetail,
  PrPanelFile,
  PrPanelItem,
  PrPanelLineTarget,
  PrPanelList,
  PrPanelPr,
  PrPanelReason,
  PrPanelSummary,
  PrPanelThread,
  PrPanelUi,
} from '../types'

const PANE = 'pr-panel'
const SUMMARY_MODEL = 'haiku'
const BRANCH_POLL_MS = 15_000
const LIST_POLL_MS = 90_000
const MAX_LINE_BUTTONS = 400

// ---------------------------------------------------------------- state

const listAtom = atom(
  { plugin: 'pr-panel', key: 'list' } as const,
  { status: 'idle', mergeMethods: [], items: [] } as PrPanelList,
  { shape: 'list-1' },
)
const detailAtom = atom(
  { plugin: 'pr-panel', key: 'detail' } as const,
  { number: null, status: 'idle' } as PrPanelDetail,
  { shape: 'detail-1' },
)
const summaryAtom = atom(
  { plugin: 'pr-panel', key: 'summary' } as const,
  { key: '', status: 'idle' } as PrPanelSummary,
  { shape: 'summary-1' },
)
const UI_INITIAL: PrPanelUi = {
  expanded: [],
  lineMode: [],
  lineTarget: null,
  confirm: null,
  mergeMethod: 'squash',
  showResolved: false,
  showBody: false,
  showPassedChecks: false,
  showChangesForm: false,
  seq: 0,
}
const uiAtom = atom({ plugin: 'pr-panel', key: 'ui' } as const, UI_INITIAL, {
  shape: 'ui-1',
})

// What the helpers reach the engine through: closures built in session.start
// (which a reload runs again), since `$` itself is never passed around.
type Io = {
  run: (argv: readonly string[], init?: ProcessRunInit) => Promise<ProcessRunResult>
  cwd: () => Promise<string>
  complete: (request: ModelCompleteRequest) => Promise<ModelCompleteResult>
  after: (ms: number, fn: () => void) => void
  list: (fn: (v: PrPanelList) => PrPanelList) => Promise<unknown>
  detail: (fn: (v: PrPanelDetail) => PrPanelDetail) => Promise<unknown>
  summary: (fn: (v: PrPanelSummary) => PrPanelSummary) => Promise<unknown>
  ui: (fn: (v: PrPanelUi) => PrPanelUi) => Promise<unknown>
  getList: () => Promise<PrPanelList>
  getDetail: () => Promise<PrPanelDetail>
  getSummary: () => Promise<PrPanelSummary>
  getUi: () => Promise<PrPanelUi>
}
let ioRef: Io | null = null
function io(): Io {
  if (!ioRef) throw new Error('pr-panel: session not started yet')
  return ioRef
}

// Module variables: lost on reload, which is fine (they only guard races).
let listToken = 0
let detailToken = 0
let lastGitKey = ''
let repoCache: { cwd: string; repo: string; methods: string[] } | null = null
let meCache: string | null = null

// ---------------------------------------------------------------- gh / git

type Run = { isOk: boolean; out: string; err: string }

async function run(
  argv: string[],
  stdin?: string,
  timeoutMs = 60_000,
): Promise<Run> {
  try {
    const r = await io().run(argv, {
      stdin,
      timeoutMs,
      env: { GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: '' },
    })
    return {
      isOk: r.exitCode === 0,
      out: r.stdout,
      err: (r.stderr || r.stdout || `exit ${r.exitCode}`).trim(),
    }
  } catch (err) {
    return { isOk: false, out: '', err: String(err) }
  }
}

const gh = (args: string[], stdin?: string, timeoutMs?: number) =>
  run(['gh', ...args], stdin, timeoutMs)

function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

function firstLine(text: string) {
  const line = text.split(/\r?\n/).find(l => l.trim() && !l.startsWith('hint:')) ?? text
  return line.length > 300 ? line.slice(0, 300) + '…' : line
}

async function gitState() {
  const [b, h] = await Promise.all([
    run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], undefined, 10_000),
    run(['git', 'rev-parse', 'HEAD'], undefined, 10_000),
  ])
  if (!b.isOk) return null
  return { branch: b.out.trim(), head: h.isOk ? h.out.trim() : '' }
}

async function repoInfo() {
  const cwd = await io().cwd()
  if (repoCache && repoCache.cwd === cwd) return repoCache
  const r = await gh([
    'repo',
    'view',
    '--json',
    'nameWithOwner,squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed',
  ])
  if (!r.isOk) return null
  const j = parseJson<{
    nameWithOwner: string
    squashMergeAllowed: boolean
    mergeCommitAllowed: boolean
    rebaseMergeAllowed: boolean
  }>(r.out)
  if (!j) return null
  const methods: string[] = []
  if (j.squashMergeAllowed) methods.push('squash')
  if (j.mergeCommitAllowed) methods.push('merge')
  if (j.rebaseMergeAllowed) methods.push('rebase')
  repoCache = { cwd, repo: j.nameWithOwner, methods }
  return repoCache
}

async function me() {
  if (meCache) return meCache
  const r = await gh(['api', 'user', '--jq', '.login'])
  if (r.isOk) meCache = r.out.trim()
  return meCache ?? ''
}

// ---------------------------------------------------------------- CI

type RollupItem = {
  __typename?: string
  name?: string
  context?: string
  status?: string
  conclusion?: string
  state?: string
  detailsUrl?: string
  targetUrl?: string
  workflowName?: string
}

function checkOf(item: RollupItem): PrPanelCheck {
  const name = item.name
    ? item.workflowName
      ? `${item.workflowName} / ${item.name}`
      : item.name
    : item.context ?? '?'
  const url = item.detailsUrl || item.targetUrl || undefined
  if (item.__typename === 'StatusContext' || item.state) {
    const s = (item.state ?? '').toUpperCase()
    if (s === 'SUCCESS') return { name, state: 'pass', url }
    if (s === 'PENDING' || s === 'EXPECTED') return { name, state: 'pending', url }
    return { name, state: 'fail', url }
  }
  if ((item.status ?? '').toUpperCase() !== 'COMPLETED') return { name, state: 'pending', url }
  const c = (item.conclusion ?? '').toUpperCase()
  if (c === 'SUCCESS') return { name, state: 'pass', url }
  if (c === 'NEUTRAL' || c === 'SKIPPED') return { name, state: 'skip', url }
  return { name, state: 'fail', url }
}

function ciOf(checks: PrPanelCheck[]): PrPanelCi {
  if (checks.length === 0) return 'none'
  if (checks.some(c => c.state === 'fail')) return 'fail'
  if (checks.some(c => c.state === 'pending')) return 'pending'
  return 'pass'
}

// ---------------------------------------------------------------- list

type GhReview = {
  author?: { login?: string }
  state: string
  body?: string
  submittedAt?: string
  commit?: { oid?: string }
}

type GhListPr = {
  number: number
  title: string
  author?: { login?: string }
  isDraft: boolean
  headRefOid: string
  state?: string
  mergeable?: string
  statusCheckRollup?: RollupItem[]
  reviews?: GhReview[]
}

const LIST_FIELDS =
  'number,title,author,isDraft,headRefOid,state,mergeable,statusCheckRollup,reviews'

// "Abgearbeitet": my last decisive review (approve / request changes) is on the
// current head, and my review is not requested again.
function isHandled(pr: GhListPr, login: string, isRequested: boolean) {
  if (!login || isRequested) return false
  if (pr.author?.login === login) return false
  const decisive = (pr.reviews ?? [])
    .filter(
      r =>
        r.author?.login === login &&
        (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED'),
    )
    .sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''))
  const last = decisive[decisive.length - 1]
  return !!last && last.commit?.oid === pr.headRefOid
}

function itemOf(pr: GhListPr, reason: PrPanelReason): PrPanelItem {
  return {
    number: pr.number,
    title: pr.title,
    author: pr.author?.login ?? '?',
    ci: ciOf((pr.statusCheckRollup ?? []).map(checkOf)),
    isDraft: pr.isDraft,
    hasConflict: pr.mergeable === 'CONFLICTING',
    reason,
  }
}

async function loadList(isQuiet = false) {
  const token = ++listToken
  await loadListCore(token, isQuiet)
  if (token !== listToken) return
  const list = await io().getList()
  if (list.items.length > 0 || list.status === 'error') {
    if (list.elsewhere) await io().list(l => ({ ...l, elsewhere: undefined }))
    return
  }
  // Nothing here: point at open PRs of mine in other repositories.
  const r = await gh(['search', 'prs', '--involves', '@me', '--state', 'open', '--limit', '20', '--json', 'repository,number,title'])
  if (token !== listToken || !r.isOk) return
  const found = parseJson<{ repository?: { nameWithOwner?: string }; number: number; title: string }[]>(r.out) ?? []
  const elsewhere = found
    .map(p => ({ repo: p.repository?.nameWithOwner ?? '?', number: p.number, title: p.title }))
    .filter(p => p.repo !== list.repo)
    .slice(0, 8)
  await io().list(l => ({ ...l, elsewhere }))
}

async function loadListCore(token: number, isQuiet: boolean) {
  if (!isQuiet) await io().list(l => ({ ...l, status: 'loading' }))

  const git = await gitState()
  if (!git) {
    if (token === listToken)
      await io().list(() => ({
        status: 'norepo',
        error: 'Kein Git-Repository im Arbeitsordner der Session.',
        mergeMethods: [],
        items: [],
      }))
    return
  }
  lastGitKey = `${git.branch}@${git.head}`

  const [info, login] = await Promise.all([repoInfo(), me()])
  if (!info) {
    if (token === listToken)
      await io().list(() => ({
        status: 'norepo',
        branch: git.branch,
        error: 'Kein GitHub-Repository gefunden (gh repo view schlug fehl).',
        mergeMethods: [],
        items: [],
      }))
    return
  }

  const R = ['-R', info.repo]
  const [cur, req, mine, reviewed] = await Promise.all([
    git.branch === 'HEAD'
      ? Promise.resolve<Run>({ isOk: false, out: '', err: '' })
      : gh(['pr', 'view', git.branch, ...R, '--json', LIST_FIELDS]),
    gh(['pr', 'list', ...R, '--search', 'is:open review-requested:@me', '--limit', '50', '--json', LIST_FIELDS]),
    gh(['pr', 'list', ...R, '--author', '@me', '--state', 'open', '--limit', '50', '--json', LIST_FIELDS]),
    gh(['pr', 'list', ...R, '--search', 'is:open reviewed-by:@me', '--limit', '50', '--json', LIST_FIELDS]),
  ])
  if (token !== listToken) return

  const failed = [req, mine, reviewed].find(r => !r.isOk)
  if (failed) {
    await io().list(l => ({
      ...l,
      status: 'error',
      error: firstLine(failed.err),
      repo: info.repo,
      branch: git.branch,
    }))
    return
  }

  const requested = parseJson<GhListPr[]>(req.out) ?? []
  const requestedSet = new Set(requested.map(p => p.number))
  const items: PrPanelItem[] = []
  const seen = new Set<number>()
  const push = (pr: GhListPr, reason: PrPanelReason) => {
    if (seen.has(pr.number)) return
    seen.add(pr.number)
    items.push(itemOf(pr, reason))
  }

  const current = cur.isOk ? parseJson<GhListPr>(cur.out) : null
  if (
    current &&
    (current.state ?? 'OPEN') === 'OPEN' &&
    !isHandled(current, login, requestedSet.has(current.number))
  )
    push(current, 'branch')
  else if (current) seen.add(current.number) // merged/closed/handled: stays hidden
  for (const pr of requested) push(pr, 'review')
  for (const pr of parseJson<GhListPr[]>(mine.out) ?? []) push(pr, 'mine')
  for (const pr of parseJson<GhListPr[]>(reviewed.out) ?? [])
    if (!isHandled(pr, login, requestedSet.has(pr.number))) push(pr, 'rereview')

  await io().list(() => ({
    status: 'ready',
    repo: info.repo,
    branch: git.branch,
    head: git.head,
    me: login,
    mergeMethods: info.methods,
    items,
    updatedAt: new Date().toISOString(),
  }))
  await io().ui(u =>
    info.methods.length && !info.methods.includes(u.mergeMethod)
      ? { ...u, mergeMethod: info.methods[0] ?? 'squash' }
      : u,
  )
}

// ---------------------------------------------------------------- detail

type GhDetail = {
  number: number
  title: string
  body: string
  author?: { login?: string }
  url: string
  state: string
  isDraft: boolean
  headRefName: string
  baseRefName: string
  headRefOid: string
  mergeable: string
  mergeStateStatus: string
  reviewDecision: string
  statusCheckRollup?: RollupItem[]
  comments?: { author?: { login?: string }; body: string; createdAt: string }[]
  reviews?: GhReview[]
  files?: { path: string; additions: number; deletions: number }[]
}

const DETAIL_FIELDS =
  'number,title,body,author,url,state,isDraft,headRefName,baseRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,comments,reviews,files'

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviewThreads(first:100){ nodes{
      id isResolved isOutdated path line originalLine
      comments(first:50){ nodes{ author{login} body createdAt } }
    } }
  } }
}`

type GhThreads = {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          nodes?: {
            id: string
            isResolved: boolean
            isOutdated: boolean
            path: string
            line: number | null
            originalLine: number | null
            comments?: {
              nodes?: { author?: { login?: string }; body: string; createdAt: string }[]
            }
          }[]
        }
      }
    }
  }
}

function graphql(query: string, variables: Record<string, unknown>) {
  return gh(['api', 'graphql', '--input', '-'], JSON.stringify({ query, variables }))
}

function splitDiff(diff: string): Map<string, { patch: string; isBinary: boolean }> {
  const files = new Map<string, { patch: string; isBinary: boolean }>()
  const chunks = diff.replace(/\r\n/g, '\n').split(/^diff --git /m).slice(1)
  for (const chunk of chunks) {
    const lines = chunk.split('\n')
    let path = ''
    const plus = lines.find(l => l.startsWith('+++ '))
    const minus = lines.find(l => l.startsWith('--- '))
    if (plus && plus !== '+++ /dev/null') path = plus.slice(4).replace(/^b\//, '')
    else if (minus && minus !== '--- /dev/null') path = minus.slice(4).replace(/^a\//, '')
    else {
      const m = /^a\/(.*?) b\/(.*)$/.exec(lines[0] ?? '')
      path = m?.[2] ?? lines[0] ?? '?'
    }
    const hunkAt = lines.findIndex(l => l.startsWith('@@'))
    const patch = hunkAt >= 0 ? lines.slice(hunkAt).join('\n').replace(/\n$/, '') : ''
    files.set(path, { patch, isBinary: lines.some(l => l.startsWith('Binary files')) })
  }
  return files
}

async function loadDetail(num: number, isQuiet = false) {
  const token = ++detailToken
  const info = await repoInfo()
  if (!info) return
  if (!isQuiet)
    await io().detail(d =>
      d.number === num ? { ...d, status: 'loading' } : { number: num, status: 'loading' },
    )

  const [owner, name] = info.repo.split('/')
  const [view, diff, threads] = await Promise.all([
    gh(['pr', 'view', String(num), '-R', info.repo, '--json', DETAIL_FIELDS]),
    gh(['pr', 'diff', String(num), '-R', info.repo, '--color', 'never'], undefined, 120_000),
    graphql(THREADS_QUERY, { owner, name, number: num }),
  ])
  if (token !== detailToken) return

  const j = view.isOk ? parseJson<GhDetail>(view.out) : null
  if (!j) {
    await io().detail(() => ({
      number: num,
      status: 'error',
      error: firstLine(view.err || 'Antwort von gh nicht lesbar'),
    }))
    return
  }

  const patches = diff.isOk ? splitDiff(diff.out) : new Map()
  const files: PrPanelFile[] = (j.files ?? []).map(f => ({
    path: f.path,
    additions: f.additions,
    deletions: f.deletions,
    patch: patches.get(f.path)?.patch ?? '',
    isBinary: patches.get(f.path)?.isBinary ?? false,
  }))

  const tj = threads.isOk ? parseJson<GhThreads>(threads.out) : null
  const threadList: PrPanelThread[] = (
    tj?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []
  ).map(t => ({
    id: t.id,
    path: t.path,
    line: t.line ?? t.originalLine ?? null,
    isResolved: t.isResolved,
    isOutdated: t.isOutdated,
    comments: (t.comments?.nodes ?? []).map(c => ({
      author: c.author?.login ?? '?',
      body: c.body,
      at: c.createdAt,
    })),
  }))

  const checks = (j.statusCheckRollup ?? []).map(checkOf)
  const pr: PrPanelPr = {
    number: j.number,
    title: j.title,
    body: j.body ?? '',
    author: j.author?.login ?? '?',
    url: j.url,
    state: j.state,
    isDraft: j.isDraft,
    headRefName: j.headRefName,
    baseRefName: j.baseRefName,
    headSha: j.headRefOid,
    mergeable: j.mergeable,
    mergeState: j.mergeStateStatus,
    reviewDecision: j.reviewDecision ?? '',
    ci: ciOf(checks),
    checks,
    comments: (j.comments ?? []).map(c => ({
      author: c.author?.login ?? '?',
      body: c.body,
      at: c.createdAt,
    })),
    reviews: (j.reviews ?? [])
      .filter(r => r.state !== 'PENDING')
      .map(r => ({
        author: r.author?.login ?? '?',
        state: r.state,
        body: r.body ?? '',
        at: r.submittedAt ?? '',
      })),
    threads: threadList,
    files,
    diffError: diff.isOk ? undefined : firstLine(diff.err),
  }
  await io().detail(() => ({ number: num, status: 'ready', pr }))
  void summarize(pr, false)
}

// ---------------------------------------------------------------- summary

function summaryKey(pr: PrPanelPr) {
  return [
    pr.number,
    pr.comments.length,
    pr.reviews.filter(r => r.body.trim()).length,
    pr.threads.map(t => `${t.id}:${t.isResolved ? 'r' : 'o'}:${t.comments.length}`).join(','),
  ].join('|')
}

function clip(text: string, max: number) {
  return text.length > max ? text.slice(0, max) + ' …' : text
}

async function summarize(pr: PrPanelPr, isForced: boolean) {
  const key = summaryKey(pr)
  const current = await io().getSummary()
  if (!isForced && current.key === key && current.status !== 'error') return

  const reviewBodies = pr.reviews.filter(r => r.body.trim())
  if (pr.comments.length === 0 && reviewBodies.length === 0 && pr.threads.length === 0) {
    await io().summary(() => ({ key, status: 'empty' }))
    return
  }
  await io().summary(() => ({ key, status: 'loading' }))

  const parts: string[] = []
  for (const t of pr.threads) {
    parts.push(
      `THREAD ${t.isResolved ? '[ERLEDIGT]' : '[OFFEN]'}${t.isOutdated ? ' [veraltet]' : ''} ${t.path}${t.line ? ':' + t.line : ''}\n` +
        t.comments.map(c => `  @${c.author}: ${clip(c.body, 1500)}`).join('\n'),
    )
  }
  for (const r of reviewBodies)
    parts.push(`REVIEW (${r.state}) @${r.author}: ${clip(r.body, 2000)}`)
  for (const c of pr.comments) parts.push(`KOMMENTAR @${c.author}: ${clip(c.body, 2000)}`)

  const prompt =
    `Pull Request #${pr.number} "${pr.title}" von @${pr.author}.\n` +
    `Unten stehen alle bisherigen Kommentare, Reviews und Review-Threads.\n\n` +
    `Fasse die Diskussion knapp auf Deutsch zusammen, als Markdown:\n` +
    `1. Überschrift "**Offene Punkte**": jede offene Frage, ungelöste Anmerkung oder angeforderte Änderung als Stichpunkt, mit Datei:Zeile wenn bekannt und wer sie aufgebracht hat. Steht nichts offen, schreibe "Keine".\n` +
    `2. Überschrift "**Erledigt / Info**": höchstens 5 kurze Stichpunkte.\n` +
    `Keine Einleitung, kein Schlusssatz. Automatische Bot-Übersichten nur erwähnen, wenn sie konkrete offene Punkte nennen.\n\n` +
    clip(parts.join('\n\n'), 40_000)

  const r = await io().complete({ model: SUMMARY_MODEL, prompt, maxTokens: 900, timeoutMs: 90_000 })
  const latest = await io().getSummary()
  if (latest.key !== key) return
  await io().summary(() =>
    r.isAnswered
      ? { key, status: 'ready', text: r.text.trim() }
      : { key, status: 'error', text: `Zusammenfassung fehlgeschlagen (${r.reason}).` },
  )
}

// ---------------------------------------------------------------- refresh

async function refreshAll(isQuiet: boolean) {
  await loadList(isQuiet)
  const d = await io().getDetail()
  if (d.number !== null) await loadDetail(d.number, isQuiet)
}

async function checkGit() {
  const git = await gitState()
  const key = git ? `${git.branch}@${git.head}` : ''
  if (key !== lastGitKey) {
    lastGitKey = key
    await refreshAll(true)
  }
}

// ---------------------------------------------------------------- actions

async function flash(isOk: boolean, text: string) {
  await io().ui(u => ({ ...u, flash: { isOk, text }, busy: undefined }))
  io().after(8000, () => {
    void io().ui(u => (u.flash?.text === text ? { ...u, flash: undefined } : u))
  })
}

// Runs one action the person clicked; refreshes afterwards.
async function act(label: string, work: () => Promise<Run>, okText: string) {
  const ui = await io().getUi()
  if (ui.busy) return
  await io().ui(u => ({ ...u, busy: label, flash: undefined }))
  const r = await work()
  if (r.isOk) {
    await io().ui(u => ({ ...u, seq: u.seq + 1, lineTarget: null, confirm: null, showChangesForm: false }))
    await flash(true, okText)
    await refreshAll(true)
  } else {
    await flash(false, `${label} fehlgeschlagen: ${firstLine(r.err)}`)
  }
}

async function repoName() {
  return (await repoInfo())?.repo ?? ''
}

const actions = {
  comment: async (num: number, body: string) => {
    if (!body.trim()) return
    const repo = await repoName()
    await act(
      'Kommentar',
      () => gh(['pr', 'comment', String(num), '-R', repo, '--body-file', '-'], body),
      'Kommentar gesendet.',
    )
  },
  lineComment: async (pr: PrPanelPr, target: PrPanelLineTarget, body: string) => {
    if (!body.trim()) return
    const repo = await repoName()
    await act(
      'Zeilenkommentar',
      () =>
        gh(
          ['api', '-X', 'POST', `repos/${repo}/pulls/${pr.number}/comments`, '--input', '-'],
          JSON.stringify({
            body,
            commit_id: pr.headSha,
            path: target.path,
            line: target.line,
            side: target.side,
          }),
        ),
      `Kommentar an ${target.path}:${target.line} gesendet.`,
    )
  },
  reply: async (threadId: string, body: string) => {
    if (!body.trim()) return
    await act(
      'Antwort',
      async () => {
        const r = await graphql(
          'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}',
          { id: threadId, body },
        )
        return graphqlOk(r)
      },
      'Antwort gesendet.',
    )
  },
  resolve: async (threadId: string) => {
    await act(
      'Erledigt-Markierung',
      async () =>
        graphqlOk(
          await graphql(
            'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}',
            { id: threadId },
          ),
        ),
      'Thread als erledigt markiert.',
    )
  },
  approve: async (num: number) => {
    const repo = await repoName()
    await act(
      'Approve',
      () => gh(['pr', 'review', String(num), '-R', repo, '--approve', '--body-file', '-'], ''),
      `#${num} approved.`,
    )
  },
  requestChanges: async (num: number, body: string) => {
    if (!body.trim()) {
      await flash(false, 'Bitte eine Begründung für die Änderungswünsche eingeben.')
      return
    }
    const repo = await repoName()
    await act(
      'Request changes',
      () => gh(['pr', 'review', String(num), '-R', repo, '--request-changes', '--body-file', '-'], body),
      `Änderungen an #${num} angefordert.`,
    )
  },
  merge: async (num: number, method: string) => {
    const repo = await repoName()
    await act(
      'Merge',
      () => gh(['pr', 'merge', String(num), '-R', repo, `--${method}`], undefined, 120_000),
      `#${num} gemergt (${method}).`,
    )
  },
  close: async (num: number) => {
    const repo = await repoName()
    await act('Schließen', () => gh(['pr', 'close', String(num), '-R', repo]), `#${num} geschlossen.`)
  },
}

function graphqlOk(r: Run): Run {
  if (!r.isOk) return r
  const j = parseJson<{ errors?: { message: string }[] }>(r.out)
  if (j?.errors?.length) return { isOk: false, out: r.out, err: j.errors.map(e => e.message).join('; ') }
  return r
}

// ---------------------------------------------------------------- diff lines

type DLine = { kind: '+' | '-' | ' ' | '@'; text: string; old?: number; new?: number }

function parsePatch(patch: string): DLine[] {
  const out: DLine[] = []
  let o = 0
  let n = 0
  for (const raw of patch.split('\n')) {
    if (raw.startsWith('@@')) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw)
      if (m) {
        o = Number(m[1])
        n = Number(m[2])
      }
      out.push({ kind: '@', text: raw })
    } else if (raw.startsWith('+')) out.push({ kind: '+', text: raw.slice(1), new: n++ })
    else if (raw.startsWith('-')) out.push({ kind: '-', text: raw.slice(1), old: o++ })
    else if (raw.startsWith(' ') || raw === '') out.push({ kind: ' ', text: raw.slice(1), old: o++, new: n++ })
  }
  return out
}

// ---------------------------------------------------------------- helpers for drawing

const CI_ICON: Record<PrPanelCi, string> = { pass: '✓', fail: '✗', pending: '●', none: '–' }
const CI_COLOR: Record<PrPanelCi, string> = {
  pass: 'success',
  fail: 'error',
  pending: 'warning',
  none: 'inactive',
}
const REASON_LABEL: Record<PrPanelReason, string> = {
  branch: 'aktueller Branch',
  review: 'Review angefragt',
  mine: 'von dir',
  rereview: 'neue Commits seit deinem Review',
}
const REVIEW_LABEL: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'Änderungen angefordert',
  REVIEW_REQUIRED: 'Review ausstehend',
}

function mergeWarnings(pr: PrPanelPr) {
  const w: { level: 'error' | 'warning'; text: string }[] = []
  const failed = pr.checks.filter(c => c.state === 'fail').length
  const pending = pr.checks.filter(c => c.state === 'pending').length
  if (failed) w.push({ level: 'error', text: `${failed} Check(s) fehlgeschlagen` })
  if (pending) w.push({ level: 'warning', text: `${pending} Check(s) laufen noch` })
  if (pr.mergeable === 'CONFLICTING' || pr.mergeState === 'DIRTY')
    w.push({ level: 'error', text: 'Merge-Konflikte mit ' + pr.baseRefName })
  if (pr.isDraft) w.push({ level: 'warning', text: 'PR ist ein Entwurf' })
  if (pr.mergeState === 'BLOCKED')
    w.push({ level: 'warning', text: 'Blockiert (Branch-Schutz oder fehlende Reviews)' })
  if (pr.mergeState === 'BEHIND') w.push({ level: 'warning', text: `Branch ist hinter ${pr.baseRefName}` })
  if (pr.mergeable === 'UNKNOWN') w.push({ level: 'warning', text: 'Mergebarkeit wird noch berechnet' })
  return w
}

function toggle(list: string[], id: string) {
  return list.includes(id) ? list.filter(x => x !== id) : [...list, id]
}

function ago(iso?: string) {
  if (!iso) return ''
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  if (s < 60) return 'gerade eben'
  if (s < 3600) return `vor ${Math.round(s / 60)} min`
  return `vor ${Math.round(s / 3600)} h`
}

// ---------------------------------------------------------------- register

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    ioRef = {
      run: (argv, init) => $.process.run(argv, init),
      cwd: () => $.session.cwd(),
      complete: request => $.model.complete(request),
      after: (ms, fn) => {
        $.clock.after(ms, fn)
      },
      list: fn => update($, listAtom, fn),
      detail: fn => update($, detailAtom, fn),
      summary: fn => update($, summaryAtom, fn),
      ui: fn => update($, uiAtom, fn),
      getList: () => read($, listAtom),
      getDetail: () => read($, detailAtom),
      getSummary: () => read($, summaryAtom),
      getUi: () => read($, uiAtom),
    }
    await $.command.register({ name: 'prs', description: 'PR-Seitenfenster öffnen und neu laden' })
    void $.ui.open({ id: PANE, title: 'Pull Requests' })
    void refreshAll(false)
    $.clock.every(BRANCH_POLL_MS, () => void checkGit())
    $.clock.every(LIST_POLL_MS, () => void refreshAll(true))
    return started
  })

  on('command.run', { command: 'prs' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Pull Requests' })
    void refreshAll(false)
    return { text: 'PR-Seitenfenster geöffnet.' }
  })

  // Claude may switch branches or push during a turn.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    void checkGit()
    return done
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Select, Code, Markdown, Link } = $.ui.resolve(e)
    const list = await read($, listAtom)
    const detail = await read($, detailAtom)
    const summary = await read($, summaryAtom)
    const ui = await read($, uiAtom)

    const setUi = (fn: (u: PrPanelUi) => PrPanelUi) => update($, uiAtom, fn)

    const header = (
      <Box flexDirection="row" justifyContent="space-between">
        <Text dimColor wrap="truncate-end">
          {list.repo ?? '…'}
          {list.branch ? ` · ⎇ ${list.branch}` : ''}
        </Text>
        <Button key="refresh" plain onPress={() => void refreshAll(false)}>
          {list.status === 'loading' || detail.status === 'loading' ? '⟳ lädt…' : '⟳ Neu laden'}
        </Button>
      </Box>
    )

    const flashRow = ui.busy ? (
      <Text color="warning">… {ui.busy} läuft</Text>
    ) : ui.flash ? (
      <Text color={ui.flash.isOk ? 'success' : 'error'}>
        {ui.flash.isOk ? '✓ ' : '✗ '}
        {ui.flash.text}
      </Text>
    ) : null

    // ------------------------------------------------ list view
    if (detail.number === null) {
      const rows =
        list.status === 'norepo' || list.status === 'error' ? (
          <Text color={list.status === 'error' ? 'error' : 'inactive'}>{list.error}</Text>
        ) : list.items.length === 0 ? (
          <Text dimColor>
            {list.status === 'ready' ? `Keine offenen PRs für dich in ${list.repo ?? 'diesem Repo'}. ✓` : 'Lade PRs…'}
          </Text>
        ) : (
          list.items.map((item, i) => {
            const isNewGroup = i === 0 || list.items[i - 1]?.reason !== item.reason
            return (
              <Box key={`row-${item.number}`} flexDirection="column" marginTop={isNewGroup && i > 0 ? 1 : 0}>
                {isNewGroup && (
                  <Text dimColor size="caption">
                    {REASON_LABEL[item.reason]}
                  </Text>
                )}
                <Button
                  key={`pr-${item.number}`}
                  plain
                  onPress={async () => {
                    await setUi(u => ({ ...UI_INITIAL, mergeMethod: u.mergeMethod, seq: u.seq + 1 }))
                    await update($, detailAtom, (): PrPanelDetail => ({ number: item.number, status: 'loading' }))
                    void loadDetail(item.number)
                  }}
                >
                  <Text color={CI_COLOR[item.ci]}>{CI_ICON[item.ci]}</Text> <Text dimColor>#{item.number}</Text>{' '}
                  {item.title} <Text dimColor>@{item.author}</Text>
                  {item.isDraft ? <Text dimColor> · Entwurf</Text> : ''}
                  {item.hasConflict ? <Text color="error"> · Konflikt</Text> : ''}
                </Button>
              </Box>
            )
          })
        )
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          {flashRow}
          <Box flexDirection="column">{rows}</Box>
          {list.elsewhere && list.elsewhere.length > 0 && (
            <Box flexDirection="column">
              <Text dimColor size="caption">
                Offen in anderen Repos (Session dort starten, um sie hier zu sehen):
              </Text>
              {list.elsewhere.map(p => (
                <Text dimColor wrap="truncate-end">
                  {p.repo} #{p.number} {p.title}
                </Text>
              ))}
            </Box>
          )}
          {list.updatedAt && <Text dimColor size="caption">Aktualisiert {ago(list.updatedAt)}</Text>}
        </Box>
      )
    }

    // ------------------------------------------------ detail view
    const back = (
      <Button
        key="back"
        plain
        onPress={async () => {
          detailToken++
          await update($, detailAtom, (): PrPanelDetail => ({ number: null, status: 'idle' }))
          await setUi(u => ({ ...u, confirm: null, lineTarget: null }))
        }}
      >
        ← Liste
      </Button>
    )

    if (!detail.pr) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          {back}
          {detail.status === 'error' ? (
            <Text color="error">{detail.error}</Text>
          ) : (
            <Text dimColor>Lade #{detail.number}…</Text>
          )}
        </Box>
      )
    }

    const pr = detail.pr
    const isOpen = pr.state === 'OPEN'
    const warnings = mergeWarnings(pr)
    const failed = pr.checks.filter(c => c.state === 'fail')
    const pending = pr.checks.filter(c => c.state === 'pending')
    const passed = pr.checks.filter(c => c.state === 'pass' || c.state === 'skip')
    const openThreads = pr.threads.filter(t => !t.isResolved)
    const doneThreads = pr.threads.filter(t => t.isResolved)
    const methods = list.mergeMethods.length ? list.mergeMethods : ['squash', 'merge', 'rebase']
    const method = methods.includes(ui.mergeMethod) ? ui.mergeMethod : methods[0] ?? 'squash'
    const isMine = !!list.me && pr.author === list.me

    const section = (title: string) => (
      <Text bold size="heading">
        {title}
      </Text>
    )

    const renderThread = (t: PrPanelThread) => (
      <Box
        key={`th-${t.id}`}
        flexDirection="column"
        borderStyle="round"
        borderColor={t.isResolved ? 'inactive' : 'warning'}
        paddingX={1}
      >
        <Text dimColor wrap="truncate-middle">
          {t.isResolved ? '✓ ' : '○ '}
          {t.path}
          {t.line ? `:${t.line}` : ''}
          {t.isOutdated ? ' · veraltet' : ''}
        </Text>
        {t.comments.map(c => (
          <Text maxLines={t.isResolved ? 2 : 8}>
            <Text bold>@{c.author}</Text> {c.body}
          </Text>
        ))}
        {!t.isResolved && isOpen && (
          <Box flexDirection="column">
            <Input
              key={`reply-${t.id}-${ui.seq}`}
              placeholder="Antworten…"
              submitLabel="Antworten"
              onSubmit={value => void actions.reply(t.id, value)}
            />
            <Button key={`resolve-${t.id}`} plain onPress={() => void actions.resolve(t.id)}>
              ✓ Als erledigt markieren
            </Button>
          </Box>
        )}
      </Box>
    )

    const renderFile = (f: PrPanelFile, fi: number) => {
      const isExpanded = ui.expanded.includes(f.path)
      const isLineMode = ui.lineMode.includes(f.path)
      const fileThreads = openThreads.filter(t => t.path === f.path).length
      let body = null
      if (isExpanded) {
        if (f.isBinary) body = <Text dimColor>Binärdatei</Text>
        else if (!f.patch) body = <Text dimColor>{pr.diffError ? 'Diff nicht verfügbar.' : 'Kein Textdiff.'}</Text>
        else if (!isLineMode) body = <Code source={f.patch} path={f.path} format="diff" />
        else {
          const lines = parsePatch(f.patch)
          const shown = lines.slice(0, MAX_LINE_BUTTONS)
          body = (
            <Box flexDirection="column">
              <Text dimColor size="caption">Zeile anklicken, um sie zu kommentieren.</Text>
              {shown.map((l, li) => {
                if (l.kind === '@')
                  return (
                    <Text dimColor mono wrap="truncate-end">
                      {l.text}
                    </Text>
                  )
                const side: 'LEFT' | 'RIGHT' = l.kind === '-' ? 'LEFT' : 'RIGHT'
                const num = (side === 'LEFT' ? l.old : l.new) ?? 0
                const isTarget =
                  ui.lineTarget?.path === f.path && ui.lineTarget.side === side && ui.lineTarget.line === num
                const color = l.kind === '+' ? 'diffAdded' : l.kind === '-' ? 'diffRemoved' : undefined
                return (
                  <Box key={`ln-${fi}-${li}`} flexDirection="column">
                    <Button
                      key={`lb-${fi}-${li}`}
                      plain
                      onPress={() =>
                        setUi(u => ({
                          ...u,
                          lineTarget: isTarget ? null : { path: f.path, side, line: num, text: l.text },
                        }))
                      }
                    >
                      <Text dimColor mono>
                        {String(num).padStart(4)} {l.kind}
                      </Text>
                      <Text mono backgroundColor={color} inverse={isTarget}>
                        {' '}
                        {l.text || ' '}
                      </Text>
                    </Button>
                    {isTarget && (
                      <Input
                        key={`lc-${fi}-${li}-${ui.seq}`}
                        autoFocus
                        placeholder={`Kommentar zu Zeile ${num}${side === 'LEFT' ? ' (alt)' : ''}…`}
                        submitLabel="Kommentieren"
                        onSubmit={value => void actions.lineComment(pr, { path: f.path, side, line: num, text: l.text }, value)}
                      />
                    )}
                  </Box>
                )
              })}
              {lines.length > shown.length && (
                <Text dimColor>… {lines.length - shown.length} weitere Zeilen (auf GitHub kommentieren)</Text>
              )}
            </Box>
          )
        }
      }
      return (
        <Box key={`file-${fi}`} flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between">
            <Button
              key={`ft-${fi}`}
              plain
              onPress={() => setUi(u => ({ ...u, expanded: toggle(u.expanded, f.path) }))}
            >
              {isExpanded ? '▾ ' : '▸ '}
              {f.path} <Text color="success">+{f.additions}</Text> <Text color="error">−{f.deletions}</Text>
              {fileThreads ? <Text color="warning"> · {fileThreads} offen</Text> : ''}
            </Button>
            {isExpanded && f.patch && isOpen && (
              <Button
                key={`fl-${fi}`}
                plain
                onPress={() =>
                  setUi(u => ({ ...u, lineMode: toggle(u.lineMode, f.path), lineTarget: null }))
                }
              >
                {isLineMode ? 'Diff-Ansicht' : '💬 Zeile kommentieren'}
              </Button>
            )}
          </Box>
          {body}
        </Box>
      )
    }

    const confirmBox = ui.confirm && (
      <Box
        key="confirm"
        flexDirection="column"
        borderStyle="double"
        borderColor={ui.confirm.kind === 'close' || warnings.some(w => w.level === 'error') ? 'error' : 'warning'}
        paddingX={1}
      >
        <Text bold>
          {ui.confirm.kind === 'merge'
            ? `#${pr.number} wirklich mergen (${ui.confirm.method})?`
            : `#${pr.number} wirklich schließen, ohne zu mergen?`}
        </Text>
        {ui.confirm.kind === 'merge' &&
          warnings.map(w => (
            <Text color={w.level} bold>
              ⚠ {w.text}
            </Text>
          ))}
        <Box flexDirection="row" gap={2}>
          <Button
            key="confirm-yes"
            variant="primary"
            onPress={() =>
              ui.confirm?.kind === 'merge'
                ? void actions.merge(pr.number, ui.confirm.method ?? method)
                : void actions.close(pr.number)
            }
          >
            {ui.confirm.kind === 'merge'
              ? warnings.some(w => w.level === 'error')
                ? 'Trotzdem mergen'
                : 'Ja, mergen'
              : 'Ja, schließen'}
          </Button>
          <Button key="confirm-no" role="dismiss" onPress={() => setUi(u => ({ ...u, confirm: null }))}>
            Abbrechen
          </Button>
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        {header}
        {back}

        {/* Kopf */}
        <Box flexDirection="column">
          <Text bold size="title">
            #{pr.number} {pr.title}
          </Text>
          <Text dimColor>
            @{pr.author} · {pr.headRefName} → {pr.baseRefName}
            {pr.isDraft ? ' · Entwurf' : ''}
            {!isOpen ? ` · ${pr.state === 'MERGED' ? 'gemergt' : 'geschlossen'}` : ''}
          </Text>
          <Link href={pr.url} label="Auf GitHub öffnen" />
        </Box>

        {/* Status */}
        <Box flexDirection="column">
          <Text>
            <Text color={CI_COLOR[pr.ci]} bold>
              {CI_ICON[pr.ci]} CI:{' '}
              {pr.ci === 'pass'
                ? 'alle Checks grün'
                : pr.ci === 'fail'
                  ? `${failed.length} fehlgeschlagen`
                  : pr.ci === 'pending'
                    ? `${pending.length} laufen`
                    : 'keine Checks'}
            </Text>
            {pr.reviewDecision ? <Text dimColor> · {REVIEW_LABEL[pr.reviewDecision] ?? pr.reviewDecision}</Text> : ''}
          </Text>
          {isOpen &&
            warnings
              .filter(w => !w.text.includes('Check'))
              .map(w => (
                <Text color={w.level} bold={w.level === 'error'}>
                  ⚠ {w.text}
                </Text>
              ))}
        </Box>

        {flashRow}

        {/* Aktionen */}
        {isOpen && (
          <Box flexDirection="column" gap={1}>
            {section('Aktionen')}
            <Box flexDirection="row" gap={1} flexWrap="wrap">
              {!isMine && (
                <Button key="approve" onPress={() => void actions.approve(pr.number)}>
                  ✓ Approve
                </Button>
              )}
              {!isMine && (
                <Button
                  key="changes"
                  onPress={() => setUi(u => ({ ...u, showChangesForm: !u.showChangesForm }))}
                >
                  ✎ Request changes
                </Button>
              )}
              <Button
                key="merge"
                variant="primary"
                onPress={() => setUi(u => ({ ...u, confirm: { kind: 'merge', method } }))}
              >
                ⇢ Merge ({method})
              </Button>
              <Button key="close" onPress={() => setUi(u => ({ ...u, confirm: { kind: 'close' } }))}>
                ✕ Schließen
              </Button>
            </Box>
            {methods.length > 1 && (
              <Select
                key="method"
                label="Merge-Methode"
                value={method}
                options={methods.map(m => ({
                  value: m,
                  label: m === 'squash' ? 'Squash' : m === 'merge' ? 'Merge-Commit' : 'Rebase',
                }))}
                onSelect={value => void setUi(u => ({ ...u, mergeMethod: value, confirm: null }))}
              />
            )}
            {ui.showChangesForm && (
              <Input
                key={`changes-${ui.seq}`}
                autoFocus
                rows={3}
                label="Was soll geändert werden?"
                submitLabel="Änderungen anfordern"
                onSubmit={value => void actions.requestChanges(pr.number, value)}
              />
            )}
            {confirmBox}
          </Box>
        )}

        {/* Beschreibung */}
        <Box flexDirection="column">
          <Button key="body" plain onPress={() => setUi(u => ({ ...u, showBody: !u.showBody }))}>
            <Text bold size="heading">
              {ui.showBody ? '▾' : '▸'} Beschreibung
            </Text>
          </Button>
          {ui.showBody ? (
            <Markdown key="body-md" text={pr.body.trim() || '_Keine Beschreibung._'} />
          ) : (
            <Text dimColor maxLines={2}>
              {pr.body.trim() || 'Keine Beschreibung.'}
            </Text>
          )}
        </Box>

        {/* CI */}
        {pr.checks.length > 0 && (
          <Box flexDirection="column">
            {section('CI-Status')}
            {[...failed, ...pending].map(c => (
              <Text color={c.state === 'fail' ? 'error' : 'warning'} wrap="truncate-end">
                {c.state === 'fail' ? '✗' : '●'} {c.name}
              </Text>
            ))}
            {passed.length > 0 && (
              <Button
                key="passed"
                plain
                onPress={() => setUi(u => ({ ...u, showPassedChecks: !u.showPassedChecks }))}
              >
                <Text color="success">
                  {ui.showPassedChecks ? '▾' : '▸'} {passed.length} erfolgreich / übersprungen
                </Text>
              </Button>
            )}
            {ui.showPassedChecks &&
              passed.map(c => (
                <Text dimColor wrap="truncate-end">
                  {c.state === 'pass' ? '✓' : '–'} {c.name}
                </Text>
              ))}
          </Box>
        )}

        {/* Kommentare */}
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" justifyContent="space-between">
            {section('Kommentare')}
            {summary.status !== 'empty' && (
              <Button key="resummarize" plain onPress={() => void summarize(pr, true)}>
                ↻ neu zusammenfassen
              </Button>
            )}
          </Box>
          {summary.status === 'loading' && <Text dimColor>Claude fasst die Kommentare zusammen…</Text>}
          {summary.status === 'empty' && <Text dimColor>Noch keine Kommentare.</Text>}
          {summary.status === 'error' && <Text color="error">{summary.text}</Text>}
          {summary.status === 'ready' && summary.text && (
            <Box borderStyle="round" borderColor="claude" paddingX={1} flexDirection="column">
              <Text dimColor size="caption">Zusammenfassung von Claude</Text>
              <Markdown key="summary-md" text={summary.text} />
            </Box>
          )}

          {openThreads.length > 0 && (
            <Text bold color="warning">
              {openThreads.length} offene Thread(s)
            </Text>
          )}
          {openThreads.map(renderThread)}
          {doneThreads.length > 0 && (
            <Button key="resolved" plain onPress={() => setUi(u => ({ ...u, showResolved: !u.showResolved }))}>
              <Text dimColor>
                {ui.showResolved ? '▾' : '▸'} {doneThreads.length} erledigte Thread(s)
              </Text>
            </Button>
          )}
          {ui.showResolved && doneThreads.map(renderThread)}

          {isOpen && (
            <Input
              key={`comment-${ui.seq}`}
              rows={2}
              placeholder="Allgemeiner Kommentar…"
              submitLabel="Kommentieren"
              onSubmit={value => void actions.comment(pr.number, value)}
            />
          )}
        </Box>

        {/* Diff */}
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between">
            {section(`Diff · ${pr.files.length} Datei(en)`)}
            {pr.files.length > 1 && (
              <Button
                key="expand-all"
                plain
                onPress={() =>
                  setUi(u => ({
                    ...u,
                    expanded: u.expanded.length ? [] : pr.files.map(f => f.path),
                  }))
                }
              >
                {ui.expanded.length ? 'alle zuklappen' : 'alle aufklappen'}
              </Button>
            )}
          </Box>
          {pr.diffError && <Text color="error">Diff: {pr.diffError}</Text>}
          {pr.files.map(renderFile)}
        </Box>
      </Box>
    )
  })
}
