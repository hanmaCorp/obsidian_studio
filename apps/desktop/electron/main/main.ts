
import { app, BrowserWindow, WebContentsView, dialog, ipcMain } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { builtinModules } from 'node:module'
import fs from 'node:fs/promises'
import path from 'node:path'
import * as ts from 'typescript'
import { fileURLToPath } from 'node:url'

import {
  getOllamaStatus,
  getOllamaModels,
  sendOllamaMessage,
  sendOllamaMessageStream,
  type OllamaMessage,
} from './ollamaClient.js'
import {
  getExecutionFlowFocusRanges,
  isExecutionFlowEventListener,
} from './projectContextStageCoverage.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const isDev = !app.isPackaged

let workspaceRoot: string | null = null
let mainWindow: BrowserWindow | null = null
let chatgptView: WebContentsView | null = null
let chatgptLoaded = false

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
const stagedHandoffPackages = new Map<string, StagedHandoffPackage>()
const applyingHandoffPackages = new Set<string>()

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

async function scanProjectWorkspace(): Promise<ProjectIntelligenceScanResult> {
  if (!workspaceRoot) throw new Error('Open a workspace before scanning the project.')
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try scanning again after it finishes.')
  }

  const realRoot = await fs.realpath(workspaceRoot)
  const rootStats = await fs.stat(realRoot)
  if (!rootStats.isDirectory()) throw new Error('The selected workspace is not a directory.')

  const startedAt = Date.now()
  const files: ProjectFileInventoryEntry[] = []
  let directoriesScanned = 0
  let totalBytes = 0
  let skippedDirectories = 0
  let skippedFiles = 0
  let complete = true
  const walk = async (absoluteDirectory: string, relativeDirectory: string, depth: number, inheritedRules: GitIgnoreRule[]): Promise<void> => {
    if (Date.now() - startedAt > PROJECT_SCAN_TIMEOUT_MS || files.length >= PROJECT_SCAN_MAX_FILES) {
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
      if (Date.now() - startedAt > PROJECT_SCAN_TIMEOUT_MS || files.length >= PROJECT_SCAN_MAX_FILES) {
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
        if (PROJECT_SCAN_EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase()) || isIgnoredByGitRules(relativePath, true, localRules)) {
          skippedDirectories += 1
          continue
        }
        if (depth >= PROJECT_SCAN_MAX_DEPTH) {
          skippedDirectories += 1
          complete = false
          continue
        }
        await walk(path.join(absoluteDirectory, entry.name), relativePath, depth + 1, localRules)
        if (!complete && (Date.now() - startedAt > PROJECT_SCAN_TIMEOUT_MS || files.length >= PROJECT_SCAN_MAX_FILES)) return
        continue
      }
      if (!entry.isFile() || isIgnoredByGitRules(relativePath, false, localRules)) {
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

  await walk(realRoot, '', 0, [])
  return {
    workspaceRoot: realRoot,
    scannedAt: Date.now(),
    complete,
    files,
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
    chatgptView = null
    chatgptLoaded = false
    mainWindow = null
  })
}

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
const PROJECT_CONTEXT_DEFAULT_EXCERPT_CHARACTERS = 20_000
const PROJECT_CONTEXT_DEFAULT_TOTAL_CHARACTERS = 50_000
const PROJECT_CONTEXT_HARD_MAX_FILES = 30
const PROJECT_CONTEXT_HARD_MAX_SYMBOLS = 100
const PROJECT_CONTEXT_HARD_MAX_MEMORIES = 30
const PROJECT_CONTEXT_HARD_MAX_EXCERPT_CHARACTERS = 20_000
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

function getProjectContextTokens(query: string): string[] {
  return [...new Set(
    query.toLowerCase().match(/[a-z0-9_.$/-]{2,}/g) ?? [],
  )].slice(0, 80)
}

function scoreProjectContextText(
  value: string,
  tokens: string[],
): number {
  const normalized = value.toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (!normalized.includes(token)) continue
    score += normalized === token ? 8 : 3
  }
  return score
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

function getProjectContextReason(score: number, label: string): string {
  return score >= 8
    ? `Strong match for task terms in ${label}.`
    : `Related to task terms in ${label}.`
}

