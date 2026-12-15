
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Box,
  CircularProgress,
  IconButton,
  MenuItem,
  Paper,
  Select,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import {
  Check,
  Copy,
  Grip,
  Maximize2,
  Minimize2,
  Send,
  Sparkles,
  Square,
  Wifi,
  WifiOff,
} from 'lucide-react'

type AssistantPanelColors = {
  panel: string
  panelAlt: string
  border: string
  text: string
  muted: string
  gold: string
}

type AssistantPanelProps = {
  colors: AssistantPanelColors
  dark: boolean
  message: string
  onMessageChange: (value: string) => void
  onSend: () => void
}

type ChatMessage = {
  role: 'user' | 'assistant'
  content: string
}

type Position = {
  x: number
  y: number
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

type ResizeState = {
  direction: ResizeDirection
  pointerX: number
  pointerY: number
  startX: number
  startY: number
  startWidth: number
  startHeight: number
}

const RESIZE_DIRECTIONS: ResizeDirection[] = [
  'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw',
]

function normalizeMarkdown(content: string) {
  // Some local models escape Markdown markers unnecessarily.
  return content.replace(
    /\\(?=(?:#{1,6}\s|\*\*|\*|[-+]\s|`|_))/g,
    '',
  )
}

function InlineMarkdown({
  text,
  colors,
  dark,
}: {
  text: string
  colors: AssistantPanelColors
  dark: boolean
}) {
  const pattern =
    /(`[^`]+`|\*\*.+?\*\*|~~.+?~~|\*[^*]+?\*|https?:\/\/[^\s]+)/g

  const parts = text.split(pattern)

  return (
    <>
      {parts.map((part, index) => {
        if (!part) return null

        if (part.startsWith('**') && part.endsWith('**')) {
          return (
            <Box
              component="strong"
              key={index}
              sx={{
                fontWeight: 750,
                color: colors.text,
              }}
            >
              {part.slice(2, -2)}
            </Box>
          )
        }

        if (part.startsWith('~~') && part.endsWith('~~')) {
          return (
            <Box
              component="span"
              key={index}
              sx={{ textDecoration: 'line-through', opacity: 0.7 }}
            >
              {part.slice(2, -2)}
            </Box>
          )
        }

        if (part.startsWith('`') && part.endsWith('`')) {
          return (
            <Box
              component="code"
              key={index}
              sx={{
                px: 0.7,
                py: 0.2,
                mx: 0.15,
                borderRadius: 0.8,
                bgcolor: dark
                  ? 'rgba(214,173,96,0.13)'
                  : 'rgba(150,105,35,0.10)',
                color: dark ? '#E7C58A' : '#805A20',
                fontFamily: '"JetBrains Mono", monospace',
                fontSize: '0.88em',
              }}
            >
              {part.slice(1, -1)}
            </Box>
          )
        }

        if (part.startsWith('*') && part.endsWith('*')) {
          return (
            <Box component="em" key={index}>
              {part.slice(1, -1)}
            </Box>
          )
        }

        if (part.startsWith('http://') || part.startsWith('https://')) {
          return (
            <Box
              component="a"
              key={index}
              href={part}
              target="_blank"
              rel="noreferrer"
              sx={{
                color: colors.gold,
                overflowWrap: 'anywhere',
                textDecoration: 'underline',
              }}
            >
              {part}
            </Box>
          )
        }

        return <span key={index}>{part}</span>
      })}
    </>
  )
}

function HighlightedCode({
  code,
  dark,
}: {
  code: string
  dark: boolean
}) {
  const tokenPattern =
    /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|if|else|for|while|class|extends|new|this|import|from|export|default|async|await|try|catch|throw|def|pass|in|is|None|True|False|self|print|public|private|protected|static|void|int|float|double|char|bool|using|namespace|include|struct|enum|switch|case|break|continue|interface|type|implements|package|fn|mut|pub)\b|\b\d+(?:\.\d+)?\b)/g

  const tokens = code.split(tokenPattern).filter((token) => token !== '')

  return (
    <code>
      {tokens.map((token, index) => {
        let color = dark ? '#E4E8F0' : '#252A34'

        if (/^(\/\/|#|\/\*)/.test(token)) {
          color = dark ? '#82917F' : '#71836D'
        } else if (/^["'`]/.test(token)) {
          color = dark ? '#D6A878' : '#A35D2B'
        } else if (/^\d/.test(token)) {
          color = dark ? '#B9A0E8' : '#7651A6'
        } else if (/^(const|let|var|function|return|if|else|for|while|class|extends|new|this|import|from|export|default|async|await|try|catch|throw|def|pass|in|is|None|True|False|self|print|public|private|protected|static|void|int|float|double|char|bool|using|namespace|include|struct|enum|switch|case|break|continue|interface|type|implements|package|fn|mut|pub)$/.test(token)) {
          color = dark ? '#D9A7E8' : '#8956A8'
        }

        return (
          <span key={index} style={{ color }}>
            {token}
          </span>
        )
      })}
    </code>
  )
}

