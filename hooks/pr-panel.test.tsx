import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const PANE = {
  plugin: 'pr-panel',
  component: 'Pane',
  requestId: 'pr-panel',
  props: {
    title: 'Pull Requests',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const ok = (stdout: string) => ({
  value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})
const fail = (stderr: string) => ({
  value: { exitCode: 1, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false },
})

const pass = [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }]
const red = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }]
const myReview = (oid: string) => [
  { author: { login: 'me' }, state: 'APPROVED', submittedAt: '2026-12-01T00:00:00Z', commit: { oid } },
]
const pr = (number: number, author: string, extra: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  author: { login: author },
  isDraft: false,
  headRefOid: `sha${number}`,
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  statusCheckRollup: pass,
  reviews: [],
  ...extra,
})

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1..2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  '+const c = 4',
  '',
].join('\n')

// Folders with a clone in them, as the fake disk knows them.
const CLONES: Record<string, string> = {
  '/repo': 'acme/app',
  '/proj/protokoll': 'acme/proto',
  '/pibi': 'acme/pibi',
  '/PiBi-build/proto': 'acme/proto',
  '/.claude/plugins/marketplaces/sidebar': 'acme/sidebar',
  '/elsewhere/lib': 'acme/lib',
}
const slash = (p: string) => p.split(String.fromCharCode(92)).join('/')
const cloneOf = (p?: string) =>
  p === undefined ? undefined : Object.entries(CLONES).find(([dir]) => slash(p).endsWith(dir))?.[1]

const calls: string[][] = []
let isEmptyRepo = false

function fakeGh(argv: readonly string[], cwd?: string) {
  calls.push([...argv, `@${cwd ?? ''}`])
  const a = argv.join(' ')
  if (a.startsWith('git rev-parse --abbrev-ref')) return ok(cloneOf(cwd) === 'acme/app' ? 'feature-x\n' : 'main\n')
  if (a.startsWith('git rev-parse HEAD')) return ok('abc\n')
  if (a === 'gh repo view --json nameWithOwner --jq .nameWithOwner') {
    const repo = cloneOf(cwd)
    return repo ? ok(`${repo}\n`) : fail('not a git repository')
  }
  if (a.startsWith('gh repo view'))
    return ok(JSON.stringify({ squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true }))
  if (a.startsWith('gh api user')) return ok('me\n')
  if (a.startsWith('gh search')) return fail('the mod must not search GitHub')

  if (a.includes('-R acme/proto') || a.includes('-R acme/pibi')) {
    if (a.includes('-R acme/proto') && a.includes('--author @me')) return ok(JSON.stringify([pr(2, 'me')]))
    return a.startsWith('gh pr view') ? fail('no pull requests found') : ok('[]')
  }

  if (isEmptyRepo && a.startsWith('gh pr')) return a.startsWith('gh pr view') ? fail('none') : ok('[]')
  if (a.startsWith('gh pr view feature-x')) return ok(JSON.stringify(pr(10, 'me')))
  if (a.includes('review-requested:@me'))
    return ok(JSON.stringify([pr(20, 'bob', { statusCheckRollup: red, mergeable: 'CONFLICTING' })]))
  if (a.includes('--author @me')) return ok(JSON.stringify([pr(10, 'me')]))
  if (a.includes('reviewed-by:@me'))
    return ok(
      JSON.stringify([
        pr(30, 'carol', { reviews: myReview('sha30') }), // reviewed at head: done
        pr(31, 'dave', { reviews: myReview('old') }), // new commits since
      ]),
    )
  if (a.startsWith('gh pr view 20'))
    return ok(
      JSON.stringify({
        ...pr(20, 'bob', { statusCheckRollup: red, mergeable: 'CONFLICTING' }),
        body: 'Fixes the thing.',
        url: 'https://github.com/acme/app/pull/20',
        headRefName: 'fix',
        baseRefName: 'main',
        mergeStateStatus: 'DIRTY',
        reviewDecision: 'REVIEW_REQUIRED',
        comments: [{ author: { login: 'bob' }, body: 'Please look', createdAt: '2026-12-01T00:00:00Z' }],
        files: [{ path: 'src/a.ts', additions: 2, deletions: 1 }],
      }),
    )
  if (a.startsWith('gh pr diff 20')) return ok(DIFF)
  if (a.startsWith('gh api graphql'))
    return ok(
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: 'T1',
                    isResolved: false,
                    isOutdated: false,
                    path: 'src/a.ts',
                    line: 2,
                    originalLine: 2,
                    comments: { nodes: [{ author: { login: 'eve' }, body: 'Why 3?', createdAt: '' }] },
                  },
                ],
              },
            },
          },
        },
      }),
    )
  if (a.startsWith('gh pr merge')) return ok('')
  if (a.startsWith('gh pr edit')) return ok('')
  return fail(`unexpected: ${a}`)
}

