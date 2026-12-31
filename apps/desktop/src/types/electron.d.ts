
export {}

declare global {
  interface ChatGPTViewBounds {
    x: number
    y: number
    width: number
    height: number
  }

  interface ChatGPTViewResult {
    visible: boolean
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

  type ProjectMemoryCategory =
    | 'architecture'
    | 'convention'
    | 'decision'
    | 'task'
    | 'note'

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


  type ProjectContextRetrievalMethod = 'hybrid'

  type ProjectContextSourceKind =
    | 'file'
    | 'symbol'
    | 'dependency'
    | 'memory'
    | 'source-excerpt'

  interface ProjectContextRetrievalRequest {
    query: string
    maxFiles?: number
    maxSymbols?: number
    maxMemories?: number
    maxSourceExcerptCharacters?: number
    maxTotalCharacters?: number
    includeDependencies?: boolean
    includeMemories?: boolean
    includeSourceExcerpts?: boolean
  }

  interface ProjectContextFileReference {
    path: string
    reason: string
    relevanceScore: number
    sizeBytes: number
    language: string
  }

  interface ProjectContextSymbolReference {
    name: string
    kind: ProjectSymbolKind
    path: string
    line: number
    endLine: number
    exported: boolean
    reason: string
    relevanceScore: number
  }

  interface ProjectContextDependencyReference {
    sourcePath: string
    targetPath: string
    moduleSpecifier: string
    line: number
    reason: string
  }

  interface ProjectContextMemoryReference {
    id: string
    category: ProjectMemoryCategory
    title: string
    content: string
    updatedAt: number
    reason: string
    relevanceScore: number
  }

  interface ProjectContextSourceExcerpt {
    path: string
    startLine: number
    endLine: number
    content: string
    reason: string
  }

  interface ProjectContextRetrievalWarning {
    code:
      | 'INDEX_UNAVAILABLE'
      | 'INDEX_STALE'
      | 'MEMORY_UNAVAILABLE'
      | 'SOURCE_LIMIT_REACHED'
      | 'CONTEXT_LIMIT_REACHED'
      | 'UNSUPPORTED_QUERY'
    message: string
  }

  interface ProjectContextWorkspaceOverview {
    projectName: string | null
    projectDescription: string | null
    rootFiles: string[]
    topLevelDirectories: string[]
    manifests: Array<{
      path: string
      name: string | null
      description: string | null
      main: string | null
      packageManager: string | null
      scripts: Record<string, string>
    }>
    readmes: Array<{ path: string; excerpt: string }>
    entryPointCandidates: Array<{ path: string; reason: string }>
    capabilityFiles: string[]
    capabilityGuides: Array<{ path: string; excerpt: string }>
    capabilityDefinitions: Array<{
      kind: 'skill' | 'agent' | 'tool' | 'instruction'
      name: string
      path: string
      description: string | null
      evidence: string
    }>
    mcpServers: Array<{
      name: string
      configPath: string
      transport: string | null
      command: string | null
    }>
    scannedFileCount: number
    scanComplete: boolean
  }

  interface ProjectContextPackage {
    workspaceRoot: string
    workspaceOverview: ProjectContextWorkspaceOverview
    query: string
    generatedAt: number
    retrievalMethod: ProjectContextRetrievalMethod
    architecture: ProjectContextMemoryReference[]
    relevantFiles: ProjectContextFileReference[]
    symbols: ProjectContextSymbolReference[]
    dependencies: ProjectContextDependencyReference[]
    projectMemories: ProjectContextMemoryReference[]
    sourceExcerpts: ProjectContextSourceExcerpt[]
    warnings: ProjectContextRetrievalWarning[]
    metadata: {
      filesIncluded: number
      symbolsIncluded: number
      memoriesIncluded: number
      sourceExcerptsIncluded: number
      workspaceOverviewCharacters: number
      totalCharacters: number
      truncated: boolean
    }
  }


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

  interface AiderInstallResult {
    installed: true
    version: string | null
    output: string
  }

  interface AiderActiveTaskSummary {
    taskId: string
    branch: string
    worktreePath: string
    startedAt: number
  }

  interface AiderStatus {
    installed: boolean
    version: string | null
    ollamaConnected: boolean
    model: string
    activeTasks: AiderActiveTaskSummary[]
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

  interface Window {
    electronAPI: {
      platform: string

      terminal: {
        create: (cols: number, rows: number) => Promise<{ sessionId: string; shell: string; cwd: string }>
        write: (sessionId: string, data: string) => Promise<void>
        resize: (sessionId: string, cols: number, rows: number) => Promise<void>
        close: (sessionId: string) => Promise<void>
        onData: (callback: (event: { sessionId: string; data: string }) => void) => () => void
        onExit: (callback: (event: { sessionId: string; exitCode: number; signal?: number }) => void) => () => void
      }

      app: {
        getName: () => string
      }

      workspace: {
        openDirectory: () => Promise<string | null>

        readDirectory: (
          relativePath?: string,
        ) => Promise<
          {
            name: string
            type: 'directory' | 'file' | 'other'
            path: string
          }[]
        >

        readFile: (
          relativePath: string,
        ) => Promise<{
          path: string
          content: string
        }>

        /** Search selected-workspace text without executing a shell command. */
        search: (
          query: string,
          maxMatches?: number,
        ) => Promise<{
          query: string
          matches: Array<{ path: string; line: number; content: string; contentTruncated: boolean }>
          filesScanned: number
          complete: boolean
          omittedMatches: number
          notice: string | null
        }>

        /** Find paths by file/folder name without reading file contents. */
        findPaths: (query: string, maxMatches?: number) => Promise<{
          query: string
          matches: Array<{ path: string; name: string; type: 'file' | 'directory' }>
          directoriesScanned: number
          complete: boolean
          notice: string | null
        }>

        /** Read host-numbered lines directly from the selected workspace. */
        readFileRange: (
          relativePath: string,
          startLine: number,
          endLine: number,
        ) => Promise<{
          path: string
          sizeBytes: number
          totalLines: number
          startLine: number
          endLine: number
          content: string
        }>

        saveFile: (
          relativePath: string,
          content: string,
        ) => Promise<{
          path: string
          bytesWritten: number
        }>
      }

      projectIntelligence: {
        /** Read-only inventory of the currently selected workspace. */
        scan: () => Promise<ProjectIntelligenceScanResult>

        /** Read-only TypeScript/JavaScript AST symbol index for the selected workspace. */
        indexSymbols: () => Promise<ProjectSymbolIndexResult>

        /** Build a read-only dependency graph from indexed project imports. */
        buildDependencyGraph: () => Promise<ProjectDependencyGraphResult>

        /** Read persistent memory isolated to the currently selected workspace. */
        getMemory: () => Promise<ProjectMemoryResult>

        /** Create or update a user-authored memory record for this workspace. */
        saveMemory: (input: ProjectMemoryInput) => Promise<ProjectMemoryResult>

        /** Delete one memory record from the currently selected workspace. */
        deleteMemory: (recordId: string) => Promise<ProjectMemoryResult>

        /** Retrieve explainable, workspace-scoped context for an AI task. */
        retrieveContext: (
          request: ProjectContextRetrievalRequest,
        ) => Promise<ProjectContextPackage>
      }

      handoff: {
        stage: (
          handoffPackage: HandoffPackageInput,
        ) => Promise<StagedHandoffPackage>

        preview: (
          packageId: string,
        ) => Promise<HandoffDiffPreview>

        apply: (
          packageId: string,
        ) => Promise<HandoffApplyResult>

        listBackups: () => Promise<HandoffBackupSummary[]>

        restore: (
          packageId: string,
          filePath: string,
        ) => Promise<HandoffRestoreResult>

        discard: (
          packageId: string,
        ) => Promise<{ discarded: boolean }>
      }

      testRunner: {
        /** Inspect supported package scripts without executing project code. */
        inspect: () => Promise<ProjectTestInspection>

        /** Execute a short-lived inspection plan after explicit user approval. */
        run: (planId: string) => Promise<ProjectTestRunResult>
      }

      chatgpt: {
        show: (bounds: ChatGPTViewBounds) => Promise<ChatGPTViewResult>
        hide: () => Promise<ChatGPTViewResult>
        setBounds: (bounds: ChatGPTViewBounds) => Promise<void>
        reload: () => Promise<void>
        goBack: () => Promise<void>
        goForward: () => Promise<void>
      }

      aider: {
        /** Install or update Aider using the managed user-level installer. */
        install: () => Promise<AiderInstallResult>

        /** Check Aider installation, Ollama connectivity, model and active tasks. */
        getStatus: () => Promise<AiderStatus>

        /** Start an isolated Aider task in its own Git worktree. */
        startTask: (input: AiderTaskStartInput) => Promise<AiderTaskStartResult>

        /** Cancel the specified running task owned by this window. */
        cancelTask: (taskId: string) => Promise<{ cancelled: boolean }>

        onOutput: (callback: (data: AiderOutput) => void) => () => void
        onComplete: (callback: (data: AiderTaskComplete) => void) => () => void
        onError: (callback: (data: AiderTaskError) => void) => () => void
      }

      codex: {
        connect: () => Promise<CodexConnectionResult>
        startReadOnlyThread: () => Promise<CodexThread>
        sendStream: (requestId: string, message: string) => void
        cancelStream: (requestId: string) => void
        disconnect: () => Promise<{ connected: false }>
        onStreamDelta: (callback: (data: CodexStreamDelta) => void) => () => void
        onStreamDone: (callback: (data: CodexStreamDone) => void) => () => void
        onStreamError: (callback: (data: CodexStreamError) => void) => () => void
        onConnectionLost: (callback: (data: CodexConnectionLost) => void) => () => void
      }

      ollama: {
        getStatus: () => Promise<{
          connected: boolean
          version: string | null
          error?: string
        }>

        getModels: () => Promise<OllamaModel[]>
        getRunningModels: () => Promise<OllamaRunningModel[]>
        switchModel: (model: string) => Promise<{ activeModel: string; unloadedModels: string[] }>
        killAll: () => Promise<{ stopped: true; unloadedModels: string[] }>

        chat: (
          model: string,
          messages: OllamaMessage[],
        ) => Promise<OllamaChatResponse>

        startStream: (
          requestId: string,
          model: string,
          messages: OllamaMessage[],
        ) => void

        cancelStream: (
          requestId: string,
        ) => void

        onStreamToken: (
          callback: (data: OllamaStreamToken) => void,
        ) => () => void

        onStreamDone: (
          callback: (data: OllamaStreamDone) => void,
        ) => () => void

        onStreamError: (
          callback: (data: OllamaStreamError) => void,
        ) => () => void

        onStreamCancelled: (
          callback: (data: OllamaStreamCancelled) => void,
        ) => () => void
      }
    }
  }
}