function getProjectContextFilePenalty(relativePath: string): number {
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase()
  const fileName = normalized.split('/').pop() ?? normalized
  const configurationNames = new Set([
    '.gitignore', '.gitattributes', '.gitmodules', '.npmignore',
    '.vscodeignore', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'bun.lockb', 'bun.lock', 'tsconfig.json',
    'vite.config.ts', 'eslint.config.js', 'eslint.config.mjs',
  ])
  if (configurationNames.has(fileName)) return 7
  if (fileName.endsWith('.lock') || fileName.endsWith('.map') ||
      fileName.endsWith('.min.js') || fileName.endsWith('.min.css')) return 8
  if (fileName.startsWith('.') && !['.env.example', '.env.sample'].includes(fileName)) return 4
  return 0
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

interface ProjectExecutionCall {
  name: string
  line: number
}

interface ProjectExecutionFunction {
  id: string
  name: string
  path: string
  line: number
  endLine: number
  exported: boolean
  bodyText: string
  calls: ProjectExecutionCall[]
}

interface ProjectExecutionFlowResult {
  functions: ProjectExecutionFunction[]
  scoresByFunctionId: Map<string, number>
  depthByFunctionId: Map<string, number>
  pathsByFile: Map<string, number>
}

function splitProjectIdentifier(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length >= 2)
}

function getProjectExecutionFunctionName(node: ts.Node, sourceFile: ts.SourceFile): string | null {
  if (ts.isFunctionDeclaration(node)) return node.name?.text ?? null
  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return node.name.getText(sourceFile).replace(/^['"]|['"]$/g, '')
  }
  if (ts.isConstructorDeclaration(node)) return 'constructor'
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent && ts.isVariableDeclaration(node.parent)) {
    return getProjectSymbolName(node.parent.name)
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
      return `${parent.expression.name.text}@${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`
    }
    return `callback@${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`
  }
  return null
}

function getProjectExecutionCallName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression && ts.isStringLiteral(expression.argumentExpression)) {
    return expression.argumentExpression.text
  }
  return null
}

