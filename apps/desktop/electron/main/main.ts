
import { app, BrowserWindow, WebContentsView, dialog, ipcMain } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import * as pty from 'node-pty'
import { builtinModules } from 'node:module'
import { watch as watchFileSystem, type FSWatcher } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import * as ts from 'typescript'
import { fileURLToPath } from 'node:url'

import type { ChildProcess } from 'node:child_process'

import { CodexAppServerClient } from './codexAppServerClient.js'
import {
  getOllamaStatus,
  getOllamaModels,
  getOllamaRunningModels,
  loadOllamaModel,
  unloadOllamaModel,
  sendOllamaMessage,
  sendOllamaMessageStream,
  type OllamaMessage,
} from './ollamaClient.js'
import {
  getExecutionFlowFocusRanges,
  isExecutionFlowEventListener,
} from './projectContextStageCoverage.js'
import { generateContextPlan } from './contextPlanner/index.js'
import { exploreRepository } from './projectContext/repositoryExplorer/index.js'
import {
  buildProjectExecutionFlow,
  type ProjectExecutionFunction,
} from './projectContext/executionFlow.js'
import {
  getProjectContextTokens,
  scoreProjectContextText,
  getProjectContextReason,
  getProjectContextFilePenalty,
} from './projectContext/textUtils.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const isDev = !app.isPackaged

let workspaceRoot: string | null = null
let workspacePathIndex: {
  workspaceRoot: string
  indexedAt: number
  paths: Array<{ path: string; name: string; type: 'file' | 'directory' }>
  directoriesScanned: number
  complete: boolean
  notice: string | null
} | null = null
let workspacePathIndexWatcher: FSWatcher | null = null
let mainWindow: BrowserWindow | null = null
let chatgptView: WebContentsView | null = null
let chatgptLoaded = false
const terminalSessions = new Map<string, { process: pty.IPty; owner: number; workspace: string }>()

const CHATGPT_URL = 'https://chatgpt.com/'
const CHATGPT_PARTITION = 'persist:obsidian-chatgpt'

const MAX_FILE_SIZE = 5 * 1024 * 1024
const MAX_CHAT_MESSAGES = 100
const MAX_MESSAGE_SIZE = 1024 * 1024

interface WorkspaceEntry {
  name: string
  type: 'directory' | 'file' | 'other'
  path: string
}

interface WorkspaceSearchMatch {
  path: string
  line: number
  content: string
  contentTruncated: boolean
}

interface WorkspaceSearchResult {
  query: string
  matches: WorkspaceSearchMatch[]
  filesScanned: number
  complete: boolean
  omittedMatches: number
  notice: string | null
}

interface WorkspacePathSearchResult {
  query: string
  matches: Array<{ path: string; name: string; type: 'file' | 'directory' }>
  directoriesScanned: number
  complete: boolean
  notice: string | null
}


interface ProjectFileInventoryEntry {
  path: string
  name: string
  extension: string
  language: string
  sizeBytes: number
  modifiedAt: number
}

interface ProjectIntelligenceScanResult {
  workspaceRoot: string
  scannedAt: number
  complete: boolean
  files: ProjectFileInventoryEntry[]
  directories: string[]
  summary: {
    filesScanned: number
    directoriesScanned: number
    totalBytes: number
    skippedDirectories: number
    skippedFiles: number
  }
  notice: string | null
}


type ProjectSymbolKind =
  | 'class'
  | 'interface'
  | 'function'
  | 'method'
  | 'variable'
  | 'constant'
  | 'type'
  | 'enum'
  | 'import'
  | 'export'

interface ProjectSymbolEntry {
  name: string
  kind: ProjectSymbolKind
  path: string
  line: number
  column: number
  endLine: number
  exported: boolean
  containerName: string | null
  detail: string | null
}

interface ProjectImportEntry {
  path: string
  moduleSpecifier: string
  line: number
  names: string[]
  isTypeOnly: boolean
}

interface ProjectSymbolIndexResult {
  workspaceRoot: string
  indexedAt: number
  complete: boolean
  symbols: ProjectSymbolEntry[]
  imports: ProjectImportEntry[]
  summary: {
    sourceFilesScanned: number
    symbolsFound: number
    importsFound: number
    unsupportedFiles: number
    skippedFiles: number
  }
  notice: string | null
}

type ProjectDependencyNodeKind = 'file' | 'package' | 'builtin'

interface ProjectDependencyNode {
  id: string
  label: string
  kind: ProjectDependencyNodeKind
  path: string | null
  language: string | null
  importCount: number
  importedByCount: number
}

interface ProjectDependencyEdge {
  id: string
  source: string
  target: string
  moduleSpecifier: string
  line: number
}

interface ProjectDependencyGraphResult {
  workspaceRoot: string
  generatedAt: number
  complete: boolean
  nodes: ProjectDependencyNode[]
  edges: ProjectDependencyEdge[]
  unresolved: Array<{
    sourcePath: string
    moduleSpecifier: string
    line: number
  }>
  summary: {
    filesIncluded: number
    internalDependencies: number
    externalPackages: number
    builtInModules: number
    unresolvedImports: number
    circularDependencies: number
  }
  notice: string | null
}


type ProjectMemoryCategory = 'architecture' | 'convention' | 'decision' | 'task' | 'note'
type ProjectMemorySource = 'user' | 'generated'

interface ProjectMemoryRecord {
  id: string
  category: ProjectMemoryCategory
  title: string
  content: string
  source: ProjectMemorySource
  createdAt: number
  updatedAt: number
}

interface ProjectMemoryStore {
  version: 1
  workspaceId: string
  workspaceRoot: string
  createdAt: number
  updatedAt: number
  records: ProjectMemoryRecord[]
}

interface ProjectMemoryResult {
  workspaceRoot: string
  workspaceId: string
  version: 1
  createdAt: number
  updatedAt: number
  records: ProjectMemoryRecord[]
  notice: string | null
}

interface GitIgnoreRule {
  basePath: string
  pattern: string
  negated: boolean
  directoryOnly: boolean
  hasSlash: boolean
  regex: RegExp
}

interface ActiveOllamaStream {
  controller: AbortController
  senderId: number
  completion: Promise<void>
}

interface ActiveCodexStream {
  requestId: string
  sender: Electron.WebContents
}

interface HandoffFileInput {
  path: string
  action: 'create' | 'update'
  content: string
}

interface HandoffPackageInput {
  title: string
  summary: string
  files: HandoffFileInput[]
}

interface HandoffFileBaseline {
  path: string
  exists: boolean
  sha256?: string
}

interface StagedHandoffPackage {
  id: string
  title: string
  summary: string
  files: HandoffFileInput[]
  workspaceRoot: string
  baselines: HandoffFileBaseline[]
  createdAt: number
}

interface HandoffDiffPreviewFile {
  path: string
  action: 'create' | 'update'
  originalContent: string | null
  proposedContent: string
  originalBytes: number
  proposedBytes: number
  originalSha256: string | null
}

interface HandoffDiffPreview {
  packageId: string
  title: string
  summary: string
  workspaceRoot: string
  createdAt: number
  files: HandoffDiffPreviewFile[]
}

type ProjectPackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'
type AllowedProjectScriptName =
  | 'test'
  | 'build'
  | 'lint'
  | 'typecheck'
  | 'check'
  | 'test:unit'
  | 'test:e2e'

interface ProjectTestPlan {
  id: string
  workspaceRoot: string
  packageJsonPath: string
  packageManager: ProjectPackageManager
  scriptName: AllowedProjectScriptName
  scriptBody: string
  createdAt: number
}

interface ProjectTestScriptSummary {
  planId: string
  name: AllowedProjectScriptName
  script: string
  command: string
  packageManager: ProjectPackageManager
}

interface ProjectTestInspection {
  workspaceRoot: string
  projectType: 'node' | 'unsupported'
  packageManager: ProjectPackageManager | null
  scripts: ProjectTestScriptSummary[]
  notice: string | null
}

interface ProjectTestRunResult {
  planId: string
  scriptName: AllowedProjectScriptName
  command: string
  success: boolean
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  durationMs: number
  stdout: string
  stderr: string
  outputTruncated: boolean
}

interface HandoffTargetInspection extends HandoffFileBaseline {
  targetPath: string
  content?: Buffer
  mode?: number
}

interface HandoffBackupManifest {
  version: 1
  packageId: string
  title: string
  workspaceRoot: string
  createdAt: number
  files: Array<{
    path: string
    bytes: number
    sha256: string
  }>
}

interface HandoffBackupSummary {
  packageId: string
  title: string
  workspaceRoot: string
  createdAt: number
  files: Array<{
    path: string
    bytes: number
  }>
}

const activeOllamaStreams = new Map<string, ActiveOllamaStream>()
let ollamaRuntimeQueue: Promise<void> = Promise.resolve()
let ollamaRuntimePending = 0
let ollamaKillSwitchActive = false
let ollamaKillSwitchPromise: Promise<{ stopped: true; unloadedModels: string[] }> | null = null

function withOllamaRuntimeLock<T>(operation: () => Promise<T>): Promise<T> {
  ollamaRuntimePending += 1
  const result = ollamaRuntimeQueue.then(operation, operation)
  ollamaRuntimeQueue = result.then(() => undefined, () => undefined)
  return result.finally(() => { ollamaRuntimePending = Math.max(0, ollamaRuntimePending - 1) })
}

async function waitForOllamaModels(expectedNames: string[], attempts = 20): Promise<void> {
  const expected = new Set(expectedNames)
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const running = await getOllamaRunningModels()
    const names = new Set(running.map((item) => item.name || item.model || ''))
    if (names.size === expected.size && [...expected].every((name) => names.has(name))) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  const remaining = await getOllamaRunningModels()
  throw new Error(`Ollama runtime did not reach the requested state. Still running: ${remaining.map((item) => item.name).join(', ') || 'unknown'}`)
}

async function ensureOnlyOllamaModelLoaded(model: string): Promise<string[]> {
  const running = await getOllamaRunningModels()
  const names = running.map((item) => item.name || item.model || '').filter(Boolean)
  const unloaded: string[] = []
  for (const name of names) {
    if (name !== model) {
      await unloadOllamaModel(name)
      unloaded.push(name)
    }
  }
  await waitForOllamaModels(names.filter((name) => name === model))
  const stillRunning = await getOllamaRunningModels()
  if (!stillRunning.some((item) => (item.name || item.model) === model)) {
    await loadOllamaModel(model)
  }
  await waitForOllamaModels([model])
  return unloaded
}
let codexClient: CodexAppServerClient | null = null
let codexAuthMethod: string | null = null
let codexThreadId: string | null = null
let activeCodexStream: ActiveCodexStream | null = null
const stagedHandoffPackages = new Map<string, StagedHandoffPackage>()
const applyingHandoffPackages = new Set<string>()


interface ActiveAiderTask {
  id: string
  sender: Electron.WebContents
  process: ChildProcess
  worktreePath: string
  branch: string
  output: string
  stdout: string
  stderr: string
  startedAt: number
}

const activeAiderTasks = new Map<string, ActiveAiderTask>()
const AIDER_MODEL = 'ollama_chat/gemma4:e4b'
const AIDER_MAX_PROMPT_LENGTH = 20_000
const AIDER_MAX_OUTPUT_CHARS = 500_000
const AIDER_COPY_EXCLUDED_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor',
  'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output',
  '.turbo', '.cache', '.venv', 'venv', '__pycache__',
])

const projectTestPlans = new Map<string, ProjectTestPlan>()
let projectTestRunActive = false

const MAX_HANDOFF_FILES = 30
const MAX_HANDOFF_FILE_SIZE = 5 * 1024 * 1024
const MAX_HANDOFF_TOTAL_SIZE = 20 * 1024 * 1024
const MAX_HANDOFF_TITLE_LENGTH = 160
const MAX_HANDOFF_SUMMARY_LENGTH = 2000

const PROJECT_TEST_PLAN_TTL_MS = 10 * 60 * 1000
const PROJECT_TEST_TIMEOUT_MS = 5 * 60 * 1000
const MAX_PROJECT_TEST_OUTPUT_CHARS = 500_000
const MAX_PACKAGE_JSON_SIZE = 1024 * 1024

const PROJECT_SCAN_MAX_FILES = 20_000
const PROJECT_SCAN_MAX_DIRECTORIES = 20_000
const PROJECT_SCAN_MAX_DEPTH = 32
const PROJECT_SCAN_TIMEOUT_MS = 15_000
const PROJECT_SCAN_MAX_GITIGNORE_SIZE = 256 * 1024
const PROJECT_SCAN_EXCLUDED_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor',
  'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output',
  '.turbo', '.cache', '.parcel-cache', '.vite', '.idea', '.vscode-test',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv',
  'venv', 'env', 'target', 'bin', 'obj', 'Pods', 'DerivedData',
])

const PROJECT_SYMBOL_MAX_SOURCE_FILES = 5_000
const PROJECT_SYMBOL_MAX_FILE_SIZE = 1024 * 1024
const PROJECT_SYMBOL_MAX_TOTAL_BYTES = 25 * 1024 * 1024
const PROJECT_SYMBOL_TIMEOUT_MS = 20_000
const PROJECT_SYMBOL_MAX_ENTRIES = 50_000
const PROJECT_SYMBOL_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
])


const PROJECT_MEMORY_MAX_RECORDS = 500
const PROJECT_MEMORY_MAX_FILE_SIZE = 5 * 1024 * 1024
const PROJECT_MEMORY_MAX_TITLE_LENGTH = 160
const PROJECT_MEMORY_MAX_CONTENT_LENGTH = 20_000
const PROJECT_MEMORY_CATEGORIES = new Set<ProjectMemoryCategory>([
  'architecture', 'convention', 'decision', 'task', 'note',
])

const PROJECT_GRAPH_MAX_FILE_NODES = 5_000
const PROJECT_GRAPH_MAX_EDGES = 20_000
const PROJECT_GRAPH_MAX_UNRESOLVED = 5_000
const PROJECT_GRAPH_RESOLUTION_EXTENSIONS = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json',
]
const PROJECT_GRAPH_BUILTIN_MODULES = new Set(
  builtinModules.flatMap((name) => [name, name.replace(/^node:/, '')]),
)

const ALLOWED_PROJECT_SCRIPT_NAMES = new Set<AllowedProjectScriptName>([
  'test',
  'build',
  'lint',
  'typecheck',
  'check',
  'test:unit',
  'test:e2e',
])


function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
}

function gitIgnorePatternToRegExp(pattern: string): RegExp {
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        source += '.*'
        index += 1
      } else {
        source += '[^/]*'
      }
    } else if (character === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(character)
    }
  }
  return new RegExp(`^${source}$`)
}

function parseGitIgnore(contents: string, basePath: string): GitIgnoreRule[] {
  const rules: GitIgnoreRule[] = []
  for (const rawLine of contents.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    let negated = false
    if (line.startsWith('!')) {
      negated = true
      line = line.slice(1)
    }
    if (!line) continue
    line = line.replace(/\\ /g, ' ')
    const directoryOnly = line.endsWith('/')
    if (directoryOnly) line = line.slice(0, -1)
    const anchored = line.startsWith('/')
    if (anchored) line = line.slice(1)
    if (!line) continue
    const hasSlash = anchored || line.includes('/')
    rules.push({
      basePath,
      pattern: line,
      negated,
      directoryOnly,
      hasSlash,
      regex: gitIgnorePatternToRegExp(line),
    })
  }
  return rules
}

function isIgnoredByGitRules(relativePath: string, isDirectory: boolean, rules: GitIgnoreRule[]): boolean {
  let ignored = false
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue
    const relativeToRule = rule.basePath
      ? path.posix.relative(rule.basePath, relativePath)
      : relativePath
    if (relativeToRule === '..' || relativeToRule.startsWith('../')) continue
    const candidates = rule.hasSlash
      ? [relativeToRule]
      : relativeToRule.split('/')
    const matches = candidates.some((candidate) => rule.regex.test(candidate))
    if (matches) ignored = !rule.negated
  }
  return ignored
}

function detectProjectLanguage(fileName: string): { extension: string; language: string } {
  const extension = path.posix.extname(fileName).toLowerCase()
  const languages: Record<string, string> = {
    '.ts': 'TypeScript', '.tsx': 'TypeScript React', '.js': 'JavaScript',
    '.jsx': 'JavaScript React', '.mjs': 'JavaScript', '.cjs': 'JavaScript',
    '.py': 'Python', '.pyi': 'Python', '.java': 'Java', '.kt': 'Kotlin',
    '.kts': 'Kotlin', '.c': 'C', '.h': 'C/C++ Header', '.cc': 'C++',
    '.cpp': 'C++', '.cxx': 'C++', '.hpp': 'C++ Header', '.hh': 'C++ Header',
    '.cs': 'C#', '.go': 'Go', '.rs': 'Rust', '.rb': 'Ruby', '.php': 'PHP',
    '.swift': 'Swift', '.m': 'Objective-C', '.mm': 'Objective-C++',
    '.html': 'HTML', '.css': 'CSS', '.scss': 'SCSS', '.sass': 'Sass',
    '.less': 'Less', '.json': 'JSON', '.jsonc': 'JSONC', '.yaml': 'YAML',
    '.yml': 'YAML', '.toml': 'TOML', '.xml': 'XML', '.md': 'Markdown',
    '.mdx': 'MDX', '.sh': 'Shell', '.bash': 'Shell', '.zsh': 'Shell',
    '.ps1': 'PowerShell', '.bat': 'Batch', '.cmd': 'Batch', '.sql': 'SQL',
    '.graphql': 'GraphQL', '.gql': 'GraphQL', '.vue': 'Vue', '.svelte': 'Svelte',
    '.dart': 'Dart', '.ex': 'Elixir', '.exs': 'Elixir', '.erl': 'Erlang',
    '.hs': 'Haskell', '.lua': 'Lua', '.r': 'R', '.ipynb': 'Jupyter Notebook',
    '.dockerfile': 'Dockerfile', '.makefile': 'Makefile',
  }
  const baseName = path.posix.basename(fileName).toLowerCase()
  const specialNames: Record<string, string> = {
    dockerfile: 'Dockerfile', makefile: 'Makefile', 'justfile': 'Just',
    'cmakelists.txt': 'CMake', '.gitignore': 'Git Ignore', '.gitattributes': 'Git Attributes',
    '.env.example': 'Environment', '.env.sample': 'Environment',
  }
  return { extension, language: specialNames[baseName] ?? languages[extension] ?? 'Other' }
}

async function scanProjectWorkspace(options: { includeGeneratedDirectories?: boolean } = {}): Promise<ProjectIntelligenceScanResult> {
  if (!workspaceRoot) throw new Error('Open a workspace before scanning the project.')
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try scanning again after it finishes.')
  }

  const realRoot = await fs.realpath(workspaceRoot)
  const rootStats = await fs.stat(realRoot)
  if (!rootStats.isDirectory()) throw new Error('The selected workspace is not a directory.')

  const startedAt = Date.now()
  const files: ProjectFileInventoryEntry[] = []
  const directoryPaths: string[] = []
  let directoriesScanned = 0
  let totalBytes = 0
  let skippedDirectories = 0
  let skippedFiles = 0
  let complete = true
  const walk = async (absoluteDirectory: string, relativeDirectory: string, depth: number, inheritedRules: GitIgnoreRule[], indexFiles: boolean): Promise<void> => {
    if (Date.now() - startedAt > PROJECT_SCAN_TIMEOUT_MS || files.length >= PROJECT_SCAN_MAX_FILES || directoryPaths.length >= PROJECT_SCAN_MAX_DIRECTORIES) {
      complete = false
      return
    }
    directoriesScanned += 1
    let localRules = inheritedRules
    const localIgnorePath = path.join(absoluteDirectory, '.gitignore')
    try {
      const ignoreStats = await fs.lstat(localIgnorePath)
      if (!ignoreStats.isSymbolicLink() && ignoreStats.isFile() && ignoreStats.size <= PROJECT_SCAN_MAX_GITIGNORE_SIZE) {
        localRules = [...inheritedRules, ...parseGitIgnore(await fs.readFile(localIgnorePath, 'utf-8'), relativeDirectory)]
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const entries = await fs.readdir(absoluteDirectory, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (Date.now() - startedAt > PROJECT_SCAN_TIMEOUT_MS || files.length >= PROJECT_SCAN_MAX_FILES || directoryPaths.length >= PROJECT_SCAN_MAX_DIRECTORIES) {
        complete = false
        return
      }
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        if (entry.isDirectory()) skippedDirectories += 1
        else skippedFiles += 1
        continue
      }
      if (entry.isDirectory()) {
        const normalizedRelativePath = relativePath.replace(/\\/g, '/').toLowerCase()
        const isDistRoot = normalizedRelativePath === 'dist'
        const isInsideExplicitlyIncludedDist = options.includeGeneratedDirectories === true &&
          (isDistRoot || normalizedRelativePath.startsWith('dist/'))
        const directoryIsExcluded = (!isDistRoot && PROJECT_SCAN_EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) ||
          (!isInsideExplicitlyIncludedDist && isIgnoredByGitRules(relativePath, true, localRules))

        // Keep a separate structural inventory of every real directory, including
        // ignored/generated/dependency folders. Do not index their source files,
        // but continue enumerating child directory names within the safety limits.
        directoryPaths.push(relativePath.replace(/\\/g, '/'))
        if (depth >= PROJECT_SCAN_MAX_DEPTH) {
          skippedDirectories += 1
          complete = false
          continue
        }
        await walk(
          path.join(absoluteDirectory, entry.name),
          relativePath,
          depth + 1,
          indexFiles && !directoryIsExcluded ? localRules : [],
          indexFiles && !directoryIsExcluded,
        )
        if (!complete && (Date.now() - startedAt > PROJECT_SCAN_TIMEOUT_MS || files.length >= PROJECT_SCAN_MAX_FILES || directoryPaths.length >= PROJECT_SCAN_MAX_DIRECTORIES)) return
        continue
      }
      const normalizedFilePath = relativePath.replace(/\\/g, '/').toLowerCase()
      const isInsideExplicitlyIncludedDist = options.includeGeneratedDirectories === true &&
        normalizedFilePath.startsWith('dist/')
      if (!entry.isFile() || !indexFiles || (!isInsideExplicitlyIncludedDist && isIgnoredByGitRules(relativePath, false, localRules))) {
        skippedFiles += 1
        continue
      }
      try {
        const stats = await fs.lstat(path.join(absoluteDirectory, entry.name))
        if (!stats.isFile() || stats.isSymbolicLink()) {
          skippedFiles += 1
          continue
        }
        const detected = detectProjectLanguage(relativePath)
        files.push({
          path: relativePath,
          name: entry.name,
          extension: detected.extension,
          language: detected.language,
          sizeBytes: stats.size,
          modifiedAt: stats.mtimeMs,
        })
        totalBytes += stats.size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          skippedFiles += 1
          continue
        }
        throw error
      }
    }
  }

  await walk(realRoot, '', 0, [], true)
  return {
    workspaceRoot: realRoot,
    scannedAt: Date.now(),
    complete,
    files,
    directories: directoryPaths.sort((a, b) => a.localeCompare(b)),
    summary: { filesScanned: files.length, directoriesScanned, totalBytes, skippedDirectories, skippedFiles },
    notice: complete ? null : 'Scan reached a safety limit. The inventory may be incomplete; run another scan after narrowing the workspace or excluding more folders.',
  }
}


function getProjectSymbolName(name: ts.BindingName | ts.PropertyName | undefined): string | null {
  if (!name) return null
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements
      .map((element) => {
        if (ts.isOmittedExpression(element)) return null
        return getProjectSymbolName(element.name)
      })
      .filter((value): value is string => Boolean(value))
      .join(', ') || null
  }
  return null
}

function hasExportModifier(node: ts.Node): boolean {
  return Boolean(
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((modifier) =>
      modifier.kind === ts.SyntaxKind.ExportKeyword ||
      modifier.kind === ts.SyntaxKind.DefaultKeyword
    ),
  )
}

function getProjectNodeDetail(node: ts.Node, sourceFile: ts.SourceFile): string | null {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    return node.moduleSpecifier.text
  }
  if (ts.isVariableDeclaration(node) && node.initializer) {
    if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
      return 'function'
    }
  }
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)) {
    const parameters = node.parameters.map((parameter) => parameter.name.getText(sourceFile)).join(', ')
    return `(${parameters})`
  }
  return null
}

function getProjectImportNames(clause: ts.ImportClause | undefined): string[] {
  if (!clause) return []
  const names: string[] = []
  if (clause.name) names.push(clause.name.text)
  if (clause.namedBindings) {
    if (ts.isNamespaceImport(clause.namedBindings)) {
      names.push(`* as ${clause.namedBindings.name.text}`)
    } else {
      for (const element of clause.namedBindings.elements) {
        names.push(element.propertyName
          ? `${element.propertyName.text} as ${element.name.text}`
          : element.name.text)
      }
    }
  }
  return names
}

function indexProjectSourceFile(
  relativePath: string,
  content: string,
  symbols: ProjectSymbolEntry[],
  imports: ProjectImportEntry[],
): void {
  const extension = path.extname(relativePath).toLowerCase()
  const scriptKind = extension === '.tsx'
    ? ts.ScriptKind.TSX
    : extension === '.jsx'
      ? ts.ScriptKind.JSX
      : extension === '.js' || extension === '.mjs' || extension === '.cjs'
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS

  const sourceFile = ts.createSourceFile(
    relativePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  )

  const addSymbol = (
    node: ts.Node,
    name: string,
    kind: ProjectSymbolKind,
    containerName: string | null,
    exported: boolean,
  ) => {
    if (!name || symbols.length >= PROJECT_SYMBOL_MAX_ENTRIES) return
    const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd())
    symbols.push({
      name,
      kind,
      path: relativePath,
      line: start.line + 1,
      column: start.character + 1,
      endLine: end.line + 1,
      exported,
      containerName,
      detail: getProjectNodeDetail(node, sourceFile),
    })
  }

  const visit = (node: ts.Node, containerName: string | null, inheritedExport = false) => {
    const exported = inheritedExport || hasExportModifier(node)

    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
        imports.push({
          path: relativePath,
          moduleSpecifier: node.moduleSpecifier.text,
          line: position.line + 1,
          names: getProjectImportNames(node.importClause),
          isTypeOnly: Boolean(node.importClause?.isTypeOnly),
        })
        addSymbol(node, node.moduleSpecifier.text, 'import', containerName, false)
      }
    } else if (ts.isExportDeclaration(node)) {
      const exportName = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
        ? node.moduleSpecifier.text
        : 'export'
      addSymbol(node, exportName, 'export', containerName, true)
    } else if (ts.isClassDeclaration(node)) {
      const name = node.name?.text ?? '(anonymous class)'
      addSymbol(node, name, 'class', containerName, exported)
      ts.forEachChild(node, (child) => visit(child, name, exported))
      return
    } else if (ts.isInterfaceDeclaration(node)) {
      const name = node.name.text
      addSymbol(node, name, 'interface', containerName, exported)
      ts.forEachChild(node, (child) => visit(child, name, exported))
      return
    } else if (ts.isFunctionDeclaration(node)) {
      addSymbol(node, node.name?.text ?? '(anonymous function)', 'function', containerName, exported)
    } else if (ts.isMethodDeclaration(node)) {
      const name = node.name.getText(sourceFile)
      addSymbol(node, name, 'method', containerName, exported)
    } else if (ts.isConstructorDeclaration(node)) {
      addSymbol(node, 'constructor', 'method', containerName, exported)
    } else if (ts.isVariableDeclaration(node)) {
      const name = getProjectSymbolName(node.name)
      if (name) {
        const declarationList = node.parent
        const isConst = ts.isVariableDeclarationList(declarationList) &&
          (declarationList.flags & ts.NodeFlags.Const) !== 0
        addSymbol(node, name, isConst ? 'constant' : 'variable', containerName, exported || hasExportModifier(declarationList.parent))
      }
    } else if (ts.isTypeAliasDeclaration(node)) {
      addSymbol(node, node.name.text, 'type', containerName, exported)
    } else if (ts.isEnumDeclaration(node)) {
      addSymbol(node, node.name.text, 'enum', containerName, exported)
    }

    ts.forEachChild(node, (child) => visit(child, containerName, exported))
  }

  visit(sourceFile, null)
}

