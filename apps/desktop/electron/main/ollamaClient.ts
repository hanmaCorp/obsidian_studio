
const OLLAMA_BASE_URL = 'http://127.0.0.1:11434'
const OLLAMA_TIMEOUT = 120000
// Explicit context allocation prevents Ollama from choosing an undersized default.
// The UI must still keep prompts within this budget.
const OLLAMA_NUM_CTX = 16384

export interface OllamaModel {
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

export interface OllamaMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

interface OllamaTagsResponse {
  models: OllamaModel[]
}

interface OllamaVersionResponse {
  version: string
}

export interface OllamaRunningModel {
  name: string
  model?: string
  size?: number
  size_vram?: number
  expires_at?: string
}

interface OllamaPsResponse {
  models?: OllamaRunningModel[]
}

export interface OllamaChatResponse {
  model: string
  message: OllamaMessage
  done: boolean
}

interface OllamaStreamChunk {
  model?: string
  message?: {
    role?: 'assistant'
    content?: string
  }
  done?: boolean
  error?: string
}

async function ollamaRequest<T>(
  endpoint: string,
  options: RequestInit = {},
  timeoutMs = OLLAMA_TIMEOUT,
): Promise<T> {
  const response = await fetch(`${OLLAMA_BASE_URL}${endpoint}`, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  })

  if (!response.ok) {
    const errorText = await response.text()

    throw new Error(
      `Ollama error (${response.status}): ${errorText}`,
    )
  }

  return response.json() as Promise<T>
}

export async function getOllamaStatus() {
  try {
    const result = await ollamaRequest<OllamaVersionResponse>(
      '/api/version',
      { method: 'GET' },
    )

    return {
      connected: true,
      version: result.version,
    }
  } catch (error) {
    return {
      connected: false,
      version: null,
      error:
        error instanceof Error
          ? error.message
          : 'Unable to connect to Ollama',
    }
  }
}

export async function getOllamaModels(): Promise<OllamaModel[]> {
  const result = await ollamaRequest<OllamaTagsResponse>(
    '/api/tags',
    { method: 'GET' },
  )

  return result.models ?? []
}


/** Models currently resident in the Ollama runtime (not merely installed). */
export async function getOllamaRunningModels(): Promise<OllamaRunningModel[]> {
  const result = await ollamaRequest<OllamaPsResponse>('/api/ps', { method: 'GET' })
  return result.models ?? []
}

/** Load and retain a model until explicitly unloaded or Ollama exits. */
export async function loadOllamaModel(model: string): Promise<void> {
  if (!model.trim()) throw new Error('Please select an Ollama model.')
  await ollamaRequest('/api/generate', {
    method: 'POST',
    body: JSON.stringify({ model, prompt: '', stream: false, keep_alive: -1 }),
  })
}

/** Unload a model from memory without deleting its downloaded files. */
export async function unloadOllamaModel(model: string): Promise<void> {
  if (!model.trim()) return
  await ollamaRequest('/api/generate', {
    method: 'POST',
    body: JSON.stringify({ model, prompt: '', stream: false, keep_alive: 0 }),
  })
}

/**
 * Existing non-streaming chat function.
 * Kept for backward compatibility.
 */
export async function sendOllamaMessage(
  model: string,
  messages: OllamaMessage[],
  timeoutMs = OLLAMA_TIMEOUT,
  requestOptions?: {
    temperature?: number
    numPredict?: number
    keepAlive?: string
    jsonMode?: boolean
    numCtx?: number
  },
): Promise<OllamaChatResponse> {
  if (!model.trim()) {
    throw new Error('Please select an Ollama model.')
  }

  if (messages.length === 0) {
    throw new Error('At least one message is required.')
  }

  return ollamaRequest<OllamaChatResponse>('/api/chat', {
    method: 'POST',
    body: JSON.stringify({
      model,
      messages,
      stream: false,
      ...(requestOptions?.jsonMode ? { format: 'json' } : {}),
      keep_alive: requestOptions?.keepAlive ?? -1,
      options: {
        num_ctx: requestOptions?.numCtx ?? OLLAMA_NUM_CTX,
        ...(requestOptions?.temperature !== undefined
          ? { temperature: requestOptions.temperature }
          : {}),
        ...(requestOptions?.numPredict !== undefined
          ? { num_predict: requestOptions.numPredict }
          : {}),
      },
    }),
  }, timeoutMs)
}

/**
 * Streaming chat function.
 *
 * onToken receives each generated text fragment.
 * signal can be used to cancel generation.
 *
 * Returns the complete assistant response after generation finishes.
 */
export async function sendOllamaMessageStream(
  model: string,
  messages: OllamaMessage[],
  onToken: (token: string) => void,
  signal?: AbortSignal,
): Promise<OllamaChatResponse> {
  if (!model.trim()) {
    throw new Error('Please select an Ollama model.')
  }

  if (messages.length === 0) {
    throw new Error('At least one message is required.')
  }

  if (signal?.aborted) {
    throw new DOMException('Generation was cancelled.', 'AbortError')
  }

  const controller = new AbortController()

  const abortFromExternalSignal = () => {
    controller.abort(signal?.reason)
  }

  signal?.addEventListener('abort', abortFromExternalSignal, {
    once: true,
  })

  const timeout = setTimeout(() => {
    controller.abort(
      new DOMException('Ollama request timed out.', 'TimeoutError'),
    )
  }, OLLAMA_TIMEOUT)

  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        keep_alive: -1,
        options: { num_ctx: OLLAMA_NUM_CTX },
      }),
      signal: controller.signal,
    })

    if (!response.ok) {
      const errorText = await response.text()

      throw new Error(
        `Ollama error (${response.status}): ${errorText}`,
      )
    }

    if (!response.body) {
      throw new Error('Ollama returned an empty response stream.')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()

    let buffer = ''
    let completeContent = ''
    let responseModel = model
    let isDone = false

    const processLine = (line: string) => {
      const trimmedLine = line.trim()

      if (!trimmedLine) {
        return
      }

      let chunk: OllamaStreamChunk

      try {
        chunk = JSON.parse(trimmedLine) as OllamaStreamChunk
      } catch {
        throw new Error('Unable to parse an Ollama streaming response.')
      }

      if (chunk.error) {
        throw new Error(`Ollama error: ${chunk.error}`)
      }

      if (chunk.model) {
        responseModel = chunk.model
      }

      const token = chunk.message?.content ?? ''

      if (token) {
        completeContent += token
        onToken(token)
      }

      if (chunk.done) {
        isDone = true
      }
    }

    try {
      while (!isDone) {
        if (controller.signal.aborted) {
          throw new DOMException(
            'Generation was cancelled.',
            'AbortError',
          )
        }

        const { value, done } = await reader.read()

        if (done) {
          break
        }

        buffer += decoder.decode(value, { stream: true })

        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          processLine(line)

          if (isDone) {
            break
          }
        }
      }

      // Process any remaining buffered data.
      buffer += decoder.decode()

      if (buffer.trim()) {
        processLine(buffer)
      }
    } finally {
      reader.releaseLock()
    }

    if (!isDone) {
      throw new Error(
        'Ollama stream ended before generation completed.',
      )
    }

    return {
      model: responseModel,
      message: {
        role: 'assistant',
        content: completeContent,
      },
      done: true,
    }
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abortFromExternalSignal)
  }
}
