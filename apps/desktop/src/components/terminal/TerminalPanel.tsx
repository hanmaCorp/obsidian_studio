import { useCallback, useEffect, useRef, useState } from 'react'
import { Box, Button, Stack, Typography } from '@mui/material'
import { ChevronDown, ChevronUp, Maximize2, Minimize2, Plus, Terminal } from 'lucide-react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

export type TerminalPanelColors = { panel: string; border: string; muted: string; gold: string }
type TerminalPanelProps = {
  colors: TerminalPanelColors
  workspacePath: string | null
  open: boolean
  onToggle: () => void
  pendingCommand?: { command: string; cwd: string } | null
  onCommandHandled?: () => void
  onActivity?: (description: string) => void
}

type ViewSession = { id: string; label: string; instance: XTerm; fit: FitAddon; cwd: string; opened: boolean }

export default function TerminalPanel({ colors, workspacePath, open, onToggle, pendingCommand, onCommandHandled, onActivity }: TerminalPanelProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const sessions = useRef<ViewSession[]>([])
  const [sessionViews, setSessionViews] = useState<ViewSession[]>([])
  const [activeId, setActiveId] = useState('')
  const [error, setError] = useState('')
  const [fullscreen, setFullscreen] = useState(false)
  const lastCommandKey = useRef('')
  const active = sessionViews.find((session) => session.id === activeId)

  const createTerminal = useCallback(async (): Promise<ViewSession | null> => {
    if (!workspacePath || !hostRef.current) return null
    setError('')
    const instance = new XTerm({ cursorBlink: true, fontFamily: 'Cascadia Code, Consolas, monospace', fontSize: 13, theme: { background: '#111214', foreground: '#e7e7e7', cursor: '#d7ad52' }, convertEol: true })
    const fit = new FitAddon()
    instance.loadAddon(fit)
    const session = await window.electronAPI.terminal.create(100, 24)
    const view: ViewSession = { id: session.sessionId, label: `pwsh ${sessions.current.length + 1}`, instance, fit, cwd: session.cwd, opened: false }
    sessions.current = [...sessions.current, view]
    setSessionViews(sessions.current)
    setActiveId(view.id)
    instance.onData((data) => { void window.electronAPI.terminal.write(view.id, data) })
    const removeData = window.electronAPI.terminal.onData((event) => { if (event.sessionId === view.id) instance.write(event.data) })
    const removeExit = window.electronAPI.terminal.onExit((event) => { if (event.sessionId === view.id) instance.writeln(`\r\n[terminal exited: ${event.exitCode ?? event.signal ?? 'unknown'}]`) })
    instance.attachCustomKeyEventHandler((event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v' && event.type === 'keydown') return false
      return true
    })
    ;(view as ViewSession & { cleanup?: () => void }).cleanup = () => { removeData(); removeExit() }
    onActivity?.(`Terminal session started in ${session.cwd}`)
    return view
  }, [workspacePath, onActivity])

  useEffect(() => {
    if (!open || !workspacePath || sessions.current.length > 0 || pendingCommand?.command) return
    void createTerminal().catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
  }, [open, workspacePath, pendingCommand?.command, createTerminal])

  useEffect(() => {
    const current = sessions.current.find((session) => session.id === activeId)
    if (!current || !hostRef.current || !open) return
    if (!current.opened) {
      current.instance.open(hostRef.current)
      current.opened = true
    }
    const fit = () => { try { current.fit.fit(); void window.electronAPI.terminal.resize(current.id, current.instance.cols, current.instance.rows) } catch { /* hidden terminal */ } }
    const observer = new ResizeObserver(fit)
    observer.observe(hostRef.current)
    requestAnimationFrame(fit)
    return () => observer.disconnect()
  }, [activeId, open])

  useEffect(() => {
    if (!fullscreen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [fullscreen])

  useEffect(() => {
    const command = pendingCommand?.command
    const cwd = pendingCommand?.cwd
    if (!command || !cwd || !open) { if (!command) lastCommandKey.current = ''; return }
    const commandKey = `${cwd}\0${command}`
    if (lastCommandKey.current === commandKey) return
    lastCommandKey.current = commandKey
    const run = async () => {
      try {
        let view = sessions.current.find((session) => session.id === activeId && session.cwd === cwd)
        if (!view) {
          view = (await createTerminal()) ?? undefined
        }
        if (view) {
          await window.electronAPI.terminal.write(view.id, `${command}\r`)
          onActivity?.(`Approved command started in terminal: ${command}`)
        }
      } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
      finally { onCommandHandled?.() }
    }
    void run()
  }, [pendingCommand?.command, pendingCommand?.cwd, open, activeId, createTerminal, onCommandHandled, onActivity])

  useEffect(() => () => {
    for (const session of sessions.current) {
      ;(session as ViewSession & { cleanup?: () => void }).cleanup?.()
      session.instance.dispose()
      void window.electronAPI.terminal.close(session.id)
    }
  }, [])

  const height = open ? 260 : 38
  return (
    <Box sx={{
      ...(fullscreen
        ? { position: 'fixed', top: 48, right: 0, bottom: 0, left: 0, zIndex: 1400, height: 'auto' }
        : { position: 'relative', height }),
      flexShrink: 0,
      minHeight: 38,
      bgcolor: colors.panel,
      borderTop: `1px solid ${colors.border}`,
      display: 'flex',
      flexDirection: 'column',
    }}>
      <Stack direction="row" spacing={1} sx={{ px: 1, height: 38, flexShrink: 0, alignItems: 'center' }}>
        <Terminal size={15} color={colors.gold} />
        <Button size="small" onClick={onToggle} sx={{ color: colors.gold, minWidth: 0, fontSize: 11 }}>TERMINAL</Button>
        {sessionViews.map((session) => <Button key={session.id} size="small" onClick={() => setActiveId(session.id)} sx={{ color: session.id === activeId ? colors.gold : colors.muted, textTransform: 'none', minWidth: 0 }}>{session.label}</Button>)}
        <Button aria-label="New terminal" size="small" onClick={() => void createTerminal().catch((reason) => setError(String(reason)))} disabled={!workspacePath} sx={{ minWidth: 28, color: colors.muted }}><Plus size={15} /></Button>
        <Box sx={{ flex: 1 }} />
        <Typography variant="caption" sx={{ color: colors.muted }}>{active?.cwd ?? workspacePath ?? 'Select a workspace'}</Typography>
        <Button aria-label={fullscreen ? 'Restore terminal size' : 'Maximize terminal'} title={fullscreen ? 'Restore terminal' : 'Maximize terminal'} size="small" onClick={() => setFullscreen((value) => !value)} sx={{ minWidth: 30, color: colors.muted }}>{fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</Button>
        <Button aria-label={open ? 'Collapse terminal' : 'Expand terminal'} size="small" onClick={onToggle} sx={{ minWidth: 30, color: colors.muted }}>{open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}</Button>
      </Stack>
      <Box sx={{ minHeight: 0, flex: 1, p: 1, overflow: 'hidden', display: open ? 'block' : 'none' }}><Box ref={hostRef} sx={{ width: '100%', height: '100%' }} />{error && <Typography color="error" variant="caption">{error}</Typography>}</Box>
    </Box>
  )
}
