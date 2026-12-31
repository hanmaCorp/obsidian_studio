
import { contextBridge, ipcRenderer } from 'electron'



interface RepositoryKnowledgeFile {
  path: string
  sizeBytes: number
  modifiedAt: number
  sha256: string
}

interface RepositoryKnowledgeManifest {
  schemaVersion: number
  workspaceId: string
  workspaceRoot: string
  scannedAt: number
  complete: boolean
  files: RepositoryKnowledgeFile[]
  directories: string[]
  changedPaths: string[]
  deletedPaths: string[]
  summary: {
    filesScanned: number
    directoriesScanned: number
    totalBytes: number
    skippedDirectories: number
    skippedFiles: number
    changedFiles: number
    deletedFiles: number
  }
}

interface RepositoryKnowledgeScanResult {
  workspaceId: string
  storageRoot: string
  contextDirectory: string
  manifest: RepositoryKnowledgeManifest
  changedFiles: RepositoryKnowledgeFile[]
  deletedPaths: string[]
}

interface ChatGPTViewBounds {
  x: number
  y: number
  width: number
  height: number
}

interface ChatGPTViewResult {
  visible: boolean
}

interface AiderInstallResult {
  installed: true
  version: string | null
  output: string
}

interface AiderStatus {
  installed: boolean
  version: string | null
  ollamaConnected: boolean
  model: string
  activeTasks: Array<{ taskId: string; branch: string; worktreePath: string; startedAt: number }>
}

interface AiderTaskStartInput {
  taskId: string
  prompt: string
}

interface AiderTaskStartResult {
  taskId: string
  branch: string
  worktreePath: string
  model: string
}

interface AiderOutput {
  taskId: string
  text: string
}

interface AiderTaskComplete {
  taskId: string
  success: boolean
  exitCode: number | null
  signal: string | null
  durationMs: number
  output: string
  worktreePath: string
  branch: string
}

interface AiderTaskError {
  taskId: string
  error: string
}

interface WorkspaceSearchResult {
  query: string
  matches: Array<{ path: string; line: number; content: string; contentTruncated: boolean }>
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

interface TerminalSession { sessionId: string; shell: string; cwd: string }
interface TerminalData { sessionId: string; data: string }
interface TerminalExit { sessionId: string; exitCode: number; signal?: number }


interface CodexConnectionResult {
  connected: boolean
  authMethod: string | null
}

interface CodexThread {
  id: string
  cwd: string
}

interface CodexStreamDelta {
  requestId: string
  delta: string
}

interface CodexStreamDone {
  requestId: string
  response: string
  threadId: string
}

interface CodexStreamError {
  requestId: string | null
  error: string
}

interface CodexConnectionLost {
  error: string
}

interface OllamaRunningModel {
  name: string
  model?: string
  size?: number
  size_vram?: number
  expires_at?: string
}

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

interface OllamaModel {
  name: string
  model: string
  size: number
  modified_at: string
  digest?: string
  details?: {
    format?: string
    family?: string
    parameter_size?: string
    quantization_level?: string
  }
}

interface OllamaChatResponse {
  model: string
  message: OllamaMessage
  done: boolean
}

interface OllamaStreamToken {
  requestId: string
  token: string
}

interface OllamaStreamDone {
  requestId: string
  response: OllamaChatResponse
}

interface OllamaStreamError {
  requestId: string | null
  error: string
}

interface OllamaStreamCancelled {
  requestId: string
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

interface StagedHandoffPackage {
  id: string
  title: string
  summary: string
  files: {
    path: string
    action: 'create' | 'update'
    bytes: number
  }[]
  createdAt: number
  status: 'awaiting-review'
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

interface HandoffApplyResult {
  applied: true
  packageId: string
  title: string
  filesApplied: number
  backupsCreated: number
  backupDirectory: string | null
}

interface HandoffBackupSummary {
  packageId: string
  title: string
  workspaceRoot: string
  createdAt: number
  files: {
    path: string
    bytes: number
  }[]
}

interface HandoffRestoreResult {
  restored: true
  packageId: string
  path: string
  bytesRestored: number
  safetyBackupPath: string
}

type ProjectPackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'
type ProjectTestScriptName =
  | 'test'
  | 'build'
  | 'lint'
  | 'typecheck'
  | 'check'
  | 'test:unit'
  | 'test:e2e'

interface ProjectTestScriptSummary {
  planId: string
  name: ProjectTestScriptName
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
  detail: string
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
    filesIndexed: number
    filesSkipped: number
    totalBytes: number
    symbolsFound: number
    importsFound: number
    classes: number
    interfaces: number
    functions: number
    methods: number
    variables: number
    types: number
    enums: number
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
  unresolved: {
    sourcePath: string
    moduleSpecifier: string
    line: number
  }[]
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

interface ProjectMemoryResult {
  workspaceRoot: string
  workspaceId: string
  version: 1
  createdAt: number
  updatedAt: number
  records: ProjectMemoryRecord[]
  notice: string | null
}

interface ProjectMemoryInput {
  id?: string
  category: ProjectMemoryCategory
  title: string
  content: string
}

interface ProjectTestRunResult {
  planId: string
  scriptName: ProjectTestScriptName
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

contextBridge.exposeInMainWorld('electronAPI', {
  terminal: {
    create: (cols: number, rows: number): Promise<TerminalSession> => ipcRenderer.invoke('terminal:create', { cols, rows }),
    write: (sessionId: string, data: string): Promise<void> => ipcRenderer.invoke('terminal:write', sessionId, data),
    resize: (sessionId: string, cols: number, rows: number): Promise<void> => ipcRenderer.invoke('terminal:resize', sessionId, cols, rows),
    close: (sessionId: string): Promise<void> => ipcRenderer.invoke('terminal:close', sessionId),
    onData: (callback: (event: TerminalData) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: TerminalData) => callback(data)
      ipcRenderer.on('terminal:data', listener)
      return () => ipcRenderer.removeListener('terminal:data', listener)
    },
    onExit: (callback: (event: TerminalExit) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: TerminalExit) => callback(data)
      ipcRenderer.on('terminal:exit', listener)
      return () => ipcRenderer.removeListener('terminal:exit', listener)
    },
  },

