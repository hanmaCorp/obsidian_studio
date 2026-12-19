
import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import path from 'node:path'

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

interface JsonRpcMessage {
  jsonrpc: '2.0'
  id?: string | number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface ActiveTurn {
  resolve: (value: { turn: unknown; content: string }) => void
  reject: (error: Error) => void
  content: string
  timer: NodeJS.Timeout
}

export interface CodexClientOptions {
  cwd: string
  codexEntryPath?: string
  requestTimeoutMs?: number
}

export interface CodexThread {
  id: string
  cwd: string
}

export interface CodexTurnResult {
  threadId: string
  content: string
  turn: unknown
}

export interface CodexClientEvents {
  onTextDelta?: (delta: string) => void
  onNotification?: (
    method: string,
    params: Record<string, unknown>,
  ) => void
  onError?: (error: Error) => void
  onFatalError?: (error: Error) => void
}

function resolveCodexEntryPath(override?: string): string {
  if (override) {
    return path.resolve(override)
  }

  const configuredPath = process.env.OBSIDIAN_CODEX_ENTRY

  if (configuredPath) {
    return path.resolve(configuredPath)
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA

    if (!appData) {
      throw new Error(
        'APPDATA is unavailable. Configure OBSIDIAN_CODEX_ENTRY.',
      )
    }

    return path.join(
      appData,
      'npm',
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    )
  }

  throw new Error(
    'Configure OBSIDIAN_CODEX_ENTRY with the absolute path to Codex bin/codex.js.',
  )
}

export class CodexAppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null

  private readonly pending = new Map<
    string | number,
    PendingRequest
  >()

  private readonly options: Required<
    Pick<CodexClientOptions, 'cwd' | 'requestTimeoutMs'>
  > &
    Pick<CodexClientOptions, 'codexEntryPath'>

  private readonly events: CodexClientEvents

  private stdoutBuffer = ''
  private stderrBuffer = ''
  private nextRequestId = 1

  private threadId: string | null = null
  private initialized = false
  private disposed = false
  private fatalErrorNotified = false

  private activeTurn: ActiveTurn | null = null

  constructor(
    options: CodexClientOptions,
    events: CodexClientEvents = {},
  ) {
    this.options = {
      ...options,
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
    }

    this.events = events
  }

