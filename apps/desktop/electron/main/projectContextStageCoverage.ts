export interface ExecutionFlowFocusRange {
  startLine: number
  endLine: number
  score: number
  depth: number
}

const STREAM_EVENT_NAMES = ['streamStart', 'streamToken', 'streamEnd', 'streamError'] as const

/**
 * Identifies React/Webview message listeners by their event cases rather than
 * requiring a static call-graph edge from the extension host.
 */
export function isExecutionFlowEventListener(functionName: string, bodyText: string): boolean {
  const normalizedName = functionName.toLowerCase()
  const hasListenerShape = /handle|message|listener|event|onmessage/i.test(normalizedName) ||
    /addEventListener|onmessage|switch\s*\(/i.test(bodyText)
  const matchingEvents = STREAM_EVENT_NAMES.filter((eventName) =>
    new RegExp(`(?:case\\s*['"]${eventName}['"]|===?\\s*['"]${eventName}['"]|\\b${eventName}\\b)`).test(bodyText),
  )
  return hasListenerShape && matchingEvents.length >= 3
}

/**
 * Returns compact, stage-specific source windows.
 *
 * Important: bodyText is the exact TypeScript AST body for the function. All
 * searches happen inside that body, then ranges are translated back to file
 * line numbers. This prevents an earlier fetch() elsewhere in the same file
 * (for example getOllamaModels) from being mistaken for the chat request.
 */
export function getExecutionFlowFocusRanges(
  relativePath: string,
  content: string,
  functionName: string,
  bodyText = '',
): ExecutionFlowFocusRange[] {
  const fileLines = content.split(/\r?\n/)
  const normalizedName = functionName.toLowerCase()
  const normalizedPath = relativePath.toLowerCase()

  // Function bodies are extracted with node.getText(sourceFile), so their
  // exact text normally appears once in the source file. If it cannot be
  // located, fall back to file-wide scanning for backwards compatibility.
  const bodyOffset = bodyText ? content.indexOf(bodyText) : -1
  const hasScopedBody = bodyOffset >= 0
  const lines = hasScopedBody ? bodyText.split(/\r?\n/) : fileLines
  const startLineOffset = hasScopedBody
    ? content.slice(0, bodyOffset).split(/\r?\n/).length - 1
    : 0

  const ranges: ExecutionFlowFocusRange[] = []
  const addRange = (startLine: number, endLine: number, score: number) => {
    const localStart = Math.max(1, Math.min(lines.length, startLine))
    const localEnd = Math.max(localStart, Math.min(lines.length, endLine))
    const absoluteStart = localStart + startLineOffset
    const absoluteEnd = localEnd + startLineOffset
    if (!ranges.some((range) => range.startLine === absoluteStart && range.endLine === absoluteEnd)) {
      ranges.push({
        startLine: absoluteStart,
        endLine: absoluteEnd,
        score,
        depth: 0,
      })
    }
  }

  const addWindow = (lineIndex: number, before: number, after: number, score: number) => {
    addRange(lineIndex + 1 - before, lineIndex + 1 + after, score)
  }

  const isExtensionReceiver =
    /extension\.[cm]?[jt]sx?$/i.test(normalizedPath) ||
    /handlewebviewmessage/i.test(normalizedName)
  const isNamedMessageHandler =
    /handle.*(webview|message|listener)|(webview|message|listener).*handle/.test(normalizedName)
  const isStreamEventListener = isExecutionFlowEventListener(functionName, bodyText)
  const hasSendMessageCase = lines.some((line) => /case\s*['"]sendMessage['"]\s*:/i.test(line))

  if (isNamedMessageHandler || isStreamEventListener || (isExtensionReceiver && hasSendMessageCase)) {
    // For React effects, the enclosing callback contains both the nested
    // handleMessage function and its add/removeEventListener lifecycle. Prefer
    // that compact lifecycle range so retrieval keeps the handler declaration,
    // all stream cases, listener registration, and cleanup together.
    const listenerDeclarationIndex = lines.findIndex((line) =>
      /^\s*(?:(?:const|let|var)\s+handleMessage\s*=|function\s+handleMessage\b)/i.test(line),
    )
    const listenerRegistrationIndex = lines.findIndex((line) =>
      /addEventListener\s*\(\s*['"]message['"]\s*,\s*handleMessage\b/i.test(line),
    )
    const listenerCleanupIndex = lines.findIndex((line) =>
      /removeEventListener\s*\(\s*['"]message['"]\s*,\s*handleMessage\b/i.test(line),
    )

    if (
      isStreamEventListener &&
      listenerDeclarationIndex >= 0 &&
      listenerRegistrationIndex > listenerDeclarationIndex &&
      listenerCleanupIndex > listenerRegistrationIndex
    ) {
      // Keep listener lifecycle evidence separate from the event cases. A
      // single declaration-to-cleanup range also captures unrelated message
      // handlers in the same switch, so retain only the registration and
      // cleanup statements here.
      addRange(listenerRegistrationIndex + 1, Math.min(lines.length, listenerRegistrationIndex + 4), 125)
      addRange(listenerCleanupIndex + 1, Math.min(lines.length, listenerCleanupIndex + 5), 120)
    }

    const target = isExtensionReceiver && hasSendMessageCase
      ? /case\s*['"]sendMessage['"]\s*:/i
      : /case\s*['"](?:streamStart|streamToken|streamEnd|streamError)['"]\s*:/i

    const matchingCaseIndexes = lines
      .map((line, index) => target.test(line) ? index : -1)
      .filter((index) => index >= 0)

    if (matchingCaseIndexes.length > 0) {
      const firstCase = matchingCaseIndexes[0]
      const lastCase = matchingCaseIndexes[matchingCaseIndexes.length - 1]
      let end = lastCase + 1
      while (
        end < lines.length &&
        !/^\s*case\s+['"]/.test(lines[end]) &&
        !/^\s*default\s*:/.test(lines[end])
      ) {
        end += 1
      }
      // Keep the complete contiguous message-event case group in one excerpt.
      addRange(firstCase + 1, end, isExtensionReceiver ? 130 : 140)
    }

    // React listeners may use if/else comparisons rather than switch/case.
    if (ranges.length === 0 && isStreamEventListener) {
      const eventIndexes = lines
        .map((line, index) =>
          STREAM_EVENT_NAMES.some((eventName) => line.includes(eventName)) ? index : -1,
        )
        .filter((index) => index >= 0)

      if (eventIndexes.length > 0) {
        addRange(
          Math.max(1, eventIndexes[0] + 1 - 12),
          Math.min(lines.length, eventIndexes[eventIndexes.length - 1] + 1 + 24),
          135,
        )
      }
    }
  }

  if (/stream.*(ollama|chat)|(ollama|chat).*stream/.test(normalizedName)) {
    // Search only this function body, never the whole file. A separate model
    // discovery function may contain an earlier fetch() call.
    const requestLine = lines.findIndex((line) => /fetch\s*\(/i.test(line))
    const readerLine = lines.findIndex((line) => /getReader\s*\(|reader\.read\s*\(/i.test(line))

    if (requestLine >= 0 && readerLine >= requestLine) {
      // Include request setup, response validation, the complete read loop,
      // and its immediate completion/error handling.
      addRange(requestLine - 4, Math.min(lines.length, readerLine + 120), 150)
    } else if (requestLine >= 0 || readerLine >= 0) {
      const operationLine = requestLine >= 0 ? requestLine : readerLine
      addWindow(operationLine, 14, 48, 110)
    }
  }

  return ranges.sort((a, b) => b.score - a.score || a.startLine - b.startLine).slice(0, 4)
}
