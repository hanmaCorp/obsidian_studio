import { sendOllamaMessage, type OllamaMessage } from '../../ollamaClient.js'

export interface ExplorerFile {
  path: string
  name: string
  language: string
  sizeBytes: number
}

export interface ExplorerSymbol {
  name: string
  kind: string
  path: string
  line: number
  endLine: number
  detail?: string | null
}

export interface ExplorerFunction {
  name: string
  path: string
  line: number
  endLine: number
  calls: Array<{ name: string; line: number }>
}

export interface ExplorerImport {
  path: string
  moduleSpecifier: string
  names: string[]
  targetPath: string | null
}

export interface RepositoryExplorerResult {
  discoveredPaths: string[]
  deterministicEvidence: Array<{ path: string; content: string; lineCount: number }>
  verifiedSymbols: Array<{ name: string; path: string; line: number; endLine: number }>
  searchTerms: string[]
  relationships: Array<{ fromPath: string; toPath: string; kind: 'import' | 'call' }>
  iterations: number
  model: string
  stoppedReason: string
}

interface ExplorerPlan {
  paths: string[]
  symbols: Array<{ name: string; path: string }>
  searchTerms: string[]
  nextQuestion: string
  done: boolean
}

const ENABLED = process.env.OBSIDIAN_REPOSITORY_EXPLORER !== '0'
const MODEL = 'gemma4:e4b'
const MAX_ITERATIONS = 4
const MAX_PATHS_PER_ITERATION = 10
const MAX_SYMBOLS_PER_ITERATION = 10
const MAX_SEARCH_TERMS = 8
const MAX_MODEL_ONLY_PATHS_PER_ITERATION = 2
const MAX_SOURCE_CHARS_PER_FILE = 12_000
const MAX_TOTAL_EVIDENCE_CHARS = 48_000

function safeStringArray(value: unknown, maximum: number, maxLength = 100): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 1 && item.length <= maxLength))].slice(0, maximum)
}

function parsePlan(content: string): ExplorerPlan | null {
  const normalized = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try {
    const value: unknown = JSON.parse(normalized)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const record = value as Record<string, unknown>
    const rawSymbols = Array.isArray(record.symbols) ? record.symbols : []
    const symbols = rawSymbols.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return []
      const entry = item as Record<string, unknown>
      if (typeof entry.name !== 'string' || typeof entry.path !== 'string') return []
      return [{ name: entry.name.trim(), path: entry.path.trim() }]
    }).filter((entry) => entry.name.length > 0 && entry.name.length <= 120 && entry.path.length > 0 && entry.path.length <= 500)
    return {
      paths: safeStringArray(record.paths, MAX_PATHS_PER_ITERATION, 500),
      symbols: symbols.slice(0, MAX_SYMBOLS_PER_ITERATION),
      searchTerms: safeStringArray(record.searchTerms, MAX_SEARCH_TERMS, 64),
      nextQuestion: typeof record.nextQuestion === 'string' ? record.nextQuestion.slice(0, 500) : '',
      done: record.done === true,
    }
  } catch {
    return null
  }
}

function compactSource(content: string, symbolNames: string[], query = ''): string {
  const lines = content.split(/\r?\n/)
  const selected = new Set<number>()
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const matchesSelectedSymbol = symbolNames.some((name) => new RegExp(`\\b${escapeRegExp(name)}\\b`).test(line))
    const matchesElectronIpc = isElectronCommunicationQuery(query)
      && /ipcMain|ipcRenderer|contextBridge|electronAPI|preload/i.test(line)
      || (isElectronCommunicationQuery(query) && (line.includes('.handle(') || line.includes('.invoke(') || line.includes('.on(')))
    if (matchesSelectedSymbol || matchesElectronIpc) {
      for (let offset = Math.max(0, index - 5); offset <= Math.min(lines.length - 1, index + 14); offset += 1) selected.add(offset)
    }
  }
  const chosen = [...selected].sort((a, b) => a - b).slice(0, 90)
  const excerpt = chosen.map((index) => `${index + 1}: ${lines[index]}`).join('\n')
  return (excerpt || lines.slice(0, 45).map((line, index) => `${index + 1}: ${line}`).join('\n')).slice(0, MAX_SOURCE_CHARS_PER_FILE)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function queryTerms(query: string): string[] {
  const stopWords = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'how', 'what', 'where', 'when', 'which', 'please', 'help', 'make', 'change', 'update', 'fix', 'code', 'file', 'project', 'repo', 'repository'])
  return [...new Set(query.toLowerCase().split(/[^a-z0-9_$]+/).filter((term) => term.length >= 3 && !stopWords.has(term)))].slice(0, 24)
}