  async connect(): Promise<{ authMethod: string | null }> {
    if (this.disposed) {
      throw new Error('Codex client has been disposed.')
    }

    if (this.initialized) {
      throw new Error('Codex client is already initialized.')
    }

    const entryPath = resolveCodexEntryPath(
      this.options.codexEntryPath,
    )

    // Use standalone Node instead of Electron's process.execPath.
    const nodeExecutable =
      process.env.OBSIDIAN_NODE_BINARY ||
      (process.platform === 'win32' ? 'node.exe' : 'node')

    const child = spawn(
      nodeExecutable,
      [entryPath, 'app-server', '--listen', 'stdio://'],
      {
        cwd: this.options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      },
    )

    this.child = child

    child.stdout.setEncoding('utf8')

    child.stdout.on('data', (chunk: string) => {
      this.handleStdout(chunk)
    })

    child.stderr.setEncoding('utf8')

    child.stderr.on('data', (chunk: string) => {
      this.stderrBuffer = (
        this.stderrBuffer + chunk
      ).slice(-16_000)
    })

    child.on('error', (error) => {
      this.failProcess(error)
    })

    child.on('exit', (code, signal) => {
      if (this.disposed) return

      const details = this.stderrBuffer.trim()

      const reason =
        `Codex App Server exited (code=${code}, signal=${signal ?? 'none'}).`

      this.failProcess(
        new Error(
          details ? `${reason}\n${details}` : reason,
        ),
      )
    })

    try {
      await this.request('initialize', {
        clientInfo: {
          name: 'obsidian-studio',
          title: 'Obsidian Studio',
          version: '1.0.0',
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false,
        },
      })

      this.notify('initialized', {})

      this.initialized = true

      const auth = (await this.request('getAuthStatus', {
        includeToken: false,
        refreshToken: false,
      })) as {
        authMethod?: string | null
      }

      return {
        authMethod: auth.authMethod ?? null,
      }
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  async startReadOnlyThread(): Promise<CodexThread> {
    this.assertReady()

    const result = (await this.request('thread/start', {
      cwd: this.options.cwd,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    })) as {
      thread?: {
        id?: string
        cwd?: string
      }
    }

    const id = result.thread?.id

    if (!id) {
      throw new Error('Codex did not return a thread ID.')
    }

    this.threadId = id

    return {
      id,
      cwd: result.thread?.cwd ?? this.options.cwd,
    }
  }

  async sendMessage(text: string): Promise<CodexTurnResult> {
    this.assertReady()

    if (!this.threadId) {
      throw new Error(
        'Start a Codex thread before sending a message.',
      )
    }

    if (!text.trim()) {
      throw new Error('Message cannot be empty.')
    }

    if (this.activeTurn) {
      throw new Error('A Codex turn is already running.')
    }

    const completion = new Promise<{
      turn: unknown
      content: string
    }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectActiveTurn(
          new Error('Codex turn timed out.'),
        )
      }, 10 * 60 * 1000)

      this.activeTurn = {
        resolve,
        reject,
        content: '',
        timer,
      }
    })

    try {
      await this.request('turn/start', {
        threadId: this.threadId,
        input: [
          {
            type: 'text',
            text,
            text_elements: [],
          },
        ],
        cwd: this.options.cwd,
        approvalPolicy: 'never',
        sandboxPolicy: {
          type: 'readOnly',
          networkAccess: false,
        },
      })

      const result = await completion

      return {
        threadId: this.threadId,
        content: result.content,
        turn: result.turn,
      }
    } catch (error) {
      this.clearActiveTurn()
      throw error
    }
  }

  async interrupt(): Promise<void> {
    if (!this.threadId || !this.activeTurn) {
      return
    }

    await this.request('turn/interrupt', {
      threadId: this.threadId,
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return

    this.disposed = true

    this.clearActiveTurn()

    this.failPending(
      new Error('Codex client was closed.'),
    )

    const child = this.child
    this.child = null

    if (child && !child.killed) {
      child.kill()
    }

    this.initialized = false
    this.threadId = null
  }

  private assertReady(): void {
    if (
      this.disposed ||
      !this.child ||
      !this.initialized
    ) {
      throw new Error('Codex App Server is not connected.')
    }
  }

  private assertProcess(): void {
    if (!this.child || this.child.exitCode !== null) {
      throw new Error(
        'Codex App Server process is not running.',
      )
    }
  }

  private request(
    method: string,
    params: Record<string, JsonValue>,
  ): Promise<unknown> {
    this.assertProcess()

    const id = this.nextRequestId++

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)

        reject(
          new Error(`Codex request timed out: ${method}`),
        )
      }, this.options.requestTimeoutMs)

      this.pending.set(id, {
        resolve,
        reject,
        timer,
      })

      try {
        this.writeMessage({
          jsonrpc: '2.0',
          id,
          method,
          params,
        })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)

        reject(
          error instanceof Error
            ? error
            : new Error('Unable to send Codex request.'),
        )
      }
    })
  }

  private notify(
    method: string,
    params: Record<string, JsonValue>,
  ): void {
    this.assertProcess()

    this.writeMessage({
      jsonrpc: '2.0',
      method,
      params,
    })
  }

  private writeMessage(message: JsonRpcMessage): void {
    const child = this.child

    if (!child || !child.stdin.writable) {
      throw new Error(
        'Codex App Server stdin is unavailable.',
      )
    }

    child.stdin.write(
      `${JSON.stringify(message)}\n`,
    )
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk

    const lines = this.stdoutBuffer.split('\n')

    this.stdoutBuffer = lines.pop() ?? ''

    for (const line of lines) {
      const trimmed = line.trim()

      if (!trimmed) continue

      try {
        const message = JSON.parse(
          trimmed,
        ) as JsonRpcMessage

        this.handleMessage(message)
      } catch (error) {
        this.events.onError?.(
          error instanceof Error
            ? error
            : new Error(
                'Unable to parse Codex response.',
              ),
        )
      }
    }
  }

  private handleMessage(message: JsonRpcMessage): void {
    if (
      message.method &&
      message.id !== undefined
    ) {
      // This initial client does not grant server requests.
      this.writeMessage({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32000,
          message:
            `Unsupported Codex server request: ${message.method}`,
        },
      })

      return
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)

      if (!pending) return

      clearTimeout(pending.timer)
      this.pending.delete(message.id)

      if (message.error) {
        pending.reject(
          new Error(message.error.message),
        )
      } else {
        pending.resolve(message.result)
      }

      return
    }

    if (!message.method) return

    const params = message.params ?? {}

    if (
      message.method === 'item/agentMessage/delta'
    ) {
      const delta = params.delta

      if (
        typeof delta === 'string' &&
        this.activeTurn
      ) {
        this.activeTurn.content += delta
        this.events.onTextDelta?.(delta)
      }
    }

    if (message.method === 'turn/completed') {
      if (this.activeTurn) {
        const activeTurn = this.activeTurn

        clearTimeout(activeTurn.timer)

        activeTurn.resolve({
          turn: params.turn ?? params,
          content: activeTurn.content,
        })

        this.activeTurn = null
      }
    }

    if (message.method === 'turn/failed') {
      this.rejectActiveTurn(
        new Error('Codex reported that the turn failed.'),
      )
    }

    this.events.onNotification?.(
      message.method,
      params,
    )
  }

  private rejectActiveTurn(error: Error): void {
    if (!this.activeTurn) return

    clearTimeout(this.activeTurn.timer)

    this.activeTurn.reject(error)

    this.activeTurn = null
  }

  private clearActiveTurn(): void {
    this.rejectActiveTurn(
      new Error('Codex turn was cancelled.'),
    )
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }

    this.pending.clear()
  }

  private failAll(error: Error): void {
    this.failPending(error)
    this.rejectActiveTurn(error)

    this.events.onError?.(error)
  }

  private failProcess(error: Error): void {
    if (this.disposed || this.fatalErrorNotified) return

    this.fatalErrorNotified = true
    this.initialized = false
    this.threadId = null

    this.failPending(error)
    this.rejectActiveTurn(error)

    this.events.onFatalError?.(error)
  }
}