function collectProjectExecutionFunctions(
  relativePath: string,
  content: string,
): ProjectExecutionFunction[] {
  const extension = path.extname(relativePath).toLowerCase()
  const scriptKind = extension === '.tsx'
    ? ts.ScriptKind.TSX
    : extension === '.jsx'
      ? ts.ScriptKind.JSX
      : ['.js', '.mjs', '.cjs'].includes(extension)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(relativePath, content, ts.ScriptTarget.Latest, true, scriptKind)
  const functions: ProjectExecutionFunction[] = []

  const visit = (node: ts.Node): void => {
    const isFunction = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    if (isFunction && (node as ts.FunctionLikeDeclaration).body) {
      const functionNode = node as ts.FunctionLikeDeclaration
      const name = getProjectExecutionFunctionName(node, sourceFile)
      if (name) {
        const calls: ProjectExecutionCall[] = []
        const collectCalls = (child: ts.Node): void => {
          if (child !== functionNode.body && (
            ts.isFunctionDeclaration(child) || ts.isMethodDeclaration(child) ||
            ts.isArrowFunction(child) || ts.isFunctionExpression(child)
          )) return
          if (ts.isCallExpression(child)) {
            const callName = getProjectExecutionCallName(child.expression)
            if (callName) {
              calls.push({
                name: callName,
                line: sourceFile.getLineAndCharacterOfPosition(child.getStart(sourceFile)).line + 1,
              })
            }
          }
          ts.forEachChild(child, collectCalls)
        }
        collectCalls(functionNode.body!)
        const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1
        functions.push({
          id: `${relativePath}#${name}@${start}`,
          name,
          path: relativePath,
          line: start,
          endLine: end,
          exported: hasExportModifier(node) || (ts.isVariableDeclaration(node.parent) && hasExportModifier(node.parent.parent.parent)),
          bodyText: functionNode.body!.getText(sourceFile),
          calls,
        })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return functions
}

async function buildProjectExecutionFlow(
  inventory: ProjectIntelligenceScanResult,
  symbolIndex: ProjectSymbolIndexResult,
  dependencyGraph: ProjectDependencyGraphResult | null,
  query: string,
  tokens: string[],
): Promise<ProjectExecutionFlowResult> {
  const supportedExtensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
  const candidates = inventory.files
    .filter((file) => supportedExtensions.has(file.extension.toLowerCase()) && file.sizeBytes <= PROJECT_CONTEXT_SOURCE_FILE_MAX_BYTES)
    .slice(0, 1_000)
  const functions: ProjectExecutionFunction[] = []
  let bytesRead = 0
  const maxBytes = 8 * 1024 * 1024
  const startedAt = Date.now()

  for (const file of candidates) {
    if (Date.now() - startedAt > 8_000 || bytesRead >= maxBytes) break
    try {
      const source = await readProjectContextSourceFile(inventory.workspaceRoot, file.path)
      if (!source || bytesRead + source.sizeBytes > maxBytes) continue
      bytesRead += source.sizeBytes
      functions.push(...collectProjectExecutionFunctions(file.path, source.content))
      if (functions.length >= 12_000) break
    } catch {
      // A source file that fails the existing safe-read checks is simply omitted.
    }
  }

  const byName = new Map<string, ProjectExecutionFunction[]>()
  for (const fn of functions) {
    const name = fn.name.toLowerCase()
    const named = byName.get(name) ?? []
    named.push(fn)
    byName.set(name, named)
  }

  const dependencyTargets = new Map<string, string[]>()
  if (dependencyGraph) {
    const nodes = new Map(dependencyGraph.nodes.map((node) => [node.id, node]))
    for (const edge of dependencyGraph.edges) {
      const sourcePath = nodes.get(edge.source)?.path
      const targetPath = nodes.get(edge.target)?.path
      if (!sourcePath || !targetPath) continue
      const key = `${sourcePath}::${edge.moduleSpecifier}`
      const values = dependencyTargets.get(key) ?? []
      values.push(targetPath)
      dependencyTargets.set(key, values)
    }
  }

  const importsByFile = new Map<string, ProjectImportEntry[]>()
  for (const entry of symbolIndex.imports) {
    const values = importsByFile.get(entry.path) ?? []
    values.push(entry)
    importsByFile.set(entry.path, values)
  }

  const adjacency = new Map<string, Array<{ target: string; callLine: number }>>()
  for (const caller of functions) {
    const edges: Array<{ target: string; callLine: number }> = []
    const imports = importsByFile.get(caller.path) ?? []
    for (const call of caller.calls) {
      const sameFile = (byName.get(call.name.toLowerCase()) ?? []).filter((candidate) => candidate.path === caller.path)
      let targets = sameFile
      if (targets.length === 0) {
        const imported = imports.find((entry) => entry.names.some((item) => {
          const pieces = item.split(/\s+as\s+/i)
          return (pieces[1] ?? pieces[0]).replace(/^\*\s+as\s+/i, '') === call.name
        }))
        if (imported) {
          const targetPaths = dependencyTargets.get(`${caller.path}::${imported.moduleSpecifier}`) ?? []
          const originalName = imported.names.find((item) => {
            const pieces = item.split(/\s+as\s+/i)
            return (pieces[1] ?? pieces[0]).replace(/^\*\s+as\s+/i, '') === call.name
          })?.split(/\s+as\s+/i)[0] ?? call.name
          targets = (byName.get(originalName.toLowerCase()) ?? []).filter((candidate) =>
            targetPaths.includes(candidate.path) && candidate.exported,
          )
        }
      }
      if (targets.length === 1) edges.push({ target: targets[0].id, callLine: call.line })
    }
    adjacency.set(caller.id, edges)
  }

  // Webview-to-extension messages cross an event boundary rather than a direct
  // function call. Link matching command names conservatively when both sides
  // are visible in source: postMessage sender and switch/case receiver.
  const messageSenders = functions.filter((fn) => /postMessage/i.test(fn.bodyText))
  const messageReceivers = functions.filter((fn) =>
    /case\s*['"](?:[A-Za-z]+Message|[A-Za-z]+Request)['"]|(?:\.command|\[['"]command['"]\])\s*={2,3}\s*['"](?:[A-Za-z]+Message|[A-Za-z]+Request)['"]/.test(fn.bodyText),
  )
  for (const sender of messageSenders) {
    const commands = [...sender.bodyText.matchAll(/command\s*:\s*['"]([^'"]+)['"]/g)].map((match) => match[1])
    if (commands.length === 0) continue
    for (const receiver of messageReceivers) {
      if (sender.id === receiver.id) continue
      if (!commands.some((command) => receiver.bodyText.includes(`'${command}'`) || receiver.bodyText.includes(`"${command}"`))) continue
      // Preserve the real sender -> receiver direction, and add a reverse
      // retrieval edge so a query seeded by the receiver can recover the
      // originating webview function as part of the same message flow.
      const senderEdges = adjacency.get(sender.id) ?? []
      if (!senderEdges.some((edge) => edge.target === receiver.id)) {
        senderEdges.push({ target: receiver.id, callLine: sender.line })
      }
      adjacency.set(sender.id, senderEdges)

      const receiverEdges = adjacency.get(receiver.id) ?? []
      if (!receiverEdges.some((edge) => edge.target === sender.id)) {
        receiverEdges.push({ target: sender.id, callLine: sender.line })
      }
      adjacency.set(receiver.id, receiverEdges)
    }
  }

  const queryWords = new Set(tokens.flatMap(splitProjectIdentifier))
  const flowIntent = /\b(prompt|message|chat|request|response|stream|send|receive|return|call|flow|trace|data)\b/i.test(query)
  const scoresByFunctionId = new Map<string, number>()
  const depthByFunctionId = new Map<string, number>()
  const queue: Array<{ id: string; depth: number }> = []

  for (const fn of functions) {
    const nameWords = splitProjectIdentifier(fn.name)
    const bodyWords = splitProjectIdentifier(fn.bodyText.slice(0, 20_000))
    const nameMatches = nameWords.filter((word) => queryWords.has(word)).length
    const bodyMatches = [...new Set(bodyWords)].filter((word) => queryWords.has(word)).length
    const semanticNameBoost = flowIntent && /^(handle|send|receive|stream|chat|message|prompt|request|response|on|process|dispatch)/i.test(fn.name) ? 2 : 0
    const flowMarkerBoost = flowIntent && /onDidReceiveMessage|handleWebviewMessage|streamOllamaChat|sendMessage|postMessage/i.test(`${fn.name} ${fn.bodyText.slice(0, 8_000)}`) ? 8 : 0
    const score = nameMatches * 5 + Math.min(bodyMatches, 12) + semanticNameBoost + flowMarkerBoost

    // Seed execution paths only from meaningful function-name matches or
    // explicit message/streaming flow markers. Body-text overlap remains
    // supporting evidence for ranking, but cannot independently promote a
    // function into the execution graph.
    const isStrongNameMatch = nameMatches >= 2
    const isSemanticNameMatch = nameMatches >= 1 && semanticNameBoost > 0
    const hasExplicitFlowMarker = flowMarkerBoost > 0

    if (isStrongNameMatch || isSemanticNameMatch || hasExplicitFlowMarker) {
      scoresByFunctionId.set(fn.id, score)
      depthByFunctionId.set(fn.id, 0)
      queue.push({ id: fn.id, depth: 0 })
    }
  }

  const functionById = new Map(functions.map((fn) => [fn.id, fn]))
  let visitedEdges = 0
  while (queue.length && visitedEdges < 5_000) {
    const current = queue.shift()!
    if (current.depth >= 5) continue
    for (const edge of adjacency.get(current.id) ?? []) {
      visitedEdges += 1
      const nextDepth = current.depth + 1
      const nextScore = Math.max(1, (scoresByFunctionId.get(current.id) ?? 0) - nextDepth * 2 + 5)
      const previousDepth = depthByFunctionId.get(edge.target)
      if (previousDepth !== undefined && previousDepth <= nextDepth) continue
      depthByFunctionId.set(edge.target, nextDepth)
      scoresByFunctionId.set(edge.target, Math.max(scoresByFunctionId.get(edge.target) ?? 0, nextScore))
      queue.push({ id: edge.target, depth: nextDepth })
    }
  }

  const pathsByFile = new Map<string, number>()
  for (const [id, score] of scoresByFunctionId) {
    const fn = functionById.get(id)
    if (!fn) continue
    pathsByFile.set(fn.path, Math.max(pathsByFile.get(fn.path) ?? 0, score))
  }

  return { functions, scoresByFunctionId, depthByFunctionId, pathsByFile }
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
): ProjectContextSourceExcerpt | null {
  const lines = content.split(/\r?\n/)
  if (lines.length === 0 || maxCharacters <= 0) return null

  // Prefer a function already identified by execution-flow analysis over an
  // incidental keyword match elsewhere in the same file.
  const preferredRange = [...preferredFunctionRanges]
    .filter((range) => range.startLine >= 1 && range.endLine >= range.startLine && range.startLine <= lines.length)
    // Prefer the closest functions in the resolved execution flow before
    // considering raw relevance scores. A downstream helper such as model
    // discovery must not outrank the message receiver or streaming handler.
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

    // If the function is too large, retain its declaration and the earliest
    // body lines rather than switching to an unrelated keyword hit.
    let excerpt = ''
    let end = rangeStart
    while (end < rangeEnd) {
      const next = excerpt ? `${excerpt}\n${lines[end]}` : lines[end]
      if (next.length > maxCharacters) break
      excerpt = next
      end += 1
    }
    if (excerpt.trim()) {
      return {
        path: relativePath,
        startLine: rangeStart + 1,
        endLine: end,
        content: excerpt,
        reason: 'Contains the beginning of a relevant function on the statically resolved execution path; excerpt limited by the context budget.',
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
  let best = lineScores.reduce((bestLine, current) =>
    current.score > bestLine.score ? current : bestLine,
  )
  if (best.score <= 0) best = { index: 0, score: 0 }

  const contextRadius = 12
  let start = Math.max(0, best.index - contextRadius)
  let end = Math.min(lines.length, best.index + contextRadius + 1)
  let excerpt = lines.slice(start, end).join('\n')

  if (excerpt.length > maxCharacters) {
    const centerLine = best.index
    start = centerLine
    end = centerLine + 1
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

async function retrieveProjectContext(
  request: ProjectContextRetrievalRequest,
): Promise<ProjectContextPackage> {
  if (!workspaceRoot) throw new Error('Open a workspace before retrieving project context.')
  if (projectTestRunActive || applyingHandoffPackages.size > 0) {
    throw new Error('Another workspace operation is in progress. Try context retrieval again after it finishes.')
  }

  const query = request.query.trim()
  const tokens = getProjectContextTokens(query)
  if (tokens.length === 0) {
    throw new Error('The task description needs at least one searchable word or identifier.')
  }

  const maxFiles = request.maxFiles ?? PROJECT_CONTEXT_DEFAULT_MAX_FILES
  const maxSymbols = request.maxSymbols ?? PROJECT_CONTEXT_DEFAULT_MAX_SYMBOLS
  const maxMemories = request.maxMemories ?? PROJECT_CONTEXT_DEFAULT_MAX_MEMORIES
  const maxExcerptCharacters = request.maxSourceExcerptCharacters ?? PROJECT_CONTEXT_DEFAULT_EXCERPT_CHARACTERS
  const maxTotalCharacters = request.maxTotalCharacters ?? PROJECT_CONTEXT_DEFAULT_TOTAL_CHARACTERS
  const includeDependencies = request.includeDependencies !== false
  const includeMemories = request.includeMemories !== false
  const includeSourceExcerpts = request.includeSourceExcerpts !== false

  const inventory = await scanProjectWorkspace()
  const symbolIndex = await buildProjectSymbolIndex(inventory)
  const dependencyGraph = includeDependencies
    ? await buildProjectDependencyGraph(inventory, symbolIndex)
    : null
  const realRoot = inventory.workspaceRoot
  const warnings: ProjectContextRetrievalWarning[] = []
  const executionFlow = await buildProjectExecutionFlow(inventory, symbolIndex, dependencyGraph, query, tokens)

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
      const pathScore = scoreProjectContextText(file.path, tokens)
      const nameScore = scoreProjectContextText(file.name, tokens) * 2
      const matchingSymbols = (symbolsByPath.get(file.path) ?? []).filter((symbol) =>
        scoreProjectContextText(`${symbol.name} ${symbol.containerName ?? ''} ${symbol.detail ?? ''}`, tokens) > 0,
      )
      const symbolScore = matchingSymbols.reduce((total, symbol) =>
        total + scoreProjectContextText(`${symbol.name} ${symbol.containerName ?? ''} ${symbol.detail ?? ''}`, tokens)
          * (2 + getProjectContextSymbolWeight(symbol.kind)),
      0)
      const dependencyBoost = Math.min(dependencyTouchesByPath.get(file.path) ?? 0, 4)
      const executionBoost = Math.min(executionFlow.pathsByFile.get(file.path) ?? 0, 30)
      const configurationPenalty = getProjectContextFilePenalty(file.path)
      const score = Math.max(0, pathScore + nameScore + symbolScore + dependencyBoost + executionBoost - configurationPenalty)
      return {
        file,
        score,
        reason: score > 0
          ? `${getProjectContextReason(score, 'file names, paths, and implementation symbols')}${executionBoost > 0 ? ' Contains a function on a statically resolved execution path.' : ''}${dependencyBoost > 0 ? ' Dependency-connected file.' : ''}${configurationPenalty > 0 ? ' Configuration-file ranking penalty applied.' : ''}`
          : '',
      }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
    .slice(0, maxFiles)

  const scoredSymbols: ScoredProjectContextSymbol[] = symbolIndex.symbols
    .map((symbol) => {
      const nameScore = scoreProjectContextText(symbol.name, tokens) * 3
      const detailScore = scoreProjectContextText(`${symbol.containerName ?? ''} ${symbol.detail ?? ''} ${symbol.path}`, tokens)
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
      const titleScore = scoreProjectContextText(record.title, tokens) * 3
      const contentScore = scoreProjectContextText(record.content, tokens)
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

    // Collect candidates before extracting anything. The previous greedy loop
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
        const directCalleeRanges = fileExecutionFunctions
          .filter((fn) => directCalleeNames.has(fn.name.toLowerCase()))
          .map((fn) => ({
            startLine: fn.line,
            endLine: fn.endLine,
            score: executionFlow.scoresByFunctionId.get(fn.id) ?? 0,
            depth: executionFlow.depthByFunctionId.get(fn.id) ?? Number.MAX_SAFE_INTEGER,
          }))
          .sort((a, b) => a.depth - b.depth || b.score - a.score || a.startLine - b.startLine)

        const excerptRanges = preferredFunctionRanges.length > 0
          ? [preferredFunctionRanges[0], ...directCalleeRanges].slice(0, 2)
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
      // When a task explicitly names implementation functions, resolve those
      // identifiers against the indexed function inventory before allocating
      // excerpts. This prevents unrelated high-overlap functions from taking
      // the limited excerpt slots. Keep the ordinary relevance fallback when
      // the query's explicit names cannot be resolved reliably.
      const explicitFunctionNames = [...new Set(
        (query.match(/\b[a-zA-Z_$][a-zA-Z0-9_$]*[A-Z][a-zA-Z0-9_$]*\b/g) ?? [])
          .map((name) => name.toLowerCase()),
      )]
      const resolvedExplicitNames = new Set(
        executionFlow.functions
          .filter((fn) => explicitFunctionNames.includes(fn.name.toLowerCase()))
          .map((fn) => fn.name.toLowerCase()),
      )
      const eventListenerNames = new Set(
        executionFlow.functions
          .filter((fn) => isExecutionFlowEventListener(fn.name, fn.bodyText))
          .map((fn) => fn.name.toLowerCase()),
      )
      const resolvedStageNames = new Set([...resolvedExplicitNames, ...eventListenerNames])
      const hasReliableExplicitTargets = resolvedExplicitNames.size >= 2 || eventListenerNames.size > 0
      const candidatesForAllocation = hasReliableExplicitTargets
        ? excerptCandidates.filter((candidate) => {
            const candidateName = (candidate.functionName ?? '').toLowerCase().split('::')[0]
            return resolvedStageNames.has(candidateName)
          })
        : excerptCandidates

      // Reserve retrieval capacity for the three semantic stages of a
      // request/response flow before allowing ordinary relevance candidates
      // to compete. This prevents two excerpts from the same extension file
      // from occupying all available slots and displacing an event listener.
      const minimumUsefulExcerptBudget = 1_500
      const candidateLimit = Math.max(1, Math.floor(maxExcerptCharacters / minimumUsefulExcerptBudget))
      const explicitNameOrder = new Map(explicitFunctionNames.map((name, index) => [name, index]))
      type ExecutionStage = 'sender' | 'ollama-request' | 'ollama-stream' | 'listener'
      const getCandidateStage = (candidate: typeof excerptCandidates[number]): ExecutionStage | null => {
        const baseName = (candidate.functionName ?? '').toLowerCase().split('::')[0]
        const name = candidate.functionName?.toLowerCase() ?? ''
        if (eventListenerNames.has(baseName)) return 'listener'
        if (/stream.*(ollama|chat)|(ollama|chat).*stream/.test(baseName)) {
          return name.includes('::stream-segment') ? 'ollama-stream' : 'ollama-request'
        }
        if (/handle.*(webview|message)|(webview|message).*handle/.test(baseName)) return 'sender'
        return null
      }
      const getCandidatePriority = (candidate: typeof excerptCandidates[number]): number => {
        const baseName = (candidate.functionName ?? '').toLowerCase().split('::')[0]
        const name = candidate.functionName?.toLowerCase() ?? ''
        const stage = getCandidateStage(candidate)
        // Request setup and streaming are separate contiguous excerpts within
        // one logical Ollama stage; both are reserved before incidental matches.
        if (stage === 'ollama-request') return 2
        if (stage === 'ollama-stream') return 3
        if (hasReliableExplicitTargets && explicitNameOrder.has(baseName)) {
          return explicitNameOrder.get(baseName) ?? Number.MAX_SAFE_INTEGER
        }
        if (stage === 'listener') return explicitFunctionNames.length + 1
        if (stage === 'sender') return 1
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

      // Select one candidate for each stage first. Remaining slots are filled
      // by the normal priority order, without duplicating an already reserved
      // candidate. If the configured budget cannot support three minimum
      // excerpts, preserve the stage order rather than silently dropping the
      // downstream listener.
      const reservedStages: ExecutionStage[] = ['sender', 'ollama-request', 'ollama-stream', 'listener']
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
      const remainingCandidates = prioritizedCandidates.filter((candidate) => {
        const range = candidate.preferredRange
        const key = `${candidate.path.toLowerCase()}:${range?.startLine ?? 0}:${range?.endLine ?? 0}`
        const stage = getCandidateStage(candidate)
        return !reservedKeys.has(key) && !(stage && reservedStageSet.has(stage))
      })
      const excerptCap = 8_000
      const getRequiredRangeCharacters = (candidate: typeof excerptCandidates[number]): number => {
        const range = candidate.preferredRange
        if (!range) return minimumUsefulExcerptBudget
        const candidateLines = candidate.content.split(/\r?\n/)
        const start = Math.max(0, range.startLine - 1)
        const end = Math.min(candidateLines.length, range.endLine)
        return candidateLines.slice(start, end).join('\n').length + candidate.path.length + 64
      }
      // Reserve enough room for each mandatory contiguous segment before
      // admitting optional candidates. This avoids allocating a flat 1,500
      // characters to a function range that needs several thousand characters.
      const reservedAllocations = reservedCandidates.map((candidate) => ({
        budget: Math.min(excerptCap, Math.max(minimumUsefulExcerptBudget, getRequiredRangeCharacters(candidate))),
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
        if (name.includes('focused-branch') && /stream.*(ollama|chat)|(ollama|chat).*stream/.test(name)) return 5
        if (name.includes('focused-branch') && eventListenerNames.has(name.split('::')[0])) return 4.5
        if (name.includes('focused-branch') && /handle.*(webview|message)|(webview|message).*handle/.test(name)) return 4.5
        if (/stream.*(ollama|chat)|(ollama|chat).*stream/.test(name)) return 5
        if (/handle.*(webview|message)|(webview|message).*handle/.test(name)) return 2.25
        if (/^(send|post|dispatch|emit|publish)/.test(name)) return 1.5
        if (filePath.includes('provider') || /^(listmodels|getmodels)$/.test(name)) return 0.75
        return 1
      }

      const allocations = [
        ...reservedAllocations,
        ...selectedCandidates.slice(reservedCandidates.length).map((candidate) => ({
          budget: minimumUsefulExcerptBudget,
          weight: getExcerptWeight(candidate),
        })),
      ]
      let unallocatedBudget = Math.max(0, maxExcerptCharacters - allocations.reduce((sum, allocation) => sum + allocation.budget, 0))

      // Weighted water-filling: distribute remaining characters by role, then
      // redistribute any share that hits the per-excerpt cap.
      while (unallocatedBudget > 0) {
        const eligible = allocations
          .map((allocation, index) => ({ allocation, index }))
          .filter(({ allocation }) => allocation.budget < excerptCap)
        if (eligible.length === 0) break
        const totalWeight = eligible.reduce((sum, item) => sum + item.allocation.weight, 0)
        let distributed = 0
        for (const { allocation } of eligible) {
          const share = Math.max(1, Math.floor(unallocatedBudget * allocation.weight / totalWeight))
          const addition = Math.min(share, excerptCap - allocation.budget, unallocatedBudget - distributed)
          if (addition <= 0) continue
          allocation.budget += addition
          distributed += addition
          if (distributed >= unallocatedBudget) break
        }
        if (distributed <= 0) break
        unallocatedBudget -= distributed
      }

      const emittedExcerptKeys = new Set<string>()
      for (let index = 0; index < selectedCandidates.length; index += 1) {
        const candidate = selectedCandidates[index]
        const excerpt = extractProjectContextExcerpt(
          candidate.path,
          candidate.content,
          tokens,
          allocations[index].budget,
          candidate.symbolLines,
          candidate.preferredRange ? [candidate.preferredRange] : [],
        )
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
    }
  }

  let totalCharacters = 0
  let truncated = false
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

  const budgetedArchitecture = trimByBudget(architecture, (item) => `${item.title}\n${item.content}`)
  const budgetedFiles = trimByBudget(relevantFiles, (item) => `${item.path}\n${item.reason}`)
  const budgetedSymbols = trimByBudget(symbols, (item) => `${item.name}\n${item.path}\n${item.reason}`)
  const budgetedDependencies = trimByBudget(dependencies, (item) => `${item.sourcePath}\n${item.targetPath}\n${item.moduleSpecifier}`)
  const budgetedMemories = trimByBudget(projectMemories, (item) => `${item.title}\n${item.content}`)
  const budgetedExcerpts = trimByBudget(sourceExcerpts, (item) => `${item.path}\n${item.content}`)

  if (truncated) {
    warnings.push({
      code: 'CONTEXT_LIMIT_REACHED',
      message: `The assembled context was trimmed to the ${maxTotalCharacters.toLocaleString()} character budget.`,
    })
  }

  if (relevantFiles.length === 0 && symbols.length === 0 && architecture.length === 0 && projectMemories.length === 0) {
    warnings.push({
      code: 'UNSUPPORTED_QUERY',
      message: 'No indexed files, symbols, or saved memories matched the task terms. Try a more specific identifier or feature name.',
    })
  }

  return {
    workspaceRoot: realRoot,
    query,
    generatedAt: Date.now(),
    retrievalMethod: 'hybrid',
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

  return workspaceRoot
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

// Check Ollama connection
ipcMain.handle('ollama:get-status', async () => {
  return getOllamaStatus()
})

// Retrieve installed Ollama models
ipcMain.handle('ollama:get-models', async () => {
  return getOllamaModels()
})

// Existing non-streaming chat handler
ipcMain.handle(
  'ollama:chat',
  async (
    _event,
    model: unknown,
    messages: unknown,
  ) => {
    validateChatInput(model, messages)

    return sendOllamaMessage(
      model,
      messages as OllamaMessage[],
    )
  },
)

// Start a streaming Ollama chat request
ipcMain.on(
  'ollama:chat-stream',
  (event, requestId: unknown, model: unknown, messages: unknown) => {
    if (!isValidRequestId(requestId)) {
      sendToRenderer(event.sender, 'ollama:chat-stream:error', {
        requestId: null,
        error: 'Invalid streaming request ID.',
      })

      return
    }

    const streamKey = getStreamKey(event.sender.id, requestId)

    if (activeOllamaStreams.has(streamKey)) {
      sendToRenderer(event.sender, 'ollama:chat-stream:error', {
        requestId,
        error: 'A request with this ID is already running.',
      })

      return
    }

    try {
      validateChatInput(model, messages)
    } catch (error) {
      sendToRenderer(event.sender, 'ollama:chat-stream:error', {
        requestId,
        error:
          error instanceof Error
            ? error.message
            : 'Invalid chat request.',
      })

      return
    }

    const controller = new AbortController()
    const sender = event.sender

    const handleSenderDestroyed = () => {
      controller.abort()
    }

    sender.once('destroyed', handleSenderDestroyed)

    activeOllamaStreams.set(streamKey, {
      controller,
      senderId: sender.id,
    })

    void (async () => {
      try {
        const response = await sendOllamaMessageStream(
          model,
          messages as OllamaMessage[],
          (token) => {
            sendToRenderer(sender, 'ollama:chat-stream:token', {
              requestId,
              token,
            })
          },
          controller.signal,
        )

        if (!controller.signal.aborted) {
          sendToRenderer(sender, 'ollama:chat-stream:done', {
            requestId,
            response,
          })
        }
      } catch (error) {
        if (controller.signal.aborted) {
          sendToRenderer(sender, 'ollama:chat-stream:cancelled', {
            requestId,
          })
        } else {
          sendToRenderer(sender, 'ollama:chat-stream:error', {
            requestId,
            error:
              error instanceof Error
                ? error.message
                : 'Ollama streaming request failed.',
          })
        }
      } finally {
        sender.removeListener('destroyed', handleSenderDestroyed)

        const activeStream = activeOllamaStreams.get(streamKey)

        if (activeStream?.controller === controller) {
          activeOllamaStreams.delete(streamKey)
        }
      }
    })()
  },
)

// Cancel a specific streaming Ollama request
ipcMain.on(
  'ollama:chat-cancel',
  (event, requestId: unknown) => {
    if (!isValidRequestId(requestId)) {
      return
    }

    const streamKey = getStreamKey(event.sender.id, requestId)
    const activeStream = activeOllamaStreams.get(streamKey)

    if (activeStream) {
      activeStream.controller.abort()
    }
  },
)

// Abort active streams when their renderer is destroyed
app.on('web-contents-created', (_event, contents) => {
  contents.once('destroyed', () => {
    for (const [streamKey, stream] of activeOllamaStreams.entries()) {
      if (stream.senderId === contents.id) {
        stream.controller.abort()
        activeOllamaStreams.delete(streamKey)
      }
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
