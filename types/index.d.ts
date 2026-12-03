export type PrPanelCi = 'pass' | 'fail' | 'pending' | 'none'

export type PrPanelReason = 'branch' | 'review' | 'mine' | 'rereview'

export type PrPanelItem = {
  repo: string
  number: number
  title: string
  author: string
  ci: PrPanelCi
  isDraft: boolean
  hasConflict: boolean
  reason: PrPanelReason
}

export type PrPanelList = {
  status: 'idle' | 'loading' | 'ready' | 'error' | 'norepo'
  error?: string
  repo?: string
  branch?: string
  head?: string
  me?: string
  repos: string[]
  items: PrPanelItem[]
  updatedAt?: string
}

export type PrPanelCheck = {
  name: string
  state: 'pass' | 'fail' | 'pending' | 'skip'
  url?: string
}

export type PrPanelComment = { author: string; body: string; at: string }

export type PrPanelThread = {
  id: string
  path: string
  line: number | null
  isResolved: boolean
  isOutdated: boolean
  comments: PrPanelComment[]
}

export type PrPanelFile = {
  path: string
  additions: number
  deletions: number
  patch: string
  isBinary: boolean
}

export type PrPanelReview = { author: string; state: string; body: string; at: string }

export type PrPanelPr = {
  repo: string
  mergeMethods: string[]
  createdAt: string
  number: number
  title: string
  body: string
  author: string
  url: string
  state: string
  isDraft: boolean
  headRefName: string
  baseRefName: string
  headSha: string
  mergeable: string
  mergeState: string
  reviewDecision: string
  ci: PrPanelCi
  checks: PrPanelCheck[]
  comments: PrPanelComment[]
  reviews: PrPanelReview[]
  threads: PrPanelThread[]
  files: PrPanelFile[]
  diffError?: string
}

export type PrPanelDetail = {
  repo: string | null
  number: number | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error?: string
  pr?: PrPanelPr
}

export type PrPanelSummary = {
  key: string
  status: 'idle' | 'loading' | 'ready' | 'error' | 'empty'
  text?: string
}

export type PrPanelLineTarget = {
  path: string
  side: 'LEFT' | 'RIGHT'
  line: number
  text: string
}

export type PrPanelUi = {
  expanded: string[]
  lineMode: string[]
  lineTarget: PrPanelLineTarget | null
  confirm: null | { kind: 'merge' | 'close'; method?: string }
  mergeMethod: string
  showResolved: boolean
  showChecks: boolean
  showApprovals: boolean
  editBody: boolean
  editTitle: boolean
  showChangesForm: boolean
  busy?: string
  flash?: { isOk: boolean; text: string }
  seq: number
}

declare module 'claude-code' {
  interface PluginState {
    'pr-panel': {
      list: Shaped<PrPanelList>
      detail: Shaped<PrPanelDetail>
      summary: Shaped<PrPanelSummary>
      ui: Shaped<PrPanelUi>
    }
  }
}