function lexicalScore(value: string, terms: string[]): number {
  const normalized = value.toLowerCase().replace(/\\/g, '/')
  let score = 0
  for (const term of terms) {
    if (normalized.includes(term)) score += term.length >= 7 ? 4 : 2
  }
  return score
}

function explicitlyRequestsGeneratedOutput(query: string): boolean {
  return /\b(dist|distribution|build output|compiled output|generated output|production bundle|bundle output|out directory)\b/i.test(query)
}

function isUsuallyNoisePath(filePath: string, query = ''): boolean {
  const generatedPath = /(^|\/)(node_modules|dist|out|build|coverage|vendor|\.git|\.next|\.nuxt|\.turbo)(\/|$)/i.test(filePath)
  if (generatedPath && explicitlyRequestsGeneratedOutput(query) && /(^|\/)(dist|out|build)(\/|$)/i.test(filePath)) {
    return /(^|\/)(node_modules|vendor|\.git|coverage|\.next|\.nuxt|\.turbo)(\/|$)/i.test(filePath)
  }
  return generatedPath
    || /(^|\/)(docs?|documentation|samples?|fixtures?)(\/|$)/i.test(filePath)
    || /\.(d\.ts|map|min\.js)$/i.test(filePath)
    || /(^|\/)(README|CHANGELOG|LICENSE)(\.|$)/i.test(filePath)
}

function isElectronCommunicationQuery(query: string): boolean {
  return /\b(electron|ipc|preload|renderer|main process|contextbridge|ipcmain|ipcrenderer)\b/i.test(query)
}

function electronCommunicationAnchorScore(filePath: string): number {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  if (/\/electron\/main\/main\.(?:ts|js|mjs|cjs)$/.test(normalized)) return 1_000
  if (/\/electron\/preload\/preload\.(?:cts|ts|js|mjs|cjs)$/.test(normalized)) return 950
  if (/\/electron\/main\/[^/]+\.(?:ts|js|mjs|cjs)$/.test(normalized)) return 100
  if (/\/electron\/preload\/[^/]+\.(?:cts|ts|js|mjs|cjs)$/.test(normalized)) return 90
  return 0
}