function CodeBlock({
  code,
  language,
  colors,
  dark,
}: {
  code: string
  language: string
  colors: AssistantPanelColors
  dark: boolean
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  return (
    <Paper
      variant="outlined"
      sx={{
        my: 1.5,
        overflow: 'hidden',
        borderRadius: 2,
        borderColor: colors.border,
        bgcolor: dark ? '#111318' : '#F5F6F8',
      }}
    >
      <Stack
        direction="row"
        sx={{
          alignItems: 'center',
          justifyContent: 'space-between',
          px: 1.5,
          py: 0.8,
          borderBottom: `1px solid ${colors.border}`,
          bgcolor: dark ? '#191C22' : '#EAECF0',
        }}
      >
        <Typography
          variant="caption"
          sx={{
            color: colors.gold,
            fontWeight: 700,
            fontFamily: '"JetBrains Mono", monospace',
          }}
        >
          {language || 'CODE'}
        </Typography>

        <IconButton
          size="small"
          onClick={() => void handleCopy()}
          aria-label="Copy code"
          sx={{ color: colors.muted }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </IconButton>
      </Stack>

      <Box
        component="pre"
        sx={{
          m: 0,
          p: 1.8,
          overflowX: 'auto',
          color: dark ? '#E3E6ED' : '#252A34',
          fontFamily: '"JetBrains Mono", monospace',
          fontSize: 12.5,
          lineHeight: 1.75,
          whiteSpace: 'pre',
          '&::selection': {
            backgroundColor: 'rgba(210,165,90,0.35)',
          },
        }}
      >
        <HighlightedCode code={code} dark={dark} />
      </Box>
    </Paper>
  )
}

function MarkdownContent({
  content,
  colors,
  dark,
}: {
  content: string
  colors: AssistantPanelColors
  dark: boolean
}) {
  const normalized = normalizeMarkdown(content)
  const lines = normalized.split('\n')
  const elements: ReactNode[] = []

  let index = 0
  let key = 0

  const inline = (value: string) => (
    <InlineMarkdown text={value} colors={colors} dark={dark} />
  )

  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()

    if (!trimmed) {
      index++
      continue
    }

    // Fenced code blocks
    const codeMatch = trimmed.match(/^```([\w#+.-]*)\s*$/)

    if (codeMatch) {
      const language = codeMatch[1]
      const codeLines: string[] = []
      index++

      while (
        index < lines.length &&
        !lines[index].trim().startsWith('```')
      ) {
        codeLines.push(lines[index])
        index++
      }

      if (index < lines.length) index++

      elements.push(
        <CodeBlock
          key={key++}
          code={codeLines.join('\n')}
          language={language}
          colors={colors}
          dark={dark}
        />,
      )
      continue
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)

    if (headingMatch) {
      const level = headingMatch[1].length
      const fontSize = [23, 20, 17, 15, 14, 13][level - 1]

      elements.push(
        <Typography
          key={key++}
          component={`h${level}` as 'h1'}
          sx={{
            mt: level <= 2 ? 2 : 1.5,
            mb: 0.8,
            fontSize,
            lineHeight: 1.35,
            fontWeight: 750,
            color: colors.text,
            letterSpacing: '-0.025em',
          }}
        >
          {inline(headingMatch[2])}
        </Typography>,
      )

      index++
      continue
    }

    // Horizontal divider
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      elements.push(
        <Box
          key={key++}
          sx={{
            height: '1px',
            bgcolor: colors.border,
            my: 1.5,
          }}
        />,
      )
      index++
      continue
    }

    // Blockquotes
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []

      while (index < lines.length && lines[index].trim().startsWith('>')) {
        quoteLines.push(lines[index].trim().replace(/^>\s?/, ''))
        index++
      }

      elements.push(
        <Box
          key={key++}
          sx={{
            my: 1.2,
            pl: 1.5,
            py: 0.4,
            borderLeft: `3px solid ${colors.gold}`,
            color: colors.muted,
          }}
        >
          {quoteLines.map((quote, quoteIndex) => (
            <Typography
              key={quoteIndex}
              component="div"
              sx={{ fontSize: 14.5, lineHeight: 1.9 }}
            >
              {inline(quote)}
            </Typography>
          ))}
        </Box>,
      )
      continue
    }

    // Unordered lists
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []

      while (
        index < lines.length &&
        /^(\s*)[-*+]\s+/.test(lines[index])
      ) {
        items.push(lines[index].trim().replace(/^[-*+]\s+/, ''))
        index++
      }

      elements.push(
        <Box
          component="ul"
          key={key++}
          sx={{
            pl: 2.8,
            my: 0.7,
            '& li': {
              pl: 0.5,
              mb: 0.6,
              color: colors.text,
              fontSize: 14.5,
              lineHeight: 1.8,
            },
          }}
        >
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{inline(item)}</li>
          ))}
        </Box>,
      )
      continue
    }

    // Ordered lists
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = []

      while (
        index < lines.length &&
        /^\s*\d+[.)]\s+/.test(lines[index])
      ) {
        items.push(lines[index].trim().replace(/^\d+[.)]\s+/, ''))
        index++
      }

      elements.push(
        <Box
          component="ol"
          key={key++}
          sx={{
            pl: 2.8,
            my: 0.7,
            '& li': {
              pl: 0.5,
              mb: 0.6,
              color: colors.text,
              fontSize: 14.5,
              lineHeight: 1.8,
            },
          }}
        >
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{inline(item)}</li>
          ))}
        </Box>,
      )
      continue
    }

    // Normal paragraphs
    const paragraphLines = [trimmed]
    index++

    while (
      index < lines.length &&
      lines[index].trim() &&
      !/^#{1,6}\s/.test(lines[index].trim()) &&
      !/^```/.test(lines[index].trim()) &&
      !/^[-*+]\s+/.test(lines[index].trim()) &&
      !/^\d+[.)]\s+/.test(lines[index].trim()) &&
      !lines[index].trim().startsWith('>')
    ) {
      paragraphLines.push(lines[index].trim())
      index++
    }

    elements.push(
      <Typography
        key={key++}
        component="p"
        sx={{
          m: 0,
          mb: 1.1,
          color: colors.text,
          fontSize: 14.5,
          lineHeight: 1.9,
          overflowWrap: 'anywhere',
        }}
      >
        {paragraphLines.map((paragraphLine, paragraphIndex) => (
          <span key={paragraphIndex}>
            {paragraphIndex > 0 && ' '}
            {inline(paragraphLine)}
          </span>
        ))}
      </Typography>,
    )
  }

  return (
    <Box
      sx={{
        width: '100%',
        '& > :first-of-type': { mt: 0 },
        '& > :last-child': { mb: 0 },
      }}
    >
      {elements}
    </Box>
  )
}

function AssistantPanel({
  colors,
  dark,
  message,
  onMessageChange,
}: AssistantPanelProps) {
  const [connected, setConnected] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [models, setModels] = useState<OllamaModel[]>([])
  const [selectedModel, setSelectedModel] = useState('qwen3.5:9b')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loading, setLoading] = useState(false)
  const activeRequestIdRef = useRef<string | null>(null)

  const [panelWidth, setPanelWidth] = useState(() =>
    Math.min(480, window.innerWidth - 24),
  )
  const [panelHeight, setPanelHeight] = useState(() =>
    Math.min(780, window.innerHeight - 32),
  )
  const [position, setPosition] = useState<Position>(() => {
    const initialWidth = Math.min(480, window.innerWidth - 24)
    const initialHeight = Math.min(780, window.innerHeight - 32)

    return {
      x: Math.max(12, window.innerWidth - initialWidth - 24),
      y: Math.max(12, window.innerHeight - initialHeight - 24),
    }
  })
  const [expanded, setExpanded] = useState(false)

  const dragRef = useRef<{
    pointerX: number
    pointerY: number
    startX: number
    startY: number
  } | null>(null)

  const resizeRef = useRef<ResizeState | null>(null)
  const restoreRef = useRef<{
    x: number
    y: number
    width: number
    height: number
  } | null>(null)

  const clampPosition = useCallback((
    x: number,
    y: number,
    width = panelWidth,
    height = panelHeight,
  ): Position => ({
    x: Math.max(12, Math.min(x, window.innerWidth - width - 12)),
    y: Math.max(12, Math.min(y, window.innerHeight - height - 12)),
  }), [panelWidth, panelHeight])

  const handleDragStart = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return
    if ((event.target as HTMLElement).closest('button')) return

    event.preventDefault()

    dragRef.current = {
      pointerX: event.clientX,
      pointerY: event.clientY,
      startX: position.x,
      startY: position.y,
    }

    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleDragMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!dragRef.current) return

    const drag = dragRef.current
    setPosition(
      clampPosition(
        drag.startX + event.clientX - drag.pointerX,
        drag.startY + event.clientY - drag.pointerY,
      ),
    )
  }

  const handleDragEnd = () => {
    dragRef.current = null
  }

  const handleResizeStart = (
    event: React.PointerEvent<HTMLDivElement>,
    direction: ResizeDirection,
  ) => {
    if (expanded || event.button !== 0) return

    event.preventDefault()
    event.stopPropagation()

    resizeRef.current = {
      direction,
      pointerX: event.clientX,
      pointerY: event.clientY,
      startX: position.x,
      startY: position.y,
      startWidth: panelWidth,
      startHeight: panelHeight,
    }

    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleResizeMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const resize = resizeRef.current
    if (!resize) return

    const dx = event.clientX - resize.pointerX
    const dy = event.clientY - resize.pointerY
    const west = resize.direction.includes('w')
    const north = resize.direction.includes('n')
    const east = resize.direction.includes('e')
    const south = resize.direction.includes('s')

    const maxWidth = window.innerWidth - 24
    const maxHeight = window.innerHeight - 24

    let nextWidth = resize.startWidth
    let nextHeight = resize.startHeight
    let nextX = resize.startX
    let nextY = resize.startY

    if (east) nextWidth = Math.min(maxWidth, Math.max(360, resize.startWidth + dx))
    if (south) nextHeight = Math.min(maxHeight, Math.max(420, resize.startHeight + dy))

    if (west) {
      nextWidth = Math.min(maxWidth, Math.max(360, resize.startWidth - dx))
      nextX = resize.startX + resize.startWidth - nextWidth
    }

    if (north) {
      nextHeight = Math.min(maxHeight, Math.max(420, resize.startHeight - dy))
      nextY = resize.startY + resize.startHeight - nextHeight
    }

    nextWidth = Math.min(nextWidth, window.innerWidth - nextX - 12)
    nextHeight = Math.min(nextHeight, window.innerHeight - nextY - 12)

    setPanelWidth(nextWidth)
    setPanelHeight(nextHeight)
    setPosition(clampPosition(nextX, nextY, nextWidth, nextHeight))
  }

  const handleResizeEnd = () => {
    resizeRef.current = null
  }

  const toggleExpanded = () => {
    if (!expanded) {
      restoreRef.current = {
        x: position.x,
        y: position.y,
        width: panelWidth,
        height: panelHeight,
      }
      setPosition({ x: 20, y: 20 })
      setPanelWidth(Math.max(360, window.innerWidth - 40))
      setPanelHeight(Math.max(420, window.innerHeight - 40))
      setExpanded(true)
    } else {
      const previous = restoreRef.current
      if (previous) {
        const width = Math.min(previous.width, window.innerWidth - 24)
        const height = Math.min(previous.height, window.innerHeight - 24)
        setPanelWidth(width)
        setPanelHeight(height)
        setPosition(clampPosition(previous.x, previous.y, width, height))
      }
      setExpanded(false)
    }
  }

  useEffect(() => {
    const handleResize = () => {
      if (expanded) {
        setPanelWidth(Math.max(360, window.innerWidth - 40))
        setPanelHeight(Math.max(420, window.innerHeight - 40))
        setPosition({ x: 20, y: 20 })
      } else {
        setPanelWidth((current) => Math.min(current, window.innerWidth - 24))
        setPanelHeight((current) => Math.min(current, window.innerHeight - 24))
        setPosition((current) => clampPosition(current.x, current.y))
      }
    }

    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [expanded, clampPosition])

  useEffect(() => {
    let active = true

    const initializeOllama = async () => {
      try {
        const status = await window.electronAPI.ollama.getStatus()

        if (!active) return

        setConnected(status.connected)
        setConnectionError(status.error ?? '')

        if (!status.connected) return

        const availableModels =
          await window.electronAPI.ollama.getModels()

        if (!active) return

        setModels(availableModels)

        if (
          !availableModels.some(
            (model) => model.name === 'qwen3.5:9b',
          )
        ) {
          setSelectedModel(availableModels[0]?.name ?? '')
        }
      } catch (error) {
        if (!active) return

        setConnected(false)
        setConnectionError(
          error instanceof Error
            ? error.message
            : 'Unable to connect to Ollama.',
        )
      }
    }

    void initializeOllama()

    return () => {
      active = false
    }
  }, [])

  // Register streaming listeners once and route events to the active request.
  useEffect(() => {
    const unsubscribeToken = window.electronAPI.ollama.onStreamToken(
      ({ requestId, token }) => {
        if (activeRequestIdRef.current !== requestId) return

        setMessages((current) => {
          const next = [...current]
          const lastMessage = next[next.length - 1]

          if (lastMessage?.role === 'assistant') {
            next[next.length - 1] = {
              ...lastMessage,
              content: lastMessage.content + token,
            }
          }

          return next
        })
      },
    )

    const unsubscribeDone = window.electronAPI.ollama.onStreamDone(
      ({ requestId, response }) => {
        if (activeRequestIdRef.current !== requestId) return

        // Keep the streamed text as rendered; use the final response as a
        // safeguard in case the stream completed without delivering tokens.
        setMessages((current) => {
          const next = [...current]
          const lastMessage = next[next.length - 1]

          if (lastMessage?.role === 'assistant' && !lastMessage.content) {
            next[next.length - 1] = {
              ...lastMessage,
              content: response.message.content,
            }
          }

          return next
        })

        activeRequestIdRef.current = null
        setLoading(false)
      },
    )

    const unsubscribeError = window.electronAPI.ollama.onStreamError(
      ({ requestId, error }) => {
        if (
          requestId !== null &&
          activeRequestIdRef.current !== requestId
        ) {
          return
        }

        if (requestId === null && activeRequestIdRef.current === null) return

        setMessages((current) => {
          const next = [...current]
          const lastMessage = next[next.length - 1]

          if (lastMessage?.role === 'assistant') {
            next[next.length - 1] = {
              ...lastMessage,
              content: lastMessage.content
                ? `${lastMessage.content}\n\n**Error:** ${error}`
                : `Error: ${error}`,
            }
          }

          return next
        })

        activeRequestIdRef.current = null
        setLoading(false)
      },
    )

    const unsubscribeCancelled = window.electronAPI.ollama.onStreamCancelled(
      ({ requestId }) => {
        if (activeRequestIdRef.current !== requestId) return

        activeRequestIdRef.current = null
        setLoading(false)
      },
    )

    return () => {
      const activeRequestId = activeRequestIdRef.current

      if (activeRequestId) {
        window.electronAPI.ollama.cancelStream(activeRequestId)
      }

      unsubscribeToken()
      unsubscribeDone()
      unsubscribeError()
      unsubscribeCancelled()
    }
  }, [])

  const handleSend = () => {
    const userMessage = message.trim()

    if (!userMessage || loading || !selectedModel || !connected) {
      return
    }

    const requestId = crypto.randomUUID()
    const updatedMessages: ChatMessage[] = [
      ...messages,
      {
        role: 'user',
        content: userMessage,
      },
      {
        role: 'assistant',
        content: '',
      },
    ]

    activeRequestIdRef.current = requestId
    setMessages(updatedMessages)
    onMessageChange('')
    setLoading(true)

    window.electronAPI.ollama.startStream(
      requestId,
      selectedModel,
      updatedMessages.slice(0, -1),
    )
  }

  const handleStopGeneration = () => {
    const requestId = activeRequestIdRef.current

    if (!requestId) return

    window.electronAPI.ollama.cancelStream(requestId)
    activeRequestIdRef.current = null
    setLoading(false)
  }

  return (
    <Paper
      elevation={dark ? 18 : 8}
      sx={{
        position: 'fixed',
        left: position.x,
        top: position.y,
        width: panelWidth,
        height: panelHeight,
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: 'calc(100vh - 24px)',
        zIndex: 1300,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        overflow: 'hidden',
        bgcolor: colors.panel,
        color: colors.text,
        border: `1px solid ${colors.border}`,
        borderRadius: 3,
        boxShadow: dark
          ? '0 18px 65px rgba(0,0,0,0.55), 0 2px 12px rgba(0,0,0,0.35)'
          : '0 18px 55px rgba(30,35,45,0.18)',
      }}
    >
      {/* Draggable title bar */}
      <Stack
        direction="row"
        onPointerDown={handleDragStart}
        onPointerMove={handleDragMove}
        onPointerUp={handleDragEnd}
        onPointerCancel={handleDragEnd}
        sx={{
          justifyContent: 'space-between',
          alignItems: 'center',
          px: 2,
          py: 1.6,
          cursor: 'grab',
          userSelect: 'none',
          touchAction: 'none',
          borderBottom: `1px solid ${colors.border}`,
          '&:active': { cursor: 'grabbing' },
          flexShrink: 0,
        }}
      >
        <Stack direction="row" spacing={1.1} sx={{ alignItems: 'center' }}>
          <Sparkles size={18} color={colors.gold} />
          <Typography sx={{ fontWeight: 750, fontSize: 14 }}>
            AI Assistant
          </Typography>
          <Box
            sx={{
              px: 0.8,
              py: 0.25,
              borderRadius: 1,
              bgcolor: dark
                ? 'rgba(214,173,96,0.12)'
                : 'rgba(150,105,35,0.10)',
              color: colors.gold,
              fontSize: 9,
              fontWeight: 800,
              letterSpacing: 0.7,
            }}
          >
            LOCAL
          </Box>
        </Stack>

        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
          <IconButton
            size="small"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={toggleExpanded}
            aria-label={expanded ? 'Restore chat size' : 'Expand chat'}
            title={expanded ? 'Restore' : 'Expand'}
            sx={{ color: colors.muted, cursor: 'pointer' }}
          >
            {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </IconButton>
          {!expanded && <Grip size={17} color={colors.muted} />}
        </Stack>
      </Stack>

      {/* Model selector */}
      <Box sx={{ p: 1.7, flexShrink: 0 }}>
        <Paper
          variant="outlined"
          sx={{
            p: 1.4,
            bgcolor: colors.panelAlt,
            color: colors.text,
            borderColor: colors.border,
            borderRadius: 2,
            boxShadow: dark
              ? 'inset 0 1px 0 rgba(255,255,255,0.025)'
              : '0 2px 8px rgba(0,0,0,0.035)',
          }}
        >
          <Typography
            variant="caption"
            sx={{
              fontWeight: 800,
              color: colors.gold,
              letterSpacing: 0.8,
              fontSize: 10,
            }}
          >
            MODEL
          </Typography>

          <Select
            fullWidth
            size="small"
            value={selectedModel}
            displayEmpty
            disabled={!connected || models.length === 0 || loading}
            onChange={(event) => setSelectedModel(event.target.value)}
            sx={{
              mt: 0.8,
              color: colors.text,
              fontSize: 12.5,
              '& .MuiOutlinedInput-notchedOutline': {
                borderColor: colors.border,
              },
              '& .MuiSvgIcon-root': {
                color: colors.muted,
              },
            }}
          >
            {models.map((model) => (
              <MenuItem key={model.name} value={model.name}>
                {model.name}
              </MenuItem>
            ))}
          </Select>

          <Stack
            direction="row"
            spacing={0.75}
            sx={{ alignItems: 'center', mt: 1 }}
          >
            {connected ? (
              <Wifi size={14} color="#36B37E" />
            ) : (
              <WifiOff size={14} color="#E05D5D" />
            )}

            <Typography
              variant="caption"
              sx={{
                color: connected ? '#36B37E' : '#E05D5D',
                fontSize: 11,
              }}
            >
              {connected ? 'Ollama connected' : 'Ollama disconnected'}
            </Typography>
          </Stack>

          {!connected && connectionError && (
            <Typography
              variant="caption"
              sx={{
                color: colors.muted,
                display: 'block',
                mt: 0.75,
                overflowWrap: 'anywhere',
              }}
            >
              {connectionError}
            </Typography>
          )}

          {connected && models.length === 0 && (
            <Typography
              variant="caption"
              sx={{ color: colors.muted, display: 'block', mt: 0.75 }}
            >
              No models found. Pull a model using Ollama first.
            </Typography>
          )}
        </Paper>
      </Box>

      {/* Conversation */}
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          px: 1.7,
          py: 1,
          scrollbarWidth: 'thin',
          scrollbarColor: `${colors.border} transparent`,
          '&::-webkit-scrollbar': { width: 6 },
          '&::-webkit-scrollbar-thumb': {
            backgroundColor: colors.border,
            borderRadius: 5,
          },
        }}
      >
        {messages.length === 0 ? (
          <Stack
            spacing={1.5}
            sx={{
              height: '100%',
              alignItems: 'center',
              justifyContent: 'center',
              px: 2,
            }}
          >
            <Box
              sx={{
                width: 52,
                height: 52,
                display: 'grid',
                placeItems: 'center',
                borderRadius: 3,
                bgcolor: dark
                  ? 'rgba(214,173,96,0.10)'
                  : 'rgba(150,105,35,0.09)',
              }}
            >
              <Sparkles size={25} color={colors.gold} />
            </Box>

            <Typography sx={{ fontWeight: 700, fontSize: 15 }}>
              Build with intelligence.
            </Typography>

            <Typography
              sx={{
                color: colors.muted,
                textAlign: 'center',
                fontSize: 12.5,
                lineHeight: 1.8,
                maxWidth: 260,
              }}
            >
              Ask questions, plan features, or let your local agent work on
              your project.
            </Typography>
          </Stack>
        ) : (
          <Stack spacing={2.2} sx={{ pb: 1 }}>
            {messages.map((chatMessage, index) => {
              const isUser = chatMessage.role === 'user'

              return (
                <Box
                  key={`${index}-${chatMessage.role}`}
                  sx={{
                    width: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: isUser ? 'flex-end' : 'stretch',
                  }}
                >
                  <Typography
                    variant="caption"
                    sx={{
                      display: 'block',
                      color: isUser ? colors.muted : colors.gold,
                      mb: 0.7,
                      px: 0.3,
                      fontWeight: 750,
                      fontSize: 10.5,
                      letterSpacing: 0.35,
                    }}
                  >
                    {isUser ? 'YOU' : selectedModel.toUpperCase()}
                  </Typography>

                  <Paper
                    variant="outlined"
                    sx={{
                      width: isUser ? 'fit-content' : '100%',
                      maxWidth: '100%',
                      p: isUser ? 1.4 : 1.6,
                      bgcolor: isUser
                        ? colors.panelAlt
                        : dark
                          ? 'rgba(255,255,255,0.018)'
                          : '#FFFFFF',
                      borderColor: colors.border,
                      borderRadius: isUser
                        ? '14px 4px 14px 14px'
                        : '4px 14px 14px 14px',
                      boxShadow: isUser
                        ? 'none'
                        : dark
                          ? '0 3px 12px rgba(0,0,0,0.10)'
                          : '0 2px 9px rgba(0,0,0,0.035)',
                    }}
                  >
                    {isUser ? (
                      <Typography
                        sx={{
                          color: colors.text,
                          fontSize: 14.5,
                          lineHeight: 1.8,
                          whiteSpace: 'pre-wrap',
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {chatMessage.content}
                      </Typography>
                    ) : (
                      <MarkdownContent
                        content={chatMessage.content}
                        colors={colors}
                        dark={dark}
                      />
                    )}
                  </Paper>
                </Box>
              )
            })}

            {loading && (
              <Stack
                direction="row"
                spacing={1}
                sx={{ alignItems: 'center', py: 0.5 }}
              >
                <CircularProgress size={15} sx={{ color: colors.gold }} />
                <Typography
                  variant="caption"
                  sx={{ color: colors.muted, fontSize: 11 }}
                >
                  {selectedModel} is thinking...
                </Typography>
              </Stack>
            )}
          </Stack>
        )}
      </Box>

      {/* Message composer */}
      <Box
        sx={{
          p: 1.7,
          flexShrink: 0,
          borderTop: `1px solid ${colors.border}`,
          bgcolor: colors.panel,
        }}
      >
        <TextField
          fullWidth
          multiline
          maxRows={4}
          size="small"
          placeholder="Ask Obsidian anything..."
          value={message}
          disabled={!connected || loading || !selectedModel}
          onChange={(event) => onMessageChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void handleSend()
            }
          }}
          sx={{
            '& .MuiOutlinedInput-root': {
              bgcolor: colors.panelAlt,
              color: colors.text,
              fontSize: 13,
              borderRadius: 2,
              '& fieldset': { borderColor: colors.border },
              '&:hover fieldset': { borderColor: colors.gold },
              '&.Mui-focused fieldset': { borderColor: colors.gold },
            },
            '& .MuiInputBase-input::placeholder': {
              color: colors.muted,
              opacity: 0.85,
            },
          }}
        />

        <Stack
          direction="row"
          sx={{
            justifyContent: 'space-between',
            alignItems: 'center',
            mt: 1,
          }}
        >
          <Typography variant="caption" sx={{ color: colors.muted, fontSize: 10.5 }}>
            Local AI workspace · Shift + Enter for new line
          </Typography>

          <IconButton
            size="small"
            disabled={loading ? false : (
              !message.trim() ||
              !connected ||
              !selectedModel
            )}
            onClick={loading ? handleStopGeneration : handleSend}
            sx={{
              width: 34,
              height: 34,
              borderRadius: 2,
              bgcolor: colors.gold,
              color: dark ? '#171717' : '#FFFFFF',
              '&:hover': {
                bgcolor: colors.gold,
                filter: 'brightness(1.12)',
              },
              '&.Mui-disabled': {
                bgcolor: dark ? '#34312C' : '#E8E4DC',
                color: dark ? '#716B60' : '#A7A196',
              },
            }}
          >
            {loading ? <Square size={14} fill="currentColor" /> : <Send size={16} />}
          </IconButton>
        </Stack>
      </Box>

      {!expanded &&
        RESIZE_DIRECTIONS.map((direction) => {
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
            n: { top: 0, left: 12, right: 12, height: 5 },
            s: { bottom: 0, left: 12, right: 12, height: 5 },
            e: { right: 0, top: 12, bottom: 12, width: 5 },
            w: { left: 0, top: 12, bottom: 12, width: 5 },
            ne: { top: 0, right: 0, width: 14, height: 14 },
            nw: { top: 0, left: 0, width: 14, height: 14 },
            se: { bottom: 0, right: 0, width: 14, height: 14 },
            sw: { bottom: 0, left: 0, width: 14, height: 14 },
          }[direction]

          return (
            <Box
              key={direction}
              onPointerDown={(event) => handleResizeStart(event, direction)}
              onPointerMove={handleResizeMove}
              onPointerUp={handleResizeEnd}
              onPointerCancel={handleResizeEnd}
              sx={{
                position: 'absolute',
                zIndex: 5,
                ...edgeSx,
                cursor,
                touchAction: 'none',
                ...(horizontal && { minWidth: 5 }),
                ...(vertical && { minHeight: 5 }),
              }}
            />
          )
        })}
    </Paper>
  )
}

export default AssistantPanel