async function buildProjectSymbolIndex(
  inventoryInput?: ProjectIntelligenceScanResult,
): Promise<ProjectSymbolIndexResult> {
  if (!workspaceRoot) throw new Error('Open a workspace before indexing project symbols.')
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try indexing again after it finishes.')
  }

  const inventory = inventoryInput ?? await scanProjectWorkspace()
  const startedAt = Date.now()
  const symbols: ProjectSymbolEntry[] = []
  const imports: ProjectImportEntry[] = []
  let sourceFilesScanned = 0
  let unsupportedFiles = 0
  let skippedFiles = 0
  let totalBytes = 0
  let complete = inventory.complete

  for (const file of inventory.files) {
    if (Date.now() - startedAt > PROJECT_SYMBOL_TIMEOUT_MS ||
        sourceFilesScanned >= PROJECT_SYMBOL_MAX_SOURCE_FILES ||
        symbols.length >= PROJECT_SYMBOL_MAX_ENTRIES ||
        totalBytes >= PROJECT_SYMBOL_MAX_TOTAL_BYTES) {
      complete = false
      break
    }

    if (!PROJECT_SYMBOL_EXTENSIONS.has(file.extension)) {
      if (['TypeScript', 'TypeScript React', 'JavaScript', 'JavaScript React'].includes(file.language)) {
        unsupportedFiles += 1
      }
      continue
    }

    if (file.sizeBytes > PROJECT_SYMBOL_MAX_FILE_SIZE ||
        totalBytes + file.sizeBytes > PROJECT_SYMBOL_MAX_TOTAL_BYTES) {
      skippedFiles += 1
      continue
    }

    const absolutePath = path.resolve(inventory.workspaceRoot, ...file.path.split('/'))
    if (isOutsideWorkspace(inventory.workspaceRoot, absolutePath)) {
      skippedFiles += 1
      continue
    }

    try {
      const stats = await fs.lstat(absolutePath)
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size > PROJECT_SYMBOL_MAX_FILE_SIZE) {
        skippedFiles += 1
        continue
      }

      const content = await fs.readFile(absolutePath, 'utf-8')
      if (content.includes('\0')) {
        skippedFiles += 1
        continue
      }

      totalBytes += stats.size
      sourceFilesScanned += 1
      indexProjectSourceFile(file.path, content, symbols, imports)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        skippedFiles += 1
        continue
      }
      throw error
    }
  }

  const limited = !complete ||
    sourceFilesScanned >= PROJECT_SYMBOL_MAX_SOURCE_FILES ||
    symbols.length >= PROJECT_SYMBOL_MAX_ENTRIES ||
    totalBytes >= PROJECT_SYMBOL_MAX_TOTAL_BYTES

  return {
    workspaceRoot: inventory.workspaceRoot,
    indexedAt: Date.now(),
    complete: !limited,
    symbols,
    imports,
    summary: {
      sourceFilesScanned,
      symbolsFound: symbols.length,
      importsFound: imports.length,
      unsupportedFiles,
      skippedFiles,
    },
    notice: limited
      ? 'Symbol indexing reached a safety limit. The index may be incomplete; narrow the workspace or exclude additional folders and try again.'
      : null,
  }
}

function normalizeProjectRelativePath(value: string): string {
  return path.posix.normalize(value.replace(/\\/g, '/')).replace(/^\.\//, '')
}

function getProjectPackageName(moduleSpecifier: string): string {
  const segments = moduleSpecifier.split('/')
  if (moduleSpecifier.startsWith('@')) {
    return segments.length >= 2 ? `${segments[0]}/${segments[1]}` : moduleSpecifier
  }
  return segments[0]
}

function resolveProjectImport(
  importerPath: string,
  moduleSpecifier: string,
  availableFiles: Set<string>,
): string | null {
  if (!moduleSpecifier.startsWith('.')) return null

  const basePath = normalizeProjectRelativePath(
    path.posix.join(path.posix.dirname(importerPath), moduleSpecifier),
  )
  const candidates = [basePath]

  for (const extension of PROJECT_GRAPH_RESOLUTION_EXTENSIONS) {
    candidates.push(`${basePath}${extension}`)
  }

  for (const extension of PROJECT_GRAPH_RESOLUTION_EXTENSIONS) {
    candidates.push(`${basePath}/index${extension}`)
  }

  for (const candidate of candidates) {
    const normalized = normalizeProjectRelativePath(candidate)
    if (availableFiles.has(normalized)) return normalized
  }

  return null
}

async function buildProjectDependencyGraph(
  inventoryInput?: ProjectIntelligenceScanResult,
  symbolIndexInput?: ProjectSymbolIndexResult,
): Promise<ProjectDependencyGraphResult> {
  if (!workspaceRoot) throw new Error('Open a workspace before building the dependency graph.')
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try building the dependency graph again after it finishes.')
  }

  const inventory = inventoryInput ?? await scanProjectWorkspace()
  const symbolIndex = symbolIndexInput ?? await buildProjectSymbolIndex(inventory)
  const sourceFiles = inventory.files
    .filter((file) => PROJECT_SYMBOL_EXTENSIONS.has(file.extension))
    .slice(0, PROJECT_GRAPH_MAX_FILE_NODES)

  const nodes = new Map<string, ProjectDependencyNode>()
  const edges: ProjectDependencyEdge[] = []
  const unresolved: ProjectDependencyGraphResult['unresolved'] = []
  const availableFiles = new Set(inventory.files.map((file) => normalizeProjectRelativePath(file.path)))
  const filePaths = new Set(sourceFiles.map((file) => normalizeProjectRelativePath(file.path)))
  const incoming = new Map<string, number>()
  const outgoing = new Map<string, number>()
  const edgeKeys = new Set<string>()
  let externalPackages = 0
  let builtInModules = 0
  let complete = inventory.complete && symbolIndex.complete

  for (const file of sourceFiles) {
    const filePath = normalizeProjectRelativePath(file.path)
    nodes.set(`file:${filePath}`, {
      id: `file:${filePath}`,
      label: file.name,
      kind: 'file',
      path: filePath,
      language: file.language,
      importCount: 0,
      importedByCount: 0,
    })
  }

  for (const imported of symbolIndex.imports) {
    if (edges.length >= PROJECT_GRAPH_MAX_EDGES) {
      complete = false
      break
    }

    const sourcePath = normalizeProjectRelativePath(imported.path)
    const sourceId = `file:${sourcePath}`
    if (!filePaths.has(sourcePath)) continue

    let targetId: string | null = null
    if (imported.moduleSpecifier.startsWith('.')) {
      const resolvedPath = resolveProjectImport(sourcePath, imported.moduleSpecifier, availableFiles)
      if (resolvedPath && filePaths.has(resolvedPath)) {
        targetId = `file:${resolvedPath}`
      } else if (resolvedPath) {
        // The import resolves to a non-JS/TS workspace file, so retain it as a file node.
        const targetFile = inventory.files.find(
          (file) => normalizeProjectRelativePath(file.path) === resolvedPath,
        )
        if (targetFile) {
          targetId = `file:${resolvedPath}`
          if (!nodes.has(targetId)) {
            nodes.set(targetId, {
              id: targetId,
              label: targetFile.name,
              kind: 'file',
              path: resolvedPath,
              language: targetFile.language,
              importCount: 0,
              importedByCount: 0,
            })
          }
        }
      } else {
        if (unresolved.length < PROJECT_GRAPH_MAX_UNRESOLVED) {
          unresolved.push({
            sourcePath,
            moduleSpecifier: imported.moduleSpecifier,
            line: imported.line,
          })
        } else {
          complete = false
        }
      }
    } else {
      const packageName = getProjectPackageName(imported.moduleSpecifier)
      const isBuiltin = imported.moduleSpecifier.startsWith('node:') ||
        PROJECT_GRAPH_BUILTIN_MODULES.has(packageName)
      targetId = `${isBuiltin ? 'builtin' : 'package'}:${packageName}`
      if (!nodes.has(targetId)) {
        nodes.set(targetId, {
          id: targetId,
          label: packageName,
          kind: isBuiltin ? 'builtin' : 'package',
          path: null,
          language: null,
          importCount: 0,
          importedByCount: 0,
        })
        if (isBuiltin) builtInModules += 1
        else externalPackages += 1
      }
    }

    if (!targetId) continue
    const edgeKey = `${sourceId}\0${targetId}\0${imported.moduleSpecifier}\0${imported.line}`
    if (edgeKeys.has(edgeKey)) continue
    edgeKeys.add(edgeKey)
    edges.push({
      id: `edge:${edges.length + 1}`,
      source: sourceId,
      target: targetId,
      moduleSpecifier: imported.moduleSpecifier,
      line: imported.line,
    })
    outgoing.set(sourceId, (outgoing.get(sourceId) ?? 0) + 1)
    incoming.set(targetId, (incoming.get(targetId) ?? 0) + 1)
  }

  for (const [id, node] of nodes) {
    node.importCount = outgoing.get(id) ?? 0
    node.importedByCount = incoming.get(id) ?? 0
  }

  // Detect cycles in the internal file dependency graph using a bounded DFS.
  const adjacency = new Map<string, string[]>()
  for (const edge of edges) {
    if (edge.source.startsWith('file:') && edge.target.startsWith('file:')) {
      const targets = adjacency.get(edge.source) ?? []
      targets.push(edge.target)
      adjacency.set(edge.source, targets)
    }
  }
  const visited = new Set<string>()
  const active = new Set<string>()
  const cycleKeys = new Set<string>()
  const visit = (nodeId: string) => {
    if (active.has(nodeId)) {
      cycleKeys.add(nodeId)
      return
    }
    if (visited.has(nodeId)) return
    visited.add(nodeId)
    active.add(nodeId)
    for (const targetId of adjacency.get(nodeId) ?? []) {
      if (active.has(targetId)) {
        cycleKeys.add(targetId)
        cycleKeys.add(nodeId)
      } else {
        visit(targetId)
      }
    }
    active.delete(nodeId)
  }
  for (const nodeId of adjacency.keys()) visit(nodeId)

  const fileNodeCount = [...nodes.values()].filter((node) => node.kind === 'file').length
  if (inventory.files.length > PROJECT_GRAPH_MAX_FILE_NODES) complete = false

  return {
    workspaceRoot: inventory.workspaceRoot,
    generatedAt: Date.now(),
    complete,
    nodes: [...nodes.values()],
    edges,
    unresolved,
    summary: {
      filesIncluded: fileNodeCount,
      internalDependencies: edges.filter((edge) =>
        edge.source.startsWith('file:') && edge.target.startsWith('file:'),
      ).length,
      externalPackages,
      builtInModules,
      unresolvedImports: unresolved.length,
      circularDependencies: cycleKeys.size,
    },
    notice: complete
      ? (unresolved.length > 0
        ? 'Some relative imports could not be resolved. Path aliases and non-standard module resolution are not yet supported.'
        : null)
      : 'Dependency graph generation reached a safety limit or the underlying index was incomplete. Results may be partial.',
  }
}


function getProjectMemoryIdentity(realWorkspaceRoot: string): string {
  const normalizedRoot = process.platform === 'win32'
    ? path.normalize(realWorkspaceRoot).toLowerCase()
    : path.normalize(realWorkspaceRoot)
  return createHash('sha256').update(normalizedRoot).digest('hex')
}

function getProjectMemoryFilePath(workspaceId: string): string {
  return path.join(app.getPath('userData'), 'project-memory', `${workspaceId}.json`)
}

function createEmptyProjectMemory(realWorkspaceRoot: string, workspaceId: string): ProjectMemoryStore {
  const now = Date.now()
  return {
    version: 1,
    workspaceId,
    workspaceRoot: realWorkspaceRoot,
    createdAt: now,
    updatedAt: now,
    records: [],
  }
}

function isProjectMemoryRecord(value: unknown): value is ProjectMemoryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string' && /^[0-9a-f-]{36}$/i.test(record.id) &&
    typeof record.category === 'string' && PROJECT_MEMORY_CATEGORIES.has(record.category as ProjectMemoryCategory) &&
    typeof record.title === 'string' && record.title.length > 0 && record.title.length <= PROJECT_MEMORY_MAX_TITLE_LENGTH &&
    typeof record.content === 'string' && record.content.length > 0 && record.content.length <= PROJECT_MEMORY_MAX_CONTENT_LENGTH &&
    (record.source === 'user' || record.source === 'generated') &&
    typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) &&
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
}

async function getRealProjectWorkspaceRoot(): Promise<string> {
  if (!workspaceRoot) throw new Error('Open a workspace before accessing project memory.')
  const realRoot = await fs.realpath(workspaceRoot)
  const stats = await fs.stat(realRoot)
  if (!stats.isDirectory()) throw new Error('The selected workspace is not a directory.')
  return realRoot
}

async function readProjectMemoryStore(realWorkspaceRoot: string): Promise<ProjectMemoryStore> {
  const workspaceId = getProjectMemoryIdentity(realWorkspaceRoot)
  const memoryPath = getProjectMemoryFilePath(workspaceId)
  try {
    const stats = await fs.lstat(memoryPath)
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error('The project memory file is not a regular file. It was not opened.')
    }
    if (stats.size > PROJECT_MEMORY_MAX_FILE_SIZE) {
      throw new Error('The project memory file exceeds the 5 MB safety limit. It was not changed.')
    }
    const parsed: unknown = JSON.parse(await fs.readFile(memoryPath, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('The project memory file has an invalid format. It was not changed.')
    }
    const store = parsed as Record<string, unknown>
    if (store.version !== 1 || store.workspaceId !== workspaceId ||
      typeof store.workspaceRoot !== 'string' || !pathsReferToSameLocation(store.workspaceRoot, realWorkspaceRoot) ||
      typeof store.createdAt !== 'number' || !Number.isFinite(store.createdAt) ||
      typeof store.updatedAt !== 'number' || !Number.isFinite(store.updatedAt) ||
      !Array.isArray(store.records) || store.records.length > PROJECT_MEMORY_MAX_RECORDS ||
      !store.records.every(isProjectMemoryRecord)) {
      throw new Error('The project memory file failed validation. It was not changed.')
    }
    return store as unknown as ProjectMemoryStore
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return createEmptyProjectMemory(realWorkspaceRoot, workspaceId)
    }
    throw error
  }
}

async function writeProjectMemoryStore(store: ProjectMemoryStore): Promise<void> {
  const memoryPath = getProjectMemoryFilePath(store.workspaceId)
  await fs.mkdir(path.dirname(memoryPath), { recursive: true })
  const content = Buffer.from(JSON.stringify(store, null, 2), 'utf-8')
  if (content.byteLength > PROJECT_MEMORY_MAX_FILE_SIZE) {
    throw new Error('Project memory would exceed the 5 MB storage limit.')
  }
  await writeFileAtomically(memoryPath, content, 'replace', 0o600)
}

function toProjectMemoryResult(store: ProjectMemoryStore): ProjectMemoryResult {
  return { ...store, notice: store.records.length === 0
    ? 'No project memory has been saved for this workspace yet.'
    : null }
}

function validateProjectMemoryInput(input: unknown): {
  id: string | null
  category: ProjectMemoryCategory
  title: string
  content: string
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid project memory record.')
  }
  const value = input as Record<string, unknown>
  const id = value.id === undefined || value.id === null ? null : value.id
  if (id !== null && (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))) {
    throw new Error('Invalid project memory record ID.')
  }
  if (typeof value.category !== 'string' || !PROJECT_MEMORY_CATEGORIES.has(value.category as ProjectMemoryCategory)) {
    throw new Error('Select a valid project memory category.')
  }
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.trim().length > PROJECT_MEMORY_MAX_TITLE_LENGTH) {
    throw new Error(`Project memory titles must contain 1-${PROJECT_MEMORY_MAX_TITLE_LENGTH} characters.`)
  }
  if (typeof value.content !== 'string' || !value.content.trim() || value.content.trim().length > PROJECT_MEMORY_MAX_CONTENT_LENGTH) {
    throw new Error(`Project memory content must contain 1-${PROJECT_MEMORY_MAX_CONTENT_LENGTH} characters.`)
  }
  return { id, category: value.category as ProjectMemoryCategory, title: value.title.trim(), content: value.content.trim() }
}

function getStreamKey(senderId: number, requestId: string): string {
  return `${senderId}:${requestId}`
}

function isValidRequestId(requestId: unknown): requestId is string {
  return (
    typeof requestId === 'string' &&
    requestId.trim().length > 0 &&
    requestId.length <= 128
  )
}

function sendToRenderer(
  sender: Electron.WebContents,
  channel: string,
  payload: unknown,
): void {
  if (!sender.isDestroyed()) {
    sender.send(channel, payload)
  }
}

function isOutsideWorkspace(root: string, target: string): boolean {
  const relativePath = path.relative(root, target)

  return (
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  )
}

function validateRelativeFilePath(
  relativePath: unknown,
): asserts relativePath is string {
  if (
    typeof relativePath !== 'string' ||
    relativePath.trim().length === 0 ||
    path.isAbsolute(relativePath) ||
    relativePath.includes('\0')
  ) {
    throw new Error('Invalid file path.')
  }
}

async function resolveWorkspaceFile(relativePath: string): Promise<string> {
  if (!workspaceRoot) {
    throw new Error('No workspace has been selected.')
  }

  const realWorkspaceRoot = await fs.realpath(workspaceRoot)
  const requestedPath = path.resolve(realWorkspaceRoot, relativePath)

  if (isOutsideWorkspace(realWorkspaceRoot, requestedPath)) {
    throw new Error('Access outside the workspace is not allowed.')
  }

  const realFilePath = await fs.realpath(requestedPath)

  if (isOutsideWorkspace(realWorkspaceRoot, realFilePath)) {
    throw new Error('Access outside the workspace is not allowed.')
  }

  return realFilePath
}

function validateChatInput(
  model: unknown,
  messages: unknown,
): asserts model is string {
  if (
    typeof model !== 'string' ||
    model.trim().length === 0 ||
    model.length > 200
  ) {
    throw new Error('Invalid Ollama model.')
  }

  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > MAX_CHAT_MESSAGES
  ) {
    throw new Error('Invalid chat messages.')
  }

  let totalSize = 0

  for (const message of messages) {
    if (
      !message ||
      typeof message !== 'object' ||
      !['system', 'user', 'assistant'].includes(message.role) ||
      typeof message.content !== 'string' ||
      message.content.trim().length === 0
    ) {
      throw new Error('Invalid chat message.')
    }

    totalSize += Buffer.byteLength(message.content, 'utf-8')

    if (totalSize > MAX_MESSAGE_SIZE) {
      throw new Error('Chat messages exceed the 1 MB limit.')
    }
  }
}

function validateHandoffPackage(
  input: unknown,
): asserts input is HandoffPackageInput {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid handoff package.')
  }

  const candidate = input as Record<string, unknown>

  if (
    typeof candidate.title !== 'string' ||
    candidate.title.trim().length === 0 ||
    candidate.title.length > MAX_HANDOFF_TITLE_LENGTH
  ) {
    throw new Error('Handoff title must contain 1–160 characters.')
  }

  if (
    typeof candidate.summary !== 'string' ||
    candidate.summary.length > MAX_HANDOFF_SUMMARY_LENGTH
  ) {
    throw new Error('Handoff summary must be 2,000 characters or fewer.')
  }

  if (
    !Array.isArray(candidate.files) ||
    candidate.files.length === 0 ||
    candidate.files.length > MAX_HANDOFF_FILES
  ) {
    throw new Error(`A handoff must contain between 1 and ${MAX_HANDOFF_FILES} files.`)
  }

  const seenPaths = new Set<string>()
  let totalBytes = 0

  for (const file of candidate.files) {
    if (!file || typeof file !== 'object') {
      throw new Error('Invalid handoff file entry.')
    }

    const entry = file as Record<string, unknown>

    validateRelativeFilePath(entry.path)

    if (entry.path.includes('\\') || entry.path.split('/').some((part) =>
      part === '.' || part === '..' || part.trim().length === 0
    )) {
      throw new Error(`Invalid relative path: ${entry.path}`)
    }

    if (entry.action !== 'create' && entry.action !== 'update') {
      throw new Error(`Unsupported file action for ${entry.path}.`)
    }

    if (typeof entry.content !== 'string' || entry.content.includes('\0')) {
      throw new Error(`Invalid text content for ${entry.path}.`)
    }

    const normalizedPath = entry.path.toLowerCase()
    if (seenPaths.has(normalizedPath)) {
      throw new Error(`Duplicate file path: ${entry.path}`)
    }
    seenPaths.add(normalizedPath)

    const bytes = Buffer.byteLength(entry.content, 'utf-8')
    if (bytes > MAX_HANDOFF_FILE_SIZE) {
      throw new Error(`${entry.path} exceeds the 5 MB per-file limit.`)
    }

    totalBytes += bytes
    if (totalBytes > MAX_HANDOFF_TOTAL_SIZE) {
      throw new Error('Handoff package exceeds the 20 MB total limit.')
    }
  }
}

async function resolveHandoffTargetPath(
  realWorkspaceRoot: string,
  relativeFilePath: string,
): Promise<string> {
  validateRelativeFilePath(relativeFilePath)

  if (
    relativeFilePath.includes('\\') ||
    relativeFilePath.split('/').some((part) =>
      part === '.' || part === '..' || part.trim().length === 0
    )
  ) {
    throw new Error(`Invalid relative path: ${relativeFilePath}`)
  }

  const segments = relativeFilePath.split('/')
  let parentPath = realWorkspaceRoot

  // Walk each parent segment without following symlinks. This prevents a
  // staged package from redirecting writes through a linked directory.
  for (const segment of segments.slice(0, -1)) {
    parentPath = path.join(parentPath, segment)

    let parentStats: Awaited<ReturnType<typeof fs.lstat>>
    try {
      parentStats = await fs.lstat(parentPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`Parent directory does not exist: ${relativeFilePath}`, { cause: error })
      }
      throw error
    }

    if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
      throw new Error(`Unsafe parent directory for ${relativeFilePath}.`)
    }
  }

  const realParentPath = await fs.realpath(parentPath)
  if (isOutsideWorkspace(realWorkspaceRoot, realParentPath)) {
    throw new Error(`Parent directory is outside the workspace: ${relativeFilePath}`)
  }

  return path.join(parentPath, segments[segments.length - 1])
}

async function inspectHandoffTargets(
  files: HandoffFileInput[],
): Promise<{ workspaceRoot: string; targets: HandoffTargetInspection[] }> {
  if (!workspaceRoot) {
    throw new Error('Open a workspace before applying a handoff.')
  }

  const realWorkspaceRoot = await fs.realpath(workspaceRoot)
  const targets: HandoffTargetInspection[] = []

  for (const file of files) {
    const targetPath = await resolveHandoffTargetPath(realWorkspaceRoot, file.path)

    let targetStats: Awaited<ReturnType<typeof fs.lstat>> | null = null
    try {
      targetStats = await fs.lstat(targetPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
    }

    if (!targetStats) {
      if (file.action === 'update') {
        throw new Error(`Cannot update ${file.path}: the file no longer exists.`)
      }

      targets.push({
        path: file.path,
        exists: false,
        targetPath,
      })
      continue
    }

    if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
      throw new Error(`Only regular files are supported: ${file.path}`)
    }

    if (file.action === 'create') {
      throw new Error(`Cannot create ${file.path}: the file already exists.`)
    }

    if (targetStats.size > MAX_HANDOFF_FILE_SIZE) {
      throw new Error(`${file.path} exceeds the 5 MB existing-file safety limit.`)
    }

    const content = await fs.readFile(targetPath)
    targets.push({
      path: file.path,
      exists: true,
      sha256: createHash('sha256').update(content).digest('hex'),
      targetPath,
      content,
      mode: targetStats.mode,
    })
  }

  return { workspaceRoot: realWorkspaceRoot, targets }
}

async function validateHandoffTargets(
  files: HandoffFileInput[],
): Promise<{ workspaceRoot: string; baselines: HandoffFileBaseline[] }> {
  const inspection = await inspectHandoffTargets(files)

  return {
    workspaceRoot: inspection.workspaceRoot,
    baselines: inspection.targets.map(({ path: filePath, exists, sha256 }) => ({
      path: filePath,
      exists,
      ...(sha256 ? { sha256 } : {}),
    })),
  }
}

function pathsReferToSameLocation(first: string, second: string): boolean {
  const normalizedFirst = path.normalize(first)
  const normalizedSecond = path.normalize(second)

  return process.platform === 'win32'
    ? normalizedFirst.toLowerCase() === normalizedSecond.toLowerCase()
    : normalizedFirst === normalizedSecond
}