  platform: process.platform,

  app: {
    getName: () => 'Obsidian Studio',
  },

  workspace: {
    openDirectory: (): Promise<string | null> =>
      ipcRenderer.invoke('workspace:open-directory'),

    readDirectory: (
      relativePath: string = '',
    ): Promise<
      {
        name: string
        type: 'directory' | 'file' | 'other'
        path: string
      }[]
    > => ipcRenderer.invoke('workspace:read-directory', relativePath),

    readFile: (
      relativePath: string,
    ): Promise<{
      path: string
      content: string
    }> => ipcRenderer.invoke('workspace:read-file', relativePath),

    search: (query: string, maxMatches = 100): Promise<WorkspaceSearchResult> =>
      ipcRenderer.invoke('workspace:search', { query, maxMatches }),

    findPaths: (query: string, maxMatches = 60): Promise<WorkspacePathSearchResult> =>
      ipcRenderer.invoke('workspace:find-paths', { query, maxMatches }),

    // Read an exact, host-numbered line range from the selected workspace.
    // The main process validates the path and performs the actual filesystem read.
    readFileRange: (
      relativePath: string,
      startLine: number,
      endLine: number,
    ): Promise<{
      path: string
      sizeBytes: number
      totalLines: number
      startLine: number
      endLine: number
      content: string
    }> => ipcRenderer.invoke(
      'workspace:read-file-range',
      relativePath,
      startLine,
      endLine,
    ),

    saveFile: (
      relativePath: string,
      content: string,
    ): Promise<{
      path: string
      bytesWritten: number
    }> => ipcRenderer.invoke('workspace:save-file', relativePath, content),
  },

  repositoryKnowledge: {
    getLocation: (): Promise<{
      workspaceRoot: string
      workspaceId: string
      storageRoot: string
      contextDirectory: string
    }> => ipcRenderer.invoke('repository-knowledge:get-location'),

    scanInventory: (): Promise<RepositoryKnowledgeScanResult> =>
      ipcRenderer.invoke('repository-knowledge:scan-inventory'),

    writeDocument: (relativeName: string, content: string): Promise<{
      path: string
      bytesWritten: number
    }> => ipcRenderer.invoke(
      'repository-knowledge:write-document',
      relativeName,
      content,
    ),

    readDocument: (relativeName: string): Promise<{
      path: string
      content: string
    }> => ipcRenderer.invoke(
      'repository-knowledge:read-document',
      relativeName,
    ),
  },

  handoff: {
    // Validate and stage a GPT-prepared package for review.
    // This does not write any files to the workspace.
    stage: (
      handoffPackage: HandoffPackageInput,
    ): Promise<StagedHandoffPackage> =>
      ipcRenderer.invoke('handoff:stage', handoffPackage),

    // Read the current and proposed contents for a staged package.
    // This is a read-only preview; it never writes to workspace files.
    preview: (
      packageId: string,
    ): Promise<HandoffDiffPreview> =>
      ipcRenderer.invoke('handoff:preview', packageId),

    // Apply a staged package only when the user explicitly approves it.
    // The main process revalidates workspace state and file hashes before writing.
    apply: (
      packageId: string,
    ): Promise<HandoffApplyResult> =>
      ipcRenderer.invoke('handoff:apply', packageId),

    // List verified backup packages created by the handoff engine.
    // Legacy backups without a restore manifest are intentionally omitted.
    listBackups: (): Promise<HandoffBackupSummary[]> =>
      ipcRenderer.invoke('handoff:list-backups'),

    // Restore one file from a verified backup package. The main process
    // validates the workspace, manifest, backup hash, and current target,
    // and creates a safety snapshot before replacing the current file.
    restore: (
      packageId: string,
      filePath: string,
    ): Promise<HandoffRestoreResult> =>
      ipcRenderer.invoke('handoff:restore', {
        packageId,
        path: filePath,
      }),

    // Discard a staged package without changing workspace files.
    discard: (
      packageId: string,
    ): Promise<{ discarded: boolean }> =>
      ipcRenderer.invoke('handoff:discard', packageId),
  },