function deterministicCommunicationPaths(files: ExplorerFile[], query: string): string[] {
  if (!isElectronCommunicationQuery(query)) return []
  return [...files]
    .filter((file) => !isUsuallyNoisePath(file.path, query))
    .map((file) => ({ path: file.path, score: electronCommunicationAnchorScore(file.path) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, MAX_PATHS_PER_ITERATION)
    .map((entry) => entry.path)
}

function isDirectoryInventoryQuery(query: string): boolean {
  return /\b(directory|directories|folder|folders|tree|nested structure|recursive listing|workspace structure)\b/i.test(query)
}

function makeDirectoryInventory(directories: string[], files: ExplorerFile[]): string {
  const entries = new Set<string>()
  for (const directory of directories) {
    const normalized = directory.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (normalized) entries.add(`${normalized}/`)
  }
  for (const file of files) {
    const normalized = file.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (normalized) entries.add(normalized)
  }
  const sorted = [...entries].sort((a, b) => a.localeCompare(b))
  const lines: string[] = []
  let characters = 0
  const maximumCharacters = 10_000
  for (const entry of sorted) {
    if (characters + entry.length + 1 > maximumCharacters) break
    lines.push(entry)
    characters += entry.length + 1
  }
  const omitted = sorted.length - lines.length
  return `${lines.join('\n')}${omitted > 0 ? `\n... ${omitted} additional paths omitted by inventory size limit` : ''}`
}

function makeMessages(query: string, fileIndex: ExplorerFile[], symbolIndex: ExplorerSymbol[], functions: ExplorerFunction[], evidence: string, directories: string[] = []): OllamaMessage[] {
  const terms = queryTerms(query)
  const directoryQuery = isDirectoryInventoryQuery(query)
  const directoryInventory = makeDirectoryInventory(directories, fileIndex)
  // Rank catalogs before truncation; index order must not decide what the model sees.
  const communicationQuery = isElectronCommunicationQuery(query)
  const fileCatalog = [...fileIndex]
    .filter((file) => !isUsuallyNoisePath(file.path, query))
    .sort((a, b) => {
      const anchorDifference = communicationQuery
        ? electronCommunicationAnchorScore(b.path) - electronCommunicationAnchorScore(a.path)
        : 0
      return anchorDifference
        || lexicalScore(`${b.path} ${b.name} ${b.language}`, terms) - lexicalScore(`${a.path} ${a.name} ${a.language}`, terms)
        || a.path.localeCompare(b.path)
    })
    .slice(0, directoryQuery ? 40 : 240)
    .map((file) => ({ path: file.path, name: file.name, language: file.language }))
  const symbols = [...symbolIndex]
    .sort((a, b) => lexicalScore(`${b.name} ${b.detail ?? ''} ${b.path}`, terms) - lexicalScore(`${a.name} ${a.detail ?? ''} ${a.path}`, terms))
    .slice(0, 600)
    .map((symbol) => ({ name: symbol.name, kind: symbol.kind, path: symbol.path, line: symbol.line, detail: symbol.detail ?? '' }))
  const functionCatalog = [...functions]
    .sort((a, b) => lexicalScore(`${b.name} ${b.path} ${b.calls.map((call) => call.name).join(' ')}`, terms) - lexicalScore(`${a.name} ${a.path} ${a.calls.map((call) => call.name).join(' ')}`, terms))
    .slice(0, 450)
    .map((fn) => ({ name: fn.name, path: fn.path, line: fn.line, calls: fn.calls.slice(0, 12).map((call) => call.name) }))
  return [
    {
      role: 'system',
      content: [
        'You are a repository exploration agent inside an IDE. Explore, do not implement.',
        'Prioritize the concrete execution path for the task. Start at the closest entry point, then follow verified callers, callees, imports and data flow.',
        'Do not select files merely because they are common entry files. Do not select docs, tests, generated declarations, build scripts or configuration unless the task explicitly requires them.',
        'Select up to 10 paths and 10 symbols per round. The deterministic reader may add explicitly requested directory contents and required build/config files.',
        'A catalog path is only a candidate, not proof of relevance. A file is inspected only after its source was successfully read and included in verifiedEvidence. Never claim a path was read merely because it appears in a catalog.',
        'If the task asks for a directory, inspect the complete indexed file inventory under that directory; do not stop after the first matching file. Continue across rounds until all relevant files are read or a concrete safety/size/time limit is reached.',
        'For build and launch questions, inspect package.json scripts and follow only configuration and entry files actually referenced by those scripts. Never infer that a config exists or is used from its filename alone.',
        'In the final report, separate: paths enumerated, paths whose contents were read, paths only proposed, and paths inaccessible or omitted due to limits.',
        ...(directoryQuery ? ['The workspaceDirectoryInventory is the authoritative recursive path inventory. It lists directory paths with a trailing slash and indexed file paths without one. For a complete structure request, reproduce every supplied path grouped by parent; do not claim paths are missing if they are present in this inventory. Do not invent paths. State clearly if the inventory itself reports omitted paths.'] : []),
        'Return ONLY JSON with shape: {"paths": string[], "symbols": [{"name": string, "path": string}], "searchTerms": string[], "nextQuestion": string, "done": boolean}.',
        'Use only paths and symbols present in the catalogs or verified evidence. Never invent line numbers, imports or call relationships.',
        ...(isElectronCommunicationQuery(query) ? ['For Electron IPC questions, inspect cataloged Electron main-process and preload files first. Do not describe the repository as a VS Code extension if Electron main/preload source files are present. Then identify the renderer-side caller from verified source.'] : []),
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({ task: query, taskTerms: terms, ...(directoryQuery ? { workspaceDirectoryInventory: directoryInventory } : {}), repositoryFiles: fileCatalog, symbols, functions: functionCatalog, verifiedEvidence: evidence, instruction: directoryQuery ? 'Use the complete workspaceDirectoryInventory to answer the structure request. It is an inventory, not a source excerpt. Preserve all paths exactly.' : 'Choose the smallest next set of source files that materially advances understanding. Avoid repeating already inspected evidence.' }),
    },
  ]
}


function isStartupFlowQuery(query: string): boolean {
  return /\b(startup|start-up|activation|activate|entry point|entrypoint|execution flow|webview|message passing|message handler|ipc flow)\b/i.test(query)
}

function normalizeRepositoryPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '')
}

async function deterministicStartupPaths(
  files: ExplorerFile[],
  imports: ExplorerImport[],
  readFile: (relativePath: string) => Promise<string | null>,
): Promise<string[]> {
  const byPath = new Map(files.map((file) => [normalizeRepositoryPath(file.path).toLowerCase(), file.path]))
  const selected: string[] = []
  const add = (value: string | null | undefined) => {
    if (!value) return
    const actual = byPath.get(normalizeRepositoryPath(value).toLowerCase())
    if (actual && !selected.includes(actual)) selected.push(actual)
  }

  const packagePath = byPath.get('package.json')
  if (!packagePath) return selected
  add(packagePath)

  // Read the manifest directly; do not ask the model to discover this known root file.
  const manifestText = await readFile(packagePath)
  if (!manifestText) return selected

  let mainEntry = ''
  try {
    const manifest = JSON.parse(manifestText) as Record<string, unknown>
    if (typeof manifest.main === 'string') mainEntry = normalizeRepositoryPath(manifest.main)
  } catch {
    return selected
  }

  if (mainEntry) {
    add(mainEntry)
    // Published VS Code extensions commonly point "main" at dist/extension.js.
    // Prefer the corresponding indexed TypeScript source when it exists.
    const entryName = mainEntry.split('/').pop()?.replace(/\.(?:mjs|cjs|js)$/i, '')
    if (entryName) {
      const sourceCandidates = files
        .filter((file) => {
          const path = normalizeRepositoryPath(file.path)
          return /^src\//i.test(path)
            && new RegExp(`(^|/)${escapeRegExp(entryName)}\\.(?:ts|tsx|mts|cts)$`, 'i').test(path)
            && !isUsuallyNoisePath(path)
        })
        .sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path))
      if (sourceCandidates[0]) add(sourceCandidates[0].path)
    }
  }

  const queue = selected.filter((path) => !/^dist\/|^out\/|^build\//i.test(normalizeRepositoryPath(path)))
    .map((path) => ({ path, depth: 0 }))
  const visited = new Set(queue.map((entry) => normalizeRepositoryPath(entry.path).toLowerCase()))
  const maxDepth = 4
  const maxPaths = 28

  while (queue.length > 0 && selected.length < maxPaths) {
    const current = queue.shift()!
    if (current.depth >= maxDepth) continue
    const edges = imports
      .filter((edge) => normalizeRepositoryPath(edge.path).toLowerCase() === normalizeRepositoryPath(current.path).toLowerCase())
      .filter((edge) => edge.targetPath && !isUsuallyNoisePath(edge.targetPath))
      .sort((a, b) => {
        const score = (edge: ExplorerImport) =>
          lexicalScore(`${edge.moduleSpecifier} ${edge.names.join(' ')}`, ['webview', 'provider', 'message', 'handler', 'command', 'service', 'client', 'controller'])
        return score(b) - score(a) || a.targetPath!.localeCompare(b.targetPath!)
      })

    for (const edge of edges) {
      const target = normalizeRepositoryPath(edge.targetPath!)
      const key = target.toLowerCase()
      if (visited.has(key) || !byPath.has(key)) continue
      visited.add(key)
      const actual = byPath.get(key)!
      add(actual)
      queue.push({ path: actual, depth: current.depth + 1 })
      if (selected.length >= maxPaths) break
    }
  }

  return selected
}