type Use = { tool: string; input: Record<string, unknown> }

function setup(on: On, cwd: string, uses: Use[] = []) {
  on('command.register', () => ({ value: { command: 'prs' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.messages', () => ({
    value: [{ role: 'assistant', text: '', toolUses: uses.map((u, i) => ({ tool_use_id: `t${i}`, ...u })) }],
  }))
  on('process.run', (_, e) => fakeGh(e.argv, e.init?.cwd))
  on('fs.list', () => ({
    value: [
      { name: '.cache', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'docs', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'protokoll', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'notes.md', kind: 'file', size: 1, mtimeMs: 0, isLink: false },
    ],
  }))
  on('fs.exists', (_, e) => {
    const p = slash(e.path)
    return { value: p.endsWith('/.git') && cloneOf(p.slice(0, -5)) !== undefined }
  })
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: '**Offene Punkte**\n- src/a.ts:2 – Why 3? (@eve)',
      model: 'haiku',
      usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  }))
}

type Drawing = { findAll: (q: { type: 'Button' }) => Promise<readonly { key?: string }[]> }
const keys = async (ui: Drawing) => (await ui.findAll({ type: 'Button' })).map(b => b.key)

test('list, detail, warnings and confirmed merge', async ($, on) => {
  setup(on, '/repo')
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'refresh' })

    const rows = await keys(ui)
    expect(rows).toContain('pr-acme/app-10')
    expect(rows).toContain('pr-acme/app-20')
    expect(rows).toContain('pr-acme/app-31')
    expect(rows).not.toContain('pr-acme/app-30')
    expect(rows.indexOf('pr-acme/app-10')).toBeLessThan(rows.indexOf('pr-acme/app-20'))

    // Detail
    await ui.press({ key: 'pr-acme/app-20' })
    expect(await ui.find({ type: 'Text', text: /Mit main zusammenführen/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Why 3\?/ })).toBeTruthy()

    // GitHub-style merge box: status first, checks fold out
    expect(await ui.find({ type: 'Text', text: /✗ Konflikte/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /✗ test/ })).toBeFalsy()
    await ui.press({ key: 'cell-checks' })
    expect(await ui.find({ type: 'Text', text: /✗ test/ })).toBeTruthy()

    // Description and title are edited in place
    expect(await ui.find({ type: 'Text', text: /Erstellt von/ })).toBeTruthy()
    await ui.press({ key: 'edit-body' })
    calls.length = 0
    await ui.input({ key: 'body-edit', text: 'Neuer Text' })
    expect(calls.find(c => c[2] === 'edit')?.slice(0, 7)).toEqual(['gh', 'pr', 'edit', '20', '-R', 'acme/app', '--body-file'])
    await ui.press({ key: 'edit-title' })
    calls.length = 0
    await ui.input({ key: 'title-edit', text: 'Neuer Titel' })
    expect(calls.find(c => c[2] === 'edit')?.slice(0, 8)).toEqual(['gh', 'pr', 'edit', '20', '-R', 'acme/app', '--title', 'Neuer Titel'])

    // Merge only after confirmation
    calls.length = 0
    await ui.press({ key: 'merge' })
    expect(calls.some(c => c.includes('merge'))).toBe(false)
    expect((await ui.find({ type: 'Button', key: 'confirm-yes' }))?.text).toMatch(/Trotzdem mergen/)
    expect(await ui.find({ type: 'Text', text: /Merge-Konflikte mit main/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /1 Check\(s\) fehlgeschlagen/ })).toBeTruthy()
    await ui.press({ key: 'confirm-yes' })
    const merge = calls.find(c => c[1] === 'pr' && c[2] === 'merge')
    expect(merge?.slice(0, 7)).toEqual(['gh', 'pr', 'merge', '20', '-R', 'acme/app', '--squash'])

    // Diff file expands and line mode offers line buttons
    await ui.press({ key: 'ft-0' })
    await ui.press({ key: 'fl-0' })
    expect(await ui.find({ type: 'Button', key: 'lb-0-3' })).toBeTruthy()

    await ui.press({ key: 'back' })
    await ui.unmount()
  }
})