async function writeFileAtomically(
  targetPath: string,
  content: Buffer,
  mode: 'create' | 'replace',
  fileMode?: number,
): Promise<void> {
  const temporaryPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.obsidian-studio-${randomUUID()}.tmp`,
  )

  let handle: Awaited<ReturnType<typeof fs.open>> | null = null

  try {
    handle = await fs.open(temporaryPath, 'wx', fileMode ?? 0o666)
    await handle.writeFile(content)
    await handle.sync()
    await handle.close()
    handle = null

    if (mode === 'create') {
      // link() is exclusive: it will fail rather than overwrite a file
      // that appeared after the validation pass.
      await fs.link(temporaryPath, targetPath)
    } else {
      await fs.rename(temporaryPath, targetPath)
    }
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined)
    }
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

async function getHandoffBackupPath(
  backupRoot: string,
  relativeFilePath: string,
): Promise<string> {
  const backupPath = path.resolve(backupRoot, ...relativeFilePath.split('/'))

  if (isOutsideWorkspace(backupRoot, backupPath)) {
    throw new Error(`Invalid backup path for ${relativeFilePath}.`)
  }

  await fs.mkdir(path.dirname(backupPath), { recursive: true })
  return backupPath
}

function isValidHandoffPackageId(value: unknown): value is string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function validateBackupRelativePath(value: unknown): asserts value is string {
  validateRelativeFilePath(value)

  if (
    value.includes('\\') ||
    value.split('/').some((segment) =>
      segment === '.' || segment === '..' || segment.trim().length === 0
    )
  ) {
    throw new Error('Invalid backup file path.')
  }
}

async function readHandoffBackupManifest(
  packageId: string,
): Promise<HandoffBackupManifest> {
  const backupRoot = path.join(app.getPath('userData'), 'handoff-backups', packageId)
  const rootStats = await fs.lstat(backupRoot)

  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error('The backup package directory is not a regular directory.')
  }

  const metadataRoot = path.join(app.getPath('userData'), 'handoff-backup-manifests')
  const metadataRootStats = await fs.lstat(metadataRoot)
  if (metadataRootStats.isSymbolicLink() || !metadataRootStats.isDirectory()) {
    throw new Error('The backup metadata directory is not a regular directory.')
  }

  const manifestPath = path.join(metadataRoot, `${packageId}.json`)
  const manifestStats = await fs.lstat(manifestPath)
  if (manifestStats.isSymbolicLink() || !manifestStats.isFile() || manifestStats.size > 256 * 1024) {
    throw new Error('This backup does not contain a valid restore manifest.')
  }

  const rawManifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8')) as unknown
  if (!rawManifest || typeof rawManifest !== 'object') {
    throw new Error('The backup manifest is invalid.')
  }

  const candidate = rawManifest as Record<string, unknown>
  if (
    candidate.version !== 1 ||
    candidate.packageId !== packageId ||
    typeof candidate.title !== 'string' ||
    typeof candidate.workspaceRoot !== 'string' ||
    typeof candidate.createdAt !== 'number' ||
    !Array.isArray(candidate.files)
  ) {
    throw new Error('The backup manifest is incomplete or invalid.')
  }

  const files: HandoffBackupManifest['files'] = []
  for (const item of candidate.files) {
    if (!item || typeof item !== 'object') {
      throw new Error('The backup manifest contains an invalid file entry.')
    }

    const entry = item as Record<string, unknown>
    validateBackupRelativePath(entry.path)
    if (
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      entry.bytes > MAX_HANDOFF_FILE_SIZE ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(entry.sha256)
    ) {
      throw new Error(`The backup manifest entry for ${entry.path} is invalid.`)
    }

    files.push({ path: entry.path, bytes: entry.bytes, sha256: entry.sha256 })
  }

  return {
    version: 1,
    packageId,
    title: candidate.title,
    workspaceRoot: candidate.workspaceRoot,
    createdAt: candidate.createdAt,
    files,
  }
}

async function resolveStoredBackupFile(
  backupRoot: string,
  relativeFilePath: string,
): Promise<string> {
  validateBackupRelativePath(relativeFilePath)

  const segments = relativeFilePath.split('/')
  let currentPath = backupRoot

  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index])
    const stats = await fs.lstat(currentPath)
    if (stats.isSymbolicLink()) {
      throw new Error(`The backup path contains a symbolic link: ${relativeFilePath}`)
    }

    const isFinalSegment = index === segments.length - 1
    if (!isFinalSegment && !stats.isDirectory()) {
      throw new Error(`The backup parent path is not a directory: ${relativeFilePath}`)
    }
    if (isFinalSegment && !stats.isFile()) {
      throw new Error(`The requested backup is not a regular file: ${relativeFilePath}`)
    }
  }

  const realBackupRoot = await fs.realpath(backupRoot)
  const realBackupFile = await fs.realpath(currentPath)
  if (isOutsideWorkspace(realBackupRoot, realBackupFile)) {
    throw new Error('The backup file resolves outside its package directory.')
  }

  return realBackupFile
}

async function listHandoffBackupSummaries(): Promise<HandoffBackupSummary[]> {
  const backupRoot = path.join(app.getPath('userData'), 'handoff-backups')
  let rootEntries: import('node:fs').Dirent[]

  try {
    rootEntries = await fs.readdir(backupRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  const summaries: HandoffBackupSummary[] = []
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || !isValidHandoffPackageId(entry.name)) continue

    try {
      const manifest = await readHandoffBackupManifest(entry.name)
      summaries.push({
        packageId: manifest.packageId,
        title: manifest.title,
        workspaceRoot: manifest.workspaceRoot,
        createdAt: manifest.createdAt,
        files: manifest.files.map(({ path: filePath, bytes }) => ({ path: filePath, bytes })),
      })
    } catch (error) {
      // Ignore legacy, incomplete, or manually altered backup folders in the
      // picker. They remain untouched and can still be inspected manually.
      console.warn(`Skipping unavailable handoff backup ${entry.name}:`, error)
    }
  }

  return summaries.sort((a, b) => b.createdAt - a.createdAt)
}

function isAllowedProjectScriptName(value: string): value is AllowedProjectScriptName {
  return ALLOWED_PROJECT_SCRIPT_NAMES.has(value as AllowedProjectScriptName)
}

async function detectProjectPackageManager(
  realWorkspaceRoot: string,
): Promise<ProjectPackageManager> {
  const lockFiles: Array<{ fileName: string; manager: ProjectPackageManager }> = [
    { fileName: 'pnpm-lock.yaml', manager: 'pnpm' },
    { fileName: 'yarn.lock', manager: 'yarn' },
    { fileName: 'bun.lockb', manager: 'bun' },
    { fileName: 'bun.lock', manager: 'bun' },
    { fileName: 'package-lock.json', manager: 'npm' },
  ]

  for (const candidate of lockFiles) {
    const candidatePath = path.join(realWorkspaceRoot, candidate.fileName)
    try {
      const stats = await fs.lstat(candidatePath)
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error(`Unsafe package-manager lock file: ${candidate.fileName}`)
      }
      return candidate.manager
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
    }
  }

  return 'npm'
}

async function readWorkspacePackageJson(
  realWorkspaceRoot: string,
): Promise<{ packageJsonPath: string; packageJson: Record<string, unknown> }> {
  const packageJsonPath = path.join(realWorkspaceRoot, 'package.json')
  let stats: Awaited<ReturnType<typeof fs.lstat>>

  try {
    stats = await fs.lstat(packageJsonPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('No package.json was found in the workspace root.', { cause: error })
    }
    throw error
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error('The workspace package.json must be a regular file, not a symbolic link.')
  }
  if (stats.size > MAX_PACKAGE_JSON_SIZE) {
    throw new Error('The workspace package.json exceeds the 1 MB inspection limit.')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8')) as unknown
  } catch (error) {
    throw new Error(
      `Unable to parse workspace package.json: ${
        error instanceof Error ? error.message : 'Invalid JSON.'
      }`,
      { cause: error },
    )
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('The workspace package.json must contain a JSON object.')
  }

  return {
    packageJsonPath,
    packageJson: parsed as Record<string, unknown>,
  }
}

function formatProjectScriptCommand(
  packageManager: ProjectPackageManager,
  scriptName: AllowedProjectScriptName,
): string {
  const executable = process.platform === 'win32'
    ? `${packageManager}.cmd`
    : packageManager
  return `${executable} run ${scriptName}`
}

async function executeProjectScript(
  plan: ProjectTestPlan,
): Promise<ProjectTestRunResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let outputTruncated = false
    let timedOut = false
    let settled = false

    const appendOutput = (current: string, chunk: Buffer): string => {
      const available = MAX_PROJECT_TEST_OUTPUT_CHARS - stdout.length - stderr.length
      if (available <= 0) {
        outputTruncated = true
        return current
      }

      const incoming = chunk.toString('utf-8')
      if (incoming.length > available) {
        outputTruncated = true
        return current + incoming.slice(0, available)
      }
      return current + incoming
    }

    const command = formatProjectScriptCommand(plan.packageManager, plan.scriptName)
    const child = process.platform === 'win32'
      ? spawn(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', command],
          {
            cwd: plan.workspaceRoot,
            windowsHide: true,
            env: process.env,
          },
        )
      : spawn(
          plan.packageManager,
          ['run', plan.scriptName],
          {
            cwd: plan.workspaceRoot,
            windowsHide: true,
            env: process.env,
          },
        )

    const timeout = setTimeout(() => {
      timedOut = true
      // Terminate the launched package-manager process. Package scripts are
      // user project code, so the UI requires explicit approval before launch.
      child.kill()
    }, PROJECT_TEST_TIMEOUT_MS)

    const finish = (
      error?: Error,
      code: number | null = null,
      signal: NodeJS.Signals | null = null,
    ) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)

      if (error) {
        reject(error)
        return
      }

      resolve({
        planId: plan.id,
        scriptName: plan.scriptName,
        command,
        success: !timedOut && code === 0,
        exitCode: code,
        signal,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        outputTruncated,
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendOutput(stdout, chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendOutput(stderr, chunk)
    })
    child.once('error', (error) => {
      finish(new Error(`Unable to start ${command}: ${error.message}`))
    })
    child.once('close', (code, signal) => {
      finish(undefined, code, signal)
    })
  })
}

async function rollbackAppliedHandoff(
  appliedFiles: Array<{
    file: HandoffFileInput
    targetPath: string
    newSha256: string
    originalContent?: Buffer
    originalMode?: number
  }>,
): Promise<string[]> {
  const rollbackErrors: string[] = []

  for (const applied of [...appliedFiles].reverse()) {
    try {
      let currentContent: Buffer
      try {
        currentContent = await fs.readFile(applied.targetPath)
      } catch (error) {
        if (
          applied.file.action === 'create' &&
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          continue
        }
        throw error
      }

      const currentHash = createHash('sha256').update(currentContent).digest('hex')
      if (currentHash !== applied.newSha256) {
        throw new Error('The file changed after application; rollback left it untouched.')
      }

      if (applied.file.action === 'create') {
        await fs.unlink(applied.targetPath)
      } else if (applied.originalContent) {
        await writeFileAtomically(
          applied.targetPath,
          applied.originalContent,
          'replace',
          applied.originalMode,
        )
      }
    } catch (error) {
      rollbackErrors.push(
        `${applied.file.path}: ${
          error instanceof Error ? error.message : 'Unknown rollback error.'
        }`,
      )
    }
  }

  return rollbackErrors
}

function createChatGPTView(): WebContentsView {
  if (!mainWindow) {
    throw new Error('The main window is not available.')
  }

  if (chatgptView && !chatgptView.webContents.isDestroyed()) {
    return chatgptView
  }

  const view = new WebContentsView({
    webPreferences: {
      partition: CHATGPT_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  view.webContents.setWindowOpenHandler(({ url }) => {
    // Permit HTTPS authentication and account flows to open in a separate
    // Electron window. Never allow a newly opened page to use Node.js.
    if (url.startsWith('https://')) {
      return { action: 'allow' }
    }

    return { action: 'deny' }
  })

  view.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!navigationUrl.startsWith('https://')) {
      event.preventDefault()
    }
  })

  mainWindow.contentView.addChildView(view)
  view.setVisible(false)
  chatgptView = view
  chatgptLoaded = false

  view.webContents.once('destroyed', () => {
    if (chatgptView === view) {
      chatgptView = null
      chatgptLoaded = false
    }
  })

  return view
}

function getChatGPTView(): WebContentsView {
  if (!mainWindow) {
    throw new Error('The main window is not available.')
  }

  return createChatGPTView()
}

function validateChatGPTBounds(bounds: unknown): Electron.Rectangle {
  if (!bounds || typeof bounds !== 'object') {
    throw new Error('Invalid ChatGPT view bounds.')
  }

  const candidate = bounds as Record<string, unknown>
  const values = ['x', 'y', 'width', 'height'] as const

  for (const key of values) {
    if (
      typeof candidate[key] !== 'number' ||
      !Number.isFinite(candidate[key])
    ) {
      throw new Error('Invalid ChatGPT view bounds.')
    }
  }

  return {
    x: Math.max(0, Math.round(candidate.x as number)),
    y: Math.max(0, Math.round(candidate.y as number)),
    width: Math.max(0, Math.round(candidate.width as number)),
    height: Math.max(0, Math.round(candidate.height as number)),
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#090909',
    title: 'Obsidian Studio',
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  if (isDev) {
    void mainWindow.loadURL('http://localhost:5173')
  } else {
    void mainWindow.loadFile(
      path.join(__dirname, '../../dist/index.html'),
    )
  }

  mainWindow.on('closed', () => {
    workspacePathIndexWatcher?.close()
    workspacePathIndexWatcher = null
    chatgptView = null
    chatgptLoaded = false
    mainWindow = null
  })
}

// Aider task runner. Each task gets a separate Git worktree so the user's
// original checkout and its uncommitted changes are never modified.
function assertAuthorizedAiderSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized Aider request.')
  }
}

function appendAiderOutput(task: ActiveAiderTask, chunk: unknown, stream: 'stdout' | 'stderr' | 'system' = 'stdout'): void {
  const rawText = String(chunk ?? '')
  if (!rawText) return
  const text = stream === 'stderr'
    ? `[stderr] ${rawText}`
    : stream === 'system'
      ? rawText
      : rawText
  if (stream === 'stdout') task.stdout = (task.stdout + rawText).slice(-AIDER_MAX_OUTPUT_CHARS)
  if (stream === 'stderr') task.stderr = (task.stderr + rawText).slice(-AIDER_MAX_OUTPUT_CHARS)
  task.output = (task.output + text).slice(-AIDER_MAX_OUTPUT_CHARS)
  sendToRenderer(task.sender, 'aider:output', { taskId: task.id, text })
}

async function copyWorkspaceSnapshot(sourceRoot: string, destinationRoot: string): Promise<void> {
  await fs.mkdir(destinationRoot, { recursive: true })
  const copyDirectory = async (source: string, destination: string): Promise<void> => {
    const entries = await fs.readdir(source, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && AIDER_COPY_EXCLUDED_DIRECTORIES.has(entry.name)) continue
      if (entry.name === '.obsidian-studio') continue
      const sourcePath = path.join(source, entry.name)
      const destinationPath = path.join(destination, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await fs.mkdir(destinationPath, { recursive: true })
        await copyDirectory(sourcePath, destinationPath)
      } else if (entry.isFile()) {
        await fs.mkdir(path.dirname(destinationPath), { recursive: true })
        await fs.copyFile(sourcePath, destinationPath)
      }
    }
  }
  await copyDirectory(sourceRoot, destinationRoot)
}

async function findAiderExecutable(): Promise<string | null> {
  const candidates: string[] = []
  const add = (candidate: string | undefined): void => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate)
  }

  // Prefer the application-managed virtual environment. This path is stable
  // across repository switches and does not depend on the Electron PATH.
  if (process.platform === 'win32') {
    const managedExecutable = path.join(
      app.getPath('userData'), 'aider-runtime', 'venv', 'Scripts', 'aider.exe',
    )
    add(managedExecutable)
  }

  // Also honor an existing user-wide Aider installation as a fallback.
  if (process.platform === 'win32') {
    for (const command of ['aider.exe']) {
      const found = await new Promise<string | null>((resolve) => {
        const child = spawn('where.exe', [command], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        let output = ''
        child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
        child.once('error', () => resolve(null))
        child.once('close', (code) => {
          const match = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
          resolve(code === 0 && match ? match : null)
        })
      })
      add(found ?? undefined)
    }

    const userProfile = process.env.USERPROFILE
    const appData = process.env.APPDATA
    const localAppData = process.env.LOCALAPPDATA
    if (userProfile) {
      for (const name of ['aider.exe']) {
        add(path.join(userProfile, '.local', 'bin', name))
        add(path.join(userProfile, 'bin', name))
      }
    }

    // pip --user installs console scripts into the Python user-base Scripts
    // directory. Search it directly rather than relying on Electron's stale PATH.
    const pythonLaunchers: Array<{ command: string; prefix: string[] }> = [
      { command: 'py', prefix: ['-3'] },
      { command: 'python', prefix: [] },
    ]
    for (const launcher of pythonLaunchers) {
      try {
        const userBase = (await runAiderInstallerProcess(launcher.command, [
          ...launcher.prefix, '-m', 'site', '--user-base',
        ])).trim().split(/\r?\n/).pop()
        if (userBase) {
          for (const name of ['aider.exe']) {
            add(path.join(userBase, 'Scripts', name))
          }
        }
      } catch { /* Python launcher may not be installed or on PATH. */ }
    }

    // Also inspect the standard per-user Python install locations. This covers
    // Python installs whose user-base query is unavailable to the Electron process.
    for (const root of [appData, localAppData].filter((value): value is string => Boolean(value))) {
      try {
        const entries = await fs.readdir(root, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isDirectory() || !/^Python\d{2,3}$/i.test(entry.name)) continue
          for (const name of ['aider.exe']) {
            add(path.join(root, entry.name, 'Scripts', name))
          }
        }
      } catch { /* optional Python directory */ }
    }
  } else {
    const locator = 'which'
    const found = await new Promise<string | null>((resolve) => {
      const child = spawn(locator, ['aider'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      let output = ''
      child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
      child.once('error', () => resolve(null))
      child.once('close', (code) => {
        const match = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
        resolve(code === 0 && match ? match : null)
      })
    })
    add(found ?? undefined)
  }

  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate)
      if (stat.isFile()) return candidate
    } catch { /* continue through known installation locations */ }
  }
  return null
}

async function runAiderInstallerProcess(command: string, args: string[]): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve(output)
      else reject(new Error(output.trim() || `${command} exited with code ${code}`))
    })
  })
}

async function installAiderManaged(): Promise<{ installed: true; version: string | null; output: string }> {
  if (process.platform !== 'win32') {
    throw new Error('Managed Aider installation is currently configured for Windows.')
  }

  const pythonLaunchers: Array<{ command: string; prefix: string[] }> = [
    { command: 'py', prefix: ['-3'] },
    { command: 'python', prefix: [] },
  ]
  const runtimeDirectory = path.join(app.getPath('userData'), 'aider-runtime')
  const environmentDirectory = path.join(runtimeDirectory, 'venv')
  const environmentPython = path.join(environmentDirectory, 'Scripts', 'python.exe')
  const environmentAider = path.join(environmentDirectory, 'Scripts', 'aider.exe')
  await fs.mkdir(runtimeDirectory, { recursive: true })

  let installOutput = ''
  let lastError: unknown = null
  let pythonReady = false

  // Create one app-owned virtual environment. It lives in Electron userData,
  // not in a repository, so switching projects never triggers another install.
  try {
    await fs.access(environmentPython)
    pythonReady = true
  } catch { /* create it below */ }

  if (!pythonReady) {
    for (const launcher of pythonLaunchers) {
      try {
        installOutput += await runAiderInstallerProcess(launcher.command, [
          ...launcher.prefix, '-m', 'venv', environmentDirectory,
        ])
        await fs.access(environmentPython)
        pythonReady = true
        break
      } catch (error) {
        lastError = error
        installOutput += error instanceof Error ? `${error.message}\n` : `${String(error)}\n`
      }
    }
  }

  if (!pythonReady) {
    throw new Error(
      `Could not create the managed Python environment. Verify Python 3 is installed. ${installOutput.slice(-4_000)}`,
      { cause: lastError ?? undefined },
    )
  }

  try {
    installOutput += await runAiderInstallerProcess(environmentPython, [
      '-m', 'pip', 'install', '--upgrade', 'pip',
    ])
    installOutput += await runAiderInstallerProcess(environmentPython, [
      '-m', 'pip', 'install', '--upgrade', 'aider-chat',
    ])
    await fs.access(environmentAider)
  } catch (error) {
    throw new Error(
      `Aider installation into the Obsidian Studio managed environment failed. ${error instanceof Error ? error.message : String(error)}\n${installOutput.slice(-4_000)}`,
      { cause: error },
    )
  }

  const versionOutput = await runAiderInstallerProcess(environmentAider, ['--version'])
  return { installed: true, version: versionOutput.trim() || null, output: installOutput.slice(-12_000) }
}

async function runGit(args: string[], cwd: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve(stdout.trim())
      else reject(new Error(stderr.trim() || `git ${args[0]} failed with exit code ${code}`))
    })
  })
}

async function createAiderTaskWorktree(id: string): Promise<{ worktreePath: string; branch: string }> {
  if (!workspaceRoot) throw new Error('Open a workspace before starting an Aider task.')
  const realRoot = await fs.realpath(workspaceRoot)
  const repoRoot = await runGit(['rev-parse', '--show-toplevel'], realRoot)
  if (!pathsReferToSameLocation(repoRoot, realRoot)) {
    throw new Error('Select the Git repository root before starting an isolated Aider task.')
  }
  const branch = `obsidian-studio/task-${id}`
  const taskDirectory = path.join(app.getPath('userData'), 'aider-tasks', id)
  const worktreePath = path.join(taskDirectory, 'workspace')
  await fs.mkdir(taskDirectory, { recursive: true })

  // `git worktree add ... HEAD` requires at least one commit. Fresh repositories
  // have an unborn HEAD, so use an independent task-local Git repository instead.
  // This preserves isolation and lets Aider work before the user's first commit.
  let hasCommit = true
  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], realRoot)
  } catch {
    hasCommit = false
  }

  try {
    if (hasCommit) {
      await runGit(['worktree', 'add', '--detach', worktreePath, 'HEAD'], realRoot)
      // Overlay a safe snapshot of the current checkout, including modified and
      // untracked files, while deliberately excluding Git metadata and dependencies.
      await copyWorkspaceSnapshot(realRoot, worktreePath)
      await runGit(['switch', '-c', branch], worktreePath)
    } else {
      await fs.mkdir(worktreePath, { recursive: true })
      await runGit(['init', '--initial-branch', branch, worktreePath], realRoot)
      await copyWorkspaceSnapshot(realRoot, worktreePath)
      // Seed only the isolated task repository so Aider can index the copied
      // workspace files even when the source repository has no initial commit.
      await runGit(['add', '-A'], worktreePath)
      await runGit([
        '-c', 'user.name=Obsidian Studio',
        '-c', 'user.email=obsidian-studio@localhost',
        'commit', '--allow-empty', '-m', 'Obsidian Studio task snapshot',
      ], worktreePath)
    }
    return { worktreePath, branch }
  } catch (error) {
    if (hasCommit) {
      try { await runGit(['worktree', 'remove', '--force', worktreePath], realRoot) } catch { /* best-effort cleanup */ }
    } else {
      try { await fs.rm(worktreePath, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
    }
    throw error
  }
}

function finishAiderTask(task: ActiveAiderTask, exitCode: number | null, signal: NodeJS.Signals | null): void {
  activeAiderTasks.delete(task.id)
  sendToRenderer(task.sender, 'aider:complete', {
    taskId: task.id,
    success: exitCode === 0,
    exitCode,
    signal,
    durationMs: Date.now() - task.startedAt,
    output: task.output,
    worktreePath: task.worktreePath,
    branch: task.branch,
  })
}

ipcMain.handle('aider:install', async (event) => {
  assertAuthorizedAiderSender(event)
  if ([...activeAiderTasks.values()].some((task) => task.sender.id === event.sender.id)) {
    throw new Error('Stop the active Aider task before installing or updating Aider.')
  }
  return await installAiderManaged()
})

ipcMain.handle('aider:get-status', async (event) => {
  assertAuthorizedAiderSender(event)
  const ollama = await getOllamaStatus()
  const active = [...activeAiderTasks.values()].map((task) => ({
    taskId: task.id, branch: task.branch, worktreePath: task.worktreePath,
    startedAt: task.startedAt,
  }))
  const executable = await findAiderExecutable()
  const version = executable ? await new Promise<string | null>((resolve) => {
    const child = spawn(executable, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    child.once('error', () => resolve(null))
    child.once('close', (code) => resolve(code === 0 ? output.trim() : null))
  }) : null
  return { installed: Boolean(version), version, ollamaConnected: ollama.connected, model: AIDER_MODEL, activeTasks: active }
})

ipcMain.handle('aider:start-task', async (event, input: unknown) => {
  assertAuthorizedAiderSender(event)
  if (!input || typeof input !== 'object') throw new Error('Invalid Aider task input.')
  const candidate = input as { taskId?: unknown; prompt?: unknown }
  if (!isValidRequestId(candidate.taskId)) throw new Error('Invalid Aider task ID.')
  if (typeof candidate.prompt !== 'string' || !candidate.prompt.trim() || candidate.prompt.length > AIDER_MAX_PROMPT_LENGTH) {
    throw new Error('Aider task prompt must contain 1–20,000 characters.')
  }
  if ([...activeAiderTasks.values()].some((task) => task.sender.id === event.sender.id)) {
    throw new Error('An Aider task is already running for this window.')
  }
  const ollama = await getOllamaStatus()
  if (!ollama.connected) throw new Error('Ollama is not available. Start Ollama before running Aider.')
  const executable = await findAiderExecutable()
  if (!executable) throw new Error('Aider is not installed or is not available on PATH. Install Aider before starting a task.')
  const { worktreePath, branch } = await createAiderTaskWorktree(candidate.taskId)

  // Deterministically provide the root manifest when the task explicitly asks
  // about package.json. Aider's repo map can identify a file without supplying
  // its contents to the model, so read the task-worktree copy and attach it as
  // read-only evidence in the one-shot message.
  let taskPrompt = candidate.prompt.trim()
  if (/\bpackage\.json\b/i.test(taskPrompt)) {
    const packageJsonPath = path.join(worktreePath, 'package.json')
    try {
      const packageJson = await fs.readFile(packageJsonPath, 'utf8')
      if (Buffer.byteLength(packageJson, 'utf8') > 48 * 1024) {
        throw new Error('Root package.json exceeds the 48 KB Aider context limit.')
      }
      taskPrompt +=
        '\n\n--- VERIFIED ROOT FILE: package.json (read-only; do not modify) ---\n' +
        packageJson +
        '\n--- END VERIFIED ROOT FILE ---\n' +
        'Use the exact contents above as the source of truth. Report the name and scripts exactly. ' +
        'Do not claim the file was unavailable or ask the user to upload it.'
    } catch (error) {
      if (error instanceof Error && error.message.includes('48 KB')) throw error
      throw new Error(
        `Could not read root package.json from the isolated Aider workspace: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  const args = [
    '--model', AIDER_MODEL,
    '--map-tokens', '1024',
    '--no-auto-commits',
    '--no-dirty-commits',
    '--no-gitignore',
    '--no-show-model-warnings',
    '--no-show-release-notes',
    '--no-check-update',
    '--no-pretty',
    '--no-fancy-input',
    '--no-multiline',
    '--yes-always',
    '--read', 'package.json',
    '--message', taskPrompt,
  ]
  let child: ChildProcess
  try {
    child = spawn(executable, args, {
      cwd: worktreePath,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        OLLAMA_API_BASE: process.env.OLLAMA_API_BASE || 'http://127.0.0.1:11434',
      },
    })
  } catch (error) {
    throw new Error(`Could not launch Aider: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const task: ActiveAiderTask = {
    id: candidate.taskId, sender: event.sender, process: child,
    worktreePath, branch, output: '', stdout: '', stderr: '', startedAt: Date.now(),
  }
  activeAiderTasks.set(task.id, task)
  child.stdout?.on('data', (chunk: Buffer) => appendAiderOutput(task, chunk, 'stdout'))
  child.stderr?.on('data', (chunk: Buffer) => appendAiderOutput(task, chunk, 'stderr'))
  child.once('error', (error) => {
    sendToRenderer(task.sender, 'aider:error', { taskId: task.id, error: error.message })
    finishAiderTask(task, null, null)
  })
  child.once('close', (code, signal) => {
    void (async () => {
      let changedFiles: string
      try {
        const status = await runGit(['status', '--short'], task.worktreePath)
        changedFiles = status || 'No working-tree changes detected.'
      } catch (error) {
        changedFiles = error instanceof Error ? error.message : String(error)
      }
      appendAiderOutput(
        task,
        `\n\n[Aider task evidence]\nWorking directory: ${task.worktreePath}\nGit branch: ${task.branch}\nCaptured stdout: ${task.stdout.length} characters\nCaptured stderr: ${task.stderr.length} characters\nChanged files (git status --short):\n${changedFiles}\n`,
        'system',
      )
      finishAiderTask(task, code, signal)
    })()
  })
  return { taskId: task.id, branch, worktreePath, model: AIDER_MODEL }
})

ipcMain.handle('aider:cancel-task', async (event, taskId: unknown) => {
  assertAuthorizedAiderSender(event)
  if (!isValidRequestId(taskId)) throw new Error('Invalid Aider task ID.')
  const task = activeAiderTasks.get(taskId)
  if (!task || task.sender.id !== event.sender.id) return { cancelled: false }
  task.process.kill()
  return { cancelled: true }
})

// ChatGPT embedded browser controls
ipcMain.handle('chatgpt:show', async (event, bounds: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized ChatGPT view request.')
  }

  const view = getChatGPTView()
  view.setBounds(validateChatGPTBounds(bounds))
  view.setVisible(true)

  if (!chatgptLoaded) {
    await view.webContents.loadURL(CHATGPT_URL)
    chatgptLoaded = true
  }

  return { visible: true }
})

ipcMain.handle('chatgpt:hide', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized ChatGPT view request.')
  }

  chatgptView?.setVisible(false)
  return { visible: false }
})

ipcMain.handle('chatgpt:set-bounds', (event, bounds: unknown) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized ChatGPT view request.')
  }

  if (chatgptView) {
    chatgptView.setBounds(validateChatGPTBounds(bounds))
  }
})

ipcMain.handle('chatgpt:reload', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized ChatGPT view request.')
  }

  if (chatgptView && !chatgptView.webContents.isDestroyed()) {
    return chatgptView.webContents.reload()
  }
})

ipcMain.handle('chatgpt:go-back', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized ChatGPT view request.')
  }

  if (chatgptView?.webContents.canGoBack()) {
    chatgptView.webContents.goBack()
  }
})

ipcMain.handle('chatgpt:go-forward', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized ChatGPT view request.')
  }

  if (chatgptView?.webContents.canGoForward()) {
    chatgptView.webContents.goForward()
  }
})

// Stage a GPT-prepared handoff package for user review.
// Staging does not modify any workspace files. It records file baselines so
// the later approval step can detect workspace changes and conflicts.
ipcMain.handle('handoff:stage', async (event, input: unknown) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized handoff request.')
  }

  validateHandoffPackage(input)
  const validation = await validateHandoffTargets(input.files)

  const id = randomUUID()
  const stagedPackage: StagedHandoffPackage = {
    id,
    title: input.title.trim(),
    summary: input.summary.trim(),
    files: input.files.map((file) => ({
      path: file.path,
      action: file.action,
      content: file.content,
    })),
    workspaceRoot: validation.workspaceRoot,
    baselines: validation.baselines,
    createdAt: Date.now(),
  }

  stagedHandoffPackages.set(id, stagedPackage)

  return {
    id,
    title: stagedPackage.title,
    summary: stagedPackage.summary,
    files: stagedPackage.files.map((file) => ({
      path: file.path,
      action: file.action,
      bytes: Buffer.byteLength(file.content, 'utf-8'),
    })),
    createdAt: stagedPackage.createdAt,
    status: 'awaiting-review' as const,
  }
})

// Build a read-only preview source for a staged handoff package.
// The renderer calculates and displays line-level changes from these exact
// before/after contents. This endpoint never writes to the workspace.
ipcMain.handle('handoff:preview', async (event, packageId: unknown): Promise<HandoffDiffPreview> => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized handoff preview request.')
  }

  if (typeof packageId !== 'string' || packageId.length > 100) {
    throw new Error('Invalid handoff package ID.')
  }

  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('A workspace operation is in progress. Try previewing again after it finishes.')
  }

  const stagedPackage = stagedHandoffPackages.get(packageId)
  if (!stagedPackage) {
    throw new Error('This staged package no longer exists. Stage it again.')
  }

  if (!workspaceRoot) {
    throw new Error('Open the workspace where this package was staged.')
  }

  const currentWorkspaceRoot = await fs.realpath(workspaceRoot)
  if (!pathsReferToSameLocation(currentWorkspaceRoot, stagedPackage.workspaceRoot)) {
    throw new Error('The active workspace is different from the workspace where this package was staged.')
  }

  // Re-read every target and compare it with the baseline captured at staging.
  // If any target changed, do not present a misleading preview.
  const inspection = await inspectHandoffTargets(stagedPackage.files)
  if (!pathsReferToSameLocation(inspection.workspaceRoot, stagedPackage.workspaceRoot)) {
    throw new Error('The workspace location changed. Stage the package again.')
  }

  const files: HandoffDiffPreviewFile[] = []
  let totalPreviewBytes = 0
  const MAX_HANDOFF_PREVIEW_TOTAL_SIZE = 40 * 1024 * 1024

  for (let index = 0; index < stagedPackage.files.length; index += 1) {
    const file = stagedPackage.files[index]
    const expected = stagedPackage.baselines[index]
    const current = inspection.targets[index]

    if (
      !expected ||
      expected.path !== file.path ||
      current.path !== file.path ||
      expected.exists !== current.exists ||
      (expected.exists && expected.sha256 !== current.sha256)
    ) {
      throw new Error(
        `Conflict detected for ${file.path}. The file changed after staging. Review and stage the package again.`,
      )
    }

    const originalContent = current.content?.toString('utf-8') ?? null
    const proposedBytes = Buffer.byteLength(file.content, 'utf-8')
    const originalBytes = current.content?.byteLength ?? 0
    totalPreviewBytes += proposedBytes + originalBytes

    if (totalPreviewBytes > MAX_HANDOFF_PREVIEW_TOTAL_SIZE) {
      throw new Error('This package is too large to preview at once. Split it into smaller handoff packages.')
    }

    files.push({
      path: file.path,
      action: file.action,
      originalContent,
      proposedContent: file.content,
      originalBytes,
      proposedBytes,
      originalSha256: current.sha256 ?? null,
    })
  }

  return {
    packageId: stagedPackage.id,
    title: stagedPackage.title,
    summary: stagedPackage.summary,
    workspaceRoot: stagedPackage.workspaceRoot,
    createdAt: stagedPackage.createdAt,
    files,
  }
})


// Apply a staged package only when the renderer explicitly invokes this IPC
// action (the future "Approve & Apply" control).
ipcMain.handle('handoff:apply', async (event, packageId: unknown) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized handoff request.')
  }

  if (typeof packageId !== 'string' || packageId.length > 100) {
    throw new Error('Invalid handoff package ID.')
  }

  if (projectTestRunActive) {
    throw new Error('A project test is running. Wait for it to finish before applying file changes.')
  }

  const stagedPackage = stagedHandoffPackages.get(packageId)
  if (!stagedPackage) {
    throw new Error('This staged package no longer exists. Stage it again.')
  }

  if (applyingHandoffPackages.has(packageId)) {
    throw new Error('This handoff package is already being applied.')
  }
  if (applyingHandoffPackages.size > 0) {
    throw new Error('Another handoff file operation is already in progress. Try again after it finishes.')
  }

  applyingHandoffPackages.add(packageId)

  let backupRoot: string | null = null
  const appliedFiles: Array<{
    file: HandoffFileInput
    targetPath: string
    newSha256: string
    originalContent?: Buffer
    originalMode?: number
  }> = []

  try {
    if (!workspaceRoot) {
      throw new Error('Open the original workspace before applying this package.')
    }

    const currentWorkspaceRoot = await fs.realpath(workspaceRoot)
    if (!pathsReferToSameLocation(currentWorkspaceRoot, stagedPackage.workspaceRoot)) {
      throw new Error(
        'The active workspace is different from the workspace where this package was staged.',
      )
    }

    // Reinspect every target immediately before creating backups or writing.
    const inspection = await inspectHandoffTargets(stagedPackage.files)
    if (!pathsReferToSameLocation(inspection.workspaceRoot, stagedPackage.workspaceRoot)) {
      throw new Error('The workspace location changed. Stage the package again.')
    }

    for (let index = 0; index < stagedPackage.files.length; index += 1) {
      const file = stagedPackage.files[index]
      const expected = stagedPackage.baselines[index]
      const current = inspection.targets[index]

      if (
        !expected ||
        expected.path !== file.path ||
        current.path !== file.path ||
        expected.exists !== current.exists ||
        (expected.exists && expected.sha256 !== current.sha256)
      ) {
        throw new Error(
          `Conflict detected for ${file.path}. The file changed after staging. Review and stage the package again.`,
        )
      }
    }

    const updates = inspection.targets.filter((target) => target.exists)
    if (updates.length > 0) {
      backupRoot = path.join(
        app.getPath('userData'),
        'handoff-backups',
        stagedPackage.id,
      )
      await fs.mkdir(backupRoot, { recursive: true })

      // Complete every backup before the first workspace modification.
      for (const target of updates) {
        if (!target.content) {
          throw new Error(`Could not read the original content of ${target.path}.`)
        }

        const backupPath = await getHandoffBackupPath(backupRoot, target.path)
        await fs.writeFile(backupPath, target.content, {
          flag: 'wx',
          mode: 0o600,
        })
      }

      const manifest: HandoffBackupManifest = {
        version: 1,
        packageId: stagedPackage.id,
        title: stagedPackage.title,
        workspaceRoot: stagedPackage.workspaceRoot,
        createdAt: Date.now(),
        files: updates.map((target) => ({
          path: target.path,
          bytes: target.content?.byteLength ?? 0,
          sha256: createHash('sha256').update(target.content ?? Buffer.alloc(0)).digest('hex'),
        })),
      }
      const metadataRoot = path.join(app.getPath('userData'), 'handoff-backup-manifests')
      await fs.mkdir(metadataRoot, { recursive: true })
      await fs.writeFile(
        path.join(metadataRoot, `${stagedPackage.id}.json`),
        JSON.stringify(manifest, null, 2),
        { flag: 'wx', mode: 0o600 },
      )
    }

    for (let index = 0; index < stagedPackage.files.length; index += 1) {
      const file = stagedPackage.files[index]
      const target = inspection.targets[index]
      const newContent = Buffer.from(file.content, 'utf-8')
      const newSha256 = createHash('sha256').update(newContent).digest('hex')

      // Recheck the target immediately before each commit to reduce the
      // window for an external process to introduce a conflicting file.
      const latestStats = await fs.lstat(target.targetPath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      })

      if (file.action === 'create' && latestStats) {
        throw new Error(`${file.path} appeared after validation. No overwrite was performed.`)
      }

      if (file.action === 'update') {
        if (!latestStats || latestStats.isSymbolicLink() || !latestStats.isFile()) {
          throw new Error(`${file.path} is no longer a regular file.`)
        }

        const latestContent = await fs.readFile(target.targetPath)
        const latestHash = createHash('sha256').update(latestContent).digest('hex')
        if (latestHash !== target.sha256) {
          throw new Error(`${file.path} changed during application. No overwrite was performed.`)
        }
      }

      await writeFileAtomically(
        target.targetPath,
        newContent,
        file.action === 'create' ? 'create' : 'replace',
        target.mode !== undefined ? target.mode & 0o777 : undefined,
      )

      appliedFiles.push({
        file,
        targetPath: target.targetPath,
        newSha256,
        ...(target.content ? { originalContent: target.content } : {}),
        ...(target.mode !== undefined ? { originalMode: target.mode } : {}),
      })
    }

    stagedHandoffPackages.delete(packageId)

    return {
      applied: true,
      packageId,
      title: stagedPackage.title,
      filesApplied: appliedFiles.length,
      backupsCreated: updates.length,
      backupDirectory: backupRoot,
    }
  } catch (error) {
    const rollbackErrors = await rollbackAppliedHandoff(appliedFiles)

    if (rollbackErrors.length > 0) {
      throw new Error(
        `${error instanceof Error ? error.message : 'Handoff application failed.'} ` +
        `Rollback was incomplete: ${rollbackErrors.join('; ')}`,
        { cause: error },
      )
    }

    throw error
  } finally {
    applyingHandoffPackages.delete(packageId)
  }
})

ipcMain.handle('handoff:list-backups', async (event) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized handoff backup request.')
  }

  return listHandoffBackupSummaries()
})

ipcMain.handle('handoff:restore', async (event, input: unknown) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized handoff restore request.')
  }

  if (!input || typeof input !== 'object') {
    throw new Error('Invalid handoff restore request.')
  }

  const candidate = input as Record<string, unknown>
  if (!isValidHandoffPackageId(candidate.packageId)) {
    throw new Error('Invalid backup package ID.')
  }
  validateBackupRelativePath(candidate.path)

  if (projectTestRunActive) {
    throw new Error('A project test is running. Wait for it to finish before restoring files.')
  }

  if (applyingHandoffPackages.size > 0) {
    throw new Error('Another handoff file operation is already in progress. Try again after it finishes.')
  }

  const restoreLockId = `restore:${candidate.packageId}:${candidate.path}`
  applyingHandoffPackages.add(restoreLockId)

  try {
    if (!workspaceRoot) {
      throw new Error('Open the original workspace before restoring a backup.')
    }

    const manifest = await readHandoffBackupManifest(candidate.packageId)
    const currentWorkspaceRoot = await fs.realpath(workspaceRoot)
    if (!pathsReferToSameLocation(currentWorkspaceRoot, manifest.workspaceRoot)) {
      throw new Error('The active workspace is different from the workspace recorded in this backup.')
    }

    const manifestFile = manifest.files.find((file) => file.path === candidate.path)
    if (!manifestFile) {
      throw new Error('This file is not listed in the selected backup package.')
    }

    const backupRoot = path.join(app.getPath('userData'), 'handoff-backups', candidate.packageId)
    const backupPath = await resolveStoredBackupFile(backupRoot, candidate.path)
    const backupStats = await fs.stat(backupPath)
    if (backupStats.size !== manifestFile.bytes || backupStats.size > MAX_HANDOFF_FILE_SIZE) {
      throw new Error('The backup file size does not match its manifest.')
    }

    const backupContent = await fs.readFile(backupPath)
    const backupHash = createHash('sha256').update(backupContent).digest('hex')
    if (backupHash !== manifestFile.sha256) {
      throw new Error('The backup file failed its integrity check. No changes were made.')
    }

    const targetPath = await resolveHandoffTargetPath(currentWorkspaceRoot, candidate.path)
    const targetStats = await fs.lstat(targetPath)
    if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
      throw new Error('The current workspace target is not a regular file.')
    }
    if (targetStats.size > MAX_HANDOFF_FILE_SIZE) {
      throw new Error('The current workspace file exceeds the 5 MB restore safety limit.')
    }

    const currentContent = await fs.readFile(targetPath)
    const currentHash = createHash('sha256').update(currentContent).digest('hex')
    const targetMode = targetStats.mode & 0o777

    // Store the pre-restore safety copy as a normal manifest-backed handoff
    // backup. This makes it visible in Backup Manager and allows it to be
    // selected as a restore point later (including restoring VERSION B).
    const safetyId = randomUUID()
    const safetyRoot = path.join(app.getPath('userData'), 'handoff-backups', safetyId)
    const safetyPath = await getHandoffBackupPath(safetyRoot, candidate.path)
    const safetyMetadataRoot = path.join(app.getPath('userData'), 'handoff-backup-manifests')
    const safetyManifestPath = path.join(safetyMetadataRoot, `${safetyId}.json`)

    await fs.mkdir(safetyRoot, { recursive: true })
    await fs.mkdir(safetyMetadataRoot, { recursive: true })

    try {
      await fs.writeFile(safetyPath, currentContent, { flag: 'wx', mode: 0o600 })

      const safetyManifest: HandoffBackupManifest = {
        version: 1,
        packageId: safetyId,
        title: `Safety snapshot before restore: ${candidate.path}`,
        workspaceRoot: manifest.workspaceRoot,
        createdAt: Date.now(),
        files: [{
          path: candidate.path,
          bytes: currentContent.byteLength,
          sha256: currentHash,
        }],
      }

      await fs.writeFile(
        safetyManifestPath,
        JSON.stringify(safetyManifest, null, 2),
        { flag: 'wx', mode: 0o600 },
      )
    } catch (error) {
      // Do not leave an undiscoverable partial safety snapshot if the
      // snapshot or its manifest could not be completed.
      await fs.rm(safetyRoot, { recursive: true, force: true }).catch(() => undefined)
      await fs.rm(safetyManifestPath, { force: true }).catch(() => undefined)
      throw error
    }

    // Re-read immediately before the restore so an external edit is not silently overwritten.
    const latestStats = await fs.lstat(targetPath)
    if (latestStats.isSymbolicLink() || !latestStats.isFile()) {
      throw new Error('The workspace target changed during restore. No changes were made.')
    }
    const latestContent = await fs.readFile(targetPath)
    const latestHash = createHash('sha256').update(latestContent).digest('hex')
    if (latestHash !== currentHash) {
      throw new Error('The workspace file changed during restore. No changes were made.')
    }

    await writeFileAtomically(targetPath, backupContent, 'replace', targetMode)

    return {
      restored: true,
      packageId: candidate.packageId,
      path: candidate.path,
      bytesRestored: backupContent.byteLength,
      safetyBackupPath: safetyPath,
    }
  } finally {
    applyingHandoffPackages.delete(restoreLockId)
  }
})

ipcMain.handle('handoff:discard', (event, packageId: unknown) => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized handoff request.')
  }

  if (typeof packageId !== 'string' || packageId.length > 100) {
    throw new Error('Invalid handoff package ID.')
  }

  if (applyingHandoffPackages.has(packageId)) {
    throw new Error('A package cannot be discarded while it is being applied.')
  }

  return { discarded: stagedHandoffPackages.delete(packageId) }
})

// Inspect known Node.js package scripts without executing project code.
// Only conventional script names are offered. The renderer must show the exact
// script body and request explicit user approval before calling test-runner:run.
ipcMain.handle('test-runner:inspect', async (event): Promise<ProjectTestInspection> => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized project inspection request.')
  }

  if (!workspaceRoot) {
    throw new Error('Open a workspace before inspecting project tests.')
  }

  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('A workspace file operation is in progress. Try inspecting again after it finishes.')
  }

  const realWorkspaceRoot = await fs.realpath(workspaceRoot)
  const stats = await fs.stat(realWorkspaceRoot)
  if (!stats.isDirectory()) {
    throw new Error('The selected workspace is not a directory.')
  }

  let packageData: { packageJsonPath: string; packageJson: Record<string, unknown> }
  try {
    packageData = await readWorkspacePackageJson(realWorkspaceRoot)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('No package.json was found')) {
      return {
        workspaceRoot: realWorkspaceRoot,
        projectType: 'unsupported',
        packageManager: null,
        scripts: [],
        notice: 'No root package.json was found. This first test-runner version discovers Node.js package scripts only.',
      }
    }
    throw error
  }

  const packageManager = await detectProjectPackageManager(realWorkspaceRoot)
  const rawScripts = packageData.packageJson.scripts
  const scriptsObject =
    rawScripts && typeof rawScripts === 'object' && !Array.isArray(rawScripts)
      ? rawScripts as Record<string, unknown>
      : {}

  // Expire inspection tickets so stale approvals cannot be reused later.
  const now = Date.now()
  for (const [id, plan] of projectTestPlans.entries()) {
    if (now - plan.createdAt > PROJECT_TEST_PLAN_TTL_MS) {
      projectTestPlans.delete(id)
    }
  }

  const scripts: ProjectTestScriptSummary[] = []
  for (const [name, value] of Object.entries(scriptsObject)) {
    if (!isAllowedProjectScriptName(name) || typeof value !== 'string' || !value.trim()) {
      continue
    }

    const id = randomUUID()
    const plan: ProjectTestPlan = {
      id,
      workspaceRoot: realWorkspaceRoot,
      packageJsonPath: packageData.packageJsonPath,
      packageManager,
      scriptName: name,
      scriptBody: value,
      createdAt: now,
    }
    projectTestPlans.set(id, plan)

    scripts.push({
      planId: id,
      name,
      script: value,
      command: formatProjectScriptCommand(packageManager, name),
      packageManager,
    })
  }

  return {
    workspaceRoot: realWorkspaceRoot,
    projectType: 'node',
    packageManager,
    scripts,
    notice: scripts.length === 0
      ? 'A package.json was found, but it contains no supported scripts. Supported names: test, build, lint, typecheck, check, test:unit and test:e2e.'
      : 'Scripts are inspected only. Select a script, review its exact definition and explicitly approve execution.',
  }
})

// Run only a short-lived plan created by test-runner:inspect. The renderer
// passes an opaque plan ID, never a shell command or arbitrary arguments.
ipcMain.handle('test-runner:run', async (event, planId: unknown): Promise<ProjectTestRunResult> => {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized project test execution request.')
  }

  if (typeof planId !== 'string' || !isValidHandoffPackageId(planId)) {
    throw new Error('Invalid project test plan ID.')
  }

  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is already in progress.')
  }

  const plan = projectTestPlans.get(planId)
  if (!plan) {
    throw new Error('This test plan is no longer available. Inspect the workspace again.')
  }

  if (Date.now() - plan.createdAt > PROJECT_TEST_PLAN_TTL_MS) {
    projectTestPlans.delete(planId)
    throw new Error('This test plan expired. Inspect the workspace again before running it.')
  }

  projectTestRunActive = true
  try {
    if (!workspaceRoot) {
      throw new Error('Open the workspace where this test plan was created.')
    }

    const currentWorkspaceRoot = await fs.realpath(workspaceRoot)
    if (!pathsReferToSameLocation(currentWorkspaceRoot, plan.workspaceRoot)) {
      throw new Error('The active workspace changed after inspection. Inspect the new workspace before running tests.')
    }

    const currentPackageData = await readWorkspacePackageJson(currentWorkspaceRoot)
    if (!pathsReferToSameLocation(currentPackageData.packageJsonPath, plan.packageJsonPath)) {
      throw new Error('The package.json location changed. Inspect the workspace again.')
    }

    const scriptsValue = currentPackageData.packageJson.scripts
    const scripts =
      scriptsValue && typeof scriptsValue === 'object' && !Array.isArray(scriptsValue)
        ? scriptsValue as Record<string, unknown>
        : {}
    if (scripts[plan.scriptName] !== plan.scriptBody) {
      throw new Error('The selected package script changed after inspection. Review the updated script before running it.')
    }

    const currentPackageManager = await detectProjectPackageManager(currentWorkspaceRoot)
    if (currentPackageManager !== plan.packageManager) {
      throw new Error('The package-manager lock file changed after inspection. Inspect the workspace again.')
    }

    const result = await executeProjectScript(plan)
    projectTestPlans.delete(planId)
    return result
  } finally {
    projectTestRunActive = false
  }
})


const PROJECT_CONTEXT_MAX_QUERY_LENGTH = 4_000
const PROJECT_CONTEXT_DEFAULT_MAX_FILES = 12
const PROJECT_CONTEXT_DEFAULT_MAX_SYMBOLS = 30
const PROJECT_CONTEXT_DEFAULT_MAX_MEMORIES = 10
const PROJECT_CONTEXT_DEFAULT_EXCERPT_CHARACTERS = 50_000
const PROJECT_CONTEXT_DEFAULT_TOTAL_CHARACTERS = 75_000
const PROJECT_CONTEXT_HARD_MAX_FILES = 30
const PROJECT_CONTEXT_HARD_MAX_SYMBOLS = 100
const PROJECT_CONTEXT_HARD_MAX_MEMORIES = 30
const PROJECT_CONTEXT_HARD_MAX_EXCERPT_CHARACTERS = 50_000
const PROJECT_CONTEXT_HARD_MAX_TOTAL_CHARACTERS = 100_000
const PROJECT_CONTEXT_SOURCE_FILE_MAX_BYTES = 256 * 1024
const PROJECT_CONTEXT_MAX_DEPENDENCIES = 100

interface ScoredProjectContextFile {
  file: ProjectFileInventoryEntry
  score: number
  reason: string
}

interface ScoredProjectContextSymbol {
  symbol: ProjectSymbolEntry
  score: number
  reason: string
}

interface ScoredProjectContextMemory {
  record: ProjectMemoryRecord
  score: number
  reason: string
}


function validateProjectContextRequest(
  input: unknown,
): asserts input is ProjectContextRetrievalRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid context retrieval request.')
  }
  const request = input as Record<string, unknown>
  if (
    typeof request.query !== 'string' ||
    request.query.trim().length === 0 ||
    request.query.length > PROJECT_CONTEXT_MAX_QUERY_LENGTH
  ) {
    throw new Error(`Enter a task description between 1 and ${PROJECT_CONTEXT_MAX_QUERY_LENGTH} characters.`)
  }

  const numericLimits: Array<[string, number]> = [
    ['maxFiles', PROJECT_CONTEXT_HARD_MAX_FILES],
    ['maxSymbols', PROJECT_CONTEXT_HARD_MAX_SYMBOLS],
    ['maxMemories', PROJECT_CONTEXT_HARD_MAX_MEMORIES],
    ['maxSourceExcerptCharacters', PROJECT_CONTEXT_HARD_MAX_EXCERPT_CHARACTERS],
    ['maxTotalCharacters', PROJECT_CONTEXT_HARD_MAX_TOTAL_CHARACTERS],
  ]
  for (const [key, maximum] of numericLimits) {
    const value = request[key]
    if (value !== undefined && (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > maximum
    )) {
      throw new Error(`${key} must be a whole number between 1 and ${maximum}.`)
    }
  }
  for (const key of ['includeDependencies', 'includeMemories', 'includeSourceExcerpts']) {
    if (request[key] !== undefined && typeof request[key] !== 'boolean') {
      throw new Error(`${key} must be true or false.`)
    }
  }
}


function getProjectContextSymbolWeight(kind: ProjectSymbolKind): number {
  switch (kind) {
    case 'function':
    case 'method':
    case 'class':
      return 4
    case 'interface':
    case 'type':
    case 'enum':
      return 2
    case 'variable':
    case 'constant':
      return 1
    case 'import':
    case 'export':
      return 0
  }
}


async function readProjectContextSourceFile(
  realRoot: string,
  relativePath: string,
): Promise<{ content: string; sizeBytes: number } | null> {
  validateRelativeFilePath(relativePath)
  const normalizedRelative = relativePath.replace(/\\/g, '/')
  const segments = normalizedRelative.split('/')
  if (
    segments.some((segment) => !segment || segment === '.' || segment === '..') ||
    normalizedRelative.startsWith('/')
  ) {
    throw new Error('Invalid relative source path.')
  }

  let currentPath = realRoot
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment)
    const stats = await fs.lstat(currentPath)
    if (stats.isSymbolicLink()) {
      throw new Error('Symbolic links are not read during context retrieval.')
    }
    if (currentPath !== path.join(realRoot, ...segments) && !stats.isDirectory()) {
      throw new Error('A source path component is not a directory.')
    }
    if (currentPath === path.join(realRoot, ...segments) && !stats.isFile()) {
      return null
    }
  }

  const realPath = await fs.realpath(currentPath)
  if (isOutsideWorkspace(realRoot, realPath)) {
    throw new Error('Source path resolved outside the selected workspace.')
  }
  const stats = await fs.lstat(realPath)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > PROJECT_CONTEXT_SOURCE_FILE_MAX_BYTES) {
    return null
  }
  const content = await fs.readFile(realPath, 'utf-8')
  if (content.includes('\0')) return null
  return { content, sizeBytes: stats.size }
}

function extractProjectContextExcerpt(
  relativePath: string,
  content: string,
  tokens: string[],
  maxCharacters: number,
  symbolLines: number[],
  preferredFunctionRanges: Array<{ startLine: number; endLine: number; score: number; depth: number }> = [],
  preferredFunctionName = '',
): ProjectContextSourceExcerpt | null {
  const lines = content.split(/\r?\n/)
  if (lines.length === 0 || maxCharacters <= 0) return null

  const preferredRange = [...preferredFunctionRanges]
    .filter((range) => range.startLine >= 1 && range.endLine >= range.startLine && range.startLine <= lines.length)
    .sort((a, b) => a.depth - b.depth || b.score - a.score || a.startLine - b.startLine)[0]

  if (preferredRange) {
    const rangeStart = preferredRange.startLine - 1
    const rangeEnd = Math.min(lines.length, preferredRange.endLine)
    const functionLines = lines.slice(rangeStart, rangeEnd)
    const functionText = functionLines.join('\n')
    if (functionText.length <= maxCharacters) {
      return {
        path: relativePath,
        startLine: rangeStart + 1,
        endLine: rangeEnd,
        content: functionText,
        reason: 'Contains a relevant function on the statically resolved execution path.',
      }
    }

    // Long execution-flow functions are represented by their declaration plus
    // stage-specific internal windows. This avoids spending the entire budget
    // on the function prefix and losing the actual request/reader/handler logic.
    const name = preferredFunctionName.toLowerCase()
    const stagePatterns: RegExp[] = []
    if (/getworkspaceinventory/.test(name)) {
      stagePatterns.push(/findfiles|workspace\.findfiles|glob\s*\(/i, /readfile|stat\s*\(|getworkspacefolder/i, /inventory\.push|files\.push|return\s+inventory/i)
    } else if (/buildprojectcontext/.test(name)) {
      stagePatterns.push(/rankprojectfile|\.sort\s*\(/i, /readfile|content\s*=|filecontent/i, /maxcontext|maxcharacters|budget|selectedfiles|context\.push|return\s+context/i)
    } else if (/rankprojectfile/.test(name)) {
      stagePatterns.push(/function\s+rankprojectfile|=>|return\s+/i, /score|priority|weight|tokens|path/i)
    } else if (/request-segment/.test(name)) {
      stagePatterns.push(/systemprompt|messages\s*[:=]|prompt\s*[:=]/i, /fetch\s*\(/i, /response\.ok|response\.status|throw\s+new\s+error/i)
    } else if (/stream-segment/.test(name)) {
      stagePatterns.push(/getreader\s*\(/i, /reader\.read\s*\(/i, /decoder\.decode|streamtoken/i, /streamend|streamerror|done\s*\)/i)
    } else if (/handlemessage::focused-branch|handlemessage/.test(name)) {
      stagePatterns.push(/streamstart/i, /streamtoken/i, /streamend/i, /streamerror/i)
    } else if (/handle.*webview.*focused-branch|focused-branch/.test(name)) {
      stagePatterns.push(/case\s+['"]sendmessage['"]/i, /break\s*;|return\s*;/i)
    }

    const windowRanges: Array<{ start: number; end: number; priority: number }> = []
    const addAnchorWindows = (
      pattern: RegExp,
      priority: number,
      before: number,
      after: number,
      includeCaseBody = false,
    ) => {
      const matches = functionLines
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => pattern.test(line))
      for (const match of matches) {
        let start = Math.max(rangeStart, rangeStart + match.index - before)
        let end = Math.min(rangeEnd, rangeStart + match.index + after + 1)

        // Switch-based sender/listener stages must include the complete case
        // body, not merely a few lines after the case label. Stop at the case's
        // break/return or immediately before the next case/default label.
        if (includeCaseBody) {
          if (/^\s*(?:case\s+.+|default)\s*:/.test(functionLines[match.index])) {
            start = rangeStart + match.index
          } else {
            for (let index = match.index - 1; index >= 0; index -= 1) {
              if (/^\s*(?:case\s+.+|default)\s*:/.test(functionLines[index])) {
                start = rangeStart + index
                break
              }
            }
          }
          for (let index = match.index + 1; index < functionLines.length; index += 1) {
            const line = functionLines[index]
            if (/^\s*(?:case\s+.+|default)\s*:/.test(line)) {
              end = rangeStart + index
              break
            }
            if (/^\s*(?:break|return)\s*;/.test(line)) {
              end = rangeStart + index + 1
              break
            }
            end = Math.min(rangeEnd, rangeStart + index + 1)
          }
        }

        windowRanges.push({ start, end, priority })
      }
    }

    // Keep the declaration as an entry point, then select all meaningful
    // anchors within the function. Multiple matches matter for switch cases
    // and for functions whose processing is distributed across several blocks.
    windowRanges.push({ start: rangeStart, end: Math.min(rangeEnd, rangeStart + 5), priority: 0 })
    if (/handlemessage::focused-branch|handlemessage/.test(name)) {
      addAnchorWindows(/case\s+['"]streamstart['"]/i, 1, 1, 3, true)
      addAnchorWindows(/case\s+['"]streamtoken['"]/i, 2, 1, 3, true)
      addAnchorWindows(/case\s+['"]streamend['"]/i, 3, 1, 3, true)
      addAnchorWindows(/case\s+['"]streamerror['"]/i, 4, 1, 3, true)
    } else if (/handle.*webview.*focused-branch|focused-branch/.test(name)) {
      addAnchorWindows(/case\s+['"]sendmessage['"]/i, 1, 1, 4, true)
    } else if (/getworkspaceinventory/.test(name)) {
      addAnchorWindows(/findfiles|workspace\.findfiles|glob\s*\(/i, 1, 3, 10)
      addAnchorWindows(/readfile|stat\s*\(|getworkspacefolder/i, 2, 3, 9)
      addAnchorWindows(/inventory\.push|files\.push|return\s+inventory/i, 3, 3, 10)
    } else if (/buildprojectcontext/.test(name)) {
      addAnchorWindows(/rankprojectfile|\.sort\s*\(/i, 1, 3, 8)
      addAnchorWindows(/readworkspace(text)?file|content\s*=|filecontent/i, 2, 3, 10)
      addAnchorWindows(/maxcontext|maxcharacters|budget|selectedfiles|context\.push|return\s+context/i, 3, 3, 10)
    } else if (/rankprojectfile/.test(name)) {
      addAnchorWindows(/function\s+rankprojectfile|=>|return\s+/i, 1, 2, 8)
      addAnchorWindows(/score|priority|weight|tokens|path/i, 2, 2, 8)
    } else if (/request-segment/.test(name)) {
      addAnchorWindows(/systemprompt|messages\s*[:=]|prompt\s*[:=]/i, 1, 3, 8)
      addAnchorWindows(/fetch\s*\(/i, 2, 3, 12)
      addAnchorWindows(/response\.ok|response\.status|throw\s+new\s+error/i, 3, 3, 8)
    } else if (/stream-segment/.test(name)) {
      addAnchorWindows(/getreader\s*\(/i, 1, 3, 8)
      addAnchorWindows(/reader\.read\s*\(/i, 2, 3, 12)
      addAnchorWindows(/decoder\.decode|streamtoken/i, 3, 3, 10)
      addAnchorWindows(/streamend|streamerror|done\s*\)/i, 4, 3, 10)
    }
    // Merge overlapping/adjacent windows, retaining their earliest priority.
    const sortedWindows = windowRanges.sort((a, b) => a.start - b.start || a.priority - b.priority)
    const mergedWindows: Array<{ start: number; end: number; priority: number }> = []
    for (const window of sortedWindows) {
      const previous = mergedWindows[mergedWindows.length - 1]
      if (previous && window.start <= previous.end + 1) {
        previous.end = Math.max(previous.end, window.end)
        previous.priority = Math.min(previous.priority, window.priority)
      } else {
        mergedWindows.push({ ...window })
      }
    }

    const prioritizedWindows = [...mergedWindows].sort((a, b) => a.priority - b.priority || a.start - b.start)
    const selectedLines = new Map<number, string>()
    let usedCharacters = 0
    for (const window of prioritizedWindows) {
      for (let lineIndex = window.start; lineIndex < window.end; lineIndex += 1) {
        if (selectedLines.has(lineIndex)) continue
        const line = lines[lineIndex]
        const cost = line.length + (selectedLines.size > 0 ? 1 : 0)
        if (usedCharacters + cost > maxCharacters) continue
        selectedLines.set(lineIndex, line)
        usedCharacters += cost
      }
    }

    if (selectedLines.size > 0) {
      const orderedLines = [...selectedLines.entries()].sort((a, b) => a[0] - b[0])
      const firstLine = orderedLines[0][0]
      const lastLine = orderedLines[orderedLines.length - 1][0]
      let previousLine = -2
      const excerptParts: string[] = []
      for (const [lineIndex, line] of orderedLines) {
        if (lineIndex > previousLine + 1) excerptParts.push('…')
        excerptParts.push(line)
        previousLine = lineIndex
      }
      return {
        path: relativePath,
        startLine: firstLine + 1,
        endLine: lastLine + 1,
        content: excerptParts.join('\n'),
        reason: 'Contains stage-specific execution-flow sections selected from within the relevant function; omitted gaps are marked with an ellipsis.',
      }
    }
  }

  const lineScores = lines.map((line, index) => {
    const lineScore = scoreProjectContextText(line, tokens)
    const symbolBoost = symbolLines.some((lineNumber) =>
      lineNumber >= index + 1 && lineNumber <= index + 8,
    ) ? 16 : 0
    return { index, score: lineScore + symbolBoost }
  })
  let best = lineScores.reduce((bestLine, current) => current.score > bestLine.score ? current : bestLine)
  if (best.score <= 0) best = { index: 0, score: 0 }

  const contextRadius = 12
  let start = Math.max(0, best.index - contextRadius)
  let end = Math.min(lines.length, best.index + contextRadius + 1)
  let excerpt = lines.slice(start, end).join('\n')
  if (excerpt.length > maxCharacters) {
    start = best.index
    end = start + 1
    excerpt = lines.slice(start, end).join('\n')
    while (end < lines.length && excerpt.length + lines[end].length + 1 <= maxCharacters) {
      excerpt += `\n${lines[end]}`
      end += 1
    }
    if (excerpt.length > maxCharacters) excerpt = excerpt.slice(0, maxCharacters)
  }
  if (!excerpt.trim()) return null
  return {
    path: relativePath,
    startLine: start + 1,
    endLine: Math.max(start + 1, end),
    content: excerpt,
    reason: best.score > 0
      ? 'Contains lines matching the task terms or relevant indexed symbols.'
      : 'Opening source context from a highly relevant file.',
  }
}

async function buildProjectWorkspaceOverview(
  realRoot: string,
  inventory: ProjectIntelligenceScanResult,
): Promise<ProjectContextWorkspaceOverview> {
  const paths = inventory.files.map((file) => file.path.replace(/\\/g, '/'))
  const rootFiles = paths
    .filter((filePath) => !filePath.includes('/'))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 40)
  const topLevelDirectories = [...new Set(
    paths.filter((filePath) => filePath.includes('/')).map((filePath) => filePath.split('/')[0]),
  )].sort((a, b) => a.localeCompare(b)).slice(0, 40)

  const manifestNames = new Set([
    'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml',
    'build.gradle', 'build.gradle.kts', 'composer.json', 'mix.exs',
  ])
  const manifestPaths = paths
    .filter((filePath) => manifestNames.has(path.posix.basename(filePath).toLowerCase()))
    .sort((a, b) => {
      const depthA = a.split('/').length
      const depthB = b.split('/').length
      return depthA - depthB || a.localeCompare(b)
    })
    .slice(0, 6)

  const manifests: ProjectContextWorkspaceOverview['manifests'] = []
  for (const manifestPath of manifestPaths) {
    try {
      const source = await readProjectContextSourceFile(realRoot, manifestPath)
      if (!source) continue
      if (path.posix.basename(manifestPath).toLowerCase() === 'package.json') {
        const parsed = JSON.parse(source.content) as Record<string, unknown>
        const rawScripts = parsed.scripts && typeof parsed.scripts === 'object'
          ? parsed.scripts as Record<string, unknown>
          : {}
        const scripts: Record<string, string> = {}
        for (const key of ['dev', 'start', 'build', 'test', 'lint', 'typecheck']) {
          if (typeof rawScripts[key] === 'string') scripts[key] = (rawScripts[key] as string).slice(0, 240)
        }
        manifests.push({
          path: manifestPath,
          name: typeof parsed.name === 'string' ? parsed.name : null,
          description: typeof parsed.description === 'string' ? parsed.description.slice(0, 400) : null,
          main: typeof parsed.main === 'string' ? parsed.main : null,
          packageManager: typeof parsed.packageManager === 'string' ? parsed.packageManager : null,
          scripts,
        })
      } else {
        manifests.push({
          path: manifestPath,
          name: null,
          description: null,
          main: null,
          packageManager: null,
          scripts: {},
        })
      }
    } catch (error) {
      console.warn(`[WorkspaceOverview] Could not parse manifest ${manifestPath}:`, error)
    }
  }

  const readmePaths = paths
    .filter((filePath) => /^readme(?:\.[^/]*)?$/i.test(path.posix.basename(filePath)))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .slice(0, 2)
  const readmes: ProjectContextWorkspaceOverview['readmes'] = []
  for (const readmePath of readmePaths) {
    try {
      const source = await readProjectContextSourceFile(realRoot, readmePath)
      if (!source) continue
      readmes.push({ path: readmePath, excerpt: source.content.slice(0, 1800) })
    } catch (error) {
      console.warn(`[WorkspaceOverview] Could not read ${readmePath}:`, error)
    }
  }

  const entryPointPatterns: Array<{ pattern: RegExp; reason: string }> = [
    { pattern: /(?:^|\/)(?:src\/)?(?:main|index)\.(?:[cm]?[jt]sx?|py)$/i, reason: 'Conventional root, nested package, or src application entry point.' },
    { pattern: /(?:^|\/)(?:src\/)?(?:app|server|manage)\.(?:[cm]?[jt]sx?|py)$/i, reason: 'Conventional application/server entry point.' },
    { pattern: /(?:^|\/)App\.(?:tsx|jsx)$/i, reason: 'Conventional React application component.' },
    { pattern: /(?:^|\/)(?:app\/)?page\.(?:tsx|jsx|ts|js)$/i, reason: 'Conventional app-router page entry point.' },
    { pattern: /(?:^|\/)electron\/(?:main|preload)\.(?:[cm]?[jt]s|cts)$/i, reason: 'Conventional Electron process entry point.' },
    { pattern: /(?:^|\/)cmd\/[^/]+\/main\.go$/i, reason: 'Conventional Go command entry point.' },
  ]
  const conventionalEntryPoints = paths
    .map((filePath) => {
      const match = entryPointPatterns.find(({ pattern }) => pattern.test(filePath))
      return match ? { path: filePath, reason: match.reason } : null
    })
    .filter((value): value is { path: string; reason: string } => value !== null)
  const manifestEntryPoints = manifests
    .filter((manifest) => Boolean(manifest.main))
    .map((manifest) => ({
      path: manifest.main!,
      reason: `Declared by ${manifest.path} as its main entry point.`,
    }))
  const entryPointCandidates = [...manifestEntryPoints, ...conventionalEntryPoints]
    .filter((candidate, index, all) => all.findIndex((entry) => entry.path === candidate.path) === index)
    .slice(0, 12)

  // Capability discovery is evidence-based: inventory definition files and read
  // bounded excerpts from those files. A matching directory name alone is never
  // treated as proof that a skill, agent, tool, or MCP server exists.
  const capabilityFiles = paths
    .filter((filePath) =>
      /(?:^|\/)(?:skills?|agents?|tools?|mcp)(?:\/|$)/i.test(filePath) ||
      /^(?:AGENTS|SKILL|TOOLS|MCP)(?:\.[^/]*)?$/i.test(path.posix.basename(filePath)) ||
      /(?:^|\/)\.cursor\/rules\/[^/]+\.mdc$/i.test(filePath) ||
      /(?:^|\/)\.github\/instructions\/[^/]+\.md$/i.test(filePath),
    )
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 40)

  const capabilityDefinitionPaths = paths
    .filter((filePath) => {
      const normalized = filePath.toLowerCase()
      const basename = path.posix.basename(normalized)
      const extension = path.posix.extname(normalized)
      const segments = normalized.split('/')
      const inAgentDirectory = segments.includes('agents') ||
        normalized.includes('/.claude/agents/') ||
        normalized.includes('/.codex/agents/')
      const inToolDirectory = segments.includes('tools')
      return basename === 'skill.md' || basename === 'agents.md' ||
        (inAgentDirectory && ['.md', '.mdx', '.yaml', '.yml', '.json'].includes(extension)) ||
        (inToolDirectory && ['.md', '.mdx', '.yaml', '.yml', '.json'].includes(extension)) ||
        /(?:^|\/)\.cursor\/rules\/[^/]+\.mdc$/i.test(filePath) ||
        /(?:^|\/)\.github\/instructions\/[^/]+\.md$/i.test(filePath)
    })
    .sort((a, b) => {
      const score = (value: string) => {
        const lower = value.toLowerCase()
        if (path.posix.basename(lower) === 'skill.md') return 0
        if (path.posix.basename(lower) === 'agents.md') return 1
        if (lower.includes('/agents/')) return 2
        if (lower.includes('/tools/')) return 3
        return 4
      }
      return score(a) - score(b) || a.localeCompare(b)
    })
    .slice(0, 16)

  const capabilityDefinitions: ProjectContextWorkspaceOverview['capabilityDefinitions'] = []
  for (const definitionPath of capabilityDefinitionPaths) {
    try {
      const source = await readProjectContextSourceFile(realRoot, definitionPath)
      if (!source) continue
      const basename = path.posix.basename(definitionPath).toLowerCase()
      const normalized = definitionPath.toLowerCase()
      const kind: ProjectContextWorkspaceOverview['capabilityDefinitions'][number]['kind'] =
        basename === 'skill.md' ? 'skill' :
        (normalized.includes('/agents/') || normalized.includes('/.claude/agents/') || normalized.includes('/.codex/agents/')) ? 'agent' :
        normalized.includes('/tools/') ? 'tool' : 'instruction'
      const frontmatter = source.content.match(/^---\s*\n([\s\S]*?)\n---/)
      const frontmatterText = frontmatter?.[1] ?? ''
      const descriptionMatch = frontmatterText.match(/^description\s*:\s*["']?(.+?)["']?\s*$/mi)
      const nameMatch = frontmatterText.match(/^name\s*:\s*["']?(.+?)["']?\s*$/mi)
      const headingMatch = source.content.match(/^#\s+(.+)$/m)
      const name = (nameMatch?.[1] ?? headingMatch?.[1] ?? path.posix.basename(definitionPath, path.posix.extname(definitionPath))).trim().slice(0, 120)
      const description = (descriptionMatch?.[1] ?? '').trim().slice(0, 300) || null
      capabilityDefinitions.push({
        kind,
        name,
        path: definitionPath,
        description,
        evidence: source.content.slice(0, 600),
      })
    } catch (error) {
      console.warn(`[WorkspaceOverview] Could not read capability definition ${definitionPath}:`, error)
    }
  }

  // Read MCP configuration structurally, but never forward environment values,
  // arguments, URLs, tokens, or other potentially secret configuration fields.
  const mcpConfigPaths = paths
    .filter((filePath) => /(?:^|\/)(?:\.mcp|mcp(?:\.config)?|claude_desktop_config)\.json$/i.test(filePath))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 8)
  const mcpServers: ProjectContextWorkspaceOverview['mcpServers'] = []
  for (const configPath of mcpConfigPaths) {
    try {
      const source = await readProjectContextSourceFile(realRoot, configPath)
      if (!source) continue
      const parsed = JSON.parse(source.content) as Record<string, unknown>
      const serverMap = (parsed.mcpServers ?? parsed.servers) as Record<string, unknown> | undefined
      if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) continue
      for (const [serverName, rawConfig] of Object.entries(serverMap).slice(0, 20)) {
        if (mcpServers.length >= 40) break
        if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) continue
        const config = rawConfig as Record<string, unknown>
        const rawCommand = typeof config.command === 'string' ? config.command : null
        const command = rawCommand ? path.basename(rawCommand) : null
        const transport = typeof config.type === 'string'
          ? config.type.slice(0, 40)
          : typeof config.transport === 'string'
            ? config.transport.slice(0, 40)
            : rawCommand ? 'stdio' : 'configured'
        mcpServers.push({ name: serverName.slice(0, 120), configPath, transport, command })
      }
    } catch (error) {
      console.warn(`[WorkspaceOverview] Could not parse MCP configuration ${configPath}:`, error)
    }
  }

  const capabilityGuidePaths = paths
    .filter((filePath) => /^(?:AGENTS|SKILL|TOOLS)(?:\.md|\.mdx)$/i.test(path.posix.basename(filePath)))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .slice(0, 4)
  const capabilityGuides: ProjectContextWorkspaceOverview['capabilityGuides'] = []
  for (const guidePath of capabilityGuidePaths) {
    try {
      const source = await readProjectContextSourceFile(realRoot, guidePath)
      if (source) capabilityGuides.push({ path: guidePath, excerpt: source.content.slice(0, 700) })
    } catch (error) {
      console.warn(`[WorkspaceOverview] Could not read capability guide ${guidePath}:`, error)
    }
  }

  const rootManifest = manifests.find((manifest) => manifest.path === 'package.json')
  const projectName = rootManifest?.name ?? manifests.find((manifest) => manifest.name)?.name ?? null
  const projectDescription = rootManifest?.description ?? manifests.find((manifest) => manifest.description)?.description ?? null

  return {
    projectName,
    projectDescription,
    rootFiles,
    topLevelDirectories,
    manifests,
    readmes,
    entryPointCandidates,
    capabilityFiles,
    capabilityGuides,
    capabilityDefinitions,
    mcpServers,
    scannedFileCount: inventory.summary.filesScanned,
    scanComplete: inventory.complete,
  }
}


function isDirectoryStructureQuery(query: string): boolean {
  return /\b(directory|directories|folder|folders|file tree|directory tree|folder structure|project structure)\b/i.test(query) &&
    /\b(show|list|display|print|complete|full|entire|structure|tree|nested|recursive|all)\b/i.test(query)
}

function formatWorkspaceDirectoryTree(inventory: ProjectIntelligenceScanResult, maxCharacters = 3_500): { tree: string; omittedEntries: number } {
  type TreeNode = { name: string; directory: boolean; children: Map<string, TreeNode> }
  const root: TreeNode = { name: '', directory: true, children: new Map() }
  const entries = [
    ...inventory.directories.map((value) => ({ path: value, directory: true })),
    ...inventory.files.map((file) => ({ path: file.path, directory: false })),
  ].sort((a, b) => a.path.localeCompare(b.path) || Number(b.directory) - Number(a.directory))

  for (const entry of entries) {
    const segments = entry.path.replace(/\\/g, '/').split('/').filter(Boolean)
    let parent = root
    for (let index = 0; index < segments.length; index += 1) {
      const name = segments[index]
      const isDirectory = index < segments.length - 1 || entry.directory
      let child = parent.children.get(name)
      if (!child) {
        child = { name, directory: isDirectory, children: new Map() }
        parent.children.set(name, child)
      } else if (isDirectory) {
        child.directory = true
      }
      parent = child
    }
  }

  const lines: string[] = ['.']
  let omittedEntries = 0
  const render = (node: TreeNode, prefix: string): void => {
    const children = [...node.children.values()].sort((a, b) =>
      Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
    )
    children.forEach((child, index) => {
      const isLast = index === children.length - 1
      const line = `${prefix}${isLast ? '└── ' : '├── '}${child.name}${child.directory ? '/' : ''}`
      if (lines.join('\n').length + line.length + 1 > maxCharacters) {
        omittedEntries += 1 + countTreeEntries(child)
        return
      }
      lines.push(line)
      if (child.directory) render(child, `${prefix}${isLast ? '    ' : '│   '}`)
    })
  }
  const countTreeEntries = (node: TreeNode): number =>
    [...node.children.values()].reduce((sum, child) => sum + 1 + countTreeEntries(child), 0)

  render(root, '')
  if (omittedEntries > 0) lines.push(`… ${omittedEntries} additional entries omitted because the directory inventory exceeded ${maxCharacters.toLocaleString()} characters.`)
  if (!inventory.complete) lines.push('WARNING: workspace scan reached a safety limit; this directory inventory may be incomplete.')
  return { tree: lines.join('\n'), omittedEntries }
}

async function retrieveProjectContext(
  request: ProjectContextRetrievalRequest,
): Promise<ProjectContextPackage> {
  if (!workspaceRoot) throw new Error('Open a workspace before retrieving project context.')
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try context retrieval again after it finishes.')
  }

  const query = request.query.trim()
  const directoryStructureQuery = isDirectoryStructureQuery(query)
  const tokens = getProjectContextTokens(query)

  // The small model may suggest extra retrieval terms, but deterministic
  // indexing, scoring, call-graph tracing, and source extraction remain authoritative.
  const contextPlan = await generateContextPlan(query)
  const plannedTokens = contextPlan
    ? [...contextPlan.searchTerms, ...contextPlan.identifiers]
    : []
  const mergedTokens = [...new Set([...tokens, ...plannedTokens])]
    .filter((token) => token.length >= 2)
    .slice(0, 100)

  if (contextPlan) {
    console.info(
      `[ContextPlanner] Applied ${plannedTokens.length} planner terms in ${contextPlan.durationMs}ms.`,
    )
  }

  if (mergedTokens.length === 0) {
    throw new Error('The task description needs at least one searchable word or identifier.')
  }

  let retrievalTokens = mergedTokens

  // Temporary diagnostics: show how planner expansion changes the retrieval query.
  // These logs intentionally exclude source contents and full prompt text.
  console.info('[ContextRetrieval] Token diagnostics:', {
    originalQueryTokens: tokens,
    plannerSearchTerms: contextPlan?.searchTerms ?? [],
    plannerIdentifiers: contextPlan?.identifiers ?? [],
    mergedRetrievalTokens: retrievalTokens,
  })

  const maxFiles = request.maxFiles ?? PROJECT_CONTEXT_DEFAULT_MAX_FILES
  const maxSymbols = request.maxSymbols ?? PROJECT_CONTEXT_DEFAULT_MAX_SYMBOLS
  const maxMemories = request.maxMemories ?? PROJECT_CONTEXT_DEFAULT_MAX_MEMORIES
  // Keep the source-excerpt budget at 50,000 characters even when an older
  // caller still sends the previous 6,000-character value. This is separate
  // from the assembled-context budget, which also includes metadata.
  const requestedExcerptCharacters = request.maxSourceExcerptCharacters ?? PROJECT_CONTEXT_DEFAULT_EXCERPT_CHARACTERS
  const maxExcerptCharacters = Math.min(
    PROJECT_CONTEXT_HARD_MAX_EXCERPT_CHARACTERS,
    Math.max(requestedExcerptCharacters, PROJECT_CONTEXT_DEFAULT_EXCERPT_CHARACTERS),
  )
  const maxTotalCharacters = request.maxTotalCharacters ?? PROJECT_CONTEXT_DEFAULT_TOTAL_CHARACTERS
  console.info('[ContextRetrieval] Context budgets:', {
    requestedExcerptCharacters,
    effectiveExcerptCharacters: maxExcerptCharacters,
    defaultExcerptCharacters: PROJECT_CONTEXT_DEFAULT_EXCERPT_CHARACTERS,
    hardExcerptCharacters: PROJECT_CONTEXT_HARD_MAX_EXCERPT_CHARACTERS,
    effectiveTotalCharacters: maxTotalCharacters,
    defaultTotalCharacters: PROJECT_CONTEXT_DEFAULT_TOTAL_CHARACTERS,
    hardTotalCharacters: PROJECT_CONTEXT_HARD_MAX_TOTAL_CHARACTERS,
  })
  const includeDependencies = !directoryStructureQuery && request.includeDependencies !== false
  const includeMemories = !directoryStructureQuery && request.includeMemories !== false
  const includeSourceExcerpts = !directoryStructureQuery && request.includeSourceExcerpts !== false

  // Generated output is normally excluded to keep routine retrieval fast. When the
  // user or cloud handoff explicitly asks about dist/build output, include dist in
  // this fresh inventory even when it is listed in .gitignore.
  const inspectGeneratedOutput = /\b(dist|distribution|compiled output|build output|generated output)\b/i.test(query)
  const inventory = await scanProjectWorkspace({ includeGeneratedDirectories: inspectGeneratedOutput })
  const baseWorkspaceOverview = await buildProjectWorkspaceOverview(inventory.workspaceRoot, inventory)
  const directoryTreeBudget = Math.max(512, Math.min(3_500, maxTotalCharacters - JSON.stringify(baseWorkspaceOverview).length - 256))
  const directoryInventory = directoryStructureQuery ? formatWorkspaceDirectoryTree(inventory, directoryTreeBudget) : null
  // Directory questions use a deterministic scanner-derived tree. Keep it in
  // the workspace overview so it survives the final context assembly rather
  // than competing with code excerpts for the ordinary 7,000-character budget.
  const workspaceOverview = directoryInventory
    ? { ...baseWorkspaceOverview, directoryTree: directoryInventory.tree }
    : baseWorkspaceOverview
  const symbolIndex = await buildProjectSymbolIndex(inventory)
  const dependencyGraph = includeDependencies
    ? await buildProjectDependencyGraph(inventory, symbolIndex)
    : null
  const realRoot = inventory.workspaceRoot
  const warnings: ProjectContextRetrievalWarning[] = []
  const executionFlow = await buildProjectExecutionFlow(inventory, symbolIndex, dependencyGraph, query, retrievalTokens, {
    sourceFileMaxBytes: PROJECT_CONTEXT_SOURCE_FILE_MAX_BYTES,
    readSourceFile: readProjectContextSourceFile,
    getProjectSymbolName,
    hasExportModifier,
  })

  // Model-led repository discovery. Model proposals are verified against the
  // fresh inventory, symbol index, import graph and AST call records before use.
  // Existing deterministic retrieval remains authoritative and is the fallback.
  const repositoryExploration = await exploreRepository({
    query,
    // Pass the scanner's full structural inventory separately from indexed
    // files. This includes nested and ignored directory names without treating
    // directories as readable source files.
    directories: inventory.directories,
    files: inventory.files.map((file) => ({
      path: file.path,
      name: file.name,
      language: file.language,
      sizeBytes: file.sizeBytes,
    })),
    symbols: symbolIndex.symbols.map((symbol) => ({
      name: symbol.name,
      kind: symbol.kind,
      path: symbol.path,
      line: symbol.line,
      endLine: symbol.endLine,
      detail: symbol.detail,
    })),
    functions: executionFlow.functions.map((fn) => ({
      name: fn.name,
      path: fn.path,
      line: fn.line,
      endLine: fn.endLine,
      calls: fn.calls,
    })),
    imports: symbolIndex.imports.map((entry) => {
      const sourceNode = dependencyGraph?.nodes.find((node) => node.path === entry.path)
      const targetPath = dependencyGraph?.edges
        .filter((edge) => edge.source === sourceNode?.id && edge.moduleSpecifier === entry.moduleSpecifier)
        .map((edge) => dependencyGraph.nodes.find((node) => node.id === edge.target)?.path ?? null)
        .find((value): value is string => Boolean(value)) ?? null
      return {
        path: entry.path,
        moduleSpecifier: entry.moduleSpecifier,
        names: entry.names,
        targetPath,
      }
    }),
    readFile: async (relativePath) => {
      const source = await readProjectContextSourceFile(realRoot, relativePath)
      return source?.content ?? null
    },
  } as Parameters<typeof exploreRepository>[0])
  // Never inject free-form model search terms into global ranking: generic or
  // noisy terms can contaminate every candidate. Only exact indexed symbols may
  // enrich deterministic retrieval tokens. Explorer path boosts stay modest.
  const explorerSymbolTerms = repositoryExploration.verifiedSymbols.flatMap((symbol) => getProjectContextTokens(symbol.name))
  retrievalTokens = [...new Set([...retrievalTokens, ...explorerSymbolTerms])].slice(0, 140)
  const explorerBoostByPath = new Map<string, number>(
    repositoryExploration.discoveredPaths.map((filePath, index): [string, number] => [filePath, Math.max(8, 24 - index)]),
  )
  console.info('[RepositoryExplorer] Discovery diagnostics:', {
    model: repositoryExploration.model,
    iterations: repositoryExploration.iterations,
    stoppedReason: repositoryExploration.stoppedReason,
    verifiedPaths: repositoryExploration.discoveredPaths,
    verifiedSymbols: repositoryExploration.verifiedSymbols.map(({ name, path: filePath }) => ({ name, path: filePath })),
    verifiedRelationships: repositoryExploration.relationships.length,
    searchTerms: repositoryExploration.searchTerms,
  })

  if (!inventory.complete || !symbolIndex.complete || (dependencyGraph && !dependencyGraph.complete)) {
    warnings.push({
      code: 'INDEX_UNAVAILABLE',
      message: 'One or more fresh project indexes reached a safety limit. Retrieval results may be incomplete.',
    })
  }
  if (/\b(trace|call sequence|execution flow|data flow|request|response|message handling)\b/i.test(query) && executionFlow.scoresByFunctionId.size === 0) {
    warnings.push({
      code: 'UNSUPPORTED_QUERY',
      message: 'No function-level execution path could be resolved from the indexed TypeScript/JavaScript source. Dynamic dispatch, callbacks, reflection, and unsupported languages may require manual tracing.',
    })
  }

  let memoryRecords: ProjectMemoryRecord[] = []
  if (includeMemories) {
    try {
      const memoryStore = await readProjectMemoryStore(realRoot)
      memoryRecords = memoryStore.records
    } catch (error) {
      warnings.push({
        code: 'MEMORY_UNAVAILABLE',
        message: error instanceof Error ? error.message : 'Project memory could not be read.',
      })
    }
  }

  const symbolsByPath = new Map<string, ProjectSymbolEntry[]>()
  for (const symbol of symbolIndex.symbols) {
    const entries = symbolsByPath.get(symbol.path) ?? []
    entries.push(symbol)
    symbolsByPath.set(symbol.path, entries)
  }

  const dependencyTouchesByPath = new Map<string, number>()
  if (dependencyGraph) {
    const dependencyNodesById = new Map(dependencyGraph.nodes.map((node) => [node.id, node]))
    for (const edge of dependencyGraph.edges) {
      const sourcePath = dependencyNodesById.get(edge.source)?.path
      const targetPath = dependencyNodesById.get(edge.target)?.path
      if (sourcePath) dependencyTouchesByPath.set(sourcePath, (dependencyTouchesByPath.get(sourcePath) ?? 0) + 1)
      if (targetPath) dependencyTouchesByPath.set(targetPath, (dependencyTouchesByPath.get(targetPath) ?? 0) + 1)
    }
  }

  const executionFunctionsBySymbolKey = new Map<string, ProjectExecutionFunction>()
  const executionLinesByPath = new Map<string, number[]>()
  for (const fn of executionFlow.functions) {
    executionFunctionsBySymbolKey.set(`${fn.path}::${fn.name}::${fn.line}`, fn)
    if (executionFlow.scoresByFunctionId.has(fn.id)) {
      const lines = executionLinesByPath.get(fn.path) ?? []
      lines.push(fn.line)
      executionLinesByPath.set(fn.path, lines)
    }
  }

  const scoredFiles: ScoredProjectContextFile[] = inventory.files
    .map((file) => {
      const pathScore = scoreProjectContextText(file.path, retrievalTokens)
      const nameScore = scoreProjectContextText(file.name, retrievalTokens) * 2
      const matchingSymbols = (symbolsByPath.get(file.path) ?? []).filter((symbol) =>
        scoreProjectContextText(`${symbol.name} ${symbol.containerName ?? ''} ${symbol.detail ?? ''}`, retrievalTokens) > 0,
      )
      const symbolScore = matchingSymbols.reduce((total, symbol) =>
        total + scoreProjectContextText(`${symbol.name} ${symbol.containerName ?? ''} ${symbol.detail ?? ''}`, retrievalTokens)
          * (2 + getProjectContextSymbolWeight(symbol.kind)),
      0)
      const dependencyBoost = Math.min(dependencyTouchesByPath.get(file.path) ?? 0, 4)
      const executionBoost = Math.min(executionFlow.pathsByFile.get(file.path) ?? 0, 30)
      const explorerBoost = explorerBoostByPath.get(file.path) ?? 0
      const configurationPenalty = getProjectContextFilePenalty(file.path)
      const score = Math.max(0, pathScore + nameScore + symbolScore + dependencyBoost + executionBoost + explorerBoost - configurationPenalty)
      return {
        file,
        score,
        reason: score > 0
          ? `${getProjectContextReason(score, 'file names, paths, and implementation symbols')}${executionBoost > 0 ? ' Contains a function on a statically resolved execution path.' : ''}${dependencyBoost > 0 ? ' Dependency-connected file.' : ''}${explorerBoost > 0 ? ' Selected by model-led repository exploration and verified against the workspace index.' : ''}${configurationPenalty > 0 ? ' Configuration-file ranking penalty applied.' : ''}`
          : '',
      }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
    .slice(0, maxFiles)

  console.info('[ContextRetrieval] File shortlist:', {
    maxFiles,
    selectedFiles: scoredFiles.map(({ file, score }) => ({
      path: file.path,
      score,
      executionPathCount: executionFlow.pathsByFile.get(file.path) ?? 0,
      explorerSelected: explorerBoostByPath.has(file.path),
    })),
  })
  console.info('[ContextRetrieval] Resolved execution-flow functions:', {
    totalFunctions: executionFlow.functions.length,
    scoredFunctions: executionFlow.scoresByFunctionId.size,
    functions: executionFlow.functions
      .filter((fn) => executionFlow.scoresByFunctionId.has(fn.id))
      .map((fn) => ({
        name: fn.name,
        path: fn.path,
        line: fn.line,
        endLine: fn.endLine,
        score: executionFlow.scoresByFunctionId.get(fn.id) ?? 0,
      })),
  })

  const scoredSymbols: ScoredProjectContextSymbol[] = symbolIndex.symbols
    .map((symbol) => {
      const nameScore = scoreProjectContextText(symbol.name, retrievalTokens) * 3
      const detailScore = scoreProjectContextText(`${symbol.containerName ?? ''} ${symbol.detail ?? ''} ${symbol.path}`, retrievalTokens)
      const matchScore = nameScore + detailScore
      const executionFunction = executionFunctionsBySymbolKey.get(`${symbol.path}::${symbol.name}::${symbol.line}`)
      const executionBoost = executionFunction
        ? Math.min(executionFlow.scoresByFunctionId.get(executionFunction.id) ?? 0, 24)
        : 0
      const score = matchScore > 0 || executionBoost > 0
        ? matchScore + getProjectContextSymbolWeight(symbol.kind) + executionBoost
        : 0
      return {
        symbol,
        score,
        reason: executionBoost > 0 ? `Function is on a statically resolved execution path (depth ${executionFlow.depthByFunctionId.get(executionFunction!.id) ?? 0}).` : getProjectContextReason(score, 'symbol names and declarations'),
      }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.symbol.path.localeCompare(b.symbol.path) || a.symbol.line - b.symbol.line)
    .slice(0, maxSymbols)

  const scoredMemories: ScoredProjectContextMemory[] = memoryRecords
    .map((record) => {
      const titleScore = scoreProjectContextText(record.title, retrievalTokens) * 3
      const contentScore = scoreProjectContextText(record.content, retrievalTokens)
      const categoryBoost = record.category === 'architecture' ? 1 : 0
      const score = titleScore + contentScore + categoryBoost
      return {
        record,
        score,
        reason: getProjectContextReason(score, 'saved project memory'),
      }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt)
    .slice(0, maxMemories)

  const architecture: ProjectContextMemoryReference[] = scoredMemories
    .filter(({ record }) => record.category === 'architecture')
    .map(({ record, score, reason }) => ({
      id: record.id,
      category: record.category,
      title: record.title,
      content: record.content,
      updatedAt: record.updatedAt,
      reason,
      relevanceScore: score,
    }))

  const projectMemories: ProjectContextMemoryReference[] = scoredMemories
    .filter(({ record }) => record.category !== 'architecture')
    .map(({ record, score, reason }) => ({
      id: record.id,
      category: record.category,
      title: record.title,
      content: record.content,
      updatedAt: record.updatedAt,
      reason,
      relevanceScore: score,
    }))

  const relevantFiles: ProjectContextFileReference[] = scoredFiles.map(({ file, score, reason }) => ({
    path: file.path,
    reason,
    relevanceScore: score,
    sizeBytes: file.sizeBytes,
    language: file.language,
  }))

  const symbols: ProjectContextSymbolReference[] = scoredSymbols.map(({ symbol, score, reason }) => ({
    name: symbol.name,
    kind: symbol.kind,
    path: symbol.path,
    line: symbol.line,
    endLine: symbol.endLine,
    exported: symbol.exported,
    reason,
    relevanceScore: score,
  }))

  const dependencies: ProjectContextDependencyReference[] = []
  if (dependencyGraph) {
    const selectedPaths = new Set(scoredFiles.map(({ file }) => normalizeProjectRelativePath(file.path)))
    const dependencyNodesById = new Map(dependencyGraph.nodes.map((node) => [node.id, node]))
    for (const edge of dependencyGraph.edges) {
      const sourceNode = dependencyNodesById.get(edge.source)
      const targetNode = dependencyNodesById.get(edge.target)
      if (!sourceNode?.path || !targetNode?.path) continue
      if (!selectedPaths.has(sourceNode.path) && !selectedPaths.has(targetNode.path)) continue
      dependencies.push({
        sourcePath: sourceNode.path,
        targetPath: targetNode.path,
        moduleSpecifier: edge.moduleSpecifier,
        line: edge.line,
        reason: selectedPaths.has(sourceNode.path)
          ? 'Dependency imported by a relevant file.'
          : 'Imported by a relevant file.',
      })
      if (dependencies.length >= PROJECT_CONTEXT_MAX_DEPENDENCIES) break
    }
  }

  const sourceExcerpts: ProjectContextSourceExcerpt[] = []

  // Deterministic startup reads are verified file contents, not model-selected
  // suggestions. Insert them before ordinary excerpts so the final context
  // budget preserves package manifests and startup/activation source first.
  // The explorer has already constrained each read to the workspace and its
  // per-file/total evidence limits; line numbers are reconstructed here from
  // the exact returned contents for reliable source citations in the answer.
  if (includeSourceExcerpts && repositoryExploration.deterministicEvidence.length > 0) {
    for (const evidence of repositoryExploration.deterministicEvidence) {
      const lines = evidence.content.split(/\r?\n/)
      const numberedContent = lines
        .map((line, index) => `${index + 1}: ${line}`)
        .join('\n')
      sourceExcerpts.push({
        path: evidence.path,
        startLine: 1,
        endLine: Math.max(1, evidence.lineCount),
        content: numberedContent,
        reason: 'Deterministic startup read: exact source content read directly from the workspace before model-led exploration.',
      })
    }
    console.info('[RepositoryExplorer] Deterministic source evidence:', {
      files: repositoryExploration.deterministicEvidence.map((entry) => ({
        path: entry.path,
        lineCount: entry.lineCount,
        characters: entry.content.length,
      })),
    })
  }

  if (includeSourceExcerpts) {
    // Event-message origins are easy to lose when high-scoring backend files
    // consume the excerpt budget first. Give sender functions an earlier turn
    // so the retrieved context can show both sides of a webview message flow.
    const messageOriginPaths = new Set(
      executionFlow.functions
        .filter((fn) => /^(send|post|dispatch|emit|publish)/i.test(fn.name) && /postMessage/i.test(fn.bodyText))
        .map((fn) => fn.path),
    )
    // Event listeners often live in React callbacks and are not reachable by
    // the static call graph. Add files containing the complete stream-event
    // listener as explicit stage targets, even when ordinary file scoring
    // ranked them below the initial file shortlist.
    const eventListenerPaths = new Set(
      executionFlow.functions
        .filter((fn) => isExecutionFlowEventListener(fn.name, fn.bodyText))
        .map((fn) => fn.path),
    )
    const excerptFilesByPath = new Map(scoredFiles.map((entry) => [entry.file.path, entry]))
    for (const file of inventory.files) {
      if (eventListenerPaths.has(file.path) && !excerptFilesByPath.has(file.path)) {
        excerptFilesByPath.set(file.path, {
          file,
          score: 0,
          reason: 'Contains the Webview stream-event listener required to complete the execution path.',
        })
      }
    }
    const excerptFiles = [...excerptFilesByPath.values()].sort((a, b) =>
      Number(eventListenerPaths.has(b.file.path)) - Number(eventListenerPaths.has(a.file.path)) ||
      Number(messageOriginPaths.has(b.file.path)) - Number(messageOriginPaths.has(a.file.path)) ||
      b.score - a.score ||
      a.file.path.localeCompare(b.file.path),
    )

    // Collect candidates before extracting anything.
    console.info('[ContextRetrieval] Excerpt source files:', {
      scoredFileCount: scoredFiles.length,
      messageOriginPaths: [...messageOriginPaths],
      eventListenerPaths: [...eventListenerPaths],
      excerptFiles: excerptFiles.map(({ file, score }) => ({
        path: file.path,
        score,
        isMessageOrigin: messageOriginPaths.has(file.path),
        isEventListener: eventListenerPaths.has(file.path),
      })),
    })

    // The previous greedy loop
    // gave the first file nearly the entire budget, which could leave later
    // execution-path functions with only their declarations. A fair per-range
    // allocation keeps high-priority sender, receiver, and callee excerpts
    // represented without increasing the overall context budget.
    const excerptCandidates: Array<{
      path: string
      content: string
      symbolLines: number[]
      preferredRange: { startLine: number; endLine: number; score: number; depth: number } | null
      functionName: string | null
    }> = []

    for (const { file } of excerptFiles) {
      try {
        const source = await readProjectContextSourceFile(realRoot, file.path)
        if (!source) continue
        const symbolLines = [
          ...scoredSymbols
            .filter(({ symbol }) => symbol.path === file.path)
            .map(({ symbol }) => symbol.line),
          ...(executionLinesByPath.get(file.path) ?? []),
        ]
        const allFileExecutionFunctions = executionFlow.functions
          .filter((fn) => fn.path === file.path)
        const fileExecutionFunctions = allFileExecutionFunctions
          .filter((fn) => executionFlow.scoresByFunctionId.has(fn.id))
        const preferredFunctionRanges = fileExecutionFunctions
          .map((fn) => ({
            startLine: fn.line,
            endLine: fn.endLine,
            score: executionFlow.scoresByFunctionId.get(fn.id) ?? 0,
            depth: executionFlow.depthByFunctionId.get(fn.id) ?? Number.MAX_SAFE_INTEGER,
          }))
          .sort((a, b) => a.depth - b.depth || b.score - a.score || a.startLine - b.startLine)

        // Keep the primary execution-path function, then also include its
        // directly called in-file functions. This allows a message receiver
        // and its streaming implementation to appear as separate excerpts.
        const primaryFunction = fileExecutionFunctions.find((fn) =>
          fn.line === preferredFunctionRanges[0]?.startLine &&
          fn.endLine === preferredFunctionRanges[0]?.endLine
        )
        const directCalleeNames = new Set(
          (primaryFunction?.calls ?? []).map((call) => call.name.toLowerCase()),
        )
        const directCalleeFunctions = fileExecutionFunctions
          .filter((fn) => directCalleeNames.has(fn.name.toLowerCase()))
        const directCalleeRanges = directCalleeFunctions
          .map((fn) => ({
            startLine: fn.line,
            endLine: fn.endLine,
            score: executionFlow.scoresByFunctionId.get(fn.id) ?? 0,
            depth: executionFlow.depthByFunctionId.get(fn.id) ?? Number.MAX_SAFE_INTEGER,
          }))
          .sort((a, b) => a.depth - b.depth || b.score - a.score || a.startLine - b.startLine)

        // Expand one additional call-graph hop from the primary function's
        // direct callees. This captures preparation helpers called by the
        // request function (inventory, ranking, context assembly) without
        // recursively walking the whole project.
        const secondHopNames = new Set(
          directCalleeFunctions.flatMap((fn) => fn.calls.map((call) => call.name.toLowerCase())),
        )
        const secondHopRanges = fileExecutionFunctions
          .filter((fn) =>
            secondHopNames.has(fn.name.toLowerCase()) &&
            !directCalleeNames.has(fn.name.toLowerCase()) &&
            fn.id !== primaryFunction?.id,
          )
          .map((fn) => ({
            startLine: fn.line,
            endLine: fn.endLine,
            score: executionFlow.scoresByFunctionId.get(fn.id) ?? 0,
            depth: executionFlow.depthByFunctionId.get(fn.id) ?? Number.MAX_SAFE_INTEGER,
          }))
          .sort((a, b) => a.depth - b.depth || b.score - a.score || a.startLine - b.startLine)

        // Explicitly recover the project-context preparation chain from the
        // Ollama request entry point. The general excerptRanges list is capped
        // and depth/score sorted, so important downstream helpers can otherwise
        // be displaced before candidate allocation ever sees them.
        const contextPreparationRoots = fileExecutionFunctions.filter((fn) =>
          /stream.*(ollama|chat)|(ollama|chat).*stream/i.test(fn.name),
        )
        const contextPreparationFirstHopNames = new Set(
          contextPreparationRoots.flatMap((fn) => fn.calls.map((call) => call.name.toLowerCase())),
        )
        const contextPreparationFirstHopFunctions = fileExecutionFunctions.filter((fn) =>
          contextPreparationFirstHopNames.has(fn.name.toLowerCase()),
        )
        const contextPreparationSecondHopNames = new Set(
          contextPreparationFirstHopFunctions.flatMap((fn) => fn.calls.map((call) => call.name.toLowerCase())),
        )
        const contextSelectionFunction = fileExecutionFunctions.find((fn) =>
          /^buildprojectcontext$/i.test(fn.name),
        )
        // rankProjectFile is a direct dependency of buildProjectContext.
        // Resolve it from that function's recorded call list rather than relying
        // on a second-hop expansion rooted at whichever function ranked first.
        const contextSelectionCalls = new Set(
          (contextSelectionFunction?.calls ?? []).map((call) => call.name.toLowerCase()),
        )
        // The lightweight call collector can miss a direct identifier call in
        // some function-body shapes. Confirm the concrete call site in the
        // already-parsed function body as a deterministic fallback.
        const contextSelectionCallsRankProjectFile =
          contextSelectionCalls.has('rankprojectfile') ||
          /\brankProjectFile\s*\(/i.test(contextSelectionFunction?.bodyText ?? '')
        const contextPreparationTargets = [
          ...fileExecutionFunctions.filter((fn) =>
            /^(getworkspaceinventory|buildprojectcontext)$/i.test(fn.name) &&
            contextPreparationFirstHopNames.has(fn.name.toLowerCase()),
          ),
          ...fileExecutionFunctions.filter((fn) =>
            /^rankprojectfile$/i.test(fn.name) &&
            (contextSelectionCallsRankProjectFile ||
              contextPreparationSecondHopNames.has(fn.name.toLowerCase())),
          ),
        ]
        const contextPreparationTargetIds = new Set(contextPreparationTargets.map((fn) => fn.id))
        const contextPreparationRanges = contextPreparationTargets
          .map((fn) => ({
            startLine: fn.line,
            endLine: fn.endLine,
            score: executionFlow.scoresByFunctionId.get(fn.id) ?? 0,
            depth: executionFlow.depthByFunctionId.get(fn.id) ?? Number.MAX_SAFE_INTEGER,
          }))
          .sort((a, b) => a.startLine - b.startLine)

        const excerptRanges = preferredFunctionRanges.length > 0
          ? [preferredFunctionRanges[0], ...directCalleeRanges, ...secondHopRanges].slice(0, 5)
          : []
        const rangesToExtract = excerptRanges.length > 0 ? excerptRanges : [null]
        const primaryFunctionName = primaryFunction?.name ?? ''
        const isOllamaStreamingFunction = /stream.*(ollama|chat)|(ollama|chat).*stream/i.test(primaryFunctionName)

        if (isOllamaStreamingFunction && primaryFunction) {
          // The Ollama function is a single logical stage but is too large to
          // safely truncate from its beginning. Split it at the reader setup so
          // request/validation and streaming/forwarding/error handling each
          // receive an independently budgeted, contiguous source range.
          const fileLines = source.content.split(/\r?\n/)
          const readerLineIndex = fileLines.findIndex((line, index) =>
            index + 1 >= primaryFunction.line &&
            index + 1 <= primaryFunction.endLine &&
            /(?:response\.body\.getReader\s*\(|\.getReader\s*\()/i.test(line),
          )
          if (readerLineIndex >= 0) {
            const streamStartLine = Math.max(primaryFunction.line, readerLineIndex + 1 - 4)
            const requestEndLine = streamStartLine - 1
            if (requestEndLine >= primaryFunction.line) {
              excerptCandidates.push({
                path: file.path,
                content: source.content,
                symbolLines,
                preferredRange: {
                  startLine: primaryFunction.line,
                  endLine: requestEndLine,
                  score: executionFlow.scoresByFunctionId.get(primaryFunction.id) ?? 0,
                  depth: executionFlow.depthByFunctionId.get(primaryFunction.id) ?? 0,
                },
                functionName: `${primaryFunction.name}::request-segment`,
              })
            }
            excerptCandidates.push({
              path: file.path,
              content: source.content,
              symbolLines,
              preferredRange: {
                startLine: streamStartLine,
                endLine: primaryFunction.endLine,
                score: executionFlow.scoresByFunctionId.get(primaryFunction.id) ?? 0,
                depth: executionFlow.depthByFunctionId.get(primaryFunction.id) ?? 0,
              },
              functionName: `${primaryFunction.name}::stream-segment`,
            })
          } else {
            excerptCandidates.push({
              path: file.path,
              content: source.content,
              symbolLines,
              preferredRange: excerptRanges[0] ?? null,
              functionName: primaryFunction.name,
            })
          }
          // The streaming function is split into request/stream segments above,
          // so emit its reachable preparation helpers separately rather than
          // losing them when the ordinary range list is bypassed.
          for (const helperRange of [...directCalleeRanges, ...secondHopRanges].slice(0, 3)) {
            const helperFunction = fileExecutionFunctions.find((fn) =>
              fn.line === helperRange.startLine && fn.endLine === helperRange.endLine,
            )
            if (!helperFunction) continue
            excerptCandidates.push({
              path: file.path,
              content: source.content,
              symbolLines,
              preferredRange: helperRange,
              functionName: helperFunction.name,
            })
          }
        } else {
          for (const preferredRange of rangesToExtract) {
            excerptCandidates.push({
              path: file.path,
              content: source.content,
              symbolLines,
              preferredRange,
              functionName: preferredRange
                ? fileExecutionFunctions.find((fn) =>
                    fn.line === preferredRange.startLine && fn.endLine === preferredRange.endLine
                  )?.name ?? null
                : null,
            })
          }
        }

        // Segment the Ollama function independently of which function happens
        // to rank first in this file. The request handler can be the primary
        // function while streamOllamaChat is only a direct callee; in that case
        // the older primary-only split path never runs.
        for (const streamingFunction of fileExecutionFunctions.filter((fn) =>
          /stream.*(ollama|chat)|(ollama|chat).*stream/i.test(fn.name),
        )) {
          const fileLines = source.content.split(/\r?\n/)
          const readerLineIndex = fileLines.findIndex((line, index) =>
            index + 1 >= streamingFunction.line &&
            index + 1 <= streamingFunction.endLine &&
            /(?:response\.body\.getReader\s*\(|\.getReader\s*\()/i.test(line),
          )
          if (readerLineIndex < 0) continue
          const streamStartLine = Math.max(streamingFunction.line, readerLineIndex + 1 - 4)
          const requestEndLine = streamStartLine - 1
          const streamScore = executionFlow.scoresByFunctionId.get(streamingFunction.id) ?? 0
          const streamDepth = executionFlow.depthByFunctionId.get(streamingFunction.id) ?? 0
          if (requestEndLine >= streamingFunction.line) {
            excerptCandidates.push({
              path: file.path,
              content: source.content,
              symbolLines,
              preferredRange: {
                startLine: streamingFunction.line,
                endLine: requestEndLine,
                score: streamScore,
                depth: streamDepth,
              },
              functionName: `${streamingFunction.name}::request-segment`,
            })
          }
          excerptCandidates.push({
            path: file.path,
            content: source.content,
            symbolLines,
            preferredRange: {
              startLine: streamStartLine,
              endLine: streamingFunction.endLine,
              score: streamScore,
              depth: streamDepth,
            },
            functionName: `${streamingFunction.name}::stream-segment`,
          })
        }

        // Emit each verified context-preparation helper as its own candidate,
        // even when the ordinary top-five call-graph range cap would omit it.
        for (const helperFunction of contextPreparationTargets) {
          const helperRange = contextPreparationRanges.find((range) =>
            range.startLine === helperFunction.line && range.endLine === helperFunction.endLine,
          )
          if (!helperRange || contextPreparationTargetIds.has(helperFunction.id) === false) continue
          excerptCandidates.push({
            path: file.path,
            content: source.content,
            symbolLines,
            preferredRange: helperRange,
            functionName: helperFunction.name,
          })
        }

        // Function-level excerpts can hide the exact switch branch or streaming
        // operations that establish the message flow. Add compact branch-focused
        // candidates so those implementation details compete explicitly for budget.
        // Discover stage-specific excerpts from every function in the file,
        // not only call-graph-reachable functions. This is essential for UI
        // listeners whose connection to the extension process is event-based.
        for (const fn of allFileExecutionFunctions) {
          // The streaming function has explicit request/stream segments above;
          // suppress its broad focused range to avoid reintroducing a truncated
          // duplicate that competes with those complete segments.
          if (/stream.*(ollama|chat)|(ollama|chat).*stream/i.test(fn.name)) continue
          const focusRanges = getExecutionFlowFocusRanges(file.path, source.content, fn.name, fn.bodyText)
          for (const focusRange of focusRanges) {
            excerptCandidates.push({
              path: file.path,
              content: source.content,
              symbolLines,
              preferredRange: focusRange,
              functionName: `${fn.name}::focused-branch`,
            })
          }
        }
      } catch (error) {
        warnings.push({
          code: 'SOURCE_LIMIT_REACHED',
          message: `${file.path}: ${error instanceof Error ? error.message : 'Source file was skipped.'}`,
        })
      }
    }

    if (excerptCandidates.length > 0 && maxExcerptCharacters > 0) {
      console.info('[ContextRetrieval] Generated excerpt candidates:', {
        count: excerptCandidates.length,
        candidates: excerptCandidates.map((candidate) => ({
          path: candidate.path,
          functionName: candidate.functionName,
          startLine: candidate.preferredRange?.startLine ?? null,
          endLine: candidate.preferredRange?.endLine ?? null,
        })),
      })

      // When a task explicitly names implementation functions, resolve those
      // identifiers against the indexed function inventory before allocating
      // excerpts. This prevents unrelated high-overlap functions from taking
      // the limited excerpt slots. Keep the ordinary relevance fallback when
      // the query's explicit names cannot be resolved reliably.
      const explicitFunctionNames = [...new Set(
        (query.match(/\b[a-zA-Z_$][a-zA-Z0-9_$]*[A-Z][a-zA-Z0-9_$]*\b/g) ?? [])
          // Acronyms such as AI, API, and UI are concepts, not function targets.
          .filter((name) => name !== name.toUpperCase())
          .map((name) => name.toLowerCase()),
      )]
      const resolvedExplicitNames = new Set(
        executionFlow.functions
          .filter((fn) => explicitFunctionNames.includes(fn.name.toLowerCase()))
          .map((fn) => fn.name.toLowerCase()),
      )
      const eventListenerNames = new Set(
        executionFlow.functions
          // Require a listener-like function name as well as stream-event
          // evidence. Enclosing components and anonymous callbacks can contain
          // the same event cases without being useful listener targets.
          .filter((fn) =>
            /^(handle|on)[a-z0-9_$]*(message|event|listener)/i.test(fn.name) &&
            isExecutionFlowEventListener(fn.name, fn.bodyText),
          )
          .map((fn) => fn.name.toLowerCase()),
      )
      // Listener discovery helps reserve the listener stage, but must not by
      // itself activate restrictive filtering of the connected execution flow.
      const hasReliableExplicitTargets = resolvedExplicitNames.size >= 2
      // Explicit identifiers influence priority, but never suppress mandatory
      // stages connected through message events or static calls.
      const candidatesForAllocation = excerptCandidates

      // Reserve every required stage of the request/response flow before
      // ordinary relevance candidates compete. This protects both sides of
      // the IPC boundary and the downstream stream listener.
      const minimumUsefulExcerptBudget = 2_500
      const candidateLimit = Math.max(1, Math.floor(maxExcerptCharacters / minimumUsefulExcerptBudget))
      const explicitNameOrder = new Map(explicitFunctionNames.map((name, index) => [name, index]))
      const excerptCap = 20_000
      type ExecutionStage =
        | 'webview-sender'
        | 'extension-receiver'
        | 'ollama-request'
        | 'ollama-stream'
        | 'listener'
        | 'context-inventory'
        | 'context-selection'
        | 'context-ranking'
      const getCandidateStage = (candidate: typeof excerptCandidates[number]): ExecutionStage | null => {
        const baseName = (candidate.functionName ?? '').toLowerCase().split('::')[0]
        const name = candidate.functionName?.toLowerCase() ?? ''
        const filePath = candidate.path.toLowerCase()
        if (eventListenerNames.has(baseName)) return 'listener'
        // Keep the Webview request origin distinct from the extension-host
        // receiver. Both sides of the IPC boundary are mandatory trace stages.
        if (
          baseName === 'sendmessage' &&
          /webview|renderer|ui/.test(filePath) &&
          candidate.preferredRange &&
          /postmessage\s*\(/i.test(
            candidate.content.split(/\r?\n/).slice(
              candidate.preferredRange.startLine - 1,
              candidate.preferredRange.endLine,
            ).join('\n'),
          )
        ) return 'webview-sender'
        if (/^handlewebviewmessage$/i.test(baseName)) return 'extension-receiver'
        if (/^getworkspaceinventory$/i.test(baseName)) return 'context-inventory'
        if (/^buildprojectcontext$/i.test(baseName)) return 'context-selection'
        if (/^rankprojectfile$/i.test(baseName)) return 'context-ranking'
        if (/stream.*(ollama|chat)|(ollama|chat).*stream/.test(baseName)) {
          if (name.includes('::stream-segment')) return 'ollama-stream'
          if (name.includes('::request-segment')) return 'ollama-request'
          return null
        }
        return null
      }
      const getCandidatePriority = (candidate: typeof excerptCandidates[number]): number => {
        const baseName = (candidate.functionName ?? '').toLowerCase().split('::')[0]
        const name = candidate.functionName?.toLowerCase() ?? ''
        const stage = getCandidateStage(candidate)
        const isFocusedBranch = name.includes('::focused-branch')
        // Prefer focused receiver/listener branches over broad enclosing
        // functions so unrelated switch cases do not consume their stage slots.
        if (stage === 'webview-sender') return 0
        if (isFocusedBranch && stage === 'extension-receiver') return 1
        if (isFocusedBranch && stage === 'listener') return explicitFunctionNames.length
        if (stage === 'context-inventory' || stage === 'context-selection' || stage === 'context-ranking') return 2
        // Request setup and streaming are separate contiguous excerpts within
        // one logical Ollama stage; both are reserved before incidental matches.
        if (stage === 'ollama-request') return 2
        if (stage === 'ollama-stream') return 3
        if (hasReliableExplicitTargets && explicitNameOrder.has(baseName)) {
          return explicitNameOrder.get(baseName) ?? Number.MAX_SAFE_INTEGER
        }
        if (stage === 'extension-receiver') return 2
        if (stage === 'listener') return explicitFunctionNames.length + 1
        if (/^(send|post|dispatch|emit|publish)/.test(name)) return 3
        if (candidate.path.toLowerCase().includes('provider')) return 5
        return 6
      }

      // Collapse identical path/range candidates before applying the slot
      // limit. Prefer the focused candidate when a whole-function candidate
      // describes exactly the same source window.
      const deduplicatedCandidates = new Map<string, typeof excerptCandidates[number]>()
      for (const candidate of candidatesForAllocation) {
        const range = candidate.preferredRange
        const key = `${candidate.path.toLowerCase()}:${range?.startLine ?? 0}:${range?.endLine ?? 0}`
        const existing = deduplicatedCandidates.get(key)
        const candidateIsFocused = (candidate.functionName ?? '').includes('::focused-branch')
        const existingIsFocused = (existing?.functionName ?? '').includes('::focused-branch')
        if (!existing || (candidateIsFocused && !existingIsFocused)) {
          deduplicatedCandidates.set(key, candidate)
        }
      }
      const prioritizedCandidates = [...deduplicatedCandidates.values()]
        .sort((a, b) => getCandidatePriority(a) - getCandidatePriority(b))

      // Select one candidate for each required stage first. Remaining slots
      // are filled by relevance priority without duplicating reserved ranges.
      const reservedStages: ExecutionStage[] = [
        'webview-sender',
        'extension-receiver',
        'context-inventory',
        'context-selection',
        'context-ranking',
        'ollama-request',
        'ollama-stream',
        'listener',
      ]
      const reservedCandidates = reservedStages
        .map((stage) => prioritizedCandidates.find((candidate) => getCandidateStage(candidate) === stage))
        .filter((candidate): candidate is typeof excerptCandidates[number] => Boolean(candidate))
      const reservedKeys = new Set(reservedCandidates.map((candidate) => {
        const range = candidate.preferredRange
        return `${candidate.path.toLowerCase()}:${range?.startLine ?? 0}:${range?.endLine ?? 0}`
      }))
      const reservedStageSet = new Set(
        reservedCandidates
          .map(getCandidateStage)
          .filter((stage): stage is ExecutionStage => stage !== null),
      )
      const hasCompleteTraceStages = reservedStages.every((stage) => reservedStageSet.has(stage))
      const remainingCandidates = prioritizedCandidates.filter((candidate) => {
        const range = candidate.preferredRange
        const key = `${candidate.path.toLowerCase()}:${range?.startLine ?? 0}:${range?.endLine ?? 0}`
        const stage = getCandidateStage(candidate)
        const isPeripheralProviderHelper = hasCompleteTraceStages &&
          candidate.path.toLowerCase().includes('provider') &&
          !stage
        // Do not let a broad enclosing component/function re-enter as an
        // optional candidate when its source range overlaps a reserved focused
        // branch (for example App::focused-branch overlapping handleMessage).
        const overlapsReservedRange = Boolean(range) && reservedCandidates.some((reserved) => {
          const reservedRange = reserved.preferredRange
          return reserved.path.toLowerCase() === candidate.path.toLowerCase() &&
            Boolean(reservedRange) &&
            range!.startLine <= reservedRange!.endLine &&
            reservedRange!.startLine <= range!.endLine
        })
        return !reservedKeys.has(key) &&
          !(stage && reservedStageSet.has(stage)) &&
          !isPeripheralProviderHelper &&
          !overlapsReservedRange
      })
      // Estimate each candidate's real source-range size. Short stages such
      // as Webview sendMessage() do not reserve thousands of unused characters;
      // that capacity is redistributed to longer connected stages.
      const getCandidateCharacterTarget = (candidate: typeof excerptCandidates[number]): number => {
        const range = candidate.preferredRange
        if (!range) return excerptCap
        const rangeText = candidate.content
          .split(/\r?\n/)
          .slice(range.startLine - 1, range.endLine)
          .join('\n')
        return Math.max(1, Math.min(excerptCap, rangeText.length))
      }
      // Reserve a useful floor for each required stage, capped by its actual
      // source size, then distribute the remaining 50,000-character budget.
      const reservedAllocations = reservedCandidates.map((candidate) => ({
        budget: Math.min(minimumUsefulExcerptBudget, getCandidateCharacterTarget(candidate)),
        targetCharacters: getCandidateCharacterTarget(candidate),
        weight: getExcerptWeight(candidate),
      }))
      const reservedBudget = reservedAllocations.reduce((sum, allocation) => sum + allocation.budget, 0)
      const optionalCapacity = Math.max(0, maxExcerptCharacters - reservedBudget)
      const optionalCount = Math.min(
        remainingCandidates.length,
        Math.max(0, Math.floor(optionalCapacity / minimumUsefulExcerptBudget)),
        Math.max(0, candidateLimit - reservedCandidates.length),
      )
      const selectedCandidates = [...reservedCandidates, ...remainingCandidates.slice(0, optionalCount)]

      function getExcerptWeight(candidate: typeof selectedCandidates[number]): number {
        const name = candidate.functionName?.toLowerCase() ?? ''
        const filePath = candidate.path.toLowerCase()
        if (name.includes('focused-branch') && /stream.*(ollama|chat)|(ollama|chat).*stream/.test(name)) return 6
        if (name.includes('focused-branch') && eventListenerNames.has(name.split('::')[0])) return 7
        if (name.includes('focused-branch') && /handle.*(webview|message)|(webview|message).*handle/.test(name)) return 4
        if (/stream.*(ollama|chat)|(ollama|chat).*stream/.test(name)) return 6
        if (/^sendmessage/.test(name) && /webview|renderer|ui/.test(filePath)) return 5
        if (/^handlewebviewmessage/.test(name)) return 4
        if (/handle.*(webview|message)|(webview|message).*handle/.test(name)) return 3
        if (/^(send|post|dispatch|emit|publish)/.test(name)) return 2
        if (filePath.includes('provider') || /^(listmodels|getmodels)$/.test(name)) return 0.75
        return 1
      }

      const allocations = [
        ...reservedAllocations,
        // Optional candidates receive no up-front floor. Their share is
        // distributed only after mandatory stages have their minimum, so
        // selecting an optional excerpt cannot consume all remaining capacity
        // before weighted allocation begins.
        ...selectedCandidates.slice(reservedCandidates.length).map((candidate) => ({
          budget: 0,
          targetCharacters: getCandidateCharacterTarget(candidate),
          weight: getExcerptWeight(candidate),
        })),
      ]
      let unallocatedBudget = Math.max(0, maxExcerptCharacters - allocations.reduce((sum, allocation) => sum + allocation.budget, 0))

      // Weighted water-filling: distribute remaining characters by role,
      // redistributing unused capacity when a short source range reaches its
      // actual target size.
      while (unallocatedBudget > 0) {
        const eligible = allocations
          .map((allocation, index) => ({ allocation, index }))
          .filter(({ allocation }) => allocation.budget < allocation.targetCharacters)
        if (eligible.length === 0) break
        const totalWeight = eligible.reduce((sum, item) => sum + item.allocation.weight, 0)
        let distributed = 0
        for (const { allocation } of eligible) {
          const share = Math.max(1, Math.floor(unallocatedBudget * allocation.weight / totalWeight))
          const addition = Math.min(share, allocation.targetCharacters - allocation.budget, unallocatedBudget - distributed)
          if (addition <= 0) continue
          allocation.budget += addition
          distributed += addition
          if (distributed >= unallocatedBudget) break
        }
        if (distributed <= 0) break
        unallocatedBudget -= distributed
      }

      console.info('[ContextRetrieval] Candidate allocation:', {
        explicitFunctionNames,
        resolvedExplicitNames: [...resolvedExplicitNames],
        eventListenerNames: [...eventListenerNames],
        hasReliableExplicitTargets,
        candidatesBeforeFilter: excerptCandidates.length,
        callGraphExpandedCandidates: excerptCandidates
          .filter((candidate) => /^(getworkspaceinventory|buildprojectcontext|rankprojectfile)$/i.test((candidate.functionName ?? '').split('::')[0]))
          .map((candidate) => ({ path: candidate.path, functionName: candidate.functionName, range: candidate.preferredRange })),
        candidatesAfterFilter: candidatesForAllocation.length,
        deduplicatedCandidates: deduplicatedCandidates.size,
        prioritizedCandidates: prioritizedCandidates.map((candidate) => ({
          path: candidate.path,
          functionName: candidate.functionName,
          stage: getCandidateStage(candidate),
          priority: getCandidatePriority(candidate),
        })),
        reservedCandidates: reservedCandidates.map((candidate) => ({
          path: candidate.path,
          functionName: candidate.functionName,
          stage: getCandidateStage(candidate),
        })),
        selectedCandidates: selectedCandidates.map((candidate, index) => ({
          path: candidate.path,
          functionName: candidate.functionName,
          stage: getCandidateStage(candidate),
          allocatedCharacters: allocations[index]?.budget ?? 0,
          targetCharacters: allocations[index]?.targetCharacters ?? 0,
        })),
        maxExcerptCharacters,
        excerptCap,
        candidateLimit,
        reservedBudget,
        allocatedBudgetTotal: allocations.reduce((sum, allocation) => sum + allocation.budget, 0),
        optionalCapacity,
      })

      const emittedExcerptKeys = new Set<string>()
      const extractedCandidateResults: Array<{
        candidate: typeof selectedCandidates[number]
        excerpt: ProjectContextSourceExcerpt | null
      }> = []
      for (let index = 0; index < selectedCandidates.length; index += 1) {
        const candidate = selectedCandidates[index]
        const excerpt = extractProjectContextExcerpt(
          candidate.path,
          candidate.content,
          retrievalTokens,
          allocations[index].budget,
          candidate.symbolLines,
          candidate.preferredRange ? [candidate.preferredRange] : [],
          candidate.functionName ?? '',
        )
        extractedCandidateResults.push({ candidate, excerpt })
        if (!excerpt) continue
        // A final content-aware guard protects the response from duplicate
        // excerpts even when two candidates describe equivalent source windows
        // with slightly different range metadata.
        const normalizedContent = excerpt.content.replace(/\s+/g, ' ').trim()
        const excerptKey = `${excerpt.path.toLowerCase()}:${normalizedContent}`
        if (emittedExcerptKeys.has(excerptKey)) continue
        emittedExcerptKeys.add(excerptKey)
        sourceExcerpts.push(excerpt)
      }

      const stageCompleteness = reservedStages.map((stage) => {
        const candidateResult = extractedCandidateResults.find(
          ({ candidate }) => getCandidateStage(candidate) === stage,
        )
        const candidate = candidateResult?.candidate
        const excerpt = candidateResult?.excerpt
        const range = candidate?.preferredRange
        const hasOmittedGaps = Boolean(excerpt?.content.split('\n').some((line) => line.trim() === '…'))
        const coversFullRange = Boolean(
          excerpt && range &&
          excerpt.startLine <= range.startLine &&
          excerpt.endLine >= range.endLine &&
          !hasOmittedGaps,
        )
        return {
          stage,
          candidateFound: Boolean(candidate),
          excerptProduced: Boolean(excerpt),
          complete: coversFullRange,
          hasOmittedGaps,
          allocatedCharacters: candidate
            ? allocations[selectedCandidates.indexOf(candidate)]?.budget ?? 0
            : 0,
          requiredCharacters: candidate ? getCandidateCharacterTarget(candidate) : 0,
          extractedCharacters: excerpt?.content.length ?? 0,
          sourceRange: range
            ? { startLine: range.startLine, endLine: range.endLine }
            : null,
          excerptRange: excerpt
            ? { startLine: excerpt.startLine, endLine: excerpt.endLine }
            : null,
        }
      })
      const incompleteStages = stageCompleteness.filter((stage) => !stage.complete)
      console.info('[ContextRetrieval] Execution-flow completeness:', {
        complete: incompleteStages.length === 0,
        stages: stageCompleteness,
      })
      if (incompleteStages.length > 0) {
        warnings.push({
          code: 'CONTEXT_LIMIT_REACHED',
          message: `Execution-flow context is incomplete for: ${incompleteStages.map((stage) => stage.stage).join(', ')}. Some required source ranges were not fully included; inspect the completeness diagnostics before relying on the trace.`,
        })
      }
    }
  }

  const workspaceOverviewCharacters = JSON.stringify(workspaceOverview).length
  let totalCharacters = workspaceOverviewCharacters
  let truncated = false
  if (workspaceOverviewCharacters > maxTotalCharacters) {
    throw new Error('The workspace overview exceeded the configured context budget. Reduce workspace size or increase the context budget.')
  }

  console.info('[ContextRetrieval] Workspace overview:', {
    projectName: workspaceOverview.projectName,
    scannedFileCount: workspaceOverview.scannedFileCount,
    rootFiles: workspaceOverview.rootFiles.length,
    topLevelDirectories: workspaceOverview.topLevelDirectories.length,
    directoryStructureQuery,
    directoryInventoryCharacters: directoryInventory?.tree.length ?? 0,
    directoryInventoryOmittedEntries: directoryInventory?.omittedEntries ?? 0,
    manifests: workspaceOverview.manifests.map((manifest) => manifest.path),
    readmes: workspaceOverview.readmes.map((readme) => readme.path),
    entryPointCandidates: workspaceOverview.entryPointCandidates.map((entry) => entry.path),
    capabilityFiles: workspaceOverview.capabilityFiles.length,
    capabilityDefinitions: workspaceOverview.capabilityDefinitions.map((item) => ({ kind: item.kind, name: item.name, path: item.path })),
    mcpServers: workspaceOverview.mcpServers.map((item) => ({ name: item.name, configPath: item.configPath, transport: item.transport, command: item.command })),
    capabilityGuides: workspaceOverview.capabilityGuides.map((guide) => guide.path),
    characters: workspaceOverviewCharacters,
  })

  console.info('[ContextRetrieval] Extracted excerpts before total-context budget:', {
    count: sourceExcerpts.length,
    excerpts: sourceExcerpts.map((excerpt) => ({
      path: excerpt.path,
      startLine: excerpt.startLine,
      endLine: excerpt.endLine,
      characters: excerpt.content.length,
    })),
  })

  const addCharacterCost = (value: string) => {
    totalCharacters += value.length
    if (totalCharacters > maxTotalCharacters) truncated = true
  }

  const trimByBudget = <T,>(items: T[], getCost: (item: T) => string): T[] => {
    const kept: T[] = []
    for (const item of items) {
      const cost = getCost(item)
      if (totalCharacters + cost.length > maxTotalCharacters) {
        truncated = true
        continue
      }
      kept.push(item)
      addCharacterCost(cost)
    }
    return kept
  }

  // Source excerpts are the primary evidence for code-tracing tasks. Reserve
  // the assembled-context budget for them before adding lower-priority metadata.
  const budgetedExcerpts = directoryStructureQuery ? [] : trimByBudget(sourceExcerpts, (item) => `${item.path}\n${item.content}`)
  const budgetedArchitecture = directoryStructureQuery ? [] : trimByBudget(architecture, (item) => `${item.title}\n${item.content}`)
  const budgetedFiles = directoryStructureQuery ? [] : trimByBudget(relevantFiles, (item) => `${item.path}\n${item.reason}`)
  const budgetedSymbols = directoryStructureQuery ? [] : trimByBudget(symbols, (item) => `${item.name}\n${item.path}\n${item.reason}`)
  const budgetedDependencies = directoryStructureQuery ? [] : trimByBudget(dependencies, (item) => `${item.sourcePath}\n${item.targetPath}\n${item.moduleSpecifier}`)
  const budgetedMemories = directoryStructureQuery ? [] : trimByBudget(projectMemories, (item) => `${item.title}\n${item.content}`)

  console.info('[ContextRetrieval] Final context budget:', {
    sourceExcerptBudget: maxExcerptCharacters,
    assembledContextBudget: maxTotalCharacters,
    assembledCharacters: totalCharacters,
    sourceExcerptCharacters: budgetedExcerpts.reduce(
      (sum, excerpt) => sum + excerpt.path.length + excerpt.content.length + 1,
      0,
    ),
    sourceExcerptCount: budgetedExcerpts.length,
    truncated,
  })

  // Temporary diagnostics: report the actual excerpts that survive final budgeting.
  console.info('[ContextRetrieval] Selected source excerpts:', {
    count: budgetedExcerpts.length,
    excerpts: budgetedExcerpts.map((excerpt) => ({
      path: excerpt.path,
      startLine: excerpt.startLine,
      endLine: excerpt.endLine,
      characters: excerpt.content.length,
    })),
  })

  if (truncated) {
    warnings.push({
      code: 'CONTEXT_LIMIT_REACHED',
      message: `The assembled context was trimmed to the ${maxTotalCharacters.toLocaleString()} character budget.`,
    })
  }

  if (relevantFiles.length === 0 && symbols.length === 0 && architecture.length === 0 && projectMemories.length === 0) {
    warnings.push({
      code: 'UNSUPPORTED_QUERY',
      message: 'No task-specific files, symbols, or saved memories matched the task terms. The baseline workspace overview is still available; try a more specific identifier or feature name for implementation details.',
    })
  }

  return {
    workspaceRoot: realRoot,
    query,
    generatedAt: Date.now(),
    retrievalMethod: 'hybrid',
    workspaceOverview,
    architecture: budgetedArchitecture,
    relevantFiles: budgetedFiles,
    symbols: budgetedSymbols,
    dependencies: budgetedDependencies,
    projectMemories: budgetedMemories,
    sourceExcerpts: budgetedExcerpts,
    warnings,
    metadata: {
      filesIncluded: budgetedFiles.length,
      symbolsIncluded: budgetedSymbols.length,
      memoriesIncluded: budgetedArchitecture.length + budgetedMemories.length,
      sourceExcerptsIncluded: budgetedExcerpts.length,
      workspaceOverviewCharacters,
      totalCharacters,
      truncated,
    },
  }
}


// Retrieve fresh, explainable context for an AI task. This operation is read-only.
ipcMain.handle(
  'project-intelligence:retrieve-context',
  async (event, input: unknown): Promise<ProjectContextPackage> => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Unauthorized project context retrieval request.')
    }
    validateProjectContextRequest(input)
    return retrieveProjectContext(input)
  },
)

// Read-only repository inventory. Scans only the currently selected workspace;
// it never reads source-file contents or follows symbolic links.
ipcMain.handle('project-intelligence:scan', async (event): Promise<ProjectIntelligenceScanResult> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Unauthorized project intelligence request.')
  }
  return scanProjectWorkspace()
})

// Build a read-only syntax-aware symbol index for JavaScript and TypeScript files.
ipcMain.handle('project-intelligence:index-symbols', async (event): Promise<ProjectSymbolIndexResult> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Unauthorized project symbol indexing request.')
  }
  return buildProjectSymbolIndex()
})

// Build a read-only graph from indexed imports and workspace file metadata.
ipcMain.handle('project-intelligence:dependency-graph', async (event): Promise<ProjectDependencyGraphResult> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Unauthorized dependency graph request.')
  }
  return buildProjectDependencyGraph()
})


// Persistent, workspace-isolated project memory. Data is stored under Electron
// userData, never inside the selected repository.
ipcMain.handle('project-intelligence:memory:get', async (event): Promise<ProjectMemoryResult> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Unauthorized project memory request.')
  }
  const realRoot = await getRealProjectWorkspaceRoot()
  return toProjectMemoryResult(await readProjectMemoryStore(realRoot))
})

ipcMain.handle('project-intelligence:memory:save', async (event, input: unknown): Promise<ProjectMemoryResult> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Unauthorized project memory request.')
  }
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try saving project memory again after it finishes.')
  }
  const realRoot = await getRealProjectWorkspaceRoot()
  const validated = validateProjectMemoryInput(input)
  const store = await readProjectMemoryStore(realRoot)
  const now = Date.now()
  if (validated.id) {
    const index = store.records.findIndex((record) => record.id === validated.id)
    if (index < 0) throw new Error('This project memory record no longer exists. Refresh the memory list and try again.')
    const previous = store.records[index]
    store.records[index] = { ...previous, ...validated, id: previous.id, source: 'user', updatedAt: now }
  } else {
    if (store.records.length >= PROJECT_MEMORY_MAX_RECORDS) {
      throw new Error(`A workspace can contain up to ${PROJECT_MEMORY_MAX_RECORDS} project memory records.`)
    }
    store.records.push({ ...validated, id: randomUUID(), source: 'user', createdAt: now, updatedAt: now })
  }
  store.updatedAt = now
  await writeProjectMemoryStore(store)
  return toProjectMemoryResult(store)
})

ipcMain.handle('project-intelligence:memory:delete', async (event, recordId: unknown): Promise<ProjectMemoryResult> => {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Unauthorized project memory request.')
  }
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try deleting project memory again after it finishes.')
  }
  if (typeof recordId !== 'string' || !/^[0-9a-f-]{36}$/i.test(recordId)) {
    throw new Error('Invalid project memory record ID.')
  }
  const realRoot = await getRealProjectWorkspaceRoot()
  const store = await readProjectMemoryStore(realRoot)
  const nextRecords = store.records.filter((record) => record.id !== recordId)
  if (nextRecords.length === store.records.length) {
    throw new Error('This project memory record no longer exists. Refresh the memory list and try again.')
  }
  store.records = nextRecords
  store.updatedAt = Date.now()
  await writeProjectMemoryStore(store)
  return toProjectMemoryResult(store)
})

// Select workspace directory
ipcMain.handle('workspace:open-directory', async () => {
  if (projectTestRunActive) {
    throw new Error('A project test is running. Wait for it to finish before switching workspaces.')
  }

  const result = await dialog.showOpenDialog({
    title: 'Open Workspace',
    properties: ['openDirectory'],
  })

  if (result.canceled || result.filePaths.length === 0) {
    return null
  }

  workspaceRoot = path.resolve(result.filePaths[0])
  workspacePathIndex = null
  workspacePathIndexWatcher?.close()
  try {
    workspacePathIndexWatcher = watchFileSystem(workspaceRoot, { recursive: true }, (_eventType, filename) => {
      const relative = filename?.toString().replace(/\\/g, '/') ?? ''
      if (/(^|\/)(node_modules|\.git|dist|build|coverage)(\/|$)/i.test(relative)) return
      workspacePathIndex = null
    })
  } catch { workspacePathIndexWatcher = null }

  return workspaceRoot
})

// Persistent repository knowledge is stored outside project repositories.
// The main process owns identity, filesystem traversal, hashes, and report writes.
const REPOSITORY_KNOWLEDGE_SCHEMA = 1
const REPOSITORY_SCAN_IGNORES = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'vendor', 'dist', 'build',
  'coverage', '.next', '.nuxt', '.turbo', '.cache', '.venv', 'venv',
  '__pycache__', '.idea', '.vscode', 'obsidian_temp',
])
const REPOSITORY_TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.cts', '.mts', '.json',
  '.jsonc', '.md', '.mdx', '.txt', '.yaml', '.yml', '.toml', '.ini',
  '.css', '.scss', '.less', '.html', '.htm', '.vue', '.svelte', '.py',
  '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.cs', '.fs', '.php',
  '.rb', '.swift', '.sh', '.bash', '.ps1', '.sql', '.graphql', '.gql',
  '.xml', '.gradle', '.properties', '.env.example', '.c', '.h', '.cpp',
  '.hpp', '.cc', '.hh', '.proto', '.dart', '.ex', '.exs', '.erl', '.hrl',
])

function repositoryKnowledgePaths(root: string) {
  const identity = createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 12)
  const safeName = path.basename(root).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'workspace'
  const base = path.join(app.getPath('downloads'), 'obsidian_temp', 'workspaces', `${safeName}_${identity}`)
  return { identity, base, context: path.join(base, 'repository-context') }
}

async function atomicWriteText(target: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true })
  const temporary = `${target}.${randomUUID()}.tmp`
  await fs.writeFile(temporary, content, 'utf-8')
  await fs.rename(temporary, target)
}

ipcMain.handle('repository-knowledge:get-location', async (event) => {
  assertAuthorizedMainFrame(event)
  if (!workspaceRoot) throw new Error('No workspace has been selected.')
  const root = await fs.realpath(workspaceRoot)
  const paths = repositoryKnowledgePaths(root)
  await fs.mkdir(path.join(paths.context, 'partitions'), { recursive: true })
  return { workspaceRoot: root, workspaceId: paths.identity, storageRoot: paths.base, contextDirectory: paths.context }
})

ipcMain.handle('repository-knowledge:scan-inventory', async (event) => {
  assertAuthorizedMainFrame(event)
  if (!workspaceRoot) throw new Error('No workspace has been selected.')
  const root = await fs.realpath(workspaceRoot)
  const paths = repositoryKnowledgePaths(root)
  const files: Array<{ path: string; sizeBytes: number; modifiedAt: number; sha256: string }> = []
  const directories: string[] = []
  let skippedFiles = 0
  let skippedDirectories = 0
  let totalBytes = 0
  const maxFiles = 20000
  const maxFileBytes = 2 * 1024 * 1024
  const queue = ['']
  while (queue.length && files.length < maxFiles) {
    const relativeDirectory = queue.shift()!
    const absoluteDirectory = path.resolve(root, relativeDirectory)
    if (isOutsideWorkspace(root, absoluteDirectory)) continue
    let entries: import('node:fs').Dirent[]
    try { entries = await fs.readdir(absoluteDirectory, { withFileTypes: true }) }
    catch { skippedDirectories += 1; continue }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.') && ['.git', '.hg', '.svn'].includes(entry.name)) { skippedDirectories += 1; continue }
      const relativePath = path.posix.join(relativeDirectory.replace(/\\/g, '/'), entry.name)
      if (entry.isSymbolicLink()) { skippedFiles += 1; continue }
      if (entry.isDirectory()) {
        if (REPOSITORY_SCAN_IGNORES.has(entry.name.toLowerCase())) { skippedDirectories += 1; continue }
        directories.push(relativePath)
        queue.push(relativePath)
        continue
      }
      if (!entry.isFile()) { skippedFiles += 1; continue }
      const extension = path.extname(entry.name).toLowerCase()
      if (!REPOSITORY_TEXT_EXTENSIONS.has(extension) && !entry.name.endsWith('.env.example')) { skippedFiles += 1; continue }
      try {
        const absolutePath = path.join(root, relativePath)
        const stat = await fs.stat(absolutePath)
        if (stat.size > maxFileBytes) { skippedFiles += 1; continue }
        const bytes = await fs.readFile(absolutePath)
        if (bytes.includes(0)) { skippedFiles += 1; continue }
        files.push({ path: relativePath.replace(/\\/g, '/'), sizeBytes: stat.size, modifiedAt: stat.mtimeMs, sha256: createHash('sha256').update(bytes).digest('hex') })
        totalBytes += stat.size
      } catch { skippedFiles += 1 }
      if (files.length >= maxFiles) break
    }
  }
  const previousManifestPath = path.join(paths.context, 'manifest.json')
  let previousManifest: { files?: Array<{ path: string; sha256: string }> } | null = null
  try { previousManifest = JSON.parse(await fs.readFile(previousManifestPath, 'utf-8')) as { files?: Array<{ path: string; sha256: string }> } } catch { /* first scan */ }
  const previousByPath = new Map<string, string>((previousManifest?.files ?? []).map((file) => [file.path, file.sha256]))
  const changed = files.filter((file) => previousByPath.get(file.path) !== file.sha256)
  const currentPaths = new Set(files.map((file) => file.path))
  const deleted = [...previousByPath.keys()].filter((filePath) => !currentPaths.has(filePath))
  const manifest = {
    schemaVersion: REPOSITORY_KNOWLEDGE_SCHEMA,
    workspaceId: paths.identity,
    workspaceRoot: root,
    scannedAt: Date.now(),
    complete: queue.length === 0 && files.length < maxFiles,
    files,
    directories,
    changedPaths: changed.map((file) => file.path),
    deletedPaths: deleted,
    summary: { filesScanned: files.length, directoriesScanned: directories.length, totalBytes, skippedDirectories, skippedFiles, changedFiles: changed.length, deletedFiles: deleted.length },
  }
  await fs.mkdir(path.join(paths.context, 'partitions'), { recursive: true })
  await atomicWriteText(previousManifestPath, JSON.stringify(manifest, null, 2))
  const globalIndexPath = path.join(app.getPath('downloads'), 'obsidian_temp', 'global-index.json')
  let globalIndex: { schemaVersion: number; workspaces: Array<{ workspaceId: string; workspaceRoot: string; storageRoot: string; lastScannedAt: number }> } = { schemaVersion: 1, workspaces: [] }
  try { globalIndex = JSON.parse(await fs.readFile(globalIndexPath, 'utf-8')) as typeof globalIndex } catch { /* first workspace */ }
  globalIndex.workspaces = (globalIndex.workspaces ?? []).filter((item) => item.workspaceId !== paths.identity)
  globalIndex.workspaces.push({ workspaceId: paths.identity, workspaceRoot: root, storageRoot: paths.base, lastScannedAt: manifest.scannedAt })
  await atomicWriteText(globalIndexPath, JSON.stringify(globalIndex, null, 2))
  return { workspaceId: paths.identity, storageRoot: paths.base, contextDirectory: paths.context, manifest, changedFiles: changed, deletedPaths: deleted }
})

ipcMain.handle('repository-knowledge:write-document', async (event, relativeName: unknown, content: unknown) => {
  assertAuthorizedMainFrame(event)
  if (!workspaceRoot) throw new Error('No workspace has been selected.')
  if (typeof relativeName !== 'string' || !/^(?:repository-index|architecture|dependencies|execution-flow|partitions\/partition-[0-9]{3,6})\.md$/.test(relativeName)) throw new Error('Invalid repository knowledge document name.')
  if (typeof content !== 'string' || content.length > 2 * 1024 * 1024) throw new Error('Invalid repository knowledge document content.')
  const root = await fs.realpath(workspaceRoot)
  const paths = repositoryKnowledgePaths(root)
  const target = path.resolve(paths.context, relativeName)
  if (isOutsideWorkspace(paths.context, target)) throw new Error('Invalid repository knowledge destination.')
  await atomicWriteText(target, content)
  return { path: target, bytesWritten: Buffer.byteLength(content, 'utf-8') }
})

ipcMain.handle('repository-knowledge:read-document', async (event, relativeName: unknown) => {
  assertAuthorizedMainFrame(event)
  if (!workspaceRoot) throw new Error('No workspace has been selected.')
  if (typeof relativeName !== 'string' || !/^(?:repository-index|architecture|dependencies|execution-flow|manifest)\.md$|^manifest\.json$|^partitions\/partition-[0-9]{3,6}\.md$/.test(relativeName)) throw new Error('Invalid repository knowledge document name.')
  const root = await fs.realpath(workspaceRoot)
  const paths = repositoryKnowledgePaths(root)
  const target = path.resolve(paths.context, relativeName)
  if (isOutsideWorkspace(paths.context, target)) throw new Error('Invalid repository knowledge path.')
  return { path: target, content: await fs.readFile(target, 'utf-8') }
})

// Read workspace directory contents
ipcMain.handle(
  'workspace:read-directory',
  async (_event, relativePath: string = ''): Promise<WorkspaceEntry[]> => {
    if (!workspaceRoot) {
      throw new Error('No workspace has been selected.')
    }

    if (typeof relativePath !== 'string' || relativePath.includes('\0')) {
      throw new Error('Invalid directory path.')
    }

    const realWorkspaceRoot = await fs.realpath(workspaceRoot)
    const targetPath = path.resolve(realWorkspaceRoot, relativePath)

    if (isOutsideWorkspace(realWorkspaceRoot, targetPath)) {
      throw new Error('Access outside the workspace is not allowed.')
    }

    const realTargetPath = await fs.realpath(targetPath)

    if (isOutsideWorkspace(realWorkspaceRoot, realTargetPath)) {
      throw new Error('Access outside the workspace is not allowed.')
    }

    const entries = await fs.readdir(realTargetPath, {
      withFileTypes: true,
    })

    const workspaceEntries: WorkspaceEntry[] = entries.map((entry) => {
      const entryPath = path.join(relativePath, entry.name)

      return {
        name: entry.name,
        type: entry.isDirectory()
          ? 'directory'
          : entry.isFile()
            ? 'file'
            : 'other',
        path: entryPath,
      }
    })

    workspaceEntries.sort((a, b) => {
      if (a.type === 'directory' && b.type !== 'directory') return -1
      if (a.type !== 'directory' && b.type === 'directory') return 1

      return a.name.localeCompare(b.name)
    })

    return workspaceEntries
  },
)

// Search the selected workspace directly. Search strings are treated as
// literal text; no shell command or model-provided path is executed.
ipcMain.handle('terminal:create', async (event, input: { cols?: number; rows?: number } = {}) => {
  assertAuthorizedMainFrame(event)
  if (!workspaceRoot) throw new Error('Select a workspace before opening a terminal.')
  const root = await fs.realpath(workspaceRoot)
  const shell = 'powershell.exe'
  const sessionId = randomUUID()
  const terminalPty = pty.spawn(shell, ['-NoLogo'], {
    name: 'xterm-256color', cols: Math.max(20, Math.min(300, Number(input.cols) || 100)),
    rows: Math.max(5, Math.min(100, Number(input.rows) || 24)), cwd: root,
    env: { ...process.env, TERM: 'xterm-256color' }, useConpty: true,
  })
  const owner = event.sender.id
  terminalSessions.set(sessionId, { process: terminalPty, owner, workspace: root })
  terminalPty.onData((data) => {
    if (!event.sender.isDestroyed()) event.sender.send('terminal:data', { sessionId, data })
  })
  terminalPty.onExit(({ exitCode, signal }) => {
    terminalSessions.delete(sessionId)
    if (!event.sender.isDestroyed()) event.sender.send('terminal:exit', { sessionId, exitCode, signal })
  })
  return { sessionId, shell, cwd: root }
})

ipcMain.handle('terminal:write', (event, sessionId: unknown, data: unknown) => {
  assertAuthorizedMainFrame(event)
  if (typeof sessionId !== 'string' || typeof data !== 'string' || data.length > 64 * 1024) throw new Error('Invalid terminal input.')
  const session = terminalSessions.get(sessionId)
  if (!session || session.owner !== event.sender.id || session.workspace !== workspaceRoot) throw new Error('Terminal session is unavailable.')
  session.process.write(data)
})

ipcMain.handle('terminal:resize', (event, sessionId: unknown, cols: unknown, rows: unknown) => {
  assertAuthorizedMainFrame(event)
  const session = typeof sessionId === 'string' ? terminalSessions.get(sessionId) : undefined
  if (!session || session.owner !== event.sender.id) return
  const safeCols = Number(cols), safeRows = Number(rows)
  if (Number.isInteger(safeCols) && Number.isInteger(safeRows)) session.process.resize(Math.max(20, Math.min(300, safeCols)), Math.max(5, Math.min(100, safeRows)))
})

ipcMain.handle('terminal:close', (event, sessionId: unknown) => {
  assertAuthorizedMainFrame(event)
  const session = typeof sessionId === 'string' ? terminalSessions.get(sessionId) : undefined
  if (!session || session.owner !== event.sender.id) return
  terminalSessions.delete(sessionId as string)
  session.process.kill()
})

function searchWithRipgrep(root: string, query: string, maxMatches: number): Promise<WorkspaceSearchResult | null> {
  return new Promise((resolve) => {
    const args = [
      '--json', '--fixed-strings', '--ignore-case', '--hidden', '--max-count', '20',
      '--max-columns', '1600', '--max-columns-preview',
      '--glob', '!**/.git/**', '--glob', '!**/node_modules/**', '--glob', '!**/vendor/**',
      '--glob', '!**/dist/**', '--glob', '!**/build/**', '--glob', '!**/coverage/**',
      '--glob', '!**/.next/**', '--glob', '!**/.cache/**', '--glob', '!**/.venv/**',
      '--glob', '!**/target/**', '--glob', '!**/.env', '--glob', '!**/.env.*',
      '--', query, '.',
    ]
    let child: ChildProcess
    try { child = spawn('rg', args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) }
    catch { resolve(null); return }
    const matches: WorkspaceSearchMatch[] = []
    const searchedFiles = new Set<string>()
    let carry = ''
    let outputBytes = 0
    let omittedMatches = 0
    let summaryFilesScanned = 0
    let complete = true
    let timedOut = false
    let settled = false
    const timeout = setTimeout(() => { timedOut = true; complete = false; child.kill() }, 8000)
    const settle = (result: WorkspaceSearchResult | null) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length
      if (outputBytes > 3 * 1024 * 1024) { complete = false; child.kill(); return }
      carry += chunk.toString('utf-8')
      let newline = carry.indexOf('\n')
      while (newline >= 0) {
        const line = carry.slice(0, newline)
        carry = carry.slice(newline + 1)
        try {
          const event = JSON.parse(line) as {
            type?: string
            data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number; stats?: { searches?: number } }
          }
          if (event.type === 'summary') summaryFilesScanned = event.data?.stats?.searches ?? summaryFilesScanned
          if (event.type === 'match' && event.data?.path?.text && Number.isSafeInteger(event.data.line_number)) {
            const relativePath = event.data.path.text.replace(/^\.\//, '').replace(/\\/g, '/')
            searchedFiles.add(relativePath)
            const raw = (event.data.lines?.text ?? '').replace(/[\r\n]+$/, '')
            if (matches.length < maxMatches) matches.push({ path: relativePath, line: event.data.line_number!, content: raw.slice(0, 1000), contentTruncated: raw.length > 1000 })
            else { omittedMatches += 1; complete = false; child.kill() }
          }
        } catch { /* Ignore an unparsable rg event and use the fallback scanner if rg exits abnormally. */ }
        newline = carry.indexOf('\n')
      }
    })
    child.once('error', () => settle(null))
    child.once('close', (code) => {
      if (code !== 0 && code !== 1 && !timedOut && complete) { settle(null); return }
      const notice = complete ? null : timedOut
        ? `Search stopped after 8 seconds; results may be incomplete (${omittedMatches} matches omitted).`
        : `Search reached an output or match limit; results may be incomplete (${omittedMatches} matches omitted).`
      settle({ query, matches, filesScanned: summaryFilesScanned || searchedFiles.size, complete, omittedMatches, notice })
    })
  })
}

function listWorkspacePathsWithRipgrep(root: string): Promise<{ paths: WorkspacePathSearchResult['matches']; complete: boolean } | null> {
  return new Promise((resolve) => {
    const args = [
      '--files', '--hidden', '--glob', '!**/.git/**', '--glob', '!**/node_modules/**',
      '--glob', '!**/vendor/**', '--glob', '!**/dist/**', '--glob', '!**/build/**',
      '--glob', '!**/coverage/**', '--glob', '!**/.next/**', '--glob', '!**/.cache/**',
      '--glob', '!**/.venv/**', '--glob', '!**/target/**', '--glob', '!**/.env',
      '--glob', '!**/.env.*', '--', '.',
    ]
    let child: ChildProcess
    try { child = spawn('rg', args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) }
    catch { resolve(null); return }
    const pathMap = new Map<string, WorkspacePathSearchResult['matches'][number]>()
    let carry = ''
    let outputBytes = 0
    let complete = true
    let settled = false
    const timeout = setTimeout(() => { complete = false; child.kill() }, 10000)
    const settle = (result: { paths: WorkspacePathSearchResult['matches']; complete: boolean } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }
    const addFilePath = (rawPath: string) => {
      const normalized = rawPath.replace(/^\.\//, '').replace(/\\/g, '/')
      if (!normalized || normalized.startsWith('.env/')) return
      pathMap.set(normalized, { path: normalized, name: path.posix.basename(normalized), type: 'file' })
      const segments = normalized.split('/')
      for (let index = 1; index < segments.length; index += 1) {
        const folder = segments.slice(0, index).join('/')
        if (!pathMap.has(folder)) pathMap.set(folder, { path: folder, name: segments[index - 1], type: 'directory' })
      }
      if (pathMap.size >= 50000) { complete = false; child.kill() }
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length
      if (outputBytes > 8 * 1024 * 1024) { complete = false; child.kill(); return }
      carry += chunk.toString('utf-8')
      const lines = carry.split(/\r?\n/)
      carry = lines.pop() ?? ''
      lines.forEach(addFilePath)
    })
    child.once('error', () => settle(null))
    child.once('close', (code) => {
      if (carry) addFilePath(carry)
      if (code !== 0 && code !== 1 && complete) { settle(null); return }
      settle({ paths: [...pathMap.values()], complete })
    })
  })
}

ipcMain.handle('workspace:search', async (event, input: unknown): Promise<WorkspaceSearchResult> => {
  assertAuthorizedMainFrame(event)
  if (!workspaceRoot) throw new Error('No workspace has been selected.')
  if (!input || typeof input !== 'object') throw new Error('Invalid workspace search request.')
  const request = input as { query?: unknown; maxMatches?: unknown }
  if (typeof request.query !== 'string' || request.query.trim().length < 2 || request.query.length > 120) {
    throw new Error('Search text must contain 2–120 characters.')
  }
  const query = request.query.trim()
  const maxMatches = Number.isSafeInteger(request.maxMatches)
    ? Math.max(1, Math.min(300, request.maxMatches as number))
    : 100
  const root = await fs.realpath(workspaceRoot)
  const ripgrepResults = await searchWithRipgrep(root, query, maxMatches)
  if (ripgrepResults) return ripgrepResults
  const excluded = new Set([
    '.git', '.hg', '.svn', 'node_modules', 'vendor', 'dist', 'build', 'coverage',
    '.next', '.nuxt', '.turbo', '.cache', '.venv', 'venv', '__pycache__',
    'target', 'out', 'release', 'obsidian_temp',
  ])
  const allowedExtensions = new Set([
    '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.cts', '.mts', '.json', '.jsonc',
    '.md', '.mdx', '.txt', '.yaml', '.yml', '.toml', '.ini', '.css', '.scss',
    '.html', '.htm', '.vue', '.svelte', '.py', '.go', '.rs', '.java', '.kt', '.cs',
    '.php', '.rb', '.swift', '.sh', '.ps1', '.sql', '.graphql', '.xml', '.c', '.h',
    '.cpp', '.hpp', '.proto', '.dart', '.ex', '.exs', '.gradle', '.properties',
  ])
  const startedAt = Date.now()
  const maxDurationMs = 8000
  const maxFiles = 12000
  const maxFileBytes = 1024 * 1024
  const queue = ['']
  const matches: WorkspaceSearchMatch[] = []
  let filesScanned = 0
  let omittedMatches = 0
  let complete = true
  const needle = query.toLocaleLowerCase()

  while (queue.length > 0) {
    if (Date.now() - startedAt > maxDurationMs || filesScanned >= maxFiles) {
      complete = false
      break
    }
    const relativeDirectory = queue.shift()!
    const absoluteDirectory = path.resolve(root, relativeDirectory)
    if (isOutsideWorkspace(root, absoluteDirectory)) continue
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(absoluteDirectory, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (Date.now() - startedAt > maxDurationMs || filesScanned >= maxFiles) {
        complete = false
        break
      }
      if (entry.isSymbolicLink() || entry.name === '.env' || entry.name.startsWith('.env.')) continue
      const relativePath = path.posix.join(relativeDirectory.replace(/\\/g, '/'), entry.name)
      if (entry.isDirectory()) {
        if (!excluded.has(entry.name.toLowerCase())) queue.push(relativePath)
        continue
      }
      if (!entry.isFile() || !allowedExtensions.has(path.extname(entry.name).toLowerCase())) continue
      filesScanned += 1
      try {
        const absoluteFilePath = path.join(root, relativePath)
        const stat = await fs.lstat(absoluteFilePath)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxFileBytes) continue
        const bytes = await fs.readFile(absoluteFilePath)
        if (bytes.includes(0)) continue
        const lines = bytes.toString('utf8').split(/\r\n|\n|\r/)
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          if (!lines[lineIndex].toLocaleLowerCase().includes(needle)) continue
          if (matches.length < maxMatches) {
            matches.push({
              path: relativePath.replace(/\\/g, '/'),
              line: lineIndex + 1,
              content: lines[lineIndex].slice(0, 1000),
              contentTruncated: lines[lineIndex].length > 1000,
            })
          } else {
            omittedMatches += 1
          }
        }
      } catch {
        // Unreadable and concurrently removed files are skipped; the bounded
        // inventory still reports whether a global scan limit was reached.
      }
    }
    if (!complete) break
  }

  if (queue.length > 0) complete = false
  return {
    query,
    matches,
    filesScanned,
    complete,
    omittedMatches,
    notice: complete
      ? null
      : `Search stopped at a safety limit after scanning ${filesScanned} files; results may be incomplete.`,
  }
})

// Search file and folder names without reading file contents. This makes
// named-file requests independent of the repository context index and model.
ipcMain.handle('workspace:find-paths', async (event, input: unknown): Promise<WorkspacePathSearchResult> => {
  assertAuthorizedMainFrame(event)
  if (!workspaceRoot) throw new Error('No workspace has been selected.')
  if (!input || typeof input !== 'object') throw new Error('Invalid workspace path search request.')
  const request = input as { query?: unknown; maxMatches?: unknown }
  if (typeof request.query !== 'string' || request.query.trim().length < 1 || request.query.length > 160) throw new Error('File search text must contain 1–160 characters.')
  const query = request.query.trim().toLocaleLowerCase()
  const maxMatches = Number.isSafeInteger(request.maxMatches) ? Math.max(1, Math.min(200, request.maxMatches as number)) : 60
  const root = await fs.realpath(workspaceRoot)
  const directPath = path.resolve(root, request.query.trim())
  if (!isOutsideWorkspace(root, directPath)) {
    try {
      const directStat = await fs.stat(directPath)
      const directType = directStat.isDirectory() ? 'directory' : directStat.isFile() ? 'file' : null
      if (directType) {
        const relativePath = path.relative(root, directPath).replace(/\\/g, '/')
        return { query: request.query.trim(), matches: [{ path: relativePath, name: path.basename(directPath), type: directType }], directoriesScanned: 0, complete: true, notice: null }
      }
    } catch { /* Search by basename below when the exact root-relative path is absent. */ }
  }
  const excluded = new Set(['.git', '.hg', '.svn', 'node_modules', 'vendor', 'dist', 'build', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.venv', 'venv', '__pycache__', 'target', 'out', 'release', 'obsidian_temp'])
  if (!workspacePathIndex || workspacePathIndex.workspaceRoot !== root || Date.now() - workspacePathIndex.indexedAt > 30 * 60 * 1000) {
    const rgPaths = await listWorkspacePathsWithRipgrep(root)
    if (rgPaths) {
      workspacePathIndex = {
        workspaceRoot: root,
        indexedAt: Date.now(),
        paths: rgPaths.paths,
        directoriesScanned: 0,
        complete: rgPaths.complete,
        notice: rgPaths.complete ? null : 'File index reached a safety limit; some paths may be missing.',
      }
    } else {
    const startedAt = Date.now()
    const queue = ['']
    const paths: WorkspacePathSearchResult['matches'] = []
    let directoriesScanned = 0
    let complete = true
    while (queue.length > 0) {
      if (Date.now() - startedAt > 10000 || directoriesScanned >= 12000 || paths.length >= 50000) { complete = false; break }
      const relativeDirectory = queue.shift()!
      const absoluteDirectory = path.resolve(root, relativeDirectory)
      if (isOutsideWorkspace(root, absoluteDirectory)) continue
      let entries: import('node:fs').Dirent[]
      try { entries = await fs.readdir(absoluteDirectory, { withFileTypes: true }) } catch { continue }
      directoriesScanned += 1
      for (const entry of entries) {
        if (entry.isSymbolicLink() || entry.name === '.env' || entry.name.startsWith('.env.')) continue
        const relativePath = path.posix.join(relativeDirectory.replace(/\\/g, '/'), entry.name)
        if (entry.isDirectory()) {
          if (excluded.has(entry.name.toLowerCase())) continue
          paths.push({ path: relativePath, name: entry.name, type: 'directory' })
          queue.push(relativePath)
        } else if (entry.isFile()) paths.push({ path: relativePath, name: entry.name, type: 'file' })
      }
    }
    const indexNotice = complete ? null : `File index stopped after scanning ${directoriesScanned} folders; some paths may be missing.`
    workspacePathIndex = { workspaceRoot: root, indexedAt: Date.now(), paths, directoriesScanned, complete, notice: indexNotice }
    }
  }
  const indexedPath = workspacePathIndex
  const matches = indexedPath.paths.filter((item) => item.path.toLocaleLowerCase().includes(query) || item.name.toLocaleLowerCase().includes(query))
  matches.sort((left, right) => {
    const rank = (item: WorkspacePathSearchResult['matches'][number]) => item.name.toLocaleLowerCase() === query ? 0 : item.name.toLocaleLowerCase().startsWith(query) ? 1 : 2
    return rank(left) - rank(right) || left.path.localeCompare(right.path)
  })
  return { query: request.query.trim(), matches: matches.slice(0, maxMatches), directoriesScanned: indexedPath.directoriesScanned, complete: indexedPath.complete, notice: indexedPath.notice }
})

// Read a file from the selected workspace
ipcMain.handle(
  'workspace:read-file',
  async (
    _event,
    relativePath: string,
  ): Promise<{ path: string; content: string }> => {
    validateRelativeFilePath(relativePath)

    const realFilePath = await resolveWorkspaceFile(relativePath)
    const fileStats = await fs.stat(realFilePath)

    if (!fileStats.isFile()) {
      throw new Error('The selected path is not a file.')
    }

    if (fileStats.size > MAX_FILE_SIZE) {
      throw new Error('File is too large. Maximum supported size is 5 MB.')
    }

    const fileBuffer = await fs.readFile(realFilePath)

    if (fileBuffer.includes(0)) {
      throw new Error('Binary files cannot be opened in the text editor.')
    }

    return {
      path: relativePath,
      content: fileBuffer.toString('utf-8'),
    }
  },
)

// Read an exact line range from a file in the currently selected workspace.
// Line numbers are added by the main process so the model cannot invent them.
ipcMain.handle(
  'workspace:read-file-range',
  async (
    event,
    relativePath: unknown,
    startLine: unknown,
    endLine: unknown,
  ): Promise<{
    path: string
    sizeBytes: number
    totalLines: number
    startLine: number
    endLine: number
    content: string
  }> => {
    assertAuthorizedMainFrame(event)
    validateRelativeFilePath(relativePath)

    if (!Number.isSafeInteger(startLine) || (startLine as number) < 1) {
      throw new Error('The starting line must be a positive integer.')
    }
    if (!Number.isSafeInteger(endLine) || (endLine as number) < (startLine as number)) {
      throw new Error('The ending line must be an integer greater than or equal to the starting line.')
    }

    const requestedStart = startLine as number
    const requestedEnd = endLine as number
    if (requestedEnd - requestedStart > 399) {
      throw new Error('A single file read is limited to 400 lines. Request a smaller range.')
    }

    const realFilePath = await resolveWorkspaceFile(relativePath)
    const fileStats = await fs.stat(realFilePath)
    if (!fileStats.isFile()) {
      throw new Error('The selected path is not a file.')
    }
    if (fileStats.size > MAX_FILE_SIZE) {
      throw new Error('File is too large. Maximum supported size is 5 MB.')
    }

    const fileBuffer = await fs.readFile(realFilePath)
    if (fileBuffer.includes(0)) {
      throw new Error('Binary files cannot be read as text.')
    }

    const fileContent = fileBuffer.toString('utf-8')
    const lines = fileContent.split(/\r\n|\n|\r/)
    if (requestedStart > lines.length) {
      throw new Error(`Requested starting line ${requestedStart} is beyond the end of the file (${lines.length} lines).`)
    }

    const actualEnd = Math.min(requestedEnd, lines.length)
    const numberedContent = lines
      .slice(requestedStart - 1, actualEnd)
      .map((line, index) => `${requestedStart + index}\t${line}`)
      .join('\n')

    return {
      path: relativePath,
      sizeBytes: fileStats.size,
      totalLines: lines.length,
      startLine: requestedStart,
      endLine: actualEnd,
      content: numberedContent,
    }
  },
)

// Save a file inside the selected workspace
ipcMain.handle(
  'workspace:save-file',
  async (
    _event,
    relativePath: string,
    content: string,
  ): Promise<{ path: string; bytesWritten: number }> => {
    if (projectTestRunActive) {
      throw new Error('A project test is running. Wait for it to finish before saving workspace files.')
    }

    validateRelativeFilePath(relativePath)

    if (typeof content !== 'string') {
      throw new Error('Invalid file content.')
    }

    if (content.includes('\0')) {
      throw new Error('Binary content cannot be saved in the text editor.')
    }

    const contentSize = Buffer.byteLength(content, 'utf-8')

    if (contentSize > MAX_FILE_SIZE) {
      throw new Error('File is too large. Maximum supported size is 5 MB.')
    }

    const realFilePath = await resolveWorkspaceFile(relativePath)
    const fileStats = await fs.stat(realFilePath)

    if (!fileStats.isFile()) {
      throw new Error('The selected path is not a file.')
    }

    await fs.writeFile(realFilePath, content, {
      encoding: 'utf-8',
    })

    return {
      path: relativePath,
      bytesWritten: contentSize,
    }
  },
)


function assertAuthorizedMainFrame(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): void {
  if (
    !mainWindow ||
    event.sender !== mainWindow.webContents ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new Error('Unauthorized IPC request.')
  }
}

function disposeCodexClient(): void {
  const client = codexClient
  codexClient = null
  codexAuthMethod = null
  codexThreadId = null
  activeCodexStream = null
  if (client) {
    void client.dispose()
  }
}

ipcMain.handle('codex:connect', async (event) => {
  assertAuthorizedMainFrame(event)

  if (!workspaceRoot) {
    throw new Error('Open a workspace before connecting Codex.')
  }

  if (codexClient) {
    return {
      connected: true,
      authMethod: codexAuthMethod,
    }
  }

  const client = new CodexAppServerClient(
    { cwd: workspaceRoot },
    {
      onTextDelta: (delta) => {
        const active = activeCodexStream
        if (active && !active.sender.isDestroyed()) {
          sendToRenderer(active.sender, 'codex:stream:delta', {
            requestId: active.requestId,
            delta,
          })
        }
      },
      onError: (error) => {
        const active = activeCodexStream
        if (active && !active.sender.isDestroyed()) {
          sendToRenderer(active.sender, 'codex:stream:error', {
            requestId: active.requestId,
            error: error.message,
          })
        }
      },
      onFatalError: (error) => {
        // Ignore callbacks from an obsolete client so it cannot clear a newer connection.
        if (codexClient !== client) return

        codexClient = null
        codexAuthMethod = null
        codexThreadId = null

        const active = activeCodexStream
        activeCodexStream = null

        if (active && !active.sender.isDestroyed()) {
          sendToRenderer(active.sender, 'codex:stream:error', {
            requestId: active.requestId,
            error: error.message,
          })
        }

        // The renderer uses this event to reset its connected/thread UI state.
        if (mainWindow && !mainWindow.isDestroyed()) {
          sendToRenderer(mainWindow.webContents, 'codex:connection-lost', {
            error: error.message,
          })
        }

        void client.dispose()
      },
    },
  )

  codexClient = client

  try {
    const auth = await client.connect()
    codexAuthMethod = auth.authMethod
    return {
      connected: true,
      authMethod: codexAuthMethod,
    }
  } catch (error) {
    if (codexClient === client) {
      codexClient = null
      codexAuthMethod = null
    }
    await client.dispose()
    throw error
  }
})

ipcMain.handle('codex:start-read-only-thread', async (event) => {
  assertAuthorizedMainFrame(event)

  if (!codexClient) {
    throw new Error('Connect Codex before starting a thread.')
  }

  const thread = await codexClient.startReadOnlyThread()
  codexThreadId = thread.id
  return thread
})

ipcMain.on('codex:send-stream', (event, requestId: unknown, message: unknown) => {
  try {
    assertAuthorizedMainFrame(event)
  } catch {
    return
  }

  if (!isValidRequestId(requestId)) {
    sendToRenderer(event.sender, 'codex:stream:error', {
      requestId: null,
      error: 'Invalid Codex request ID.',
    })
    return
  }

  if (typeof message !== 'string' || !message.trim() || message.length > MAX_MESSAGE_SIZE) {
    sendToRenderer(event.sender, 'codex:stream:error', {
      requestId,
      error: 'Codex message must contain 1–1,048,576 characters.',
    })
    return
  }

  if (!codexClient || !codexThreadId) {
    sendToRenderer(event.sender, 'codex:stream:error', {
      requestId,
      error: 'Connect Codex and start a read-only thread first.',
    })
    return
  }

  if (activeCodexStream) {
    sendToRenderer(event.sender, 'codex:stream:error', {
      requestId,
      error: 'A Codex request is already running.',
    })
    return
  }

  const active: ActiveCodexStream = { requestId, sender: event.sender }
  activeCodexStream = active

  void codexClient.sendMessage(message).then(
    (result) => {
      if (activeCodexStream !== active) return
      sendToRenderer(active.sender, 'codex:stream:done', {
        requestId,
        response: result.content,
        threadId: result.threadId,
      })
    },
    (error) => {
      if (activeCodexStream !== active) return
      sendToRenderer(active.sender, 'codex:stream:error', {
        requestId,
        error: error instanceof Error ? error.message : 'Codex request failed.',
      })
    },
  ).finally(() => {
    if (activeCodexStream === active) {
      activeCodexStream = null
    }
  })
})

ipcMain.on('codex:cancel-stream', (event, requestId: unknown) => {
  try {
    assertAuthorizedMainFrame(event)
  } catch {
    return
  }

  if (
    !isValidRequestId(requestId) ||
    !activeCodexStream ||
    activeCodexStream.requestId !== requestId ||
    activeCodexStream.sender.id !== event.sender.id ||
    !codexClient
  ) {
    return
  }

  void codexClient.interrupt().catch((error) => {
    sendToRenderer(event.sender, 'codex:stream:error', {
      requestId,
      error: error instanceof Error ? error.message : 'Unable to interrupt Codex.',
    })
  })
})

ipcMain.handle('codex:disconnect', async (event) => {
  assertAuthorizedMainFrame(event)
  disposeCodexClient()
  return { connected: false }
})

// Ollama runtime controls. All operations are serialized in the main process.
ipcMain.handle('ollama:get-status', async (event) => {
  assertAuthorizedMainFrame(event)
  return getOllamaStatus()
})

ipcMain.handle('ollama:get-models', async (event) => {
  assertAuthorizedMainFrame(event)
  return getOllamaModels()
})

ipcMain.handle('ollama:get-running-models', async (event) => {
  assertAuthorizedMainFrame(event)
  return getOllamaRunningModels()
})

ipcMain.handle('ollama:switch-model', async (event, model: unknown) => {
  assertAuthorizedMainFrame(event)
  if (typeof model !== 'string' || !model.trim() || model.length > 256) throw new Error('Invalid Ollama model name.')
  if (ollamaKillSwitchActive) throw new Error('The local model kill switch is active.')
  if (activeOllamaStreams.size > 0) throw new Error('Stop the active local generation before switching models.')
  return withOllamaRuntimeLock(async () => {
    if (ollamaKillSwitchActive) throw new Error('The local model kill switch is active.')
    const installed = await getOllamaModels()
    if (!installed.some((item) => item.name === model || item.model === model)) throw new Error(`Model is not installed in Ollama: ${model}`)
    const unloadedModels = await ensureOnlyOllamaModelLoaded(model)
    return { activeModel: model, unloadedModels }
  })
})

ipcMain.handle('ollama:kill-all', async (event) => {
  assertAuthorizedMainFrame(event)
  if (ollamaKillSwitchPromise) return ollamaKillSwitchPromise
  ollamaKillSwitchActive = true
  for (const stream of activeOllamaStreams.values()) stream.controller.abort()
  ollamaKillSwitchPromise = withOllamaRuntimeLock(async () => {
    // Wait for active stream handlers to finish before unloading runners.
    for (let attempt = 0; activeOllamaStreams.size > 0 && attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (activeOllamaStreams.size > 0) throw new Error('Timed out waiting for local generation to stop.')
    const running = await getOllamaRunningModels()
    const unloadedModels = running.map((item) => item.name || item.model || '').filter(Boolean)
    for (const name of unloadedModels) await unloadOllamaModel(name)
    await waitForOllamaModels([])
    return { stopped: true as const, unloadedModels }
  }).finally(() => {
    ollamaKillSwitchActive = false
    ollamaKillSwitchPromise = null
  })
  return ollamaKillSwitchPromise
})

ipcMain.handle('ollama:chat', async (event, model: unknown, messages: unknown) => {
  assertAuthorizedMainFrame(event)
  validateChatInput(model, messages)
  if (ollamaKillSwitchActive) throw new Error('Local models are shutting down.')
  if (activeOllamaStreams.size > 0) throw new Error('A local generation is already running.')
  return withOllamaRuntimeLock(async () => {
    if (ollamaKillSwitchActive) throw new Error('Local models are shutting down.')
    await ensureOnlyOllamaModelLoaded(model)
    return sendOllamaMessage(model, messages as OllamaMessage[])
  })
})

ipcMain.on('ollama:chat-stream', (event, requestId: unknown, model: unknown, messages: unknown) => {
  try { assertAuthorizedMainFrame(event) } catch { return }
  const reject = (error: string) => sendToRenderer(event.sender, 'ollama:chat-stream:error', { requestId: isValidRequestId(requestId) ? requestId : null, error })
  if (!isValidRequestId(requestId)) return reject('Invalid streaming request ID.')
  if (ollamaKillSwitchActive || ollamaRuntimePending > 0) return reject('The local model runtime is busy. Try again after the current operation finishes.')
  if (activeOllamaStreams.size > 0) return reject('Only one local generation can run at a time.')
  try { validateChatInput(model, messages) } catch (error) { return reject(error instanceof Error ? error.message : 'Invalid chat request.') }

  const streamKey = getStreamKey(event.sender.id, requestId)
  const controller = new AbortController()
  const sender = event.sender
  const handleSenderDestroyed = () => controller.abort()
  sender.once('destroyed', handleSenderDestroyed)
  const active: ActiveOllamaStream = { controller, senderId: sender.id, completion: Promise.resolve() }
  activeOllamaStreams.set(streamKey, active)
  active.completion = (async () => {
    try {
      await withOllamaRuntimeLock(async () => {
        if (ollamaKillSwitchActive || controller.signal.aborted) throw new DOMException('Generation was cancelled.', 'AbortError')
        await ensureOnlyOllamaModelLoaded(model)
        if (ollamaKillSwitchActive || controller.signal.aborted) throw new DOMException('Generation was cancelled.', 'AbortError')
        const response = await sendOllamaMessageStream(model, messages as OllamaMessage[], (token) => {
          sendToRenderer(sender, 'ollama:chat-stream:token', { requestId, token })
        }, controller.signal)
        if (!controller.signal.aborted) sendToRenderer(sender, 'ollama:chat-stream:done', { requestId, response })
      })
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        sendToRenderer(sender, 'ollama:chat-stream:cancelled', { requestId })
      } else {
        sendToRenderer(sender, 'ollama:chat-stream:error', { requestId, error: error instanceof Error ? error.message : 'Ollama streaming request failed.' })
      }
    } finally {
      sender.removeListener('destroyed', handleSenderDestroyed)
      if (activeOllamaStreams.get(streamKey) === active) activeOllamaStreams.delete(streamKey)
    }
  })()
})

ipcMain.on('ollama:chat-cancel', (event, requestId: unknown) => {
  try { assertAuthorizedMainFrame(event) } catch { return }
  if (!isValidRequestId(requestId)) return
  const stream = activeOllamaStreams.get(getStreamKey(event.sender.id, requestId))
  stream?.controller.abort()
})

// Abort active streams when their renderer is destroyed
app.on('web-contents-created', (_event, contents) => {
  contents.once('destroyed', () => {
    for (const stream of activeOllamaStreams.values()) {
      if (stream.senderId === contents.id) {
        stream.controller.abort()
      }
    }

    if (activeCodexStream?.sender.id === contents.id) {
      disposeCodexClient()
    }
    for (const task of activeAiderTasks.values()) {
      if (task.sender.id === contents.id) task.process.kill()
    }
  })
})

app.whenReady().then(() => {
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  disposeCodexClient()
  for (const task of activeAiderTasks.values()) task.process.kill()
})