export async function exploreRepository(input: {
  query: string
  files: ExplorerFile[]
  symbols: ExplorerSymbol[]
  functions: ExplorerFunction[]
  imports: ExplorerImport[]
  directories?: string[]
  readFile: (relativePath: string) => Promise<string | null>
}): Promise<RepositoryExplorerResult> {
  const empty: RepositoryExplorerResult = {
    discoveredPaths: [], deterministicEvidence: [], verifiedSymbols: [], searchTerms: [], relationships: [],
    iterations: 0, model: MODEL, stoppedReason: 'disabled',
  }
  if (!ENABLED || !input.query.trim() || input.files.length === 0) return empty

  const fileByPath = new Map(input.files.map((file) => [file.path.replace(/\\/g, '/'), file]))
  const symbolsByKey = new Map(input.symbols.map((symbol) => [`${symbol.path}::${symbol.name}`.toLowerCase(), symbol]))
  const functionsByKey = new Map(input.functions.map((fn) => [`${fn.path}::${fn.name}`.toLowerCase(), fn]))
  const discoveredPaths = new Set<string>()
  const verifiedSymbols = new Map<string, { name: string; path: string; line: number; endLine: number }>()
  const searchTerms = new Set<string>()
  const relationships = new Map<string, { fromPath: string; toPath: string; kind: 'import' | 'call' }>()
  let stoppedReason = 'iteration-limit'
  let iterations = 0
  const startupQuery = isStartupFlowQuery(input.query)
  const startupPaths = startupQuery
    ? await deterministicStartupPaths(input.files, input.imports, input.readFile)
    : []
  const startupPathSet = new Set(startupPaths.map(normalizeRepositoryPath))
  // Read deterministic startup files before contacting Gemma. These reads are
  // guaranteed by known workspace paths and must remain available even when
  // the model returns an invalid plan, times out, or is unavailable.
  const deterministicEvidence: Array<{ path: string; content: string; lineCount: number }> = []
  for (const path of startupPaths) {
    const source = await input.readFile(path)
    if (source === null) continue
    const content = source.slice(0, MAX_SOURCE_CHARS_PER_FILE)
    discoveredPaths.add(path)
    deterministicEvidence.push({ path, content, lineCount: content.split(/\r?\n/).length })
  }
  let evidence = deterministicEvidence
    .map((entry) => `FILE ${entry.path}\nDETERMINISTIC STARTUP SOURCE\n${entry.content}`)
    .join('\n\n')
    .slice(-MAX_TOTAL_EVIDENCE_CHARS)

  try {
    for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
      iterations += 1
      const response = await sendOllamaMessage(MODEL, makeMessages(input.query, input.files, input.symbols, input.functions, evidence, input.directories ?? []))
      const plan = parsePlan(response.message.content)
      if (!plan) {
        stoppedReason = 'invalid-model-plan'
        break
      }
      for (const term of plan.searchTerms) searchTerms.add(term)

      const verifiedThisRound: Array<{ path: string; symbols: string[]; source: string }> = []
      const requestedPaths = new Set(plan.paths.map((value) => value.replace(/\\/g, '/')))
      // Deterministic startup discovery is authoritative; Gemma cannot veto these reads.
      for (const path of startupPaths) requestedPaths.add(normalizeRepositoryPath(path))
      // When the user explicitly asks about generated output, deterministically
      // include every indexed file under the named output directories. This gives
      // Gemma a complete inventory instead of asking it to guess directory contents.
      if (explicitlyRequestsGeneratedOutput(input.query)) {
        for (const file of input.files) {
          if (/(^|\/)(dist|out|build)(\/|$)/i.test(file.path)
            && !isUsuallyNoisePath(file.path, input.query)) {
            requestedPaths.add(file.path.replace(/\\/g, '/'))
          }
        }
      }
      // For Electron IPC questions, always inspect the real main/preload
      // implementation candidates even if the small local model overlooks them.
      for (const path of deterministicCommunicationPaths(input.files, input.query)) {
        requestedPaths.add(path.replace(/\\/g, '/'))
      }
      const requestedSymbols = [...plan.symbols]
      // Model-proposed concepts are searched across the full index, then admitted
      // only under the strict path cap and noise filter.
      for (const term of plan.searchTerms) {
        const normalizedTerm = term.toLowerCase()
        for (const file of input.files) {
          if (`${file.path} ${file.name}`.toLowerCase().includes(normalizedTerm)) requestedPaths.add(file.path)
        }
        for (const symbol of input.symbols) {
          if (`${symbol.name} ${symbol.detail ?? ''}`.toLowerCase().includes(normalizedTerm)) {
            requestedSymbols.push({ name: symbol.name, path: symbol.path })
            requestedPaths.add(symbol.path)
          }
        }
        for (const fn of input.functions) {
          if (fn.name.toLowerCase().includes(normalizedTerm)) {
            requestedSymbols.push({ name: fn.name, path: fn.path })
            requestedPaths.add(fn.path)
          }
        }
      }
      const queryLexicalTerms = queryTerms(input.query)
      const communicationQuery = isElectronCommunicationQuery(input.query)
      const candidatePaths = [...requestedPaths]
        .map((path) => ({
          path,
          file: fileByPath.get(path),
          score: lexicalScore(path, queryLexicalTerms)
            + (communicationQuery ? electronCommunicationAnchorScore(path) : 0),
        }))
        .filter((entry) => entry.file && !discoveredPaths.has(entry.file.path) && !isUsuallyNoisePath(entry.path, input.query))
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
      // Limit zero-overlap semantic discoveries so a weak plan cannot flood context.
      const deterministicCandidates = candidatePaths.filter((entry) =>
        startupPathSet.has(normalizeRepositoryPath(entry.path)),
      )
      const regularCandidates = candidatePaths.filter((entry) =>
        !startupPathSet.has(normalizeRepositoryPath(entry.path)) && entry.score > 0,
      )
      const modelOnlyCandidates = candidatePaths.filter((entry) =>
        !startupPathSet.has(normalizeRepositoryPath(entry.path)) && entry.score === 0,
      )
      const remainingSlots = Math.max(0, MAX_PATHS_PER_ITERATION - deterministicCandidates.length)
      const admittedPaths = [
        ...deterministicCandidates.slice(0, MAX_PATHS_PER_ITERATION),
        ...regularCandidates.slice(0, remainingSlots),
        ...modelOnlyCandidates.slice(0, Math.max(0, MAX_PATHS_PER_ITERATION - deterministicCandidates.length - Math.min(regularCandidates.length, remainingSlots)) && MAX_MODEL_ONLY_PATHS_PER_ITERATION),
      ].map((entry) => entry.path)
      for (const requestedPath of admittedPaths) {
        const normalizedPath = requestedPath.replace(/\\/g, '/')
        const file = fileByPath.get(normalizedPath)
        if (!file) continue
        const selectedNames = requestedSymbols
          .filter((entry) => entry.path.replace(/\\/g, '/') === file.path)
          .map((entry) => entry.name)
        const verifiedNames: string[] = []
        for (const name of selectedNames) {
          const symbol = symbolsByKey.get(`${file.path}::${name}`.toLowerCase())
          if (!symbol) continue
          verifiedSymbols.set(`${symbol.path}::${symbol.name}`.toLowerCase(), {
            name: symbol.name, path: symbol.path, line: symbol.line, endLine: symbol.endLine,
          })
          verifiedNames.push(symbol.name)
        }

        // Only verified catalog paths are read. The caller enforces workspace,
        // symlink and file-size checks before any source reaches the model.
        const source = await input.readFile(file.path)
        if (source === null) continue
        discoveredPaths.add(file.path)
        const sourceNormalizedPath = file.path.replace(/\\/g, '/')
        const isExplicitOutputFile = explicitlyRequestsGeneratedOutput(input.query)
          && /(^|\/)(dist|out|build)(\/|$)/i.test(sourceNormalizedPath)
        const isBuildEntryFile = /(^|\/)(package\.json|vite\.config\.[^/]+|webpack\.config\.[^/]+|esbuild\.[^/]+|rollup\.config\.[^/]+|tsconfig[^/]*\.json)$/i.test(sourceNormalizedPath)
        const isDeterministicStartupFile = startupQuery && startupPathSet.has(normalizeRepositoryPath(sourceNormalizedPath))
        const sourceForModel = isExplicitOutputFile || isBuildEntryFile || isDeterministicStartupFile
          ? source.slice(0, MAX_SOURCE_CHARS_PER_FILE)
          : compactSource(source, verifiedNames, input.query)
        verifiedThisRound.push({ path: file.path, symbols: verifiedNames, source: sourceForModel })
      }

      // Validate proposed relationships against actual import edges and AST call records.
      for (const item of verifiedThisRound) {
        const selectedFunctions = item.symbols
          .map((symbolName) => functionsByKey.get(`${item.path}::${symbolName}`.toLowerCase()))
          .filter((fn): fn is ExplorerFunction => Boolean(fn))
        const calledNames = new Set(selectedFunctions.flatMap((fn) => fn.calls.map((call) => call.name)))
        const selectedNames = new Set([...item.symbols, ...calledNames])
        for (const edge of input.imports.filter((entry) => entry.path === item.path)) {
          // Do not pull every import. Follow only imports connected to a selected
          // symbol or a statically observed call from that symbol.
          if (!edge.names.some((name) => selectedNames.has(name))) continue
          const targetPath = edge.targetPath
          if (!targetPath || !fileByPath.has(targetPath.replace(/\\/g, '/')) || isUsuallyNoisePath(targetPath, input.query)) continue
          relationships.set(`import:${item.path}:${targetPath}`, { fromPath: item.path, toPath: targetPath, kind: 'import' })
          discoveredPaths.add(targetPath)
        }
        for (const symbolName of item.symbols) {
          const fn = functionsByKey.get(`${item.path}::${symbolName}`.toLowerCase())
          if (!fn) continue
          for (const call of fn.calls) {
            const targets = input.functions.filter((candidate) => {
              if (candidate.name !== call.name) return false
              if (candidate.path === item.path) return true
              return input.imports.some((edge) =>
                edge.path === item.path && edge.targetPath === candidate.path && edge.names.includes(call.name),
              )
            })
            for (const target of targets) {
              relationships.set(`call:${item.path}:${target.path}:${call.name}`, { fromPath: item.path, toPath: target.path, kind: 'call' })
              discoveredPaths.add(target.path)
            }
          }
        }
      }

      const newEvidence = verifiedThisRound.map((entry) => `FILE ${entry.path}\nVERIFIED SYMBOLS: ${entry.symbols.join(', ') || '(none)'}\n${entry.source}`).join('\n\n')
      evidence = `${evidence}\n\n${newEvidence}`.slice(-MAX_TOTAL_EVIDENCE_CHARS)
      if (plan.done || (verifiedThisRound.length === 0 && iteration > 0)) {
        stoppedReason = plan.done ? 'model-marked-complete' : 'no-new-verified-files'
        break
      }
    }
  } catch (error) {
    stoppedReason = error instanceof Error ? `model-unavailable: ${error.message}` : 'model-unavailable'
    console.warn('[RepositoryExplorer] Model exploration failed; deterministic retrieval remains active:', stoppedReason)
  }

  return {
    discoveredPaths: [...discoveredPaths],
    deterministicEvidence,
    verifiedSymbols: [...verifiedSymbols.values()],
    searchTerms: [...searchTerms].slice(0, MAX_SEARCH_TERMS),
    relationships: [...relationships.values()],
    iterations,
    model: MODEL,
    stoppedReason,
  }
}