  // Inspect supported package scripts without running them. The returned plan IDs
  // are short-lived and bound to the active workspace and exact package.json script.
  projectIntelligence: {
    // Read-only inventory of the currently selected workspace.
    // The main process applies traversal limits and does not read source contents.
    scan: (): Promise<ProjectIntelligenceScanResult> =>
      ipcRenderer.invoke('project-intelligence:scan'),

    // Read-only TypeScript/JavaScript AST indexing for the selected workspace.
    // The main process enforces file, size, and time limits; source files are never modified.
    indexSymbols: (): Promise<ProjectSymbolIndexResult> =>
      ipcRenderer.invoke('project-intelligence:index-symbols'),

    // Read-only dependency graph built from indexed imports and workspace metadata.
    // The main process enforces scan/index limits and never executes project code.
    buildDependencyGraph: (): Promise<ProjectDependencyGraphResult> =>
      ipcRenderer.invoke('project-intelligence:dependency-graph'),

    // Read persistent memory isolated to the currently selected workspace.
    getMemory: (): Promise<ProjectMemoryResult> =>
      ipcRenderer.invoke('project-intelligence:memory:get'),

    // Create or update a user-authored memory record for this workspace.
    saveMemory: (input: ProjectMemoryInput): Promise<ProjectMemoryResult> =>
      ipcRenderer.invoke('project-intelligence:memory:save', input),

    // Delete one memory record from the currently selected workspace.
    deleteMemory: (recordId: string): Promise<ProjectMemoryResult> =>
      ipcRenderer.invoke('project-intelligence:memory:delete', recordId),

    // Retrieve explainable, workspace-scoped context for an AI task.
    // The main process performs fresh indexing and safe, read-only source extraction.
    retrieveContext: (
      request: ProjectContextRetrievalRequest,
    ): Promise<ProjectContextPackage> =>
      ipcRenderer.invoke('project-intelligence:retrieve-context', request),
  },

  testRunner: {
    inspect: (): Promise<ProjectTestInspection> =>
      ipcRenderer.invoke('test-runner:inspect'),

    // Runs only a plan returned by inspect(). The main process revalidates the
    // workspace, package.json script definition and package manager before launch.
    run: (planId: string): Promise<ProjectTestRunResult> =>
      ipcRenderer.invoke('test-runner:run', planId),
  },

  chatgpt: {
    // Show the embedded ChatGPT browser within the supplied renderer bounds.
    show: (bounds: ChatGPTViewBounds): Promise<ChatGPTViewResult> =>
      ipcRenderer.invoke('chatgpt:show', bounds),

    // Hide the embedded browser without destroying its persistent session.
    hide: (): Promise<ChatGPTViewResult> =>
      ipcRenderer.invoke('chatgpt:hide'),

    // Update the embedded browser's position and dimensions.
    setBounds: (bounds: ChatGPTViewBounds): Promise<void> =>
      ipcRenderer.invoke('chatgpt:set-bounds', bounds),

    // Browser navigation controls.
    reload: (): Promise<void> =>
      ipcRenderer.invoke('chatgpt:reload'),

    goBack: (): Promise<void> =>
      ipcRenderer.invoke('chatgpt:go-back'),

    goForward: (): Promise<void> =>
      ipcRenderer.invoke('chatgpt:go-forward'),
  },

  codex: {
    connect: (): Promise<CodexConnectionResult> =>
      ipcRenderer.invoke('codex:connect'),

    startReadOnlyThread: (): Promise<CodexThread> =>
      ipcRenderer.invoke('codex:start-read-only-thread'),

    sendStream: (requestId: string, message: string): void => {
      ipcRenderer.send('codex:send-stream', requestId, message)
    },

    cancelStream: (requestId: string): void => {
      ipcRenderer.send('codex:cancel-stream', requestId)
    },

    disconnect: (): Promise<{ connected: false }> =>
      ipcRenderer.invoke('codex:disconnect'),

    onStreamDelta: (callback: (data: CodexStreamDelta) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: CodexStreamDelta) => callback(data)
      ipcRenderer.on('codex:stream:delta', listener)
      return () => ipcRenderer.removeListener('codex:stream:delta', listener)
    },

