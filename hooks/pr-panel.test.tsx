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

const calls: string[][] = []
let isEmptyRepo = false

function fakeGh(argv: readonly string[], cwd?: string) {
  calls.push([...argv, `@${cwd ?? ''}`])
  const a = argv.join(' ')
  if (a.startsWith('git rev-parse --show-toplevel')) return cwd === '/proj' ? fail('not a git repository') : ok(`${cwd}
`)
  if (a.startsWith('git rev-parse --abbrev-ref')) return ok('feature-x\n')
  if (a.startsWith('git rev-parse HEAD')) return ok('abc\n')
  if (a.startsWith('gh repo view'))
    return ok(
      JSON.stringify({
        nameWithOwner: 'acme/app',
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        rebaseMergeAllowed: true,
      }),
    )
  if (a.startsWith('gh api user')) return ok('me\n')
  if (isEmptyRepo && a.startsWith('gh pr')) return ok(a.startsWith('gh pr view') ? '' : '[]')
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
  return fail(`unexpected: ${a}`)
}

test('list, detail, warnings and confirmed merge', async ($, on) => {
  on('command.register', () => ({ value: { command: 'prs' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => fakeGh(e.argv, e.init?.cwd))
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: '**Offene Punkte**\n- src/a.ts:2 – Why 3? (@eve)',
      model: 'haiku',
      usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  }))

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'refresh' })

    const rows = (await ui.findAll({ type: 'Button' })).map(b => b.key)
    expect(rows).toContain('pr-10')
    expect(rows).toContain('pr-20')
    expect(rows).toContain('pr-31')
    expect(rows).not.toContain('pr-30')
    expect(rows.indexOf('pr-10')).toBeLessThan(rows.indexOf('pr-20'))

    // Detail
    await ui.press({ key: 'pr-20' })
    expect((await ui.find({ type: 'Text', text: /Merge-Konflikte/ }))).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /1 fehlgeschlagen/ }))).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /Why 3\?/ }))).toBeTruthy()

    // Merge only after confirmation
    calls.length = 0
    await ui.press({ key: 'merge' })
    expect(calls.some(c => c.includes('merge'))).toBe(false)
    expect((await ui.find({ type: 'Button', key: 'confirm-yes' }))?.text).toMatch(/Trotzdem mergen/)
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


function setup(on: On, cwd: string) {
  on('command.register', () => ({ value: { command: 'prs' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('process.run', (_, e) => fakeGh(e.argv, e.init?.cwd))
  on('fs.list', () => ({
    value: [
      { name: '.cache', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'docs', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'protokoll', kind: 'dir', size: 0, mtimeMs: 0, isLink: false },
      { name: 'notes.md', kind: 'file', size: 1, mtimeMs: 0, isLink: false },
    ],
  }))
  on('fs.exists', (_, e) => ({ value: e.path.split(String.fromCharCode(92)).join('/').endsWith('/proj/protokoll/.git') }))
}

test('a project folder uses the repository in its subfolder', async ($, on) => {
  setup(on, '/proj')
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  calls.length = 0
  await ui.press({ key: 'refresh' })

  const rows = (await ui.findAll({ type: 'Button' })).map(b => b.key)
  expect(rows).toContain('pr-10')
  const branch = calls.find(c => c.join(' ').startsWith('git rev-parse --abbrev-ref'))
  expect(branch?.at(-1)).toBe('@/proj/protokoll')
  // Only the one repository is asked for: no search across GitHub.
  expect(calls.some(c => c[1] === 'search')).toBe(false)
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