test('a project folder uses the repository in its subfolder', async ($, on) => {
  setup(on, '/proj')
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  calls.length = 0
  await ui.press({ key: 'refresh' })

  expect(await keys(ui)).toContain('pr-acme/proto-2')
  expect(calls.some(c => c[1] === 'search')).toBe(false)
  await ui.unmount()
})

test('the shared repo a chat worked in counts as one of its repos', async ($, on) => {
  setup(on, '/pibi', [
    { tool: 'Bash', input: { command: 'git -C "C:\\PiBi-build\\proto" status' } },
    { tool: 'Read', input: { file_path: 'C:/PiBi-build/proto/README.md' } },
    // Only named, never worked in: not connected to the chat.
    { tool: 'Bash', input: { command: 'gh pr list -R other/repo && git clone https://github.com/other/repo2' } },
    // An installed plugin's clone, read through a shell: Claude's own folder.
    { tool: 'PowerShell', input: { command: 'Get-Content C:\\Users\\me\\.claude\\plugins\\marketplaces\\sidebar\\hooks\\register.tsx' } },
    { tool: 'Read', input: { file_path: 'C:/Users/me/.claude/plugins/marketplaces/sidebar/README.md' } },
    // Only looked at, never worked in.
    { tool: 'Grep', input: { pattern: 'x', path: 'C:/elsewhere/lib' } },
    { tool: 'Read', input: { file_path: 'C:/elsewhere/lib/index.ts' } },
  ])
  await $.session.start({ cwd: '/pibi', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  calls.length = 0
  await ui.press({ key: 'refresh' })

  expect(await keys(ui)).toContain('pr-acme/proto-2')
  expect(await ui.find({ type: 'Text', text: /2 Repos dieses Chats/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /pr-panel v\d+\.\d+\.\d+/ })).toBeTruthy()
  // Only the chat's own repos are asked for.
  const asked = new Set(calls.flatMap(c => (c.includes('-R') ? [c[c.indexOf('-R') + 1] ?? ''] : [])))
  expect([...asked].sort()).toEqual(['acme/pibi', 'acme/proto'])

  await ui.press({ key: 'pr-acme/proto-2' })
  const view = calls.find(c => c[1] === 'pr' && c[2] === 'view' && c[3] === '2')
  expect(view?.slice(0, 6)).toEqual(['gh', 'pr', 'view', '2', '-R', 'acme/proto'])
  await ui.unmount()
})

test('an empty repo says which repo it looked in', async ($, on) => {
  isEmptyRepo = true
  setup(on, '/repo')
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /Keine offenen PRs für dich in acme\/app/ })).toBeTruthy()
  await ui.unmount()
  isEmptyRepo = false
})