    onStreamDone: (callback: (data: CodexStreamDone) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: CodexStreamDone) => callback(data)
      ipcRenderer.on('codex:stream:done', listener)
      return () => ipcRenderer.removeListener('codex:stream:done', listener)
    },

    onStreamError: (callback: (data: CodexStreamError) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: CodexStreamError) => callback(data)
      ipcRenderer.on('codex:stream:error', listener)
      return () => ipcRenderer.removeListener('codex:stream:error', listener)
    },

    onConnectionLost: (callback: (data: CodexConnectionLost) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: CodexConnectionLost) => callback(data)
      ipcRenderer.on('codex:connection-lost', listener)
      return () => ipcRenderer.removeListener('codex:connection-lost', listener)
    },
  },

  aider: {
    install: (): Promise<AiderInstallResult> =>
      ipcRenderer.invoke('aider:install'),

    getStatus: (): Promise<AiderStatus> =>
      ipcRenderer.invoke('aider:get-status'),

    startTask: (input: AiderTaskStartInput): Promise<AiderTaskStartResult> =>
      ipcRenderer.invoke('aider:start-task', input),

    cancelTask: (taskId: string): Promise<{ cancelled: boolean }> =>
      ipcRenderer.invoke('aider:cancel-task', taskId),

    onOutput: (callback: (data: AiderOutput) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: AiderOutput) => callback(data)
      ipcRenderer.on('aider:output', listener)
      return () => ipcRenderer.removeListener('aider:output', listener)
    },

    onComplete: (callback: (data: AiderTaskComplete) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: AiderTaskComplete) => callback(data)
      ipcRenderer.on('aider:complete', listener)
      return () => ipcRenderer.removeListener('aider:complete', listener)
    },

    onError: (callback: (data: AiderTaskError) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: AiderTaskError) => callback(data)
      ipcRenderer.on('aider:error', listener)
      return () => ipcRenderer.removeListener('aider:error', listener)
    },
  },

  ollama: {
    getStatus: (): Promise<{
      connected: boolean
      version: string | null
      error?: string
    }> => ipcRenderer.invoke('ollama:get-status'),

    getModels: (): Promise<OllamaModel[]> =>
      ipcRenderer.invoke('ollama:get-models'),

    getRunningModels: (): Promise<OllamaRunningModel[]> =>
      ipcRenderer.invoke('ollama:get-running-models'),

    switchModel: (model: string): Promise<{ activeModel: string; unloadedModels: string[] }> =>
      ipcRenderer.invoke('ollama:switch-model', model),

    killAll: (): Promise<{ stopped: true; unloadedModels: string[] }> =>
      ipcRenderer.invoke('ollama:kill-all'),

    chat: (
      model: string,
      messages: OllamaMessage[],
    ): Promise<OllamaChatResponse> =>
      ipcRenderer.invoke('ollama:chat', model, messages),

    // Start a streaming chat request
    startStream: (
      requestId: string,
      model: string,
      messages: OllamaMessage[],
    ): void => {
      ipcRenderer.send(
        'ollama:chat-stream',
        requestId,
        model,
        messages,
      )
    },

    // Cancel a specific streaming request
    cancelStream: (requestId: string): void => {
      ipcRenderer.send('ollama:chat-cancel', requestId)
    },

    // Listen for generated tokens
    onStreamToken: (
      callback: (data: OllamaStreamToken) => void,
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: OllamaStreamToken,
      ) => {
        callback(data)
      }

      ipcRenderer.on('ollama:chat-stream:token', listener)

      return () => {
        ipcRenderer.removeListener(
          'ollama:chat-stream:token',
          listener,
        )
      }
    },

    // Listen for completed generations
    onStreamDone: (
      callback: (data: OllamaStreamDone) => void,
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: OllamaStreamDone,
      ) => {
        callback(data)
      }

      ipcRenderer.on('ollama:chat-stream:done', listener)

      return () => {
        ipcRenderer.removeListener(
          'ollama:chat-stream:done',
          listener,
        )
      }
    },

    // Listen for streaming errors
    onStreamError: (
      callback: (data: OllamaStreamError) => void,
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: OllamaStreamError,
      ) => {
        callback(data)
      }

      ipcRenderer.on('ollama:chat-stream:error', listener)

      return () => {
        ipcRenderer.removeListener(
          'ollama:chat-stream:error',
          listener,
        )
      }
    },

    // Listen for cancellation confirmation
    onStreamCancelled: (
      callback: (data: OllamaStreamCancelled) => void,
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: OllamaStreamCancelled,
      ) => {
        callback(data)
      }

      ipcRenderer.on('ollama:chat-stream:cancelled', listener)

      return () => {
        ipcRenderer.removeListener(
          'ollama:chat-stream:cancelled',
          listener,
        )
      }
    },
  },
})
