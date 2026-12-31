import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  Alert,
  Box,
  Button,
  Chip,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  List,
  ListItemButton,
  ListItemText,
  MenuItem,
  Paper,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material'
import { createTheme, ThemeProvider } from '@mui/material/styles'
import { Search } from 'lucide-react'
import AssistantPanel from './components/assistant/AssistantPanel'
import ExplorerPanel from './components/explorer/ExplorerPanel'
import EditorPanel from './components/editor/EditorPanel'
import TerminalPanel from './components/terminal/TerminalPanel'
import TitleBar from './components/layout/TitleBar'
import useWorkspace from './hooks/useWorkspace'
import './App.css'

type ThemeMode = 'dark' | 'light'
type AssistantMode = 'ollama' | 'chatgpt'
type EditorPaneState = { id: string; paths: string[]; activePath: string | null; width: number }
type EditorPaneResize = { leftPaneId: string; rightPaneId: string; startX: number; parentWidth: number; leftWidth: number; rightWidth: number }
type PanelPosition = { x: number; y: number }
type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
type PanelResizeState = {
  direction: ResizeDirection
  pointerX: number
  pointerY: number
  startX: number
  startY: number
  startWidth: number
  startHeight: number
}

type StagedPackageView = StagedHandoffPackage

type DiffLineKind = 'context' | 'added' | 'removed' | 'modified' | 'collapsed'
type DiffLine = {
  kind: DiffLineKind
  beforeLineNumber: number | null
  afterLineNumber: number | null
  beforeText: string | null
  afterText: string | null
  hiddenCount?: number
}
type DiffBuildResult = {
  lines: DiffLine[]
  additions: number
  deletions: number
  approximate: boolean
  truncated: boolean
}
type WordSegment = { text: string; changed: boolean }
type WordDiffResult = { before: WordSegment[]; after: WordSegment[] }

const MAX_DIFF_MATRIX_CELLS = 1_500_000
const MAX_DIFF_RENDER_ROWS = 5_000
const MAX_WORD_DIFF_MATRIX_CELLS = 80_000
const DIFF_CONTEXT_LINES = 3

function appendWordSegment(target: WordSegment[], text: string, changed: boolean): void {
  if (!text) return
  const previous = target[target.length - 1]
  if (previous && previous.changed === changed) previous.text += text
  else target.push({ text, changed })
}

function buildWordDiff(beforeText: string, afterText: string): WordDiffResult {
  const tokenize = (value: string) => value.match(/\s+|[A-Za-z0-9_$]+|[^A-Za-z0-9_$\s]/g) ?? []
  const beforeTokens = tokenize(beforeText)
  const afterTokens = tokenize(afterText)
  const cells = (beforeTokens.length + 1) * (afterTokens.length + 1)

  if (cells > MAX_WORD_DIFF_MATRIX_CELLS) {
    return {
      before: beforeTokens.map((text) => ({ text, changed: true })),
      after: afterTokens.map((text) => ({ text, changed: true })),
    }
  }

  const columns = afterTokens.length + 1
  const matrix: Uint32Array[] = new Array(beforeTokens.length + 1)
  matrix[beforeTokens.length] = new Uint32Array(columns)

  for (let i = beforeTokens.length - 1; i >= 0; i -= 1) {
    const row = new Uint32Array(columns)
    const nextRow = matrix[i + 1]
    for (let j = afterTokens.length - 1; j >= 0; j -= 1) {
      row[j] = beforeTokens[i] === afterTokens[j]
        ? nextRow[j + 1] + 1
        : Math.max(nextRow[j], row[j + 1])
    }
    matrix[i] = row
  }

  const before: WordSegment[] = []
  const after: WordSegment[] = []
  let i = 0
  let j = 0

  while (i < beforeTokens.length && j < afterTokens.length) {
    if (beforeTokens[i] === afterTokens[j]) {
      appendWordSegment(before, beforeTokens[i], false)
      appendWordSegment(after, afterTokens[j], false)
      i += 1
      j += 1
    } else if (matrix[i + 1][j] >= matrix[i][j + 1]) {
      appendWordSegment(before, beforeTokens[i], true)
      i += 1
    } else {
      appendWordSegment(after, afterTokens[j], true)
      j += 1
    }
  }

  while (i < beforeTokens.length) {
    appendWordSegment(before, beforeTokens[i], true)
    i += 1
  }
  while (j < afterTokens.length) {
    appendWordSegment(after, afterTokens[j], true)
    j += 1
  }

  return { before, after }
}

function pairReplacementLines(rows: DiffLine[]): DiffLine[] {
  const aligned: DiffLine[] = []
  let index = 0

  while (index < rows.length) {
    if (rows[index].kind === 'context') {
      aligned.push(rows[index])
      index += 1
      continue
    }

    const changeBlock: DiffLine[] = []
    while (index < rows.length && rows[index].kind !== 'context') {
      changeBlock.push(rows[index])
      index += 1
    }

    const removed = changeBlock.filter((row) => row.kind === 'removed')
    const added = changeBlock.filter((row) => row.kind === 'added')
    const pairedCount = Math.min(removed.length, added.length)

    for (let pairIndex = 0; pairIndex < pairedCount; pairIndex += 1) {
      aligned.push({
        kind: 'modified',
        beforeLineNumber: removed[pairIndex].beforeLineNumber,
        afterLineNumber: added[pairIndex].afterLineNumber,
        beforeText: removed[pairIndex].beforeText,
        afterText: added[pairIndex].afterText,
      })
    }

    for (let remaining = pairedCount; remaining < removed.length; remaining += 1) {
      aligned.push(removed[remaining])
    }
    for (let remaining = pairedCount; remaining < added.length; remaining += 1) {
      aligned.push(added[remaining])
    }
  }

  return aligned
}

function collapseUnchangedContext(rows: DiffLine[]): DiffLine[] {
  const changedIndexes = rows
    .map((row, index) => row.kind === 'context' ? -1 : index)
    .filter((index) => index >= 0)

  if (changedIndexes.length === 0) return rows

  const ranges: Array<{ start: number; end: number }> = []
  for (const changedIndex of changedIndexes) {
    const start = Math.max(0, changedIndex - DIFF_CONTEXT_LINES)
    const end = Math.min(rows.length - 1, changedIndex + DIFF_CONTEXT_LINES)
    const previous = ranges[ranges.length - 1]

    if (previous && start <= previous.end + 1) previous.end = Math.max(previous.end, end)
    else ranges.push({ start, end })
  }

  const result: DiffLine[] = []
  let cursor = 0

  for (const range of ranges) {
    const hiddenCount = range.start - cursor
    if (hiddenCount > 0) {
      result.push({
        kind: 'collapsed',
        beforeLineNumber: null,
        afterLineNumber: null,
        beforeText: null,
        afterText: null,
        hiddenCount,
      })
    }

    result.push(...rows.slice(range.start, range.end + 1))
    cursor = range.end + 1
  }

  const trailingHidden = rows.length - cursor
  if (trailingHidden > 0) {
    result.push({
      kind: 'collapsed',
      beforeLineNumber: null,
      afterLineNumber: null,
      beforeText: null,
      afterText: null,
      hiddenCount: trailingHidden,
    })
  }

  return result
}

function buildLineDiff(
  originalContent: string | null,
  proposedContent: string,
): DiffBuildResult {
  const beforeLines = originalContent === null ? [] : originalContent.split(/\r?\n/)
  const afterLines = proposedContent.split(/\r?\n/)
  const rawRows: DiffLine[] = []
  let beforeLineNumber = 1
  let afterLineNumber = 1
  let additions = 0
  let deletions = 0
  let truncated = false

  const pushRow = (kind: 'context' | 'added' | 'removed', beforeText: string | null, afterText: string | null) => {
    if (kind === 'added') additions += 1
    if (kind === 'removed') deletions += 1

    if (rawRows.length < MAX_DIFF_RENDER_ROWS) {
      rawRows.push({
        kind,
        beforeLineNumber: beforeText === null ? null : beforeLineNumber,
        afterLineNumber: afterText === null ? null : afterLineNumber,
        beforeText,
        afterText,
      })
    } else {
      truncated = true
    }

    if (beforeText !== null) beforeLineNumber += 1
    if (afterText !== null) afterLineNumber += 1
  }

  const matrixCells = (beforeLines.length + 1) * (afterLines.length + 1)
  const approximate = matrixCells > MAX_DIFF_MATRIX_CELLS

  if (!approximate) {
    const columns = afterLines.length + 1
    const matrix: Uint32Array[] = new Array(beforeLines.length + 1)
    matrix[beforeLines.length] = new Uint32Array(columns)

    for (let i = beforeLines.length - 1; i >= 0; i -= 1) {
      const row = new Uint32Array(columns)
      const nextRow = matrix[i + 1]
      for (let j = afterLines.length - 1; j >= 0; j -= 1) {
        row[j] = beforeLines[i] === afterLines[j]
          ? nextRow[j + 1] + 1
          : Math.max(nextRow[j], row[j + 1])
      }
      matrix[i] = row
    }

    let i = 0
    let j = 0
    while (i < beforeLines.length && j < afterLines.length) {
      if (beforeLines[i] === afterLines[j]) {
        pushRow('context', beforeLines[i], afterLines[j])
        i += 1
        j += 1
      } else if (matrix[i + 1][j] >= matrix[i][j + 1]) {
        pushRow('removed', beforeLines[i], null)
        i += 1
      } else {
        pushRow('added', null, afterLines[j])
        j += 1
      }
    }
    while (i < beforeLines.length) {
      pushRow('removed', beforeLines[i], null)
      i += 1
    }
    while (j < afterLines.length) {
      pushRow('added', null, afterLines[j])
      j += 1
    }
  } else {
    // Bound memory for very large files. Keep common leading/trailing lines
    // aligned and show the changed middle as a replacement block.
    let prefix = 0
    while (
      prefix < beforeLines.length &&
      prefix < afterLines.length &&
      beforeLines[prefix] === afterLines[prefix]
    ) {
      pushRow('context', beforeLines[prefix], afterLines[prefix])
      prefix += 1
    }

    let suffixCount = 0
    while (
      beforeLines.length - 1 - suffixCount >= prefix &&
      afterLines.length - 1 - suffixCount >= prefix &&
      beforeLines[beforeLines.length - 1 - suffixCount] ===
        afterLines[afterLines.length - 1 - suffixCount]
    ) {
      suffixCount += 1
    }

    const beforeMiddleEnd = beforeLines.length - suffixCount
    const afterMiddleEnd = afterLines.length - suffixCount

    for (let i = prefix; i < beforeMiddleEnd; i += 1) {
      pushRow('removed', beforeLines[i], null)
    }
    for (let j = prefix; j < afterMiddleEnd; j += 1) {
      pushRow('added', null, afterLines[j])
    }
    for (let offset = suffixCount; offset > 0; offset -= 1) {
      pushRow(
        'context',
        beforeLines[beforeLines.length - offset],
        afterLines[afterLines.length - offset],
      )
    }
  }

  const alignedRows = pairReplacementLines(rawRows)
  return {
    lines: collapseUnchangedContext(alignedRows),
    additions,
    deletions,
    approximate,
    truncated,
  }
}

function formatHandoffBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatBackupDate(timestamp: number): string {
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? 'Unknown date' : date.toLocaleString()
}

function formatProjectDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return 'Unknown duration'
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`
  return `${(durationMs / 1000).toFixed(2)} s`
}

function normalizeWorkspacePath(value: string, platform: string): string {
  const normalized = value.replace(/[\\/]+$/, '').replace(/\\/g, '/')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

const HANDOFF_EXAMPLE = JSON.stringify(
  {
    title: 'Create login page',
    summary: 'Add a responsive login page',
    files: [
      {
        path: 'src/Login.tsx',
        action: 'create',
        content: 'export default function Login() { return <main>Login</main> }',
      },
    ],
  },
  null,
  2,
)

const CHATGPT_MIN_WIDTH = 360
const CHATGPT_MIN_HEIGHT = 420
const CHATGPT_MARGIN = 12
const CHATGPT_RESIZE_DIRECTIONS: ResizeDirection[] = [
  'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw',
]

function App() {
  const [theme, setTheme] = useState<ThemeMode>('dark')
  const [toolsPaneOpen, setToolsPaneOpen] = useState(false)
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [globalSearchQuery, setGlobalSearchQuery] = useState('')
  const [globalSearchScope, setGlobalSearchScope] = useState<'all' | 'paths'>('all')
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false)
  const [globalSearchBusy, setGlobalSearchBusy] = useState(false)
  const [globalSearchResults, setGlobalSearchResults] = useState<{
    paths: Array<{ path: string; name: string; type: 'file' | 'directory' }>
    content: Array<{ path: string; line: number; content: string; contentTruncated: boolean }>
  }>({ paths: [], content: [] })
  const globalSearchRef = useRef<HTMLInputElement | null>(null)
  const searchFromExplorerRef = useRef(false)
  const [approvedTerminalCommand, setApprovedTerminalCommand] = useState<string | null>(null)
  const [toolActivity, setToolActivity] = useState<string[]>([])
  const [ollamaToolStatus, setOllamaToolStatus] = useState('Checking…')
  const [editorPanes, setEditorPanes] = useState<EditorPaneState[]>([
    { id: 'editor-pane-1', paths: [], activePath: null, width: 100 },
  ])
  const [focusedEditorPaneId, setFocusedEditorPaneId] = useState('editor-pane-1')
  const editorPaneResizeRef = useRef<EditorPaneResize | null>(null)
  const [message, setMessage] = useState('')
  const [assistantMode, setAssistantMode] = useState<AssistantMode>('ollama')
  const [handoffOpen, setHandoffOpen] = useState(false)
  const [handoffJson, setHandoffJson] = useState(HANDOFF_EXAMPLE)
  const [handoffBusy, setHandoffBusy] = useState(false)
  const handoffApplyInFlightRef = useRef(false)
  const [handoffError, setHandoffError] = useState('')
  const [handoffNotice, setHandoffNotice] = useState('')
  const [stagedPackage, setStagedPackage] = useState<StagedPackageView | null>(null)
  const pendingGPTTerminalAfterApplyRef = useRef<(() => void) | null>(null)
  const [handoffApplyResult, setHandoffApplyResult] = useState<HandoffApplyResult | null>(null)
  const [backupManagerOpen, setBackupManagerOpen] = useState(false)
  const [backupPackages, setBackupPackages] = useState<HandoffBackupSummary[]>([])
  const [backupLoading, setBackupLoading] = useState(false)
  const [backupError, setBackupError] = useState('')
  const [selectedBackupPackageId, setSelectedBackupPackageId] = useState<string | null>(null)
  const [selectedBackupFilePath, setSelectedBackupFilePath] = useState<string | null>(null)
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [restoreError, setRestoreError] = useState('')
  const [restoreNotice, setRestoreNotice] = useState('')
  const [restoreResult, setRestoreResult] = useState<HandoffRestoreResult | null>(null)
  const [diffPreviewOpen, setDiffPreviewOpen] = useState(false)
  const [diffPreviewLoading, setDiffPreviewLoading] = useState(false)
  const [diffPreviewError, setDiffPreviewError] = useState('')
  const [diffPreview, setDiffPreview] = useState<HandoffDiffPreview | null>(null)
  const [selectedDiffFilePath, setSelectedDiffFilePath] = useState<string | null>(null)
  const [reviewedDiffFiles, setReviewedDiffFiles] = useState<Set<string>>(new Set())
  const [testRunnerOpen, setTestRunnerOpen] = useState(false)
  const [testInspection, setTestInspection] = useState<ProjectTestInspection | null>(null)
  const [testInspectionLoading, setTestInspectionLoading] = useState(false)
  const [testInspectionError, setTestInspectionError] = useState('')
  const [selectedTestPlanId, setSelectedTestPlanId] = useState<string | null>(null)
  const [testRunConfirmOpen, setTestRunConfirmOpen] = useState(false)
  const [testRunBusy, setTestRunBusy] = useState(false)
  const [testRunError, setTestRunError] = useState('')
  const [testRunResult, setTestRunResult] = useState<ProjectTestRunResult | null>(null)
  const [projectScanOpen, setProjectScanOpen] = useState(false)
  const [projectScanLoading, setProjectScanLoading] = useState(false)
  const [projectScanError, setProjectScanError] = useState('')
  const [projectScanResult, setProjectScanResult] = useState<ProjectIntelligenceScanResult | null>(null)
  const [symbolIndexOpen, setSymbolIndexOpen] = useState(false)
  const [symbolIndexLoading, setSymbolIndexLoading] = useState(false)
  const [symbolIndexError, setSymbolIndexError] = useState('')
  const [symbolIndexResult, setSymbolIndexResult] = useState<ProjectSymbolIndexResult | null>(null)
  const [symbolIndexQuery, setSymbolIndexQuery] = useState('')
  const [symbolIndexView, setSymbolIndexView] = useState<'symbols' | 'imports'>('symbols')
  const [dependencyGraphOpen, setDependencyGraphOpen] = useState(false)
  const [dependencyGraphLoading, setDependencyGraphLoading] = useState(false)
  const [dependencyGraphError, setDependencyGraphError] = useState('')
  const [dependencyGraphResult, setDependencyGraphResult] = useState<ProjectDependencyGraphResult | null>(null)
  const [dependencyGraphQuery, setDependencyGraphQuery] = useState('')
  const [dependencyGraphView, setDependencyGraphView] = useState<'nodes' | 'edges' | 'unresolved'>('nodes')
  const [projectMemoryOpen, setProjectMemoryOpen] = useState(false)
  const [projectMemoryLoading, setProjectMemoryLoading] = useState(false)
  const [projectMemorySaving, setProjectMemorySaving] = useState(false)
  const [projectMemoryDeleting, setProjectMemoryDeleting] = useState(false)
  const [projectMemoryError, setProjectMemoryError] = useState('')
  const [projectMemoryNotice, setProjectMemoryNotice] = useState('')
  const [projectMemoryResult, setProjectMemoryResult] = useState<ProjectMemoryResult | null>(null)
  const [projectMemoryQuery, setProjectMemoryQuery] = useState('')
  const [projectMemoryCategory, setProjectMemoryCategory] = useState<ProjectMemoryCategory>('note')
  const [projectMemoryTitle, setProjectMemoryTitle] = useState('')
  const [projectMemoryContent, setProjectMemoryContent] = useState('')
  const [editingProjectMemoryId, setEditingProjectMemoryId] = useState<string | null>(null)
  const [projectMemoryDeleteTarget, setProjectMemoryDeleteTarget] = useState<ProjectMemoryRecord | null>(null)
  const [contextRetrievalOpen, setContextRetrievalOpen] = useState(false)
  const [contextRetrievalQuery, setContextRetrievalQuery] = useState('')
  const [contextRetrievalLoading, setContextRetrievalLoading] = useState(false)
  const [contextRetrievalError, setContextRetrievalError] = useState('')
  const [contextRetrievalResult, setContextRetrievalResult] = useState<ProjectContextPackage | null>(null)
  const [chatGPTError, setChatGPTError] = useState('')
  const chatGPTContentRef = useRef<HTMLDivElement | null>(null)
  const [chatGPTPosition, setChatGPTPosition] = useState<PanelPosition>({
    x: Math.max(CHATGPT_MARGIN, window.innerWidth - 504),
    y: Math.max(CHATGPT_MARGIN, window.innerHeight - 804),
  })
  const [chatGPTSize, setChatGPTSize] = useState({
    width: Math.min(480, window.innerWidth - CHATGPT_MARGIN * 2),
    height: Math.min(780, window.innerHeight - 100),
  })
  const chatGPTDragRef = useRef<{
    pointerX: number
    pointerY: number
    startX: number
    startY: number
  } | null>(null)
  const chatGPTResizeRef = useRef<PanelResizeState | null>(null)

  const {
    workspacePath,
    workspaceEntries,
    expandedPaths,
    directoryEntries,
    loadingDirectories,
    workspaceError,
    activeFilePath,
    openTabs,
    setActiveFilePath,
    setOpenTabs,
    handleOpenProject,
    handleOpenFile,
    handleSaveFile,
    handleCloseTab,
    toggleDirectory,
    refreshWorkspace,
  } = useWorkspace()

  const openProjectInApp = async () => {
    const openedPath = await handleOpenProject()
    if (!openedPath) return
    setEditorPanes([{ id: 'editor-pane-1', paths: [], activePath: null, width: 100 }])
    setFocusedEditorPaneId('editor-pane-1')
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.key === '`') {
        event.preventDefault()
        setTerminalOpen((value) => !value)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const openFileInPane = async (entry: { name: string; type: 'directory' | 'file' | 'other'; path: string }, paneId = focusedEditorPaneId) => {
    if (entry.type !== 'file') return
    await handleOpenFile(entry)
    setEditorPanes((current) => current.map((pane) => pane.id === paneId
      ? { ...pane, paths: pane.paths.includes(entry.path) ? pane.paths : [...pane.paths, entry.path], activePath: entry.path }
      : pane))
    setActiveFilePath(entry.path)
    setFocusedEditorPaneId(paneId)
  }

  const closeEditorTab = (path: string, paneId: string) => {
    if (!handleCloseTab(path)) return
    setEditorPanes((current) => current.map((pane) => {
      if (pane.id !== paneId) return { ...pane, paths: pane.paths.filter((item) => item !== path) }
      const paths = pane.paths.filter((item) => item !== path)
      return { ...pane, paths, activePath: pane.activePath === path ? (paths[0] ?? null) : pane.activePath }
    }))
  }

  const addEditorSplit = (paneId: string) => {
    if (editorPanes.length >= 3) return
    const newPaneId = `editor-pane-${Date.now()}`
    setFocusedEditorPaneId(newPaneId)
    setEditorPanes((current) => {
      if (current.length >= 3) return current
      const source = current.find((pane) => pane.id === paneId)
      const width = 100 / (current.length + 1)
      return [
        ...current.map((pane) => ({ ...pane, width })),
        { id: newPaneId, paths: source?.activePath ? [source.activePath] : [], activePath: source?.activePath ?? null, width },
      ]
    })
  }

  const resizeEditorSplit = (event: ReactPointerEvent<HTMLDivElement>, leftPane: EditorPaneState, rightPane: EditorPaneState) => {
    const parentWidth = event.currentTarget.parentElement?.getBoundingClientRect().width ?? 0
    if (!parentWidth) return
    event.preventDefault()
    editorPaneResizeRef.current = {
      leftPaneId: leftPane.id,
      rightPaneId: rightPane.id,
      startX: event.clientX,
      parentWidth,
      leftWidth: leftPane.width,
      rightWidth: rightPane.width,
    }
  }

  const dark = theme === 'dark'
  const hasUnsavedTabs = openTabs.some((tab) => tab.content !== tab.savedContent)
  const selectedBackupPackage =
    backupPackages.find((backup) => backup.packageId === selectedBackupPackageId) ?? null
  const selectedBackupFile =
    selectedBackupPackage?.files.find((file) => file.path === selectedBackupFilePath) ?? null
  const selectedBackupMatchesWorkspace = Boolean(
    selectedBackupPackage &&
    workspacePath &&
    normalizeWorkspacePath(selectedBackupPackage.workspaceRoot, window.electronAPI.platform) ===
      normalizeWorkspacePath(workspacePath, window.electronAPI.platform),
  )

  const selectedDiffFile =
    diffPreview?.files.find((file) => file.path === selectedDiffFilePath) ?? null
  const selectedTestScript =
    testInspection?.scripts.find((script) => script.planId === selectedTestPlanId) ?? null
  const selectedFileDiff = useMemo(
    () => selectedDiffFile
      ? buildLineDiff(selectedDiffFile.originalContent, selectedDiffFile.proposedContent)
      : null,
    [selectedDiffFile],
  )

  useEffect(() => {
    let cancelled = false
    void window.electronAPI.ollama.getStatus().then((status) => {
      if (cancelled) return
      setOllamaToolStatus(status.connected ? 'Ready' : 'Unavailable')
    }).catch(() => {
      if (!cancelled) setOllamaToolStatus('Unavailable')
    })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const resize = editorPaneResizeRef.current
      if (!resize) return
      const delta = ((event.clientX - resize.startX) / resize.parentWidth) * 100
      const pairWidth = resize.leftWidth + resize.rightWidth
      const leftWidth = Math.max(20, Math.min(pairWidth - 20, resize.leftWidth + delta))
      const rightWidth = pairWidth - leftWidth
      setEditorPanes((current) => current.map((pane) =>
        pane.id === resize.leftPaneId
          ? { ...pane, width: leftWidth }
          : pane.id === resize.rightPaneId
            ? { ...pane, width: rightWidth }
            : pane,
      ))
    }
    const handlePointerUp = () => { editorPaneResizeRef.current = null }
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
    }
  }, [])

  const recordToolActivity = useCallback((description: string) => {
    setToolActivity((current) => [`${new Date().toLocaleTimeString()} · ${description}`, ...current].slice(0, 12))
  }, [])
  const handleTerminalCommandHandled = useCallback(() => setApprovedTerminalCommand(null), [])

  useEffect(() => {
    const query = globalSearchQuery.trim()
    if (!globalSearchOpen || !workspacePath || query.length < 1) return
    let cancelled = false
    const timer = window.setTimeout(async () => {
      setGlobalSearchBusy(true)
      try {
        const [pathResults, contentResults] = await Promise.all([
          window.electronAPI.workspace.findPaths(query, 40),
          globalSearchScope === 'all' && query.length >= 2
            ? window.electronAPI.workspace.search(query, 40)
            : Promise.resolve({ matches: [] as Array<{ path: string; line: number; content: string; contentTruncated: boolean }> }),
        ])
        if (!cancelled) setGlobalSearchResults({ paths: pathResults.matches, content: contentResults.matches })
      } catch (error) {
        if (!cancelled) {
          setGlobalSearchResults({ paths: [], content: [] })
          recordToolActivity(`Workspace search failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      } finally {
        if (!cancelled) setGlobalSearchBusy(false)
      }
    }, 280)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [globalSearchQuery, globalSearchOpen, globalSearchScope, workspacePath, recordToolActivity])

  const focusWorkspaceSearch = (scope: 'all' | 'paths' = 'all') => {
    searchFromExplorerRef.current = true
    setGlobalSearchScope(scope)
    setGlobalSearchOpen(true)
    requestAnimationFrame(() => globalSearchRef.current?.focus())
  }
  const reviewedDiffCount = diffPreview?.files.filter((file) => reviewedDiffFiles.has(file.path)).length ?? 0
  const allDiffFilesReviewed = Boolean(
    diffPreview && diffPreview.files.length > 0 && reviewedDiffCount === diffPreview.files.length,
  )
  const filteredProjectSymbols = useMemo(() => {
    if (!symbolIndexResult) return []
    const query = symbolIndexQuery.trim().toLowerCase()
    if (!query) return symbolIndexResult.symbols
    return symbolIndexResult.symbols.filter((symbol) =>
      [symbol.name, symbol.path, symbol.kind, symbol.containerName ?? '', symbol.detail ?? '']
        .some((value) => value.toLowerCase().includes(query)),
    )
  }, [symbolIndexResult, symbolIndexQuery])
  const filteredProjectImports = useMemo(() => {
    if (!symbolIndexResult) return []
    const query = symbolIndexQuery.trim().toLowerCase()
    if (!query) return symbolIndexResult.imports
    return symbolIndexResult.imports.filter((entry) =>
      [entry.path, entry.moduleSpecifier, ...entry.names]
        .some((value) => value.toLowerCase().includes(query)),
    )
  }, [symbolIndexResult, symbolIndexQuery])

  const filteredDependencyNodes = useMemo(() => {
    if (!dependencyGraphResult) return []
    const query = dependencyGraphQuery.trim().toLowerCase()
    if (!query) return dependencyGraphResult.nodes
    return dependencyGraphResult.nodes.filter((node) =>
      [node.label, node.kind, node.path ?? '', node.language ?? '']
        .some((value) => value.toLowerCase().includes(query)),
    )
  }, [dependencyGraphResult, dependencyGraphQuery])

  const filteredDependencyEdges = useMemo(() => {
    if (!dependencyGraphResult) return []
    const query = dependencyGraphQuery.trim().toLowerCase()
    if (!query) return dependencyGraphResult.edges
    const nodeLabels = new Map(dependencyGraphResult.nodes.map((node) => [node.id, node.label]))
    return dependencyGraphResult.edges.filter((edge) =>
      [
        edge.moduleSpecifier,
        edge.source,
        edge.target,
        nodeLabels.get(edge.source) ?? '',
        nodeLabels.get(edge.target) ?? '',
      ].some((value) => value.toLowerCase().includes(query)),
    )
  }, [dependencyGraphResult, dependencyGraphQuery])

  const filteredUnresolvedImports = useMemo(() => {
    if (!dependencyGraphResult) return []
    const query = dependencyGraphQuery.trim().toLowerCase()
    if (!query) return dependencyGraphResult.unresolved
    return dependencyGraphResult.unresolved.filter((entry) =>
      [entry.sourcePath, entry.moduleSpecifier, String(entry.line)]
        .some((value) => value.toLowerCase().includes(query)),
    )
  }, [dependencyGraphResult, dependencyGraphQuery])

  const filteredProjectMemoryRecords = useMemo(() => {
    if (!projectMemoryResult) return []
    const query = projectMemoryQuery.trim().toLowerCase()
    if (!query) return projectMemoryResult.records
    return projectMemoryResult.records.filter((record) =>
      [record.title, record.content, record.category, record.source]
        .some((value) => value.toLowerCase().includes(query)),
    )
  }, [projectMemoryResult, projectMemoryQuery])

  const clampChatGPTPosition = useCallback((
    x: number,
    y: number,
    width = chatGPTSize.width,
    height = chatGPTSize.height,
  ): PanelPosition => ({
    x: Math.max(CHATGPT_MARGIN, Math.min(x, window.innerWidth - width - CHATGPT_MARGIN)),
    y: Math.max(CHATGPT_MARGIN, Math.min(y, window.innerHeight - height - CHATGPT_MARGIN)),
  }), [chatGPTSize.width, chatGPTSize.height])

  const handleChatGPTDragStart = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return
    event.preventDefault()
    chatGPTDragRef.current = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      startX: chatGPTPosition.x,
      startY: chatGPTPosition.y,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleChatGPTDragMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = chatGPTDragRef.current
    if (!drag) return
    setChatGPTPosition(
      clampChatGPTPosition(
        drag.startX + event.clientX - drag.pointerX,
        drag.startY + event.clientY - drag.pointerY,
      ),
    )
  }

  const endChatGPTDrag = () => {
    chatGPTDragRef.current = null
  }

  const handleChatGPTResizeStart = (
    event: React.PointerEvent<HTMLDivElement>,
    direction: ResizeDirection,
  ) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    chatGPTResizeRef.current = {
      direction,
      pointerX: event.clientX,
      pointerY: event.clientY,
      startX: chatGPTPosition.x,
      startY: chatGPTPosition.y,
      startWidth: chatGPTSize.width,
      startHeight: chatGPTSize.height,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleChatGPTResizeMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const resize = chatGPTResizeRef.current
    if (!resize) return

    const dx = event.clientX - resize.pointerX
    const dy = event.clientY - resize.pointerY
    const west = resize.direction.includes('w')
    const north = resize.direction.includes('n')
    const east = resize.direction.includes('e')
    const south = resize.direction.includes('s')

    let width = resize.startWidth
    let height = resize.startHeight
    let x = resize.startX
    let y = resize.startY

    if (east) width = Math.max(CHATGPT_MIN_WIDTH, resize.startWidth + dx)
    if (south) height = Math.max(CHATGPT_MIN_HEIGHT, resize.startHeight + dy)
    if (west) {
      width = Math.max(CHATGPT_MIN_WIDTH, resize.startWidth - dx)
      x = resize.startX + resize.startWidth - width
    }
    if (north) {
      height = Math.max(CHATGPT_MIN_HEIGHT, resize.startHeight - dy)
      y = resize.startY + resize.startHeight - height
    }

    width = Math.min(width, window.innerWidth - CHATGPT_MARGIN * 2)
    height = Math.min(height, window.innerHeight - CHATGPT_MARGIN * 2)
    x = Math.max(CHATGPT_MARGIN, Math.min(x, window.innerWidth - width - CHATGPT_MARGIN))
    y = Math.max(CHATGPT_MARGIN, Math.min(y, window.innerHeight - height - CHATGPT_MARGIN))

    setChatGPTSize({ width, height })
    setChatGPTPosition({ x, y })
  }

  const endChatGPTResize = () => {
    chatGPTResizeRef.current = null
  }

  useEffect(() => {
    const handleWindowResize = () => {
      setChatGPTSize((current) => ({
        width: Math.min(current.width, window.innerWidth - CHATGPT_MARGIN * 2),
        height: Math.min(current.height, window.innerHeight - CHATGPT_MARGIN * 2),
      }))
      setChatGPTPosition((current) =>
        clampChatGPTPosition(current.x, current.y),
      )
    }
    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [clampChatGPTPosition])

  const handleStageHandoff = async () => {
    if (!workspacePath || handoffBusy || stagedPackage) return

    setHandoffBusy(true)
    setHandoffError('')
    setHandoffNotice('')
    setHandoffApplyResult(null)

    try {
      const parsedPackage = JSON.parse(handoffJson) as HandoffPackageInput
      const result = await window.electronAPI.handoff.stage(parsedPackage)

      if (!result.id) {
        throw new Error('The staging service returned an invalid package identifier.')
      }

      setStagedPackage(result)
      setReviewedDiffFiles(new Set())
      setHandoffNotice('Package staged successfully. No workspace files were changed.')
    } catch (error) {
      setHandoffError(
        error instanceof Error ? error.message : 'Unable to stage this handoff package.',
      )
    } finally {
      setHandoffBusy(false)
    }
  }

  const handleStageGPTProposal = useCallback(async (proposal: HandoffPackageInput, afterApply?: () => void) => {
    if (!workspacePath) throw new Error('Select a workspace before staging GPT changes.')
    if (handoffBusy) throw new Error('Another file review is already being prepared. Wait for it to finish.')
    if (stagedPackage) {
      setHandoffOpen(true)
      throw new Error('A proposal is already awaiting review. Review, apply, or discard it before staging another proposal.')
    }
    setHandoffBusy(true)
    setHandoffError('')
    setHandoffNotice('')
    setHandoffApplyResult(null)
    try {
      const result = await window.electronAPI.handoff.stage(proposal)
      if (!result.id) throw new Error('The staging service returned an invalid package identifier.')
      setStagedPackage(result)
      setReviewedDiffFiles(new Set())
      setHandoffJson(JSON.stringify(proposal, null, 2))
      setHandoffNotice('GPT proposal staged successfully. No workspace files were changed.')
      pendingGPTTerminalAfterApplyRef.current = afterApply ?? null
      setHandoffOpen(true)
    } finally {
      setHandoffBusy(false)
    }
  }, [handoffBusy, stagedPackage, workspacePath])

  const handleOpenDiffPreview = async () => {
    if (!stagedPackage || handoffBusy || diffPreviewLoading) return

    setHandoffOpen(false)
    setDiffPreviewOpen(true)
    setDiffPreviewLoading(true)
    setDiffPreviewError('')
    setDiffPreview(null)

    try {
      const preview = await window.electronAPI.handoff.preview(stagedPackage.id)
      setDiffPreview(preview)
      setSelectedDiffFilePath((currentPath) =>
        preview.files.some((file) => file.path === currentPath)
          ? currentPath
          : preview.files[0]?.path ?? null,
      )
    } catch (error) {
      setDiffPreviewError(
        error instanceof Error
          ? error.message
          : 'Unable to generate the code diff. Stage the package again if the workspace changed.',
      )
    } finally {
      setDiffPreviewLoading(false)
    }
  }

  const handleToggleDiffFileReviewed = (filePath: string) => {
    setReviewedDiffFiles((current) => {
      const next = new Set(current)
      if (next.has(filePath)) next.delete(filePath)
      else next.add(filePath)
      return next
    })
  }

  const handleDiscardHandoff = async () => {
    if (!stagedPackage || handoffBusy) return

    setHandoffBusy(true)
    setHandoffError('')
    setHandoffNotice('')

    try {
      const result = await window.electronAPI.handoff.discard(stagedPackage.id)
      setStagedPackage(null)
      pendingGPTTerminalAfterApplyRef.current = null
      setReviewedDiffFiles(new Set())
      setDiffPreview(null)
      setDiffPreviewOpen(false)
      setHandoffNotice(
        result.discarded
          ? 'Staged package discarded. No workspace files were changed.'
          : 'The staged package was already unavailable and has been removed from this review.',
      )
    } catch (error) {
      setHandoffError(
        error instanceof Error ? error.message : 'Unable to discard the staged package.',
      )
    } finally {
      setHandoffBusy(false)
    }
  }

  const handleApplyHandoff = async () => {
    if (!stagedPackage || handoffBusy || handoffApplyInFlightRef.current || hasUnsavedTabs) return

    handoffApplyInFlightRef.current = true
    setHandoffBusy(true)
    setHandoffError('')
    setHandoffNotice('')

    try {
      const result = await window.electronAPI.handoff.apply(stagedPackage.id)
      if (!result.applied) {
        throw new Error('The application service did not confirm the file changes.')
      }

      setHandoffApplyResult(result)
      setStagedPackage(null)
      setReviewedDiffFiles(new Set())
      setDiffPreview(null)
      setDiffPreviewOpen(false)

      // Reflect newly created/updated files in the Explorer and reload any
      // clean editor tabs whose contents changed during the handoff.
      await refreshWorkspace()

      setHandoffNotice(`Successfully applied ${result.filesApplied} file(s).`)
      const afterApply = pendingGPTTerminalAfterApplyRef.current
      pendingGPTTerminalAfterApplyRef.current = null
      afterApply?.()
    } catch (error) {
      setHandoffError(
        error instanceof Error
          ? error.message
          : 'Unable to apply the staged package. The package remains available for review.',
      )
    } finally {
      handoffApplyInFlightRef.current = false
      setHandoffBusy(false)
    }
  }

  const loadHandoffBackups = async () => {
    setBackupLoading(true)
    setBackupError('')

    try {
      const backups = await window.electronAPI.handoff.listBackups()
      setBackupPackages(backups)

      const nextPackage =
        backups.find((backup) => backup.packageId === selectedBackupPackageId) ??
        backups[0] ??
        null

      setSelectedBackupPackageId(nextPackage?.packageId ?? null)
      setSelectedBackupFilePath((currentPath) =>
        nextPackage?.files.some((file) => file.path === currentPath)
          ? currentPath
          : nextPackage?.files[0]?.path ?? null,
      )
    } catch (error) {
      setBackupError(
        error instanceof Error ? error.message : 'Unable to load handoff backups.',
      )
    } finally {
      setBackupLoading(false)
    }
  }

  const handleOpenBackupManager = () => {
    setRestoreError('')
    setRestoreNotice('')
    setRestoreResult(null)
    setBackupManagerOpen(true)
    void loadHandoffBackups()
  }

  const handleSelectBackupPackage = (backup: HandoffBackupSummary) => {
    setSelectedBackupPackageId(backup.packageId)
    setSelectedBackupFilePath(backup.files[0]?.path ?? null)
    setRestoreError('')
    setRestoreNotice('')
    setRestoreResult(null)
  }

  const handleRestoreBackup = async () => {
    if (!selectedBackupPackage || !selectedBackupFile || restoreBusy || hasUnsavedTabs) {
      return
    }

    setRestoreConfirmOpen(false)
    setRestoreBusy(true)
    setRestoreError('')
    setRestoreNotice('')
    setRestoreResult(null)

    try {
      const result = await window.electronAPI.handoff.restore(
        selectedBackupPackage.packageId,
        selectedBackupFile.path,
      )

      setRestoreResult(result)
      setRestoreNotice(
        `Restored ${result.path} (${formatHandoffBytes(result.bytesRestored)}).`,
      )

      try {
        await refreshWorkspace()
      } catch (refreshError) {
        setRestoreError(
          `The file was restored, but the Explorer could not refresh: ${
            refreshError instanceof Error ? refreshError.message : 'Unknown refresh error.'
          }`,
        )
      }
    } catch (error) {
      setRestoreError(
        error instanceof Error ? error.message : 'Unable to restore the selected backup.',
      )
    } finally {
      setRestoreBusy(false)
    }
  }

  const inspectProjectScripts = async (preferredScriptName?: ProjectTestScriptName) => {
    if (!workspacePath) {
      setTestInspection(null)
      setSelectedTestPlanId(null)
      setTestInspectionError('Open a workspace before inspecting project scripts.')
      return
    }

    setTestInspectionLoading(true)
    setTestInspectionError('')
    setTestRunError('')

    try {
      const inspection = await window.electronAPI.testRunner.inspect()
      setTestInspection(inspection)
      setSelectedTestPlanId((currentPlanId) => {
        const preferred = preferredScriptName
          ? inspection.scripts.find((script) => script.name === preferredScriptName)
          : undefined
        if (preferred) return preferred.planId

        const existing = inspection.scripts.find((script) => script.planId === currentPlanId)
        return existing?.planId ?? inspection.scripts[0]?.planId ?? null
      })
    } catch (error) {
      setTestInspection(null)
      setSelectedTestPlanId(null)
      setTestInspectionError(
        error instanceof Error ? error.message : 'Unable to inspect project scripts.',
      )
    } finally {
      setTestInspectionLoading(false)
    }
  }

  const handleOpenTestRunner = () => {
    setTestRunnerOpen(true)
    setTestRunError('')
    setTestRunResult(null)
    setTestInspectionError('')
    void inspectProjectScripts()
  }

  const scanProject = async () => {
    if (!workspacePath || projectScanLoading) {
      if (!workspacePath) setProjectScanError('Open a workspace in Explorer before scanning it.')
      return
    }

    setProjectScanLoading(true)
    setProjectScanError('')
    setProjectScanResult(null)

    try {
      const result = await window.electronAPI.projectIntelligence.scan()
      setProjectScanResult(result)
    } catch (error) {
      setProjectScanError(
        error instanceof Error ? error.message : 'Unable to scan the selected workspace.',
      )
    } finally {
      setProjectScanLoading(false)
    }
  }

  const handleOpenProjectScanner = () => {
    setProjectScanOpen(true)
    setProjectScanError('')
    setProjectScanResult(null)
    void scanProject()
  }

  const indexProjectSymbols = async () => {
    if (!workspacePath || symbolIndexLoading) {
      if (!workspacePath) setSymbolIndexError('Open a workspace in Explorer before indexing symbols.')
      return
    }

    setSymbolIndexLoading(true)
    setSymbolIndexError('')
    setSymbolIndexResult(null)
    setSymbolIndexQuery('')

    try {
      const result = await window.electronAPI.projectIntelligence.indexSymbols()
      setSymbolIndexResult(result)
    } catch (error) {
      setSymbolIndexError(
        error instanceof Error ? error.message : 'Unable to index project symbols.',
      )
    } finally {
      setSymbolIndexLoading(false)
    }
  }

  const handleOpenSymbolIndex = () => {
    setSymbolIndexOpen(true)
    setSymbolIndexView('symbols')
    setSymbolIndexQuery('')
    setSymbolIndexError('')
    setSymbolIndexResult(null)
    void indexProjectSymbols()
  }

  const buildDependencyGraph = async () => {
    if (!workspacePath || dependencyGraphLoading) {
      if (!workspacePath) setDependencyGraphError('Open a workspace in Explorer before building its dependency graph.')
      return
    }

    setDependencyGraphLoading(true)
    setDependencyGraphError('')
    setDependencyGraphResult(null)
    setDependencyGraphQuery('')

    try {
      const result = await window.electronAPI.projectIntelligence.buildDependencyGraph()
      setDependencyGraphResult(result)
    } catch (error) {
      setDependencyGraphError(
        error instanceof Error ? error.message : 'Unable to build the project dependency graph.',
      )
    } finally {
      setDependencyGraphLoading(false)
    }
  }

  const handleOpenDependencyGraph = () => {
    setDependencyGraphOpen(true)
    setDependencyGraphView('nodes')
    setDependencyGraphQuery('')
    setDependencyGraphError('')
    setDependencyGraphResult(null)
    void buildDependencyGraph()
  }

  const handleRunSelectedScript = async () => {
    if (!selectedTestScript || testRunBusy) return

    const selectedScriptName = selectedTestScript.name
    const selectedPlanId = selectedTestScript.planId
    setTestRunConfirmOpen(false)
    setTestRunBusy(true)
    setTestRunError('')
    setTestRunResult(null)

    try {
      const result = await window.electronAPI.testRunner.run(selectedPlanId)
      setTestRunResult(result)

      // Each inspection plan is single-use. Refresh the script list after the
      // run so a later execution requires a fresh review and approval.
      try {
        const refreshedInspection = await window.electronAPI.testRunner.inspect()
        setTestInspection(refreshedInspection)
        const sameScript = refreshedInspection.scripts.find(
          (script) => script.name === selectedScriptName,
        )
        setSelectedTestPlanId(sameScript?.planId ?? refreshedInspection.scripts[0]?.planId ?? null)
      } catch (refreshError) {
        setTestInspection(null)
        setSelectedTestPlanId(null)
        setTestInspectionError(
          refreshError instanceof Error
            ? `The run finished, but the script list could not be refreshed: ${refreshError.message}`
            : 'The run finished, but the script list could not be refreshed.',
        )
      }
    } catch (error) {
      setTestRunError(
        error instanceof Error ? error.message : 'The selected project script could not be run.',
      )
    } finally {
      setTestRunBusy(false)
    }
  }

  const loadProjectMemory = async () => {
    if (!workspacePath || projectMemoryLoading) {
      if (!workspacePath) setProjectMemoryError('Open a workspace in Explorer before accessing project memory.')
      return
    }

    setProjectMemoryLoading(true)
    setProjectMemoryError('')
    setProjectMemoryNotice('')

    try {
      const result = await window.electronAPI.projectIntelligence.getMemory()
      setProjectMemoryResult(result)
    } catch (error) {
      setProjectMemoryError(
        error instanceof Error ? error.message : 'Unable to load persistent project memory.',
      )
    } finally {
      setProjectMemoryLoading(false)
    }
  }

  const handleOpenProjectMemory = () => {
    setProjectMemoryOpen(true)
    setProjectMemoryError('')
    setProjectMemoryNotice('')
    setProjectMemoryQuery('')
    setEditingProjectMemoryId(null)
    setProjectMemoryCategory('note')
    setProjectMemoryTitle('')
    setProjectMemoryContent('')
    void loadProjectMemory()
  }

  const handleEditProjectMemory = (record: ProjectMemoryRecord) => {
    setEditingProjectMemoryId(record.id)
    setProjectMemoryCategory(record.category)
    setProjectMemoryTitle(record.title)
    setProjectMemoryContent(record.content)
    setProjectMemoryError('')
    setProjectMemoryNotice('')
  }

  const handleCancelProjectMemoryEdit = () => {
    setEditingProjectMemoryId(null)
    setProjectMemoryCategory('note')
    setProjectMemoryTitle('')
    setProjectMemoryContent('')
    setProjectMemoryError('')
    setProjectMemoryNotice('')
  }

  const handleSaveProjectMemory = async () => {
    if (!workspacePath || projectMemorySaving) return

    if (!projectMemoryTitle.trim() || !projectMemoryContent.trim()) {
      setProjectMemoryError('Enter both a title and memory content before saving.')
      return
    }

    if (projectMemoryTitle.trim().length > 160 || projectMemoryContent.trim().length > 20000) {
      setProjectMemoryError('The title is limited to 160 characters and content to 20,000 characters.')
      return
    }

    setProjectMemorySaving(true)
    setProjectMemoryError('')
    setProjectMemoryNotice('')

    try {
      const input: ProjectMemoryInput = {
        ...(editingProjectMemoryId ? { id: editingProjectMemoryId } : {}),
        category: projectMemoryCategory,
        title: projectMemoryTitle.trim(),
        content: projectMemoryContent.trim(),
      }
      const result = await window.electronAPI.projectIntelligence.saveMemory(input)
      setProjectMemoryResult(result)
      setEditingProjectMemoryId(null)
      setProjectMemoryCategory('note')
      setProjectMemoryTitle('')
      setProjectMemoryContent('')
      setProjectMemoryNotice('Project memory saved for this workspace.')
    } catch (error) {
      setProjectMemoryError(
        error instanceof Error ? error.message : 'Unable to save project memory.',
      )
    } finally {
      setProjectMemorySaving(false)
    }
  }

  const handleDeleteProjectMemory = async () => {
    if (!projectMemoryDeleteTarget || projectMemoryDeleting) return

    setProjectMemoryDeleting(true)
    setProjectMemoryError('')
    setProjectMemoryNotice('')

    try {
      const result = await window.electronAPI.projectIntelligence.deleteMemory(
        projectMemoryDeleteTarget.id,
      )
      setProjectMemoryResult(result)
      if (editingProjectMemoryId === projectMemoryDeleteTarget.id) {
        handleCancelProjectMemoryEdit()
      }
      setProjectMemoryNotice('Project memory record deleted.')
      setProjectMemoryDeleteTarget(null)
    } catch (error) {
      setProjectMemoryError(
        error instanceof Error ? error.message : 'Unable to delete project memory.',
      )
    } finally {
      setProjectMemoryDeleting(false)
    }
  }

  const retrieveProjectContext = async () => {
    if (!workspacePath || contextRetrievalLoading) {
      if (!workspacePath) setContextRetrievalError('Open a workspace in Explorer before retrieving context.')
      return
    }

    const query = contextRetrievalQuery.trim()
    if (!query) {
      setContextRetrievalError('Describe the task you want the project context for.')
      return
    }

    setContextRetrievalLoading(true)
    setContextRetrievalError('')
    setContextRetrievalResult(null)

    try {
      const result = await window.electronAPI.projectIntelligence.retrieveContext({
        query,
        maxFiles: 12,
        maxSymbols: 30,
        maxMemories: 10,
        maxSourceExcerptCharacters: 6000,
        maxTotalCharacters: 30000,
        includeDependencies: true,
        includeMemories: true,
        includeSourceExcerpts: true,
      })
      setContextRetrievalResult(result)
    } catch (error) {
      setContextRetrievalError(
        error instanceof Error ? error.message : 'Unable to retrieve project context.',
      )
    } finally {
      setContextRetrievalLoading(false)
    }
  }

  const handleOpenContextRetrieval = () => {
    setContextRetrievalOpen(true)
    setContextRetrievalError('')
    setContextRetrievalResult(null)
  }

  const workspaceName = workspacePath
    ? workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? 'Workspace'
    : 'Untitled Workspace'

  const colors = {
    background: dark ? '#090909' : '#f5f5f3',
    panel: dark ? '#111111' : '#ffffff',
    panelAlt: dark ? '#191919' : '#f0f0ed',
    border: dark ? '#292929' : '#deded8',
    text: dark ? '#eeeeea' : '#242424',
    muted: dark ? '#a09d95' : '#777770',
    gold: '#c9a45c',
    goldHover: '#dfc184',
  }

  const muiTheme = useMemo(
    () =>
      createTheme({
        palette: {
          mode: theme,
          primary: {
            main: colors.gold,
            light: colors.goldHover,
            dark: '#a17d3d',
            contrastText: '#090909',
          },
          secondary: {
            main: '#a78bfa',
          },
          background: {
            default: colors.background,
            paper: colors.panel,
          },
          text: {
            primary: colors.text,
            secondary: colors.muted,
          },
          divider: colors.border,
        },
        typography: {
          fontFamily: 'Inter, "Segoe UI", sans-serif',
          button: {
            textTransform: 'none',
            fontWeight: 600,
          },
        },
        shape: {
          borderRadius: 8,
        },
        components: {
          MuiCssBaseline: {
            styleOverrides: {
              body: {
                backgroundColor: colors.background,
                color: colors.text,
              },
            },
          },
          MuiPaper: {
            styleOverrides: {
              root: {
                backgroundImage: 'none',
              },
            },
          },
          MuiButton: {
            styleOverrides: {
              root: {
                borderRadius: 7,
              },
            },
          },
          MuiIconButton: {
            styleOverrides: {
              root: {
                color: colors.text,
              },
            },
          },
          MuiOutlinedInput: {
            styleOverrides: {
              root: {
                backgroundColor: colors.panelAlt,
                color: colors.text,
                '& .MuiOutlinedInput-notchedOutline': {
                  borderColor: colors.border,
                },
                '&:hover .MuiOutlinedInput-notchedOutline': {
                  borderColor: colors.gold,
                },
                '&.Mui-focused .MuiOutlinedInput-notchedOutline': {
                  borderColor: colors.gold,
                },
              },
              input: {
                '&::placeholder': {
                  color: colors.muted,
                  opacity: 1,
                },
              },
            },
          },
        },
      }),
    [
      theme,
      colors.background,
      colors.panel,
      colors.panelAlt,
      colors.border,
      colors.text,
      colors.muted,
      colors.gold,
      colors.goldHover,
    ],
  )

  // Keep the native ChatGPT WebContentsView aligned with its renderer placeholder.
  // Electron view bounds use CSS-independent device-independent pixels, matching
  // the renderer's getBoundingClientRect() coordinates.
  useEffect(() => {
    if (assistantMode !== 'chatgpt') {
      void window.electronAPI.chatgpt.hide().catch((error: unknown) => {
        console.error('Unable to hide ChatGPT view:', error)
      })
      return
    }

    const target = chatGPTContentRef.current
    if (!target) return

    let disposed = false
    let showStarted = false

    const updateBounds = () => {
      const rect = target.getBoundingClientRect()
      const bounds = {
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      }

      if (rect.width <= 0 || rect.height <= 0) return

      if (!showStarted) {
        showStarted = true

        void window.electronAPI.chatgpt
          .show(bounds)
          .then(() => {
            if (disposed) {
              void window.electronAPI.chatgpt.hide()
            }
          })
          .catch((error: unknown) => {
            showStarted = false
            if (disposed) return
            setChatGPTError(
              error instanceof Error
                ? error.message
                : 'Unable to open ChatGPT.',
            )
          })
      } else {
        void window.electronAPI.chatgpt.setBounds(bounds).catch((error: unknown) => {
          if (!disposed) {
            console.error('Unable to resize ChatGPT view:', error)
          }
        })
      }
    }

    const resizeObserver = new ResizeObserver(updateBounds)
    resizeObserver.observe(target)
    window.addEventListener('resize', updateBounds)
    updateBounds()

    return () => {
      disposed = true
      resizeObserver.disconnect()
      window.removeEventListener('resize', updateBounds)
      void window.electronAPI.chatgpt.hide().catch((error: unknown) => {
        console.error('Unable to close ChatGPT view:', error)
      })
    }
  }, [assistantMode])

  // Position changes do not trigger ResizeObserver, so synchronize the native
  // browser view separately without tearing down the authenticated session.
  useEffect(() => {
    if (assistantMode !== 'chatgpt') return
    const target = chatGPTContentRef.current
    if (!target) return

    const rect = target.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return

    void window.electronAPI.chatgpt.setBounds({
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    }).catch((error: unknown) => {
      console.error('Unable to reposition ChatGPT view:', error)
    })
  }, [assistantMode, chatGPTPosition.x, chatGPTPosition.y, chatGPTSize.width, chatGPTSize.height])

  return (
    <ThemeProvider theme={muiTheme}>
      <Box
        sx={{
          width: '100%',
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          bgcolor: colors.background,
          color: colors.text,
          overflow: 'hidden',
          fontFamily: 'Inter, sans-serif',
          transition: 'background-color 180ms ease, color 180ms ease',
        }}
      >
        {/* Top application bar */}
        <TitleBar
          colors={colors}
          dark={dark}
          workspaceName={workspaceName}
          onToggleTheme={() => setTheme(dark ? 'light' : 'dark')}
        />

        {/* Assistant mode selector */}
        <Box
          sx={{
            minHeight: 46,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'stretch',
            px: 1.5,
            borderBottom: `1px solid ${colors.border}`,
            bgcolor: colors.panel,
          }}
        >
          <Box sx={{ minHeight: 45, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
          <Box sx={{ flex: 1, minWidth: 120, maxWidth: 620, mx: 'auto', position: 'relative' }}>
            <Search size={14} color={colors.muted} style={{ position: 'absolute', zIndex: 1, left: 10, top: 10, pointerEvents: 'none' }} />
            <TextField
              inputRef={globalSearchRef}
              size="small"
              fullWidth
              value={globalSearchQuery}
              placeholder={globalSearchScope === 'paths' ? 'Find files and folders…' : 'Search files and contents…'}
              onFocus={() => {
                if (!searchFromExplorerRef.current) setGlobalSearchScope('all')
                searchFromExplorerRef.current = false
                setGlobalSearchOpen(true)
              }}
              onChange={(event) => { setGlobalSearchQuery(event.target.value); setGlobalSearchOpen(true) }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setGlobalSearchOpen(false)
                if (event.key === 'Enter') {
                  const firstPath = globalSearchResults.paths.find((item) => item.type === 'file')
                  const firstContent = globalSearchResults.content[0]
                  const path = firstPath?.path ?? firstContent?.path
                  if (path) {
                    void openFileInPane({ name: path.split(/[\\/]/).pop() ?? path, type: 'file', path })
                    setGlobalSearchOpen(false)
                  }
                }
              }}
              sx={{ '& .MuiOutlinedInput-root': { height: 34, bgcolor: colors.panelAlt, color: colors.text, fontSize: 12, '& fieldset': { borderColor: colors.border }, '&:hover fieldset': { borderColor: colors.gold } }, '& input': { pl: 3.5 } }}
            />
            {globalSearchOpen && globalSearchQuery.trim() && (
              <Paper elevation={12} sx={{ position: 'absolute', zIndex: 1400, top: 38, left: 0, right: 0, maxHeight: 390, overflowY: 'auto', bgcolor: colors.panel, border: `1px solid ${colors.border}` }}>
                {globalSearchBusy && <Typography variant="caption" sx={{ display: 'block', p: 1, color: colors.muted }}>Searching workspace…</Typography>}
                {!globalSearchBusy && globalSearchResults.paths.length === 0 && globalSearchResults.content.length === 0 && <Typography variant="caption" sx={{ display: 'block', p: 1, color: colors.muted }}>No matching files or content.</Typography>}
                {globalSearchResults.paths.length > 0 && <>
                  <Typography variant="caption" sx={{ display: 'block', px: 1, pt: 0.8, color: colors.gold, fontWeight: 700 }}>FILES AND FOLDERS</Typography>
                  <List dense disablePadding>{globalSearchResults.paths.slice(0, 12).map((item) => (
                    <ListItemButton key={`path-${item.path}`} onClick={() => {
                      if (item.type === 'file') void openFileInPane({ ...item, type: 'file' })
                      else void toggleDirectory({ ...item, type: 'directory' })
                      setGlobalSearchOpen(false)
                    }} sx={{ py: 0.45 }}>
                      <Stack sx={{ minWidth: 0 }}><Typography variant="body2" noWrap sx={{ fontSize: 11 }}>{item.path}</Typography><Typography variant="caption" sx={{ fontSize: 9, color: colors.muted }}>{item.type}</Typography></Stack>
                    </ListItemButton>
                  ))}</List>
                </>}
                {globalSearchResults.content.length > 0 && <>
                  <Typography variant="caption" sx={{ display: 'block', px: 1, pt: 0.8, color: colors.gold, fontWeight: 700 }}>MATCHING CONTENT</Typography>
                  <List dense disablePadding>{globalSearchResults.content.slice(0, 12).map((item) => (
                    <ListItemButton key={`content-${item.path}-${item.line}`} onClick={() => {
                      void openFileInPane({ name: item.path.split(/[\\/]/).pop() ?? item.path, type: 'file', path: item.path })
                      setGlobalSearchOpen(false)
                    }} sx={{ py: 0.45 }}>
                      <Stack sx={{ minWidth: 0 }}><Typography variant="body2" noWrap sx={{ fontSize: 10.5 }}>{`${item.path}:${item.line}`}</Typography><Typography variant="caption" noWrap sx={{ fontSize: 9, color: colors.muted }}>{item.content}</Typography></Stack>
                    </ListItemButton>
                  ))}</List>
                </>}
              </Paper>
            )}
          </Box>
          <Stack direction="row" sx={{ alignItems: 'center', flexShrink: 0 }}>
          <Typography
            sx={{
              mr: 1.25,
              color: colors.muted,
              fontSize: 11,
              fontWeight: 700,
              letterSpacing: 0.7,
              textTransform: 'uppercase',
            }}
          >
            Assistant
          </Typography>
          <ToggleButtonGroup
            exclusive
            size="small"
            value={assistantMode}
            onChange={(_, value: AssistantMode | null) => {
              if (value) {
                setChatGPTError('')
                setAssistantMode(value)
              }
            }}
            sx={{
              height: 32,
              '& .MuiToggleButton-root': {
                px: 1.5,
                borderColor: colors.border,
                color: colors.muted,
                fontSize: 12,
                fontWeight: 700,
                textTransform: 'none',
              },
              '& .MuiToggleButton-root.Mui-selected': {
                bgcolor: dark ? 'rgba(201,164,92,0.16)' : 'rgba(161,125,61,0.12)',
                color: colors.gold,
              },
              '& .MuiToggleButton-root.Mui-selected:hover': {
                bgcolor: dark ? 'rgba(201,164,92,0.22)' : 'rgba(161,125,61,0.18)',
              },
            }}
          >
            <ToggleButton value="ollama">Ollama</ToggleButton>
            <ToggleButton value="chatgpt">ChatGPT</ToggleButton>
          </ToggleButtonGroup>
          <Button
            size="small"
            variant="outlined"
            onClick={() => setToolsPaneOpen((open) => !open)}
            sx={{ ml: 1, height: 32, px: 1.3, borderColor: colors.border, color: colors.gold, fontSize: 12, textTransform: 'none' }}
          >
            {toolsPaneOpen ? 'Hide tools' : 'Tools & Activity'}
          </Button>
          </Stack>
          </Box>
          <Collapse in={toolsPaneOpen} timeout="auto" unmountOnExit>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, pb: 1.25 }}>
              <Paper variant="outlined" sx={{ p: 1, bgcolor: colors.panelAlt, borderColor: colors.border }}>
                <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                  <Typography variant="caption" sx={{ color: colors.muted, fontWeight: 700 }}>TOOLS</Typography>
                  <Chip size="small" label={`Workspace search · ${workspacePath ? 'Ready' : 'Select workspace'}`} />
                  <Chip size="small" label={`Exact file reads · ${workspacePath ? 'Ready' : 'Select workspace'}`} />
                  <Chip size="small" label={`Ollama · ${ollamaToolStatus}`} />
                  <Chip size="small" label={`Terminal · ${workspacePath ? 'PTY ready · approval required' : 'Select workspace'}`} />
                  <Button size="small" onClick={() => setTerminalOpen(true)} sx={{ color: colors.gold, textTransform: 'none' }}>Open terminal</Button>
                </Stack>
                {toolActivity.length > 0 && (
                  <Stack spacing={0.35} sx={{ mt: 0.9 }}>
                    {toolActivity.slice(0, 4).map((activity, index) => (
                      <Typography key={`${index}-${activity}`} variant="caption" sx={{ color: colors.muted, overflowWrap: 'anywhere' }}>
                        {activity}
                      </Typography>
                    ))}
                  </Stack>
                )}
              </Paper>
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 0.7 }}>
          <Button
            size="small"
            variant="outlined"
            onClick={() => {
              setHandoffError('')
              setHandoffNotice('')
              setHandoffOpen(true)
            }}
            sx={{
              ml: 1.25,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Code Handoff
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={handleOpenBackupManager}
            sx={{
              ml: 1,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Backups
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={handleOpenTestRunner}
            sx={{
              ml: 1,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Test Runner
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={handleOpenProjectScanner}
            sx={{
              ml: 1,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Project Scanner
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={handleOpenSymbolIndex}
            sx={{
              ml: 1,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Symbol Index
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={handleOpenDependencyGraph}
            sx={{
              ml: 1,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Dependency Graph
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={handleOpenContextRetrieval}
            sx={{
              ml: 1,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Context Retrieval
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={handleOpenProjectMemory}
            sx={{
              ml: 1,
              height: 32,
              px: 1.5,
              borderColor: colors.border,
              color: colors.gold,
              fontSize: 12,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: dark ? 'rgba(201,164,92,0.08)' : 'rgba(161,125,61,0.06)',
              },
            }}
          >
            Project Memory
          </Button>
              </Box>
            </Box>
          </Collapse>
        </Box>

        {/* Main workspace */}
        <Box sx={{ flex: 1, display: 'flex', minHeight: 0 }}>
          {/* Explorer */}
          <ExplorerPanel
            colors={colors}
            workspaceName={workspaceName}
            workspacePath={workspacePath}
            workspaceEntries={workspaceEntries}
            workspaceError={workspaceError}
            expandedPaths={expandedPaths}
            directoryEntries={directoryEntries}
            loadingDirectories={loadingDirectories}
            activeFilePath={activeFilePath}
            onOpenWorkspace={() => void openProjectInApp()}
            onToggleDirectory={(entry) => void toggleDirectory(entry)}
            onOpenFile={(entry) => void openFileInPane(entry)}
            onSearchFiles={() => focusWorkspaceSearch('paths')}
          />

          {/* Editor area */}
          <Box
            sx={{
              flex: 1,
              minWidth: 0,
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <Box sx={{ flex: 1, minHeight: 0, display: 'flex', overflowX: 'auto' }}>
              {editorPanes.map((pane, index) => {
                const paneTabs = openTabs.filter((tab) => pane.paths.includes(tab.path))
                const paneActiveTab = paneTabs.find((tab) => tab.path === pane.activePath) ?? null
                return (
                  <Fragment key={pane.id}>
                    {index > 0 && (
                      <Box
                        onPointerDown={(event) => resizeEditorSplit(event, editorPanes[index - 1], pane)}
                        sx={{ width: 6, flexShrink: 0, cursor: 'col-resize', bgcolor: colors.border, '&:hover': { bgcolor: colors.gold } }}
                      />
                    )}
                    <Box
                      onMouseDown={() => setFocusedEditorPaneId(pane.id)}
                      sx={{ flex: `${pane.width} 1 0`, minWidth: 240, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
                    >
                      <EditorPanel
                        colors={colors}
                        dark={dark}
                        workspaceName={workspaceName}
                        workspacePath={workspacePath}
                        openTabs={paneTabs}
                        activeFilePath={pane.activePath}
                        isDirty={Boolean(paneActiveTab && paneActiveTab.content !== paneActiveTab.savedContent)}
                        isSaving={paneActiveTab?.isSaving ?? false}
                        saveStatus={paneActiveTab?.saveStatus ?? ''}
                        fileLoading={paneActiveTab?.isLoading ?? false}
                        fileError={paneActiveTab?.error ?? null}
                        fileContent={paneActiveTab?.content ?? null}
                        paneNumber={index + 1}
                        paneCount={editorPanes.length}
                        onSelectTab={(path) => {
                          setEditorPanes((current) => current.map((item) => item.id === pane.id ? { ...item, activePath: path } : item))
                          setActiveFilePath(path)
                          setFocusedEditorPaneId(pane.id)
                        }}
                        onCloseTab={(path) => closeEditorTab(path, pane.id)}
                        onSaveFile={() => {
                          if (pane.activePath) void handleSaveFile(pane.activePath)
                        }}
                        onContentChange={(path, content) => setOpenTabs((current) => current.map((tab) =>
                          tab.path === path ? { ...tab, content, saveStatus: '' } : tab,
                        ))}
                        onOpenProject={() => void openProjectInApp()}
                        onDropFile={(path) => void openFileInPane({ name: path.split(/[\\/]/).pop() ?? path, type: 'file', path }, pane.id)}
                        onSplitPane={() => addEditorSplit(pane.id)}
                      />
                    </Box>
                  </Fragment>
                )
              })}
            </Box>

            {/* Bottom panel */}
            <TerminalPanel
              colors={colors}
              workspacePath={workspacePath}
              open={terminalOpen}
              onToggle={() => setTerminalOpen((value) => !value)}
              onActivity={recordToolActivity}
              pendingCommand={approvedTerminalCommand ? { command: approvedTerminalCommand, cwd: workspacePath ?? '' } : null}
              onCommandHandled={handleTerminalCommandHandled}
            />
          </Box>

          <AssistantPanel
            colors={colors}
            dark={dark}
            visible={assistantMode === 'ollama'}
            message={message}
            onMessageChange={setMessage}
            onSend={() => setMessage('')}
            onToolActivity={recordToolActivity}
            workspacePath={workspacePath}
            activeFilePath={activeFilePath}
            onApproveTerminalCommand={(command) => { setApprovedTerminalCommand(command); setTerminalOpen(true); recordToolActivity(`User approved terminal command: ${command}`) }}
            onStageGPTProposal={handleStageGPTProposal}
          />
        </Box>

        <Dialog
          open={backupManagerOpen}
          onClose={() => {
            if (!restoreBusy) setBackupManagerOpen(false)
          }}
          fullWidth
          maxWidth="md"
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Backup Manager
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Browse verified restore points created by Code Handoff.
                </Typography>
              </Box>
              <Chip
                size="small"
                label={`${backupPackages.length} restore point(s)`}
                sx={{
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontWeight: 700,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity="info"
              sx={{
                mb: 2,
                bgcolor: dark ? 'rgba(66,133,244,0.10)' : 'rgba(66,133,244,0.07)',
                color: colors.text,
              }}
            >
              Restore replaces the selected existing workspace file with its saved version. Before restoring, Obsidian Studio saves the current file as a separate safety snapshot.
            </Alert>

            {hasUnsavedTabs && (
              <Alert severity="warning" sx={{ mb: 2 }}>
                Save or close all editor tabs with unsaved changes before restoring. Restore is disabled to protect unsaved work.
              </Alert>
            )}

            {backupError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {backupError}
              </Alert>
            )}
            {restoreError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {restoreError}
              </Alert>
            )}
            {restoreNotice && (
              <Alert severity="success" sx={{ mb: 2 }}>
                {restoreNotice}
              </Alert>
            )}

            {restoreResult && (
              <Paper
                variant="outlined"
                sx={{
                  p: 1.25,
                  mb: 2,
                  borderColor: colors.border,
                  bgcolor: colors.panelAlt,
                }}
              >
                <Typography sx={{ fontSize: 12, fontWeight: 750, mb: 0.5 }}>
                  Restore completed
                </Typography>
                <Typography sx={{ fontSize: 11, color: colors.muted }}>
                  Safety copy of the version that was replaced:
                </Typography>
                <Box
                  component="code"
                  sx={{
                    display: 'block',
                    mt: 0.75,
                    p: 1,
                    borderRadius: 1,
                    bgcolor: colors.background,
                    color: colors.muted,
                    fontFamily: '"JetBrains Mono", Consolas, monospace',
                    fontSize: 10,
                    overflowWrap: 'anywhere',
                    userSelect: 'text',
                  }}
                >
                  {restoreResult.safetyBackupPath}
                </Box>
              </Paper>
            )}

            {backupLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 2 }}>
                Loading verified backups…
              </Typography>
            )}

            {!backupLoading && backupPackages.length === 0 && !backupError && (
              <Alert severity="warning">
                No verified restore points were found. Backups created before restore manifests were introduced are treated as legacy backups and are intentionally hidden here; their files remain untouched on disk.
              </Alert>
            )}

            {!backupLoading && backupPackages.length > 0 && (
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: { xs: '1fr', sm: 'minmax(0, 1fr) minmax(0, 1.2fr)' },
                  gap: 2,
                  minHeight: 300,
                }}
              >
                <Box sx={{ minWidth: 0 }}>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, mb: 0.75, letterSpacing: 0.5 }}>
                    RESTORE POINTS
                  </Typography>
                  <Paper
                    variant="outlined"
                    sx={{
                      borderColor: colors.border,
                      bgcolor: colors.panelAlt,
                      maxHeight: 360,
                      overflow: 'auto',
                    }}
                  >
                    <List dense disablePadding>
                      {backupPackages.map((backup, index) => {
                        const matchesWorkspace = Boolean(
                          workspacePath &&
                          normalizeWorkspacePath(backup.workspaceRoot, window.electronAPI.platform) ===
                            normalizeWorkspacePath(workspacePath, window.electronAPI.platform),
                        )

                        return (
                          <ListItemButton
                            key={backup.packageId}
                            selected={selectedBackupPackageId === backup.packageId}
                            onClick={() => handleSelectBackupPackage(backup)}
                            sx={{
                              alignItems: 'flex-start',
                              borderBottom: index < backupPackages.length - 1
                                ? `1px solid ${colors.border}`
                                : 'none',
                              '&.Mui-selected': {
                                bgcolor: dark ? 'rgba(201,164,92,0.13)' : 'rgba(161,125,61,0.10)',
                              },
                              '&.Mui-selected:hover': {
                                bgcolor: dark ? 'rgba(201,164,92,0.18)' : 'rgba(161,125,61,0.15)',
                              },
                            }}
                          >
                            <ListItemText
                              primary={
                                <Typography
                                  component="span"
                                  sx={{
                                    display: 'block',
                                    fontSize: 12,
                                    fontWeight: 700,
                                    overflowWrap: 'anywhere',
                                    color: colors.text,
                                  }}
                                >
                                  {backup.title}
                                </Typography>
                              }
                              secondary={
                                <>
                                  <Typography component="span" sx={{ display: 'block', color: colors.muted, fontSize: 10 }}>
                                    {formatBackupDate(backup.createdAt)}
                                  </Typography>
                                  <Typography component="span" sx={{ display: 'block', color: colors.muted, fontSize: 10, mt: 0.25 }}>
                                    {backup.files.length} file(s) · {matchesWorkspace ? 'Current workspace' : 'Different workspace'}
                                  </Typography>
                                </>
                              }
                            />
                          </ListItemButton>
                        )
                      })}
                    </List>
                  </Paper>
                </Box>

                <Box sx={{ minWidth: 0 }}>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, mb: 0.75, letterSpacing: 0.5 }}>
                    FILES IN SELECTED RESTORE POINT
                  </Typography>
                  {selectedBackupPackage ? (
                    <>
                      <Typography
                        sx={{
                          color: colors.muted,
                          fontSize: 10,
                          mb: 0.75,
                          overflowWrap: 'anywhere',
                        }}
                      >
                        Workspace: {selectedBackupPackage.workspaceRoot}
                      </Typography>
                      <Paper
                        variant="outlined"
                        sx={{
                          borderColor: colors.border,
                          bgcolor: colors.panelAlt,
                          maxHeight: 280,
                          overflow: 'auto',
                        }}
                      >
                        <List dense disablePadding>
                          {selectedBackupPackage.files.map((file, index) => (
                            <ListItemButton
                              key={`${selectedBackupPackage.packageId}-${file.path}`}
                              selected={selectedBackupFilePath === file.path}
                              onClick={() => {
                                setSelectedBackupFilePath(file.path)
                                setRestoreError('')
                                setRestoreNotice('')
                                setRestoreResult(null)
                              }}
                              sx={{
                                alignItems: 'flex-start',
                                borderBottom: index < selectedBackupPackage.files.length - 1
                                  ? `1px solid ${colors.border}`
                                  : 'none',
                                '&.Mui-selected': {
                                  bgcolor: dark ? 'rgba(201,164,92,0.13)' : 'rgba(161,125,61,0.10)',
                                },
                                '&.Mui-selected:hover': {
                                  bgcolor: dark ? 'rgba(201,164,92,0.18)' : 'rgba(161,125,61,0.15)',
                                },
                              }}
                            >
                              <ListItemText
                                primary={
                                  <Typography
                                    component="span"
                                    sx={{
                                      display: 'block',
                                      fontFamily: '"JetBrains Mono", Consolas, monospace',
                                      fontSize: 11,
                                      overflowWrap: 'anywhere',
                                      color: colors.text,
                                    }}
                                  >
                                    {file.path}
                                  </Typography>
                                }
                                secondary={
                                  <Typography component="span" sx={{ color: colors.muted, fontSize: 10 }}>
                                    {formatHandoffBytes(file.bytes)} · backed-up file
                                  </Typography>
                                }
                              />
                            </ListItemButton>
                          ))}
                        </List>
                      </Paper>

                      {!selectedBackupMatchesWorkspace && (
                        <Alert severity="warning" sx={{ mt: 1.25, fontSize: 11 }}>
                          This restore point belongs to a different workspace. Open that original workspace before restoring.
                        </Alert>
                      )}
                    </>
                  ) : (
                    <Paper
                      variant="outlined"
                      sx={{
                        p: 2,
                        borderColor: colors.border,
                        bgcolor: colors.panelAlt,
                      }}
                    >
                      <Typography sx={{ color: colors.muted, fontSize: 12 }}>
                        Select a restore point to inspect its files.
                      </Typography>
                    </Paper>
                  )}
                </Box>
              </Box>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, flexWrap: 'wrap', gap: 1 }}>
            <Button
              onClick={() => void loadHandoffBackups()}
              disabled={backupLoading || restoreBusy}
              sx={{ color: colors.gold, mr: 'auto' }}
            >
              Refresh list
            </Button>
            <Button
              onClick={() => setBackupManagerOpen(false)}
              disabled={restoreBusy}
              sx={{ color: colors.muted }}
            >
              Close
            </Button>
            <Button
              variant="contained"
              onClick={() => {
                setRestoreError('')
                setRestoreNotice('')
                setRestoreConfirmOpen(true)
              }}
              disabled={
                !selectedBackupPackage ||
                !selectedBackupFile ||
                !selectedBackupMatchesWorkspace ||
                !workspacePath ||
                backupLoading ||
                restoreBusy ||
                hasUnsavedTabs
              }
              sx={{
                bgcolor: colors.gold,
                color: '#090909',
                '&:hover': { bgcolor: colors.goldHover },
              }}
            >
              Restore selected file…
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={restoreConfirmOpen}
          onClose={() => {
            if (!restoreBusy) setRestoreConfirmOpen(false)
          }}
          maxWidth="xs"
          fullWidth
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ fontSize: 16, fontWeight: 750 }}>
            Restore this backup version?
          </DialogTitle>
          <DialogContent>
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              This will replace the current workspace file with the selected backup version. A separate safety copy of the current file will be created first.
            </Alert>
            {selectedBackupPackage && selectedBackupFile && (
              <>
                <Typography sx={{ fontSize: 13, fontWeight: 700, overflowWrap: 'anywhere' }}>
                  {selectedBackupFile.path}
                </Typography>
                <Typography sx={{ color: colors.muted, fontSize: 11, mt: 0.5 }}>
                  {selectedBackupPackage.title} · {formatBackupDate(selectedBackupPackage.createdAt)}
                </Typography>
                <Typography sx={{ color: colors.muted, fontSize: 11, mt: 1 }}>
                  Workspace: {selectedBackupPackage.workspaceRoot}
                </Typography>
              </>
            )}
            {hasUnsavedTabs && (
              <Alert severity="error" sx={{ mt: 1.5 }}>
                Unsaved editor changes were detected. Save them before restoring.
              </Alert>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}` }}>
            <Button
              onClick={() => setRestoreConfirmOpen(false)}
              disabled={restoreBusy}
              sx={{ color: colors.muted }}
            >
              Cancel
            </Button>
            <Button
              variant="contained"
              color="warning"
              onClick={() => void handleRestoreBackup()}
              disabled={
                !selectedBackupPackage ||
                !selectedBackupFile ||
                !selectedBackupMatchesWorkspace ||
                hasUnsavedTabs ||
                restoreBusy
              }
            >
              {restoreBusy ? 'Restoring…' : 'Confirm Restore'}
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={handoffOpen}
          onClose={() => {
            if (!handoffBusy) setHandoffOpen(false)
          }}
          fullWidth
          maxWidth="md"
          sx={{ zIndex: 1600 }}
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  GPT → Local Code Handoff
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Import a structured code package and stage it for review.
                </Typography>
              </Box>
              <Typography
                sx={{
                  px: 1,
                  py: 0.45,
                  borderRadius: 1,
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontSize: 10,
                  fontWeight: 800,
                  letterSpacing: 0.6,
                }}
              >
                {stagedPackage ? 'AWAITING APPROVAL' : 'SAFE STAGING'}
              </Typography>
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity={stagedPackage ? 'warning' : 'info'}
              sx={{
                mb: 2,
                bgcolor: stagedPackage
                  ? (dark ? 'rgba(201,164,92,0.10)' : 'rgba(161,125,61,0.08)')
                  : (dark ? 'rgba(66,133,244,0.10)' : 'rgba(66,133,244,0.07)'),
                color: colors.text,
                '& .MuiAlert-icon': { color: stagedPackage ? colors.gold : '#78a9d6' },
              }}
            >
              {stagedPackage
                ? 'This package is staged but has not changed workspace files. Review the file manifest, then explicitly approve application.'
                : 'Staging validates and holds the proposed changes. It does not create, update, or overwrite files in your workspace.'}
            </Alert>

            <Typography sx={{ mb: 0.8, fontSize: 12, fontWeight: 700 }}>
              Handoff JSON
            </Typography>
            <TextField
              multiline
              minRows={12}
              maxRows={18}
              fullWidth
              value={handoffJson}
              onChange={(event) => setHandoffJson(event.target.value)}
              placeholder={
                stagedPackage
                  ? 'Discard the staged package before preparing another one.'
                  : 'Paste the JSON package returned by ChatGPT…'
              }
              disabled={handoffBusy || Boolean(stagedPackage)}
              spellCheck={false}
              slotProps={{
                htmlInput: {
                  style: {
                    fontFamily: '"JetBrains Mono", Consolas, monospace',
                    fontSize: 12,
                    lineHeight: 1.6,
                  },
                },
              }}
            />

            {!workspacePath && (
              <Alert severity="warning" sx={{ mt: 1.5 }}>
                Open a workspace before staging a package.
              </Alert>
            )}

            {handoffError && (
              <Alert severity="error" sx={{ mt: 1.5 }}>
                {handoffError}
              </Alert>
            )}
            {handoffNotice && (
              <Alert severity="success" sx={{ mt: 1.5 }}>
                {handoffNotice}
              </Alert>
            )}

            {stagedPackage && (
              <Paper
                variant="outlined"
                sx={{
                  mt: 2,
                  p: 1.75,
                  borderColor: colors.border,
                  bgcolor: colors.panelAlt,
                }}
              >
                <Stack
                  direction="row"
                  sx={{ alignItems: 'flex-start', justifyContent: 'space-between', gap: 2, mb: 1.25 }}
                >
                  <Box sx={{ minWidth: 0 }}>
                    <Typography sx={{ fontSize: 14, fontWeight: 750, overflowWrap: 'anywhere' }}>
                      {stagedPackage.title}
                    </Typography>
                    <Typography sx={{ color: colors.muted, fontSize: 11, mt: 0.35 }}>
                      STAGED · AWAITING YOUR APPROVAL
                    </Typography>
                  </Box>
                  <Button
                    size="small"
                    color="error"
                    variant="outlined"
                    disabled={handoffBusy}
                    onClick={() => void handleDiscardHandoff()}
                  >
                    Discard
                  </Button>
                </Stack>

                <Typography sx={{ fontSize: 12, color: colors.text, mb: 1.5, whiteSpace: 'pre-wrap' }}>
                  {stagedPackage.summary || 'No package summary was provided.'}
                </Typography>

                <Stack direction="row" sx={{ gap: 1.5, mb: 1.25, flexWrap: 'wrap' }}>
                  <Typography sx={{ color: colors.muted, fontSize: 11 }}>
                    {stagedPackage.files.length} file(s)
                  </Typography>
                  <Typography sx={{ color: colors.muted, fontSize: 11 }}>
                    {formatHandoffBytes(stagedPackage.files.reduce((total, file) => total + file.bytes, 0))} proposed content
                  </Typography>
                  <Typography sx={{ color: colors.muted, fontSize: 11 }}>
                    {new Date(stagedPackage.createdAt).toLocaleString()}
                  </Typography>
                </Stack>

                <Typography sx={{ fontSize: 11, fontWeight: 750, mb: 0.75 }}>
                  FILE MANIFEST
                </Typography>
                <Box
                  sx={{
                    border: `1px solid ${colors.border}`,
                    borderRadius: 1,
                    overflow: 'hidden',
                  }}
                >
                  {stagedPackage.files.map((file, index) => (
                    <Box
                      key={`${file.path}-${index}`}
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 1.5,
                        px: 1.25,
                        py: 1,
                        borderBottom: index < stagedPackage.files.length - 1
                          ? `1px solid ${colors.border}`
                          : 'none',
                      }}
                    >
                      <Box sx={{ minWidth: 0 }}>
                        <Typography
                          sx={{
                            fontFamily: '"JetBrains Mono", Consolas, monospace',
                            fontSize: 11,
                            overflowWrap: 'anywhere',
                          }}
                        >
                          {file.path}
                        </Typography>
                        <Typography sx={{ color: colors.muted, fontSize: 10, mt: 0.25 }}>
                          {file.action === 'create' ? 'Create new file' : 'Update existing file'}
                        </Typography>
                      </Box>
                      <Typography sx={{ color: colors.muted, fontSize: 10, whiteSpace: 'nowrap' }}>
                        {formatHandoffBytes(file.bytes)}
                      </Typography>
                    </Box>
                  ))}
                </Box>

                <Alert
                  severity="info"
                  sx={{
                    mt: 1.25,
                    bgcolor: dark ? 'rgba(66,133,244,0.08)' : 'rgba(66,133,244,0.05)',
                    color: colors.text,
                    fontSize: 11,
                    '& .MuiAlert-message': { py: 0.25 },
                  }}
                >
                  Open Review Diff, inspect every changed file, and mark each file reviewed before approval. Existing files are backed up before updates, and application is rejected if a staged target or workspace has changed.
                </Alert>
                {hasUnsavedTabs && (
                  <Alert severity="warning" sx={{ mt: 1.25, fontSize: 11 }}>
                    Save all open editor tabs with unsaved changes before applying this package. This avoids overwriting unsaved editor changes.
                  </Alert>
                )}
              </Paper>
            )}

            {handoffApplyResult && (
              <Paper
                variant="outlined"
                sx={{
                  mt: 2,
                  p: 1.5,
                  borderColor: colors.border,
                  bgcolor: colors.panelAlt,
                }}
              >
                <Typography sx={{ fontSize: 13, fontWeight: 750, mb: 0.75 }}>
                  Application completed
                </Typography>
                <Typography sx={{ fontSize: 11, color: colors.muted, mb: 0.5 }}>
                  {handoffApplyResult.title} · {handoffApplyResult.filesApplied} file(s) applied
                </Typography>
                <Typography sx={{ fontSize: 11, color: colors.muted }}>
                  {handoffApplyResult.backupsCreated > 0
                    ? `${handoffApplyResult.backupsCreated} backup(s) created.`
                    : 'No existing files needed backup; this package only created new files.'}
                </Typography>
                {handoffApplyResult.backupDirectory && (
                  <Box
                    component="code"
                    sx={{
                      display: 'block',
                      mt: 1,
                      p: 1,
                      borderRadius: 1,
                      bgcolor: colors.background,
                      color: colors.muted,
                      fontFamily: '"JetBrains Mono", Consolas, monospace',
                      fontSize: 10,
                      overflowWrap: 'anywhere',
                      userSelect: 'text',
                    }}
                  >
                    {handoffApplyResult.backupDirectory}
                  </Box>
                )}
              </Paper>
            )}
          </DialogContent>
          <DialogActions
            sx={{
              px: 3,
              py: 1.5,
              borderTop: `1px solid ${colors.border}`,
              flexWrap: 'wrap',
              gap: 1,
            }}
          >
            <Button
              onClick={() => setHandoffOpen(false)}
              disabled={handoffBusy}
              sx={{ color: colors.muted, mr: 'auto' }}
            >
              Close
            </Button>
            <Button
              variant="outlined"
              onClick={() => void handleStageHandoff()}
              disabled={!workspacePath || handoffBusy || !handoffJson.trim() || Boolean(stagedPackage)}
              sx={{ borderColor: colors.border, color: colors.gold }}
            >
              {stagedPackage ? 'Package staged' : 'Validate & Stage'}
            </Button>
            <Button
              variant="outlined"
              onClick={() => void handleOpenDiffPreview()}
              disabled={!stagedPackage || handoffBusy || diffPreviewLoading}
              sx={{ borderColor: colors.border, color: colors.gold }}
            >
              {diffPreviewLoading ? 'Preparing diff…' : 'Review Diff'}
            </Button>
            <Button
              variant="contained"
              onClick={() => void handleApplyHandoff()}
              disabled={!stagedPackage || !workspacePath || handoffBusy || hasUnsavedTabs || !allDiffFilesReviewed}
              sx={{
                bgcolor: colors.gold,
                color: '#090909',
                '&:hover': { bgcolor: colors.goldHover },
              }}
            >
              Approve & Apply
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={diffPreviewOpen}
          onClose={() => {
            setDiffPreviewOpen(false)
            if (stagedPackage) setHandoffOpen(true)
          }}
          fullWidth
          maxWidth="xl"
          sx={{ zIndex: 1700 }}
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
                height: 'min(86vh, 900px)',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box sx={{ minWidth: 0 }}>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Code Diff Preview
                </Typography>
                <Typography sx={{ mt: 0.35, color: colors.muted, fontSize: 11, overflowWrap: 'anywhere' }}>
                  {diffPreview?.title ?? stagedPackage?.title ?? 'Review staged changes'}
                </Typography>
              </Box>
              <Chip
                size="small"
                label="READ ONLY"
                sx={{
                  bgcolor: dark ? 'rgba(66,133,244,0.12)' : 'rgba(66,133,244,0.08)',
                  color: dark ? '#8ab4f8' : '#315f9e',
                  fontWeight: 800,
                  letterSpacing: 0.4,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent
            dividers
            sx={{
              borderColor: colors.border,
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              overflow: 'hidden',
            }}
          >
            {diffPreviewLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 2 }}>
                Revalidating staged files and preparing the diff…
              </Typography>
            )}
            {diffPreviewError && (
              <Alert severity="error" sx={{ mb: 1.5 }}>
                {diffPreviewError}
              </Alert>
            )}
            {diffPreview && !diffPreviewLoading && (
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: { xs: '1fr', md: '230px minmax(0, 1fr)' },
                  gap: 1.5,
                  minHeight: 0,
                  flex: 1,
                }}
              >
                <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                  <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75 }}>
                    <Typography sx={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.6 }}>
                      CHANGED FILES ({diffPreview.files.length})
                    </Typography>
                    <Chip
                      size="small"
                      label={`${reviewedDiffCount}/${diffPreview.files.length} reviewed`}
                      sx={{ height: 19, fontSize: 9, bgcolor: allDiffFilesReviewed ? 'rgba(22,163,74,0.13)' : colors.background, color: allDiffFilesReviewed ? (dark ? '#86d6a0' : '#176b35') : colors.muted, fontWeight: 700 }}
                    />
                  </Stack>
                  <Paper
                    variant="outlined"
                    sx={{
                      borderColor: colors.border,
                      bgcolor: colors.panelAlt,
                      overflow: 'auto',
                      minHeight: { xs: 100, md: 0 },
                      maxHeight: { xs: 150, md: 'none' },
                      flex: 1,
                    }}
                  >
                    <List dense disablePadding>
                      {diffPreview.files.map((file) => (
                        <ListItemButton
                          key={file.path}
                          selected={selectedDiffFilePath === file.path}
                          onClick={() => setSelectedDiffFilePath(file.path)}
                          sx={{
                            alignItems: 'flex-start',
                            borderBottom: `1px solid ${colors.border}`,
                            '&.Mui-selected': {
                              bgcolor: dark ? 'rgba(201,164,92,0.13)' : 'rgba(161,125,61,0.10)',
                            },
                            '&.Mui-selected:hover': {
                              bgcolor: dark ? 'rgba(201,164,92,0.18)' : 'rgba(161,125,61,0.15)',
                            },
                          }}
                        >
                          <Box sx={{ minWidth: 0, width: '100%' }}>
                            <Typography sx={{ fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10.5, overflowWrap: 'anywhere' }}>
                              {file.path}
                            </Typography>
                            <Stack direction="row" sx={{ gap: 0.6, mt: 0.6, flexWrap: 'wrap' }}>
                              <Chip
                                size="small"
                                label={file.action.toUpperCase()}
                                sx={{ height: 18, fontSize: 9, bgcolor: colors.background, color: colors.muted }}
                              />
                              <Chip
                                size="small"
                                label={reviewedDiffFiles.has(file.path) ? 'REVIEWED' : 'NEEDS REVIEW'}
                                sx={{
                                  height: 18,
                                  fontSize: 8,
                                  fontWeight: 800,
                                  bgcolor: reviewedDiffFiles.has(file.path) ? 'rgba(22,163,74,0.13)' : 'rgba(201,164,92,0.10)',
                                  color: reviewedDiffFiles.has(file.path) ? (dark ? '#86d6a0' : '#176b35') : colors.gold,
                                }}
                              />
                              <Typography sx={{ color: colors.muted, fontSize: 9, alignSelf: 'center' }}>
                                +{file.action === 'create' ? 'new' : formatHandoffBytes(file.proposedBytes)}
                              </Typography>
                            </Stack>
                          </Box>
                        </ListItemButton>
                      ))}
                    </List>
                  </Paper>
                </Box>

                <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                  {selectedDiffFile && selectedFileDiff ? (
                    <>
                      <Stack
                        direction="row"
                        sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap', mb: 0.9 }}
                      >
                        <Box sx={{ minWidth: 0 }}>
                          <Typography sx={{ fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 11, fontWeight: 700, overflowWrap: 'anywhere' }}>
                            {selectedDiffFile.path}
                          </Typography>
                          <Typography sx={{ color: colors.muted, fontSize: 10, mt: 0.25 }}>
                            {selectedDiffFile.action === 'create' ? 'New file' : 'Existing file update'}
                            {' · '}{formatHandoffBytes(selectedDiffFile.originalBytes)} old
                            {' · '}{formatHandoffBytes(selectedDiffFile.proposedBytes)} proposed
                          </Typography>
                        </Box>
                        <Stack direction="row" sx={{ alignItems: 'center', gap: 0.6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                          <Button
                            size="small"
                            variant={reviewedDiffFiles.has(selectedDiffFile.path) ? 'contained' : 'outlined'}
                            onClick={() => handleToggleDiffFileReviewed(selectedDiffFile.path)}
                            sx={{
                              minHeight: 26,
                              px: 1,
                              fontSize: 10,
                              borderColor: colors.border,
                              ...(reviewedDiffFiles.has(selectedDiffFile.path)
                                ? { bgcolor: 'rgba(22,163,74,0.16)', color: dark ? '#86d6a0' : '#176b35', '&:hover': { bgcolor: 'rgba(22,163,74,0.22)' } }
                                : { color: colors.gold }),
                            }}
                          >
                            {reviewedDiffFiles.has(selectedDiffFile.path) ? 'Reviewed ✓' : 'Mark reviewed'}
                          </Button>
                          <Chip size="small" label={`+${selectedFileDiff.additions}`} sx={{ height: 22, bgcolor: 'rgba(22,163,74,0.13)', color: dark ? '#86d6a0' : '#176b35', fontWeight: 700 }} />
                          <Chip size="small" label={`−${selectedFileDiff.deletions}`} sx={{ height: 22, bgcolor: 'rgba(220,60,60,0.13)', color: dark ? '#f2a0a0' : '#a52a2a', fontWeight: 700 }} />
                        </Stack>
                      </Stack>

                      <Alert severity="info" sx={{ mb: 0.9, fontSize: 10 }}>
                        Unchanged sections are collapsed between change hunks. Word-level highlights mark the exact text changed on modified lines.
                      </Alert>
                      {selectedFileDiff.approximate && (
                        <Alert severity="warning" sx={{ mb: 0.9, fontSize: 11 }}>
                          This file is large for an exact line comparison. Common leading and trailing lines are aligned; the changed middle is shown as a replacement block.
                        </Alert>
                      )}
                      {selectedFileDiff.truncated && (
                        <Alert severity="warning" sx={{ mb: 0.9, fontSize: 11 }}>
                          The preview is limited to the first {MAX_DIFF_RENDER_ROWS.toLocaleString()} rows to keep the interface responsive. The staged package itself is unchanged.
                        </Alert>
                      )}

                      <Box
                        sx={{
                          display: 'grid',
                          gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
                          minHeight: 0,
                          flex: 1,
                          border: `1px solid ${colors.border}`,
                          borderRadius: 1,
                          overflow: 'hidden',
                        }}
                      >
                        {(['before', 'after'] as const).map((side) => (
                          <Box
                            key={side}
                            sx={{
                              minWidth: 0,
                              minHeight: 0,
                              display: 'flex',
                              flexDirection: 'column',
                              borderRight: side === 'before' ? `1px solid ${colors.border}` : 'none',
                            }}
                          >
                            <Box
                              sx={{
                                px: 1,
                                py: 0.75,
                                bgcolor: colors.panelAlt,
                                borderBottom: `1px solid ${colors.border}`,
                              }}
                            >
                              <Typography sx={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.6, color: side === 'before' ? colors.muted : colors.gold }}>
                                {side === 'before' ? 'BEFORE' : 'AFTER'}
                              </Typography>
                            </Box>
                            <Box sx={{ overflow: 'auto', flex: 1, minHeight: 0, bgcolor: colors.background }}>
                              {selectedFileDiff.lines.map((line, index) => {
                                if (line.kind === 'collapsed') {
                                  return (
                                    <Box
                                      key={`${side}-collapsed-${index}`}
                                      sx={{
                                        display: 'flex',
                                        justifyContent: 'center',
                                        px: 1,
                                        py: 0.65,
                                        bgcolor: colors.panelAlt,
                                        borderBottom: '1px solid rgba(128,128,128,0.07)',
                                      }}
                                    >
                                      <Typography sx={{ color: colors.muted, fontSize: 9, fontStyle: 'italic' }}>
                                        ⋯ {line.hiddenCount ?? 0} unchanged lines hidden ⋯
                                      </Typography>
                                    </Box>
                                  )
                                }

                                const text = side === 'before' ? line.beforeText : line.afterText
                                const lineNumber = side === 'before' ? line.beforeLineNumber : line.afterLineNumber
                                const isBeforeChange = side === 'before' && (line.kind === 'removed' || line.kind === 'modified')
                                const isAfterChange = side === 'after' && (line.kind === 'added' || line.kind === 'modified')
                                const highlight = isBeforeChange || isAfterChange
                                const tint = highlight
                                  ? (side === 'after'
                                    ? (dark ? 'rgba(22,163,74,0.18)' : 'rgba(22,163,74,0.12)')
                                    : (dark ? 'rgba(220,60,60,0.18)' : 'rgba(220,60,60,0.10)'))
                                  : 'transparent'
                                const wordDiff = line.kind === 'modified' && line.beforeText !== null && line.afterText !== null
                                  ? buildWordDiff(line.beforeText, line.afterText)
                                  : null
                                const segments = wordDiff
                                  ? (side === 'before' ? wordDiff.before : wordDiff.after)
                                  : text === null ? [] : [{ text, changed: false }]

                                return (
                                  <Box
                                    key={`${side}-${index}`}
                                    sx={{
                                      display: 'grid',
                                      gridTemplateColumns: '42px minmax(0, 1fr)',
                                      minHeight: 21,
                                      bgcolor: tint,
                                      borderBottom: '1px solid rgba(128,128,128,0.07)',
                                    }}
                                  >
                                    <Typography
                                      component="span"
                                      sx={{
                                        px: 0.75,
                                        py: 0.2,
                                        textAlign: 'right',
                                        color: colors.muted,
                                        opacity: lineNumber === null ? 0.3 : 0.8,
                                        fontFamily: '"JetBrains Mono", Consolas, monospace',
                                        fontSize: 9.5,
                                        userSelect: 'none',
                                      }}
                                    >
                                      {lineNumber ?? ''}
                                    </Typography>
                                    <Typography
                                      component="pre"
                                      sx={{
                                        m: 0,
                                        px: 0.8,
                                        py: 0.2,
                                        minWidth: 0,
                                        overflow: 'hidden',
                                        color: text === null ? 'transparent' : colors.text,
                                        fontFamily: '"JetBrains Mono", Consolas, monospace',
                                        fontSize: 10,
                                        lineHeight: '17px',
                                        whiteSpace: 'pre',
                                      }}
                                    >
                                      {segments.length > 0
                                        ? segments.map((segment, segmentIndex) => (
                                            <Box
                                              component="span"
                                              key={`${side}-${index}-word-${segmentIndex}`}
                                              sx={segment.changed ? {
                                                bgcolor: side === 'before'
                                                  ? (dark ? 'rgba(220,60,60,0.34)' : 'rgba(220,60,60,0.22)')
                                                  : (dark ? 'rgba(22,163,74,0.34)' : 'rgba(22,163,74,0.22)'),
                                                borderRadius: '2px',
                                              } : undefined}
                                            >
                                              {segment.text}
                                            </Box>
                                          ))
                                        : ' '}
                                    </Typography>
                                  </Box>
                                )
                              })}
                            </Box>
                          </Box>
                        ))}
                      </Box>
                    </>
                  ) : (
                    <Paper variant="outlined" sx={{ p: 2, borderColor: colors.border, bgcolor: colors.panelAlt }}>
                      <Typography sx={{ color: colors.muted, fontSize: 12 }}>
                        Select a file to inspect its before-and-after contents.
                      </Typography>
                    </Paper>
                  )}
                </Box>
              </Box>
            )}
            {diffPreview && !allDiffFilesReviewed && !diffPreviewLoading && (
              <Alert severity="warning" sx={{ mt: 1.25, fontSize: 11 }}>
                Review each changed file and mark it reviewed before continuing to approval. {reviewedDiffCount} of {diffPreview.files.length} file(s) reviewed.
              </Alert>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, gap: 1 }}>
            <Button onClick={() => {
              setDiffPreviewOpen(false)
              if (stagedPackage) setHandoffOpen(true)
            }} sx={{ color: colors.muted, mr: 'auto' }}>
              Close Preview
            </Button>
            <Button
              variant="contained"
              onClick={() => {
                void handleApplyHandoff()
              }}
              disabled={!diffPreview || !stagedPackage || handoffBusy || hasUnsavedTabs || diffPreviewLoading || !allDiffFilesReviewed}
              sx={{ bgcolor: colors.gold, color: '#090909', '&:hover': { bgcolor: colors.goldHover } }}
            >
              {allDiffFilesReviewed
                ? 'Approve & Apply'
                : `Review all files first (${Math.max(0, (diffPreview?.files.length ?? 0) - reviewedDiffCount)} remaining)`}
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={projectScanOpen}
          onClose={() => {
            if (!projectScanLoading) setProjectScanOpen(false)
          }}
          fullWidth
          maxWidth="lg"
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Repository Scanner
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Read-only inventory of the selected workspace. Source file contents are not opened.
                </Typography>
              </Box>
              <Chip
                size="small"
                label={projectScanLoading ? 'SCANNING' : projectScanResult?.complete ? 'SCAN COMPLETE' : projectScanResult ? 'LIMIT REACHED' : 'INVENTORY'}
                sx={{
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontWeight: 750,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity="info"
              sx={{
                mb: 2,
                bgcolor: dark ? 'rgba(66,133,244,0.10)' : 'rgba(66,133,244,0.07)',
                color: colors.text,
              }}
            >
              This first scanner milestone only inventories file metadata. It does not modify files, follow symbolic links, or read source code contents.
            </Alert>

            {!workspacePath && (
              <Alert severity="warning" sx={{ mb: 2 }}>
                Open a workspace in Explorer before scanning.
              </Alert>
            )}
            {projectScanError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {projectScanError}
              </Alert>
            )}
            {projectScanLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 2 }}>
                Scanning workspace folders and collecting file metadata…
              </Typography>
            )}

            {projectScanResult && (
              <>
                <Paper
                  variant="outlined"
                  sx={{
                    p: 1.5,
                    mb: 2,
                    borderColor: colors.border,
                    bgcolor: colors.panelAlt,
                  }}
                >
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    SCANNED WORKSPACE
                  </Typography>
                  <Typography
                    component="code"
                    sx={{
                      display: 'block',
                      color: colors.text,
                      fontFamily: '"JetBrains Mono", Consolas, monospace',
                      fontSize: 10,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {projectScanResult.workspaceRoot}
                  </Typography>
                  <Stack direction="row" sx={{ mt: 1.25, gap: 1, flexWrap: 'wrap' }}>
                    <Chip size="small" variant="outlined" label={`${projectScanResult.summary.filesScanned.toLocaleString()} files`} />
                    <Chip size="small" variant="outlined" label={`${projectScanResult.summary.directoriesScanned.toLocaleString()} directories`} />
                    <Chip size="small" variant="outlined" label={`${formatHandoffBytes(projectScanResult.summary.totalBytes)} inventoried`} />
                    <Chip size="small" variant="outlined" label={`${projectScanResult.summary.skippedDirectories.toLocaleString()} directories skipped`} />
                    <Chip size="small" variant="outlined" label={`${projectScanResult.summary.skippedFiles.toLocaleString()} files skipped`} />
                  </Stack>
                  <Typography sx={{ mt: 1, color: colors.muted, fontSize: 10 }}>
                    Scanned {formatBackupDate(projectScanResult.scannedAt)}
                  </Typography>
                </Paper>

                {projectScanResult.notice && (
                  <Alert severity={projectScanResult.complete ? 'info' : 'warning'} sx={{ mb: 2 }}>
                    {projectScanResult.notice}
                  </Alert>
                )}

                <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75 }}>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                    FILE INVENTORY
                  </Typography>
                  <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                    Showing {Math.min(projectScanResult.files.length, 500).toLocaleString()} of {projectScanResult.files.length.toLocaleString()} files
                  </Typography>
                </Stack>
                <Paper
                  variant="outlined"
                  sx={{
                    borderColor: colors.border,
                    bgcolor: colors.panelAlt,
                    maxHeight: 430,
                    overflow: 'auto',
                  }}
                >
                  {projectScanResult.files.length > 0 ? (
                    <List dense disablePadding>
                      {projectScanResult.files.slice(0, 500).map((file, index) => (
                        <ListItemButton
                          key={file.path}
                          component="div"
                          disableRipple
                          sx={{
                            cursor: 'default',
                            alignItems: 'flex-start',
                            borderBottom: index < Math.min(projectScanResult.files.length, 500) - 1
                              ? `1px solid ${colors.border}`
                              : 'none',
                          }}
                        >
                          <ListItemText
                            primary={
                              <Typography
                                component="span"
                                sx={{
                                  display: 'block',
                                  color: colors.text,
                                  fontFamily: '"JetBrains Mono", Consolas, monospace',
                                  fontSize: 10,
                                  overflowWrap: 'anywhere',
                                }}
                              >
                                {file.path}
                              </Typography>
                            }
                            secondary={
                              <Typography component="span" sx={{ display: 'block', mt: 0.35, color: colors.muted, fontSize: 10 }}>
                                {file.language} · {file.extension || 'No extension'} · {formatHandoffBytes(file.sizeBytes)} · Modified {formatBackupDate(file.modifiedAt)}
                              </Typography>
                            }
                          />
                        </ListItemButton>
                      ))}
                    </List>
                  ) : (
                    <Typography sx={{ p: 2, color: colors.muted, fontSize: 12 }}>
                      No eligible files were found in this workspace.
                    </Typography>
                  )}
                </Paper>
                {projectScanResult.files.length > 500 && (
                  <Typography sx={{ mt: 0.75, color: colors.muted, fontSize: 10 }}>
                    The inventory contains more files. This view is capped at 500 rows to keep the interface responsive.
                  </Typography>
                )}
              </>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, flexWrap: 'wrap', gap: 1 }}>
            <Button
              onClick={() => void scanProject()}
              disabled={!workspacePath || projectScanLoading}
              sx={{ color: colors.gold, mr: 'auto' }}
            >
              Scan again
            </Button>
            <Button
              onClick={() => setProjectScanOpen(false)}
              disabled={projectScanLoading}
              sx={{ color: colors.muted }}
            >
              Close
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={symbolIndexOpen}
          onClose={() => {
            if (!symbolIndexLoading) setSymbolIndexOpen(false)
          }}
          fullWidth
          maxWidth="lg"
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Project Symbol Index
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Read-only TypeScript and JavaScript structure analysis using the compiler AST.
                </Typography>
              </Box>
              <Chip
                size="small"
                label={symbolIndexLoading ? 'INDEXING' : symbolIndexResult?.complete ? 'INDEX COMPLETE' : symbolIndexResult ? 'PARTIAL INDEX' : 'SYMBOL INDEX'}
                sx={{
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontWeight: 750,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity="info"
              sx={{
                mb: 2,
                bgcolor: dark ? 'rgba(66,133,244,0.10)' : 'rgba(66,133,244,0.07)',
                color: colors.text,
              }}
            >
              Indexing reads eligible source files to identify declarations and imports. It does not execute project code or modify workspace files. JavaScript and TypeScript files are supported in this milestone.
            </Alert>

            {!workspacePath && (
              <Alert severity="warning" sx={{ mb: 2 }}>
                Open a workspace in Explorer before indexing symbols.
              </Alert>
            )}
            {symbolIndexError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {symbolIndexError}
              </Alert>
            )}
            {symbolIndexLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 2 }}>
                Parsing JavaScript and TypeScript source files and collecting declarations…
              </Typography>
            )}

            {symbolIndexResult && (
              <>
                <Paper
                  variant="outlined"
                  sx={{
                    p: 1.5,
                    mb: 2,
                    borderColor: colors.border,
                    bgcolor: colors.panelAlt,
                  }}
                >
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    INDEXED WORKSPACE
                  </Typography>
                  <Typography
                    component="code"
                    sx={{
                      display: 'block',
                      color: colors.text,
                      fontFamily: '"JetBrains Mono", Consolas, monospace',
                      fontSize: 10,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {symbolIndexResult.workspaceRoot}
                  </Typography>
                  <Stack direction="row" sx={{ mt: 1.25, gap: 1, flexWrap: 'wrap' }}>
                    <Chip size="small" variant="outlined" label={`${symbolIndexResult.summary.sourceFilesScanned.toLocaleString()} source files`} />
                    <Chip size="small" variant="outlined" label={`${symbolIndexResult.summary.symbolsFound.toLocaleString()} symbols`} />
                    <Chip size="small" variant="outlined" label={`${symbolIndexResult.summary.importsFound.toLocaleString()} imports`} />
                    <Chip size="small" variant="outlined" label={`${symbolIndexResult.summary.unsupportedFiles.toLocaleString()} unsupported`} />
                    <Chip size="small" variant="outlined" label={`${symbolIndexResult.summary.skippedFiles.toLocaleString()} skipped`} />
                  </Stack>
                  <Typography sx={{ mt: 1, color: colors.muted, fontSize: 10 }}>
                    Indexed {formatBackupDate(symbolIndexResult.indexedAt)}
                  </Typography>
                </Paper>

                {symbolIndexResult.notice && (
                  <Alert severity={symbolIndexResult.complete ? 'info' : 'warning'} sx={{ mb: 2 }}>
                    {symbolIndexResult.notice}
                  </Alert>
                )}

                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  sx={{ alignItems: { xs: 'stretch', sm: 'center' }, justifyContent: 'space-between', gap: 1, mb: 1.25 }}
                >
                  <ToggleButtonGroup
                    exclusive
                    size="small"
                    value={symbolIndexView}
                    onChange={(_, value: 'symbols' | 'imports' | null) => {
                      if (value) setSymbolIndexView(value)
                    }}
                    sx={{
                      '& .MuiToggleButton-root': {
                        px: 1.5,
                        borderColor: colors.border,
                        color: colors.muted,
                        fontSize: 11,
                        textTransform: 'none',
                      },
                      '& .MuiToggleButton-root.Mui-selected': {
                        color: colors.gold,
                        bgcolor: dark ? 'rgba(201,164,92,0.14)' : 'rgba(161,125,61,0.10)',
                      },
                    }}
                  >
                    <ToggleButton value="symbols">Symbols ({symbolIndexResult.symbols.length.toLocaleString()})</ToggleButton>
                    <ToggleButton value="imports">Imports ({symbolIndexResult.imports.length.toLocaleString()})</ToggleButton>
                  </ToggleButtonGroup>
                  <TextField
                    size="small"
                    value={symbolIndexQuery}
                    onChange={(event) => setSymbolIndexQuery(event.target.value)}
                    placeholder={symbolIndexView === 'symbols' ? 'Search name, file, kind or detail…' : 'Search module, file or imported name…'}
                    sx={{ width: { xs: '100%', sm: 360 } }}
                  />
                </Stack>

                {symbolIndexView === 'symbols' ? (
                  <>
                    <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75 }}>
                      <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                        DECLARATIONS
                      </Typography>
                      <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                        Showing {Math.min(filteredProjectSymbols.length, 1000).toLocaleString()} of {filteredProjectSymbols.length.toLocaleString()}
                      </Typography>
                    </Stack>
                    <Paper
                      variant="outlined"
                      sx={{
                        borderColor: colors.border,
                        bgcolor: colors.panelAlt,
                        maxHeight: 430,
                        overflow: 'auto',
                      }}
                    >
                      {filteredProjectSymbols.length > 0 ? (
                        <List dense disablePadding>
                          {filteredProjectSymbols.slice(0, 1000).map((symbol, index) => (
                            <ListItemButton
                              key={`${symbol.path}:${symbol.line}:${symbol.column}:${symbol.kind}:${symbol.name}:${index}`}
                              component="div"
                              disableRipple
                              sx={{
                                cursor: 'default',
                                alignItems: 'flex-start',
                                borderBottom: index < Math.min(filteredProjectSymbols.length, 1000) - 1
                                  ? `1px solid ${colors.border}`
                                  : 'none',
                              }}
                            >
                              <ListItemText
                                primary={
                                  <Stack direction="row" sx={{ alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                                    <Typography component="span" sx={{ color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 11, fontWeight: 700 }}>
                                      {symbol.name}
                                    </Typography>
                                    <Chip size="small" label={symbol.kind} sx={{ height: 19, fontSize: 9, textTransform: 'uppercase' }} />
                                    {symbol.exported && <Chip size="small" color="success" variant="outlined" label="exported" sx={{ height: 19, fontSize: 9 }} />}
                                  </Stack>
                                }
                                secondary={
                                  <Box component="span" sx={{ display: 'block', mt: 0.4 }}>
                                    <Typography component="span" sx={{ display: 'block', color: colors.muted, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10, overflowWrap: 'anywhere' }}>
                                      {symbol.path}:{symbol.line}:{symbol.column}
                                      {symbol.endLine > symbol.line ? `–${symbol.endLine}` : ''}
                                    </Typography>
                                    {(symbol.containerName || symbol.detail) && (
                                      <Typography component="span" sx={{ display: 'block', mt: 0.25, color: colors.muted, fontSize: 10, overflowWrap: 'anywhere' }}>
                                        {[symbol.containerName, symbol.detail].filter(Boolean).join(' · ')}
                                      </Typography>
                                    )}
                                  </Box>
                                }
                              />
                            </ListItemButton>
                          ))}
                        </List>
                      ) : (
                        <Typography sx={{ p: 2, color: colors.muted, fontSize: 12 }}>
                          No symbols match this search.
                        </Typography>
                      )}
                    </Paper>
                    {filteredProjectSymbols.length > 1000 && (
                      <Typography sx={{ mt: 0.75, color: colors.muted, fontSize: 10 }}>
                        The index contains more matches. This view is capped at 1,000 rows to keep the interface responsive.
                      </Typography>
                    )}
                  </>
                ) : (
                  <>
                    <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75 }}>
                      <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                        IMPORT DECLARATIONS
                      </Typography>
                      <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                        Showing {Math.min(filteredProjectImports.length, 500).toLocaleString()} of {filteredProjectImports.length.toLocaleString()}
                      </Typography>
                    </Stack>
                    <Paper
                      variant="outlined"
                      sx={{
                        borderColor: colors.border,
                        bgcolor: colors.panelAlt,
                        maxHeight: 430,
                        overflow: 'auto',
                      }}
                    >
                      {filteredProjectImports.length > 0 ? (
                        <List dense disablePadding>
                          {filteredProjectImports.slice(0, 500).map((entry, index) => (
                            <ListItemButton
                              key={`${entry.path}:${entry.line}:${entry.moduleSpecifier}:${index}`}
                              component="div"
                              disableRipple
                              sx={{
                                cursor: 'default',
                                alignItems: 'flex-start',
                                borderBottom: index < Math.min(filteredProjectImports.length, 500) - 1
                                  ? `1px solid ${colors.border}`
                                  : 'none',
                              }}
                            >
                              <ListItemText
                                primary={
                                  <Typography component="span" sx={{ display: 'block', color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 11, fontWeight: 700, overflowWrap: 'anywhere' }}>
                                    {entry.moduleSpecifier}
                                  </Typography>
                                }
                                secondary={
                                  <Box component="span" sx={{ display: 'block', mt: 0.35 }}>
                                    <Typography component="span" sx={{ display: 'block', color: colors.muted, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10, overflowWrap: 'anywhere' }}>
                                      {entry.path}:{entry.line}
                                    </Typography>
                                    <Typography component="span" sx={{ display: 'block', color: colors.muted, fontSize: 10, mt: 0.25, overflowWrap: 'anywhere' }}>
                                      {entry.isTypeOnly ? 'Type-only import' : 'Import'}{entry.names.length ? ` · ${entry.names.join(', ')}` : ''}
                                    </Typography>
                                  </Box>
                                }
                              />
                            </ListItemButton>
                          ))}
                        </List>
                      ) : (
                        <Typography sx={{ p: 2, color: colors.muted, fontSize: 12 }}>
                          No imports match this search.
                        </Typography>
                      )}
                    </Paper>
                    {filteredProjectImports.length > 500 && (
                      <Typography sx={{ mt: 0.75, color: colors.muted, fontSize: 10 }}>
                        The import list is capped at 500 visible rows to keep the interface responsive.
                      </Typography>
                    )}
                  </>
                )}
              </>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, flexWrap: 'wrap', gap: 1 }}>
            <Button
              onClick={() => void indexProjectSymbols()}
              disabled={!workspacePath || symbolIndexLoading}
              sx={{ color: colors.gold, mr: 'auto' }}
            >
              Re-index symbols
            </Button>
            <Button
              onClick={() => setSymbolIndexOpen(false)}
              disabled={symbolIndexLoading}
              sx={{ color: colors.muted }}
            >
              Close
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={dependencyGraphOpen}
          onClose={() => {
            if (!dependencyGraphLoading) setDependencyGraphOpen(false)
          }}
          fullWidth
          maxWidth="lg"
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Project Dependency Graph
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Read-only relationships inferred from JavaScript and TypeScript imports.
                </Typography>
              </Box>
              <Chip
                size="small"
                label={dependencyGraphLoading ? 'BUILDING GRAPH' : dependencyGraphResult?.complete ? 'GRAPH COMPLETE' : dependencyGraphResult ? 'PARTIAL GRAPH' : 'DEPENDENCY GRAPH'}
                sx={{
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontWeight: 750,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity="info"
              sx={{
                mb: 2,
                bgcolor: dark ? 'rgba(66,133,244,0.10)' : 'rgba(66,133,244,0.07)',
                color: colors.text,
              }}
            >
              The graph is built from the repository inventory and AST import index. It does not execute project code or modify workspace files. Internal file links, external packages, built-in modules and unresolved relative imports are shown separately.
            </Alert>

            {!workspacePath && (
              <Alert severity="warning" sx={{ mb: 2 }}>
                Open a workspace in Explorer before building its dependency graph.
              </Alert>
            )}
            {dependencyGraphError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {dependencyGraphError}
              </Alert>
            )}
            {dependencyGraphLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 2 }}>
                Scanning imports, resolving workspace files and identifying dependency cycles…
              </Typography>
            )}

            {dependencyGraphResult && (
              <>
                <Paper
                  variant="outlined"
                  sx={{
                    p: 1.5,
                    mb: 2,
                    borderColor: colors.border,
                    bgcolor: colors.panelAlt,
                  }}
                >
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    ANALYZED WORKSPACE
                  </Typography>
                  <Typography
                    component="code"
                    sx={{
                      display: 'block',
                      color: colors.text,
                      fontFamily: '"JetBrains Mono", Consolas, monospace',
                      fontSize: 10,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {dependencyGraphResult.workspaceRoot}
                  </Typography>
                  <Stack direction="row" sx={{ mt: 1.25, gap: 1, flexWrap: 'wrap' }}>
                    <Chip size="small" variant="outlined" label={`${dependencyGraphResult.summary.filesIncluded.toLocaleString()} files`} />
                    <Chip size="small" variant="outlined" label={`${dependencyGraphResult.summary.internalDependencies.toLocaleString()} internal links`} />
                    <Chip size="small" variant="outlined" label={`${dependencyGraphResult.summary.externalPackages.toLocaleString()} packages`} />
                    <Chip size="small" variant="outlined" label={`${dependencyGraphResult.summary.builtInModules.toLocaleString()} built-ins`} />
                    <Chip size="small" variant="outlined" label={`${dependencyGraphResult.summary.unresolvedImports.toLocaleString()} unresolved`} />
                    <Chip
                      size="small"
                      color={dependencyGraphResult.summary.circularDependencies > 0 ? 'warning' : 'success'}
                      variant="outlined"
                      label={`${dependencyGraphResult.summary.circularDependencies.toLocaleString()} circular dependencies`}
                    />
                  </Stack>
                  <Typography sx={{ mt: 1, color: colors.muted, fontSize: 10 }}>
                    Generated {formatBackupDate(dependencyGraphResult.generatedAt)}
                  </Typography>
                </Paper>

                {dependencyGraphResult.notice && (
                  <Alert severity={dependencyGraphResult.complete ? 'info' : 'warning'} sx={{ mb: 2 }}>
                    {dependencyGraphResult.notice}
                  </Alert>
                )}

                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  sx={{ alignItems: { xs: 'stretch', sm: 'center' }, justifyContent: 'space-between', gap: 1, mb: 1.25 }}
                >
                  <ToggleButtonGroup
                    exclusive
                    size="small"
                    value={dependencyGraphView}
                    onChange={(_, value: 'nodes' | 'edges' | 'unresolved' | null) => {
                      if (value) setDependencyGraphView(value)
                    }}
                    sx={{
                      '& .MuiToggleButton-root': {
                        px: 1.25,
                        borderColor: colors.border,
                        color: colors.muted,
                        fontSize: 11,
                        textTransform: 'none',
                      },
                      '& .MuiToggleButton-root.Mui-selected': {
                        color: colors.gold,
                        bgcolor: dark ? 'rgba(201,164,92,0.14)' : 'rgba(161,125,61,0.10)',
                      },
                    }}
                  >
                    <ToggleButton value="nodes">Nodes ({dependencyGraphResult.nodes.length.toLocaleString()})</ToggleButton>
                    <ToggleButton value="edges">Relationships ({dependencyGraphResult.edges.length.toLocaleString()})</ToggleButton>
                    <ToggleButton value="unresolved">Unresolved ({dependencyGraphResult.unresolved.length.toLocaleString()})</ToggleButton>
                  </ToggleButtonGroup>
                  <TextField
                    size="small"
                    value={dependencyGraphQuery}
                    onChange={(event) => setDependencyGraphQuery(event.target.value)}
                    placeholder={
                      dependencyGraphView === 'nodes'
                        ? 'Search node, file or type…'
                        : dependencyGraphView === 'edges'
                          ? 'Search import, source or target…'
                          : 'Search unresolved import or file…'
                    }
                    sx={{ width: { xs: '100%', sm: 360 } }}
                  />
                </Stack>

                {dependencyGraphView === 'nodes' && (
                  <>
                    <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75 }}>
                      <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                        DEPENDENCY NODES
                      </Typography>
                      <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                        Showing {Math.min(filteredDependencyNodes.length, 1000).toLocaleString()} of {filteredDependencyNodes.length.toLocaleString()}
                      </Typography>
                    </Stack>
                    <Paper variant="outlined" sx={{ borderColor: colors.border, bgcolor: colors.panelAlt, maxHeight: 430, overflow: 'auto' }}>
                      {filteredDependencyNodes.length > 0 ? (
                        <List dense disablePadding>
                          {filteredDependencyNodes.slice(0, 1000).map((node, index) => (
                            <ListItemButton
                              key={node.id}
                              component="div"
                              disableRipple
                              sx={{
                                cursor: 'default',
                                alignItems: 'flex-start',
                                borderBottom: index < Math.min(filteredDependencyNodes.length, 1000) - 1 ? `1px solid ${colors.border}` : 'none',
                              }}
                            >
                              <ListItemText
                                primary={
                                  <Stack direction="row" sx={{ alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                                    <Typography component="span" sx={{ color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 11, fontWeight: 700, overflowWrap: 'anywhere' }}>
                                      {node.label}
                                    </Typography>
                                    <Chip
                                      size="small"
                                      label={node.kind}
                                      color={node.kind === 'file' ? 'default' : node.kind === 'package' ? 'info' : 'secondary'}
                                      sx={{ height: 19, fontSize: 9, textTransform: 'uppercase' }}
                                    />
                                  </Stack>
                                }
                                secondary={
                                  <Box component="span" sx={{ display: 'block', mt: 0.4 }}>
                                    {node.path && (
                                      <Typography component="span" sx={{ display: 'block', color: colors.muted, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10, overflowWrap: 'anywhere' }}>
                                        {node.path}
                                      </Typography>
                                    )}
                                    <Typography component="span" sx={{ display: 'block', mt: 0.25, color: colors.muted, fontSize: 10 }}>
                                      {node.language ? `${node.language} · ` : ''}{node.importCount} outgoing · {node.importedByCount} incoming
                                    </Typography>
                                  </Box>
                                }
                              />
                            </ListItemButton>
                          ))}
                        </List>
                      ) : (
                        <Typography sx={{ p: 2, color: colors.muted, fontSize: 12 }}>
                          No dependency nodes match this search.
                        </Typography>
                      )}
                    </Paper>
                    {filteredDependencyNodes.length > 1000 && (
                      <Typography sx={{ mt: 0.75, color: colors.muted, fontSize: 10 }}>
                        The node list is capped at 1,000 visible rows to keep the interface responsive.
                      </Typography>
                    )}
                  </>
                )}

                {dependencyGraphView === 'edges' && (
                  <>
                    <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75 }}>
                      <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                        IMPORT RELATIONSHIPS
                      </Typography>
                      <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                        Showing {Math.min(filteredDependencyEdges.length, 1500).toLocaleString()} of {filteredDependencyEdges.length.toLocaleString()}
                      </Typography>
                    </Stack>
                    <Paper variant="outlined" sx={{ borderColor: colors.border, bgcolor: colors.panelAlt, maxHeight: 430, overflow: 'auto' }}>
                      {filteredDependencyEdges.length > 0 ? (
                        <List dense disablePadding>
                          {filteredDependencyEdges.slice(0, 1500).map((edge, index) => {
                            const source = dependencyGraphResult?.nodes.find((node) => node.id === edge.source)
                            const target = dependencyGraphResult?.nodes.find((node) => node.id === edge.target)
                            return (
                              <ListItemButton
                                key={edge.id}
                                component="div"
                                disableRipple
                                sx={{
                                  cursor: 'default',
                                  alignItems: 'flex-start',
                                  borderBottom: index < Math.min(filteredDependencyEdges.length, 1500) - 1 ? `1px solid ${colors.border}` : 'none',
                                }}
                              >
                                <ListItemText
                                  primary={
                                    <Typography component="span" sx={{ display: 'block', color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 11, fontWeight: 700, overflowWrap: 'anywhere' }}>
                                      {edge.moduleSpecifier}
                                    </Typography>
                                  }
                                  secondary={
                                    <Box component="span" sx={{ display: 'block', mt: 0.35 }}>
                                      <Typography component="span" sx={{ display: 'block', color: colors.muted, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10, overflowWrap: 'anywhere' }}>
                                        {source?.path ?? source?.label ?? edge.source} → {target?.path ?? target?.label ?? edge.target}
                                      </Typography>
                                      <Typography component="span" sx={{ display: 'block', color: colors.muted, fontSize: 10, mt: 0.25 }}>
                                        Import at line {edge.line}
                                      </Typography>
                                    </Box>
                                  }
                                />
                              </ListItemButton>
                            )
                          })}
                        </List>
                      ) : (
                        <Typography sx={{ p: 2, color: colors.muted, fontSize: 12 }}>
                          No dependency relationships match this search.
                        </Typography>
                      )}
                    </Paper>
                    {filteredDependencyEdges.length > 1500 && (
                      <Typography sx={{ mt: 0.75, color: colors.muted, fontSize: 10 }}>
                        The relationship list is capped at 1,500 visible rows to keep the interface responsive.
                      </Typography>
                    )}
                  </>
                )}

                {dependencyGraphView === 'unresolved' && (
                  <>
                    <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.75 }}>
                      <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                        UNRESOLVED RELATIVE IMPORTS
                      </Typography>
                      <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                        Showing {Math.min(filteredUnresolvedImports.length, 1000).toLocaleString()} of {filteredUnresolvedImports.length.toLocaleString()}
                      </Typography>
                    </Stack>
                    <Paper variant="outlined" sx={{ borderColor: colors.border, bgcolor: colors.panelAlt, maxHeight: 430, overflow: 'auto' }}>
                      {filteredUnresolvedImports.length > 0 ? (
                        <List dense disablePadding>
                          {filteredUnresolvedImports.slice(0, 1000).map((entry, index) => (
                            <ListItemButton
                              key={`${entry.sourcePath}:${entry.line}:${entry.moduleSpecifier}:${index}`}
                              component="div"
                              disableRipple
                              sx={{
                                cursor: 'default',
                                alignItems: 'flex-start',
                                borderBottom: index < Math.min(filteredUnresolvedImports.length, 1000) - 1 ? `1px solid ${colors.border}` : 'none',
                              }}
                            >
                              <ListItemText
                                primary={
                                  <Typography component="span" sx={{ display: 'block', color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 11, fontWeight: 700, overflowWrap: 'anywhere' }}>
                                    {entry.moduleSpecifier}
                                  </Typography>
                                }
                                secondary={
                                  <Typography component="span" sx={{ display: 'block', color: colors.muted, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10, mt: 0.35, overflowWrap: 'anywhere' }}>
                                    {entry.sourcePath}:{entry.line}
                                  </Typography>
                                }
                              />
                            </ListItemButton>
                          ))
                          }
                        </List>
                      ) : (
                        <Typography sx={{ p: 2, color: colors.muted, fontSize: 12 }}>
                          No unresolved imports match this search.
                        </Typography>
                      )}
                    </Paper>
                  </>
                )}
              </>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, flexWrap: 'wrap', gap: 1 }}>
            <Button
              onClick={() => void buildDependencyGraph()}
              disabled={!workspacePath || dependencyGraphLoading}
              sx={{ color: colors.gold, mr: 'auto' }}
            >
              Rebuild graph
            </Button>
            <Button
              onClick={() => setDependencyGraphOpen(false)}
              disabled={dependencyGraphLoading}
              sx={{ color: colors.muted }}
            >
              Close
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={projectMemoryOpen}
          onClose={() => {
            if (!projectMemorySaving && !projectMemoryDeleting) setProjectMemoryOpen(false)
          }}
          fullWidth
          maxWidth="lg"
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
                minHeight: 'min(680px, 82vh)',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Persistent Project Memory
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Workspace-specific notes, architecture, conventions, decisions and tasks. Stored outside the repository.
                </Typography>
              </Box>
              <Chip
                size="small"
                label={projectMemoryLoading ? 'LOADING' : `${projectMemoryResult?.records.length ?? 0} RECORDS`}
                sx={{
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontWeight: 750,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity="info"
              sx={{
                mb: 2,
                bgcolor: dark ? 'rgba(66,133,244,0.10)' : 'rgba(66,133,244,0.07)',
                color: colors.text,
              }}
            >
              Memories are saved separately for each workspace under the application's user data directory. This screen only stores information you enter; scanner, symbol and dependency results are not automatically converted into memories.
            </Alert>

            {!workspacePath && (
              <Alert severity="warning" sx={{ mb: 2 }}>
                Open a workspace in Explorer before accessing project memory.
              </Alert>
            )}
            {projectMemoryError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {projectMemoryError}
              </Alert>
            )}
            {projectMemoryNotice && (
              <Alert severity="success" sx={{ mb: 2 }}>
                {projectMemoryNotice}
              </Alert>
            )}
            {projectMemoryLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 2 }}>
                Loading memory for the active workspace…
              </Typography>
            )}

            {projectMemoryResult && (
              <Paper
                variant="outlined"
                sx={{
                  p: 1.25,
                  mb: 2,
                  borderColor: colors.border,
                  bgcolor: colors.panelAlt,
                }}
              >
                <Typography sx={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.5, mb: 0.5 }}>
                  MEMORY WORKSPACE
                </Typography>
                <Typography
                  component="code"
                  sx={{
                    display: 'block',
                    color: colors.text,
                    fontFamily: '"JetBrains Mono", Consolas, monospace',
                    fontSize: 10,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {projectMemoryResult.workspaceRoot}
                </Typography>
                <Typography sx={{ mt: 0.6, color: colors.muted, fontSize: 10 }}>
                  Last updated {formatBackupDate(projectMemoryResult.updatedAt)} · Store version {projectMemoryResult.version}
                </Typography>
              </Paper>
            )}

            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 0.95fr) minmax(0, 1.05fr)' },
                gap: 2,
                alignItems: 'start',
              }}
            >
              <Box sx={{ minWidth: 0 }}>
                <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 1 }}>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                    {editingProjectMemoryId ? 'EDIT MEMORY' : 'ADD A MEMORY'}
                  </Typography>
                  {editingProjectMemoryId && (
                    <Chip size="small" label="EDITING" color="warning" variant="outlined" />
                  )}
                </Stack>
                <Paper
                  variant="outlined"
                  sx={{ p: 1.5, borderColor: colors.border, bgcolor: colors.panelAlt }}
                >
                  <TextField
                    select
                    fullWidth
                    size="small"
                    label="Category"
                    value={projectMemoryCategory}
                    onChange={(event) => setProjectMemoryCategory(event.target.value as ProjectMemoryCategory)}
                    disabled={!workspacePath || projectMemorySaving}
                    sx={{ mb: 1.5 }}
                  >
                    <MenuItem value="architecture">Architecture</MenuItem>
                    <MenuItem value="convention">Convention</MenuItem>
                    <MenuItem value="decision">Decision</MenuItem>
                    <MenuItem value="task">Task</MenuItem>
                    <MenuItem value="note">Note</MenuItem>
                  </TextField>
                  <TextField
                    fullWidth
                    size="small"
                    label="Title"
                    value={projectMemoryTitle}
                    onChange={(event) => setProjectMemoryTitle(event.target.value)}
                    disabled={!workspacePath || projectMemorySaving}
                    slotProps={{ htmlInput: { maxLength: 160 } }}
                    helperText={`${projectMemoryTitle.length}/160`}
                    sx={{ mb: 1.5 }}
                  />
                  <TextField
                    fullWidth
                    multiline
                    minRows={7}
                    maxRows={12}
                    label="Memory content"
                    value={projectMemoryContent}
                    onChange={(event) => setProjectMemoryContent(event.target.value)}
                    disabled={!workspacePath || projectMemorySaving}
                    slotProps={{ htmlInput: { maxLength: 20000 } }}
                    helperText={`${projectMemoryContent.length.toLocaleString()}/20,000 characters`}
                    spellCheck
                  />
                  <Stack direction="row" sx={{ justifyContent: 'flex-end', gap: 1, mt: 1.5 }}>
                    {editingProjectMemoryId && (
                      <Button
                        size="small"
                        onClick={handleCancelProjectMemoryEdit}
                        disabled={projectMemorySaving}
                        sx={{ color: colors.muted }}
                      >
                        Cancel edit
                      </Button>
                    )}
                    <Button
                      size="small"
                      variant="contained"
                      onClick={() => void handleSaveProjectMemory()}
                      disabled={
                        !workspacePath ||
                        projectMemorySaving ||
                        !projectMemoryTitle.trim() ||
                        !projectMemoryContent.trim()
                      }
                      sx={{ bgcolor: colors.gold, color: '#090909', '&:hover': { bgcolor: colors.goldHover } }}
                    >
                      {projectMemorySaving ? 'Saving…' : editingProjectMemoryId ? 'Update memory' : 'Save memory'}
                    </Button>
                  </Stack>
                </Paper>
                <Typography sx={{ color: colors.muted, fontSize: 10, mt: 0.8 }}>
                  Up to 500 records per workspace. Titles are limited to 160 characters; content to 20,000 characters.
                </Typography>
              </Box>

              <Box sx={{ minWidth: 0 }}>
                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  sx={{ alignItems: { xs: 'stretch', sm: 'center' }, justifyContent: 'space-between', gap: 1, mb: 1 }}
                >
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5 }}>
                    SAVED MEMORIES ({projectMemoryResult?.records.length ?? 0})
                  </Typography>
                  <TextField
                    size="small"
                    value={projectMemoryQuery}
                    onChange={(event) => setProjectMemoryQuery(event.target.value)}
                    placeholder="Search title, content or category…"
                    sx={{ width: { xs: '100%', sm: 270 } }}
                  />
                </Stack>
                <Paper
                  variant="outlined"
                  sx={{
                    borderColor: colors.border,
                    bgcolor: colors.panelAlt,
                    maxHeight: 560,
                    overflow: 'auto',
                  }}
                >
                  {filteredProjectMemoryRecords.length > 0 ? (
                    <List dense disablePadding>
                      {filteredProjectMemoryRecords.map((record, index) => (
                        <ListItemButton
                          key={record.id}
                          selected={editingProjectMemoryId === record.id}
                          onClick={() => handleEditProjectMemory(record)}
                          sx={{
                            alignItems: 'flex-start',
                            borderBottom: index < filteredProjectMemoryRecords.length - 1
                              ? `1px solid ${colors.border}`
                              : 'none',
                            '&.Mui-selected': {
                              bgcolor: dark ? 'rgba(201,164,92,0.13)' : 'rgba(161,125,61,0.10)',
                            },
                            '&.Mui-selected:hover': {
                              bgcolor: dark ? 'rgba(201,164,92,0.18)' : 'rgba(161,125,61,0.15)',
                            },
                          }}
                        >
                          <ListItemText
                            primary={
                              <Stack direction="row" sx={{ alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                                <Typography component="span" sx={{ color: colors.text, fontSize: 12, fontWeight: 750 }}>
                                  {record.title}
                                </Typography>
                                <Chip
                                  size="small"
                                  label={record.category}
                                  sx={{ height: 19, fontSize: 9, textTransform: 'capitalize' }}
                                />
                              </Stack>
                            }
                            secondary={
                              <Box component="span" sx={{ display: 'block', mt: 0.4 }}>
                                <Typography
                                  component="span"
                                  sx={{
                                    display: 'block',
                                    color: colors.muted,
                                    fontSize: 10,
                                    whiteSpace: 'pre-wrap',
                                    overflowWrap: 'anywhere',
                                  }}
                                >
                                  {record.content.length > 260
                                    ? `${record.content.slice(0, 260)}…`
                                    : record.content}
                                </Typography>
                                <Typography component="span" sx={{ display: 'block', mt: 0.45, color: colors.muted, fontSize: 9 }}>
                                  {record.source} · Updated {formatBackupDate(record.updatedAt)}
                                </Typography>
                              </Box>
                            }
                          />
                          <Button
                            size="small"
                            color="error"
                            onClick={(event) => {
                              event.stopPropagation()
                              setProjectMemoryDeleteTarget(record)
                            }}
                            disabled={projectMemoryDeleting}
                            sx={{ minWidth: 0, ml: 0.5, px: 0.75, fontSize: 10 }}
                          >
                            Delete
                          </Button>
                        </ListItemButton>
                      ))}
                    </List>
                  ) : (
                    <Box sx={{ p: 2 }}>
                      <Typography sx={{ color: colors.muted, fontSize: 12 }}>
                        {projectMemoryResult?.records.length
                          ? 'No memories match this search.'
                          : 'No memories have been saved for this workspace yet. Add an architecture note, convention, decision, task or general project note to begin.'}
                      </Typography>
                    </Box>
                  )}
                </Paper>
              </Box>
            </Box>
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, flexWrap: 'wrap', gap: 1 }}>
            <Button
              onClick={() => void loadProjectMemory()}
              disabled={!workspacePath || projectMemoryLoading || projectMemorySaving || projectMemoryDeleting}
              sx={{ color: colors.gold, mr: 'auto' }}
            >
              Refresh memory
            </Button>
            <Button
              onClick={() => setProjectMemoryOpen(false)}
              disabled={projectMemorySaving || projectMemoryDeleting}
              sx={{ color: colors.muted }}
            >
              Close
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={contextRetrievalOpen}
          onClose={() => {
            if (!contextRetrievalLoading) setContextRetrievalOpen(false)
          }}
          fullWidth
          maxWidth="lg"
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
                minHeight: 'min(680px, 82vh)',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Project Context Retrieval
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Find relevant files, symbols, dependencies, project memories and source excerpts for a coding task.
                </Typography>
              </Box>
              <Chip
                size="small"
                label={contextRetrievalLoading ? 'RETRIEVING' : contextRetrievalResult ? 'CONTEXT READY' : 'READ ONLY'}
                sx={{
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontWeight: 750,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity="info"
              sx={{
                mb: 2,
                bgcolor: dark ? 'rgba(66,133,244,0.10)' : 'rgba(66,133,244,0.07)',
                color: colors.text,
              }}
            >
              Retrieval is read-only. It builds fresh project indexes for this request, searches workspace memory, and assembles a bounded context package. It does not edit or execute project files.
            </Alert>

            {!workspacePath && (
              <Alert severity="warning" sx={{ mb: 2 }}>
                Open a workspace in Explorer before retrieving project context.
              </Alert>
            )}
            {contextRetrievalError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {contextRetrievalError}
              </Alert>
            )}

            <Paper variant="outlined" sx={{ p: 1.5, mb: 2, borderColor: colors.border, bgcolor: colors.panelAlt }}>
              <Typography sx={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                DESCRIBE YOUR TASK
              </Typography>
              <TextField
                fullWidth
                multiline
                minRows={2}
                maxRows={5}
                value={contextRetrievalQuery}
                onChange={(event) => setContextRetrievalQuery(event.target.value)}
                placeholder="Example: Add authentication with a login form, API validation and protected routes."
                slotProps={{ htmlInput: { maxLength: 4000 } }}
                disabled={contextRetrievalLoading}
              />
              <Stack direction={{ xs: 'column', sm: 'row' }} sx={{ mt: 1, alignItems: { xs: 'stretch', sm: 'center' }, justifyContent: 'space-between', gap: 1 }}>
                <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                  Hybrid retrieval · Up to 12 files · 30 symbols · 30,000 context characters
                </Typography>
                <Button
                  variant="contained"
                  onClick={() => void retrieveProjectContext()}
                  disabled={!workspacePath || contextRetrievalLoading || !contextRetrievalQuery.trim()}
                  sx={{ minWidth: 150 }}
                >
                  {contextRetrievalLoading ? 'Retrieving…' : 'Retrieve context'}
                </Button>
              </Stack>
            </Paper>

            {contextRetrievalLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 2 }}>
                Scanning the workspace, indexing symbols and dependencies, searching project memory, and extracting relevant source context…
              </Typography>
            )}

            {contextRetrievalResult && (
              <Stack spacing={1.5}>
                <Paper variant="outlined" sx={{ p: 1.5, borderColor: colors.border, bgcolor: colors.panelAlt }}>
                  <Typography sx={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.5, mb: 0.6 }}>
                    RETRIEVAL SUMMARY
                  </Typography>
                  <Typography component="code" sx={{ display: 'block', color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10, overflowWrap: 'anywhere' }}>
                    {contextRetrievalResult.workspaceRoot}
                  </Typography>
                  <Stack direction="row" sx={{ mt: 1, gap: 0.75, flexWrap: 'wrap' }}>
                    <Chip size="small" label={`${contextRetrievalResult.metadata.filesIncluded} files`} />
                    <Chip size="small" label={`${contextRetrievalResult.metadata.symbolsIncluded} symbols`} />
                    <Chip size="small" label={`${contextRetrievalResult.metadata.memoriesIncluded} memories`} />
                    <Chip size="small" label={`${contextRetrievalResult.metadata.sourceExcerptsIncluded} excerpts`} />
                    <Chip size="small" label={`${contextRetrievalResult.metadata.totalCharacters.toLocaleString()} characters`} />
                    <Chip size="small" label={contextRetrievalResult.retrievalMethod.toUpperCase()} />
                  </Stack>
                  <Typography sx={{ mt: 0.8, color: colors.muted, fontSize: 10 }}>
                    Generated {formatBackupDate(contextRetrievalResult.generatedAt)} · {contextRetrievalResult.metadata.truncated ? 'Context budget reached; some results were omitted.' : 'Context package is within the configured budget.'}
                  </Typography>
                </Paper>

                {contextRetrievalResult.warnings.length > 0 && (
                  <Alert severity="warning">
                    <Stack spacing={0.5}>
                      {contextRetrievalResult.warnings.map((warning, index) => (
                        <Box key={`${warning.code}-${index}`}>
                          <Typography component="span" sx={{ fontSize: 11, fontWeight: 800, mr: 0.75 }}>{warning.code}</Typography>
                          <Typography component="span" sx={{ fontSize: 11 }}>{warning.message}</Typography>
                        </Box>
                      ))}
                    </Stack>
                  </Alert>
                )}

                <Box>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    RELEVANT FILES ({contextRetrievalResult.relevantFiles.length})
                  </Typography>
                  <Paper variant="outlined" sx={{ borderColor: colors.border, bgcolor: colors.panelAlt }}>
                    {contextRetrievalResult.relevantFiles.length ? (
                      <List dense disablePadding>
                        {contextRetrievalResult.relevantFiles.map((file, index) => (
                          <ListItemButton key={file.path} component="div" disableRipple sx={{ cursor: 'default', borderBottom: index < contextRetrievalResult.relevantFiles.length - 1 ? `1px solid ${colors.border}` : 'none' }}>
                            <ListItemText
                              primary={<Typography component="span" sx={{ display: 'block', color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 11, overflowWrap: 'anywhere' }}>{file.path}</Typography>}
                              secondary={<Typography component="span" sx={{ display: 'block', mt: 0.35, color: colors.muted, fontSize: 10 }}>{file.language} · {formatHandoffBytes(file.sizeBytes)} · Score {file.relevanceScore.toFixed(2)} · {file.reason}</Typography>}
                            />
                          </ListItemButton>
                        ))}
                      </List>
                    ) : <Typography sx={{ p: 1.5, color: colors.muted, fontSize: 11 }}>No relevant files were selected.</Typography>}
                  </Paper>
                </Box>

                <Box>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    SYMBOLS ({contextRetrievalResult.symbols.length})
                  </Typography>
                  <Paper variant="outlined" sx={{ borderColor: colors.border, bgcolor: colors.panelAlt }}>
                    {contextRetrievalResult.symbols.length ? (
                      <List dense disablePadding>
                        {contextRetrievalResult.symbols.map((symbol, index) => (
                          <ListItemButton key={`${symbol.path}:${symbol.line}:${symbol.name}`} component="div" disableRipple sx={{ cursor: 'default', borderBottom: index < contextRetrievalResult.symbols.length - 1 ? `1px solid ${colors.border}` : 'none' }}>
                            <ListItemText
                              primary={<Typography component="span" sx={{ color: colors.text, fontSize: 11, fontWeight: 700 }}>{symbol.name} <Typography component="span" sx={{ color: colors.muted, fontSize: 10 }}>· {symbol.kind}</Typography></Typography>}
                              secondary={<Typography component="span" sx={{ color: colors.muted, fontSize: 10, fontFamily: '"JetBrains Mono", Consolas, monospace', overflowWrap: 'anywhere' }}>{symbol.path}:{symbol.line}–{symbol.endLine} · {symbol.exported ? 'exported' : 'local'} · {symbol.reason}</Typography>}
                            />
                          </ListItemButton>
                        ))}
                      </List>
                    ) : <Typography sx={{ p: 1.5, color: colors.muted, fontSize: 11 }}>No relevant symbols were selected.</Typography>}
                  </Paper>
                </Box>

                <Box>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    ARCHITECTURE & PROJECT MEMORIES ({contextRetrievalResult.architecture.length + contextRetrievalResult.projectMemories.length})
                  </Typography>
                  <Paper variant="outlined" sx={{ p: 1.25, borderColor: colors.border, bgcolor: colors.panelAlt }}>
                    {[...contextRetrievalResult.architecture, ...contextRetrievalResult.projectMemories].length ? (
                      <Stack spacing={1}>
                        {[...contextRetrievalResult.architecture, ...contextRetrievalResult.projectMemories].map((memory) => (
                          <Box key={memory.id}>
                            <Stack direction="row" sx={{ alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
                              <Typography sx={{ color: colors.text, fontSize: 11, fontWeight: 750 }}>{memory.title}</Typography>
                              <Chip size="small" label={memory.category} sx={{ height: 18, fontSize: 9 }} />
                            </Stack>
                            <Typography sx={{ mt: 0.35, color: colors.muted, fontSize: 10, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{memory.content}</Typography>
                            <Typography sx={{ mt: 0.25, color: colors.muted, fontSize: 9 }}>{memory.reason}</Typography>
                          </Box>
                        ))}
                      </Stack>
                    ) : <Typography sx={{ color: colors.muted, fontSize: 11 }}>No relevant project memories were found.</Typography>}
                  </Paper>
                </Box>

                <Box>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    DEPENDENCIES ({contextRetrievalResult.dependencies.length})
                  </Typography>
                  <Paper variant="outlined" sx={{ borderColor: colors.border, bgcolor: colors.panelAlt }}>
                    {contextRetrievalResult.dependencies.length ? (
                      <List dense disablePadding>
                        {contextRetrievalResult.dependencies.map((dependency, index) => (
                          <ListItemButton key={`${dependency.sourcePath}:${dependency.line}:${dependency.moduleSpecifier}`} component="div" disableRipple sx={{ cursor: 'default', borderBottom: index < contextRetrievalResult.dependencies.length - 1 ? `1px solid ${colors.border}` : 'none' }}>
                            <ListItemText
                              primary={<Typography component="span" sx={{ color: colors.text, fontSize: 10, fontFamily: '"JetBrains Mono", Consolas, monospace', overflowWrap: 'anywhere' }}>{dependency.sourcePath}:{dependency.line} → {dependency.targetPath}</Typography>}
                              secondary={<Typography component="span" sx={{ color: colors.muted, fontSize: 10 }}>{dependency.moduleSpecifier} · {dependency.reason}</Typography>}
                            />
                          </ListItemButton>
                        ))}
                      </List>
                    ) : <Typography sx={{ p: 1.5, color: colors.muted, fontSize: 11 }}>No dependency relationships were selected.</Typography>}
                  </Paper>
                </Box>

                <Box>
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    SOURCE EXCERPTS ({contextRetrievalResult.sourceExcerpts.length})
                  </Typography>
                  <Stack spacing={1}>
                    {contextRetrievalResult.sourceExcerpts.length ? contextRetrievalResult.sourceExcerpts.map((excerpt, index) => (
                      <Paper key={`${excerpt.path}:${excerpt.startLine}:${index}`} variant="outlined" sx={{ p: 1.25, borderColor: colors.border, bgcolor: colors.panelAlt }}>
                        <Typography sx={{ color: colors.text, fontSize: 10, fontWeight: 750, fontFamily: '"JetBrains Mono", Consolas, monospace', overflowWrap: 'anywhere' }}>{excerpt.path}:{excerpt.startLine}–{excerpt.endLine}</Typography>
                        <Typography sx={{ mt: 0.35, color: colors.muted, fontSize: 10 }}>{excerpt.reason}</Typography>
                        <Box component="pre" sx={{ mt: 1, mb: 0, p: 1, maxHeight: 280, overflow: 'auto', borderRadius: 1, bgcolor: dark ? '#090909' : '#f7f7f4', color: colors.text, fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 10, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{excerpt.content}</Box>
                      </Paper>
                    )) : <Paper variant="outlined" sx={{ p: 1.5, borderColor: colors.border, bgcolor: colors.panelAlt }}><Typography sx={{ color: colors.muted, fontSize: 11 }}>No source excerpts were included.</Typography></Paper>}
                  </Stack>
                </Box>
              </Stack>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, flexWrap: 'wrap', gap: 1 }}>
            <Button
              onClick={() => void retrieveProjectContext()}
              disabled={!workspacePath || contextRetrievalLoading || !contextRetrievalQuery.trim()}
              sx={{ color: colors.gold, mr: 'auto' }}
            >
              Retrieve again
            </Button>
            <Button
              onClick={() => setContextRetrievalOpen(false)}
              disabled={contextRetrievalLoading}
              sx={{ color: colors.muted }}
            >
              Close
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={Boolean(projectMemoryDeleteTarget)}
          onClose={() => {
            if (!projectMemoryDeleting) setProjectMemoryDeleteTarget(null)
          }}
          maxWidth="xs"
          fullWidth
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ fontSize: 16, fontWeight: 750 }}>
            Delete this project memory?
          </DialogTitle>
          <DialogContent>
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              This permanently deletes the selected record from this workspace's project memory store.
            </Alert>
            {projectMemoryDeleteTarget && (
              <>
                <Typography sx={{ fontSize: 13, fontWeight: 750 }}>
                  {projectMemoryDeleteTarget.title}
                </Typography>
                <Typography sx={{ color: colors.muted, fontSize: 11, mt: 0.5 }}>
                  Category: {projectMemoryDeleteTarget.category}
                </Typography>
              </>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}` }}>
            <Button
              onClick={() => setProjectMemoryDeleteTarget(null)}
              disabled={projectMemoryDeleting}
              sx={{ color: colors.muted }}
            >
              Cancel
            </Button>
            <Button
              variant="contained"
              color="error"
              onClick={() => void handleDeleteProjectMemory()}
              disabled={!projectMemoryDeleteTarget || projectMemoryDeleting}
            >
              {projectMemoryDeleting ? 'Deleting…' : 'Delete memory'}
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={testRunnerOpen}
          onClose={() => {
            if (!testRunBusy) {
              setTestRunnerOpen(false)
              setTestRunConfirmOpen(false)
            }
          }}
          fullWidth
          maxWidth="md"
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ pb: 1 }}>
            <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 2 }}>
              <Box>
                <Typography sx={{ fontSize: 17, fontWeight: 750 }}>
                  Controlled Test Runner
                </Typography>
                <Typography sx={{ mt: 0.4, color: colors.muted, fontSize: 12 }}>
                  Inspect supported Node.js scripts, review the exact command, then approve execution.
                </Typography>
              </Box>
              <Chip
                size="small"
                label={testRunBusy ? 'RUNNING' : testInspection?.projectType === 'node' ? 'NODE PROJECT' : 'INSPECTION'}
                sx={{
                  bgcolor: dark ? 'rgba(201,164,92,0.12)' : 'rgba(161,125,61,0.10)',
                  color: colors.gold,
                  fontWeight: 750,
                }}
              />
            </Stack>
          </DialogTitle>
          <DialogContent dividers sx={{ borderColor: colors.border }}>
            <Alert
              severity="warning"
              sx={{
                mb: 2,
                bgcolor: dark ? 'rgba(237,169,52,0.09)' : 'rgba(237,169,52,0.08)',
                color: colors.text,
              }}
            >
              Package scripts are project code and may run other commands. Inspection does not execute them. Review the script definition and command, then use the separate approval step to run it.
            </Alert>

            {!workspacePath && (
              <Alert severity="info" sx={{ mb: 2 }}>
                Open a workspace in Explorer before using the Test Runner.
              </Alert>
            )}
            {testInspectionError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {testInspectionError}
              </Alert>
            )}
            {testRunError && (
              <Alert severity="error" sx={{ mb: 2 }}>
                {testRunError}
              </Alert>
            )}
            {testInspectionLoading && (
              <Typography sx={{ color: colors.muted, fontSize: 12, py: 1.5 }}>
                Inspecting the workspace package.json…
              </Typography>
            )}

            {testInspection && !testInspectionLoading && (
              <>
                <Paper
                  variant="outlined"
                  sx={{
                    p: 1.5,
                    mb: 2,
                    borderColor: colors.border,
                    bgcolor: colors.panelAlt,
                  }}
                >
                  <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                    INSPECTED WORKSPACE
                  </Typography>
                  <Typography
                    component="code"
                    sx={{
                      display: 'block',
                      color: colors.text,
                      fontFamily: '"JetBrains Mono", Consolas, monospace',
                      fontSize: 10,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {testInspection.workspaceRoot}
                  </Typography>
                  <Stack direction="row" sx={{ mt: 1, gap: 1, flexWrap: 'wrap' }}>
                    <Chip size="small" variant="outlined" label={`Project: ${testInspection.projectType}`} />
                    <Chip
                      size="small"
                      variant="outlined"
                      label={`Package manager: ${testInspection.packageManager ?? 'Not detected'}`}
                    />
                    <Chip size="small" variant="outlined" label={`${testInspection.scripts.length} supported script(s)`} />
                  </Stack>
                </Paper>

                {testInspection.notice && (
                  <Alert severity={testInspection.scripts.length > 0 ? 'info' : 'warning'} sx={{ mb: 2 }}>
                    {testInspection.notice}
                  </Alert>
                )}

                {testInspection.scripts.length > 0 && (
                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', sm: 'minmax(190px, 0.8fr) minmax(0, 1.5fr)' },
                      gap: 2,
                      minHeight: 220,
                    }}
                  >
                    <Box sx={{ minWidth: 0 }}>
                      <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                        AVAILABLE SCRIPTS
                      </Typography>
                      <Paper
                        variant="outlined"
                        sx={{
                          borderColor: colors.border,
                          bgcolor: colors.panelAlt,
                          overflow: 'hidden',
                        }}
                      >
                        <List dense disablePadding>
                          {testInspection.scripts.map((script, index) => (
                            <ListItemButton
                              key={script.planId}
                              selected={selectedTestPlanId === script.planId}
                              onClick={() => {
                                setSelectedTestPlanId(script.planId)
                                setTestRunError('')
                                setTestRunResult(null)
                              }}
                              sx={{
                                borderBottom: index < testInspection.scripts.length - 1
                                  ? `1px solid ${colors.border}`
                                  : 'none',
                                '&.Mui-selected': {
                                  bgcolor: dark ? 'rgba(201,164,92,0.13)' : 'rgba(161,125,61,0.10)',
                                },
                                '&.Mui-selected:hover': {
                                  bgcolor: dark ? 'rgba(201,164,92,0.18)' : 'rgba(161,125,61,0.15)',
                                },
                              }}
                            >
                              <ListItemText
                                primary={
                                  <Typography component="span" sx={{ display: 'block', fontSize: 12, fontWeight: 750, color: colors.text }}>
                                    {script.name}
                                  </Typography>
                                }
                                secondary={
                                  <Typography component="span" sx={{ display: 'block', mt: 0.25, fontSize: 10, color: colors.muted }}>
                                    {script.packageManager}
                                  </Typography>
                                }
                              />
                            </ListItemButton>
                          ))}
                        </List>
                      </Paper>
                    </Box>

                    <Box sx={{ minWidth: 0 }}>
                      <Typography sx={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.5, mb: 0.75 }}>
                        SCRIPT REVIEW
                      </Typography>
                      {selectedTestScript ? (
                        <Paper
                          variant="outlined"
                          sx={{
                            p: 1.5,
                            borderColor: colors.border,
                            bgcolor: colors.panelAlt,
                          }}
                        >
                          <Typography sx={{ fontSize: 14, fontWeight: 750, mb: 1 }}>
                            {selectedTestScript.name}
                          </Typography>
                          <Typography sx={{ color: colors.muted, fontSize: 10, fontWeight: 750, mb: 0.5 }}>
                            COMMAND TO EXECUTE
                          </Typography>
                          <Box
                            component="pre"
                            sx={{
                              m: 0,
                              mb: 1.25,
                              p: 1,
                              borderRadius: 1,
                              bgcolor: colors.background,
                              color: colors.gold,
                              fontFamily: '"JetBrains Mono", Consolas, monospace',
                              fontSize: 11,
                              whiteSpace: 'pre-wrap',
                              overflowWrap: 'anywhere',
                              userSelect: 'text',
                            }}
                          >
                            {selectedTestScript.command}
                          </Box>
                          <Typography sx={{ color: colors.muted, fontSize: 10, fontWeight: 750, mb: 0.5 }}>
                            PACKAGE.JSON SCRIPT DEFINITION
                          </Typography>
                          <Box
                            component="pre"
                            sx={{
                              m: 0,
                              p: 1,
                              borderRadius: 1,
                              bgcolor: colors.background,
                              color: colors.text,
                              fontFamily: '"JetBrains Mono", Consolas, monospace',
                              fontSize: 11,
                              lineHeight: 1.6,
                              whiteSpace: 'pre-wrap',
                              overflowWrap: 'anywhere',
                              userSelect: 'text',
                            }}
                          >
                            {selectedTestScript.script}
                          </Box>
                          <Typography sx={{ color: colors.muted, fontSize: 10, mt: 1 }}>
                            The plan is valid for a limited time and will be consumed when run. Re-inspect before running it again.
                          </Typography>
                        </Paper>
                      ) : (
                        <Paper variant="outlined" sx={{ p: 2, borderColor: colors.border, bgcolor: colors.panelAlt }}>
                          <Typography sx={{ color: colors.muted, fontSize: 12 }}>
                            Select a script to inspect its command and definition.
                          </Typography>
                        </Paper>
                      )}
                    </Box>
                  </Box>
                )}
              </>
            )}

            {testRunResult && (
              <Paper
                variant="outlined"
                sx={{
                  mt: 2,
                  p: 1.5,
                  borderColor: colors.border,
                  bgcolor: colors.panelAlt,
                }}
              >
                <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap', mb: 1 }}>
                  <Typography sx={{ fontSize: 13, fontWeight: 800 }}>
                    Execution result · {testRunResult.scriptName}
                  </Typography>
                  <Chip
                    size="small"
                    color={testRunResult.success ? 'success' : 'error'}
                    label={testRunResult.success ? 'PASSED' : testRunResult.timedOut ? 'TIMED OUT' : 'FAILED'}
                  />
                </Stack>
                <Stack direction="row" sx={{ gap: 1, flexWrap: 'wrap', mb: 1 }}>
                  <Chip size="small" variant="outlined" label={`Exit code: ${testRunResult.exitCode ?? 'N/A'}`} />
                  <Chip size="small" variant="outlined" label={`Duration: ${formatProjectDuration(testRunResult.durationMs)}`} />
                  {testRunResult.signal && (
                    <Chip size="small" variant="outlined" label={`Signal: ${testRunResult.signal}`} />
                  )}
                </Stack>
                {testRunResult.timedOut && (
                  <Alert severity="warning" sx={{ mb: 1 }}>
                    The script exceeded the five-minute execution limit and was terminated.
                  </Alert>
                )}
                {testRunResult.outputTruncated && (
                  <Alert severity="warning" sx={{ mb: 1 }}>
                    Output exceeded the capture limit. The displayed output is truncated.
                  </Alert>
                )}
                <Typography sx={{ color: colors.muted, fontSize: 10, fontWeight: 750, mb: 0.5 }}>
                  EXECUTED COMMAND
                </Typography>
                <Box
                  component="pre"
                  sx={{
                    m: 0,
                    mb: 1,
                    p: 1,
                    borderRadius: 1,
                    bgcolor: colors.background,
                    color: colors.gold,
                    fontFamily: '"JetBrains Mono", Consolas, monospace',
                    fontSize: 10,
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {testRunResult.command}
                </Box>
                {testRunResult.stdout && (
                  <>
                    <Typography sx={{ color: colors.muted, fontSize: 10, fontWeight: 750, mb: 0.5 }}>
                      STANDARD OUTPUT
                    </Typography>
                    <Box
                      component="pre"
                      sx={{
                        m: 0,
                        mb: 1,
                        p: 1.25,
                        maxHeight: 220,
                        overflow: 'auto',
                        borderRadius: 1,
                        bgcolor: colors.background,
                        color: colors.text,
                        fontFamily: '"JetBrains Mono", Consolas, monospace',
                        fontSize: 10,
                        lineHeight: 1.5,
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                        userSelect: 'text',
                      }}
                    >
                      {testRunResult.stdout}
                    </Box>
                  </>
                )}
                {testRunResult.stderr && (
                  <>
                    <Typography sx={{ color: colors.muted, fontSize: 10, fontWeight: 750, mb: 0.5 }}>
                      ERROR OUTPUT
                    </Typography>
                    <Box
                      component="pre"
                      sx={{
                        m: 0,
                        p: 1.25,
                        maxHeight: 220,
                        overflow: 'auto',
                        borderRadius: 1,
                        bgcolor: colors.background,
                        color: dark ? '#f0a0a0' : '#a12b2b',
                        fontFamily: '"JetBrains Mono", Consolas, monospace',
                        fontSize: 10,
                        lineHeight: 1.5,
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                        userSelect: 'text',
                      }}
                    >
                      {testRunResult.stderr}
                    </Box>
                  </>
                )}
                {!testRunResult.stdout && !testRunResult.stderr && (
                  <Typography sx={{ color: colors.muted, fontSize: 11 }}>
                    The script completed without captured standard output or error output.
                  </Typography>
                )}
              </Paper>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}`, flexWrap: 'wrap', gap: 1 }}>
            <Button
              onClick={() => void inspectProjectScripts(selectedTestScript?.name)}
              disabled={!workspacePath || testInspectionLoading || testRunBusy}
              sx={{ color: colors.gold, mr: 'auto' }}
            >
              Re-inspect scripts
            </Button>
            <Button
              onClick={() => setTestRunnerOpen(false)}
              disabled={testRunBusy}
              sx={{ color: colors.muted }}
            >
              Close
            </Button>
            <Button
              variant="contained"
              onClick={() => {
                setTestRunError('')
                setTestRunConfirmOpen(true)
              }}
              disabled={!workspacePath || !selectedTestScript || testInspectionLoading || testRunBusy}
              sx={{ bgcolor: colors.gold, color: '#090909', '&:hover': { bgcolor: colors.goldHover } }}
            >
              Review & approve run…
            </Button>
          </DialogActions>
        </Dialog>

        <Dialog
          open={testRunConfirmOpen}
          onClose={() => {
            if (!testRunBusy) setTestRunConfirmOpen(false)
          }}
          maxWidth="sm"
          fullWidth
          slotProps={{
            paper: {
              sx: {
                bgcolor: colors.panel,
                color: colors.text,
                border: `1px solid ${colors.border}`,
                backgroundImage: 'none',
              },
            },
          }}
        >
          <DialogTitle sx={{ fontSize: 16, fontWeight: 750 }}>
            Approve script execution?
          </DialogTitle>
          <DialogContent>
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              This launches project-defined code in the selected workspace. Review the exact command and script below before approving.
            </Alert>
            {selectedTestScript && testInspection && (
              <>
                <Typography sx={{ fontSize: 13, fontWeight: 750, mb: 0.5 }}>
                  {selectedTestScript.name}
                </Typography>
                <Typography sx={{ color: colors.muted, fontSize: 10, mb: 0.5 }}>
                  Workspace: {testInspection.workspaceRoot}
                </Typography>
                <Box
                  component="pre"
                  sx={{
                    m: 0,
                    mb: 1.25,
                    p: 1,
                    borderRadius: 1,
                    bgcolor: colors.background,
                    color: colors.gold,
                    fontFamily: '"JetBrains Mono", Consolas, monospace',
                    fontSize: 11,
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    userSelect: 'text',
                  }}
                >
                  {selectedTestScript.command}
                </Box>
                <Typography sx={{ color: colors.muted, fontSize: 10, fontWeight: 750, mb: 0.5 }}>
                  SCRIPT BODY
                </Typography>
                <Box
                  component="pre"
                  sx={{
                    m: 0,
                    p: 1,
                    maxHeight: 180,
                    overflow: 'auto',
                    borderRadius: 1,
                    bgcolor: colors.background,
                    color: colors.text,
                    fontFamily: '"JetBrains Mono", Consolas, monospace',
                    fontSize: 10,
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    userSelect: 'text',
                  }}
                >
                  {selectedTestScript.script}
                </Box>
              </>
            )}
          </DialogContent>
          <DialogActions sx={{ px: 3, py: 1.5, borderTop: `1px solid ${colors.border}` }}>
            <Button
              onClick={() => setTestRunConfirmOpen(false)}
              disabled={testRunBusy}
              sx={{ color: colors.muted }}
            >
              Cancel
            </Button>
            <Button
              variant="contained"
              color="warning"
              onClick={() => void handleRunSelectedScript()}
              disabled={!selectedTestScript || testRunBusy}
            >
              {testRunBusy ? 'Running…' : 'Approve & Run'}
            </Button>
          </DialogActions>
        </Dialog>

        {/* ChatGPT native browser surface. The toolbar remains in React so the
            user can switch back to Ollama while the native view is visible. */}
        {assistantMode === 'chatgpt' && (
          <Paper
            elevation={dark ? 18 : 8}
            sx={{
              position: 'fixed',
              left: chatGPTPosition.x,
              top: chatGPTPosition.y,
              width: chatGPTSize.width,
              height: chatGPTSize.height,
              maxWidth: 'calc(100vw - 24px)',
              maxHeight: 'calc(100vh - 24px)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              zIndex: 1300,
              bgcolor: colors.panel,
              color: colors.text,
              border: `1px solid ${dark ? 'rgba(201,164,92,0.72)' : 'rgba(161,125,61,0.58)'}`,
              outline: `1px solid ${dark ? 'rgba(201,164,92,0.16)' : 'rgba(161,125,61,0.12)'}`,
              outlineOffset: 3,
              borderRadius: 3,
              boxShadow: dark
                ? '0 22px 75px rgba(0,0,0,0.62), 0 0 0 1px rgba(201,164,92,0.10), 0 0 28px rgba(201,164,92,0.08)'
                : '0 22px 65px rgba(30,35,45,0.22), 0 0 0 1px rgba(161,125,61,0.10)',
            }}
          >
            <Box
              onPointerDown={handleChatGPTDragStart}
              onPointerMove={handleChatGPTDragMove}
              onPointerUp={endChatGPTDrag}
              onPointerCancel={endChatGPTDrag}
              sx={{
                height: 48,
                minHeight: 48,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                px: 2,
                borderBottom: `1px solid ${colors.border}`,
                cursor: 'grab',
                userSelect: 'none',
                touchAction: 'none',
                '&:active': { cursor: 'grabbing' },
                background: dark
                  ? 'linear-gradient(110deg, rgba(201,164,92,0.075), transparent 58%)'
                  : 'linear-gradient(110deg, rgba(161,125,61,0.07), transparent 58%)',
              }}
            >
              <Typography sx={{ fontSize: 13, fontWeight: 750 }}>
                ChatGPT
              </Typography>
              <Typography sx={{ color: colors.muted, fontSize: 10 }}>
                Your existing ChatGPT session
              </Typography>
            </Box>
            <Box
              ref={chatGPTContentRef}
              sx={{
                flex: 1,
                minHeight: 0,
                m: 1,
                borderRadius: 1.5,
                overflow: 'hidden',
                bgcolor: colors.panel,
              }}
            >
              {chatGPTError && (
                <Box sx={{ p: 2 }}>
                  <Typography color="error" sx={{ fontSize: 13 }}>
                    {chatGPTError}
                  </Typography>
                </Box>
              )}
            </Box>
          </Paper>
        )}

        {assistantMode === 'chatgpt' &&
          CHATGPT_RESIZE_DIRECTIONS.map((direction) => {
            const horizontal = direction === 'e' || direction === 'w'
            const vertical = direction === 'n' || direction === 's'
            const cursor = ({
              n: 'ns-resize',
              s: 'ns-resize',
              e: 'ew-resize',
              w: 'ew-resize',
              ne: 'nesw-resize',
              sw: 'nesw-resize',
              nw: 'nwse-resize',
              se: 'nwse-resize',
            } as const)[direction]
            const edgeSx = {
              n: { top: chatGPTPosition.y, left: chatGPTPosition.x + 12, width: chatGPTSize.width - 24, height: 7 },
              s: { top: chatGPTPosition.y + chatGPTSize.height - 7, left: chatGPTPosition.x + 12, width: chatGPTSize.width - 24, height: 7 },
              e: { top: chatGPTPosition.y + 12, left: chatGPTPosition.x + chatGPTSize.width - 7, height: chatGPTSize.height - 24, width: 7 },
              w: { top: chatGPTPosition.y + 12, left: chatGPTPosition.x, height: chatGPTSize.height - 24, width: 7 },
              ne: { top: chatGPTPosition.y, left: chatGPTPosition.x + chatGPTSize.width - 16, width: 16, height: 16 },
              nw: { top: chatGPTPosition.y, left: chatGPTPosition.x, width: 16, height: 16 },
              se: { top: chatGPTPosition.y + chatGPTSize.height - 16, left: chatGPTPosition.x + chatGPTSize.width - 16, width: 16, height: 16 },
              sw: { top: chatGPTPosition.y + chatGPTSize.height - 16, left: chatGPTPosition.x, width: 16, height: 16 },
            }[direction]

            return (
              <Box
                key={direction}
                onPointerDown={(event) => handleChatGPTResizeStart(event, direction)}
                onPointerMove={handleChatGPTResizeMove}
                onPointerUp={endChatGPTResize}
                onPointerCancel={endChatGPTResize}
                sx={{
                  position: 'fixed',
                  zIndex: 1302,
                  ...edgeSx,
                  cursor,
                  touchAction: 'none',
                  ...(horizontal && { minWidth: 7 }),
                  ...(vertical && { minHeight: 7 }),
                }}
              />
            )
          })}
      </Box>
    </ThemeProvider>
  )
}

export default App
