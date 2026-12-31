import Editor from '@monaco-editor/react'
import { Box, Button, IconButton, Stack, Typography } from '@mui/material'
import {
  FileCode2,
  Columns2,
  FolderOpen,
  Save,
  Sparkles,
  X,
} from 'lucide-react'

export type EditorTab = {
  path: string
  content: string
  savedContent: string
  isLoading: boolean
  isSaving: boolean
  saveStatus: string
  error: string | null
}

export type EditorColors = {
  panel: string
  panelAlt: string
  border: string
  text: string
  muted: string
  gold: string
  goldHover: string
}

type EditorPanelProps = {
  colors: EditorColors
  dark: boolean
  workspaceName: string
  workspacePath: string | null
  openTabs: EditorTab[]
  activeFilePath: string | null
  isDirty: boolean
  isSaving: boolean
  saveStatus: string
  fileLoading: boolean
  fileError: string | null
  fileContent: string | null
  onSelectTab: (path: string) => void
  onCloseTab: (path: string) => void
  onSaveFile: () => void
  onContentChange: (path: string, content: string) => void
  onOpenProject: () => void
  paneNumber: number
  paneCount: number
  onDropFile: (path: string) => void
  onSplitPane: () => void
}

function getEditorLanguage(filePath: string | null): string {
  const extension = filePath?.split('.').pop()?.toLowerCase() ?? ''

  const languages: Record<string, string> = {
    c: 'c',
    cc: 'cpp',
    cpp: 'cpp',
    cs: 'csharp',
    css: 'css',
    go: 'go',
    h: 'cpp',
    hpp: 'cpp',
    html: 'html',
    java: 'java',
    js: 'javascript',
    jsx: 'javascript',
    json: 'json',
    jsonc: 'jsonc',
    md: 'markdown',
    mjs: 'javascript',
    mts: 'typescript',
    php: 'php',
    ps1: 'powershell',
    py: 'python',
    rb: 'ruby',
    rs: 'rust',
    scss: 'scss',
    sh: 'shell',
    sql: 'sql',
    svg: 'xml',
    ts: 'typescript',
    tsx: 'typescript',
    txt: 'plaintext',
    xml: 'xml',
    yaml: 'yaml',
    yml: 'yaml',
  }

  return languages[extension] ?? 'plaintext'
}

export default function EditorPanel({
  colors,
  dark,
  workspaceName,
  workspacePath,
  openTabs,
  activeFilePath,
  isDirty,
  isSaving,
  saveStatus,
  fileLoading,
  fileError,
  fileContent,
  onSelectTab,
  onCloseTab,
  onSaveFile,
  onContentChange,
  onOpenProject,
  paneNumber,
  paneCount,
  onDropFile,
  onSplitPane,
}: EditorPanelProps) {
  return (
    <Box
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        const path = event.dataTransfer.getData('application/x-obsidian-workspace-file')
        if (path) onDropFile(path)
      }}
      sx={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <Stack
        direction="row"
        sx={{
          alignItems: 'center',
          justifyContent: 'space-between',
          height: 43,
          px: 2,
          bgcolor: colors.panel,
          borderBottom: `1px solid ${colors.border}`,
        }}
      >
        <Stack
          direction="row"
          spacing={0.5}
          sx={{
            alignItems: 'center',
            flex: 1,
            minWidth: 0,
            overflowX: 'auto',
            mr: 1,
          }}
        >
          {openTabs.length > 0 ? (
            openTabs.map((tab) => {
              const isActive = tab.path === activeFilePath
              const tabIsDirty = tab.content !== tab.savedContent

              return (
                <Stack
                  key={tab.path}
                  direction="row"
                  onClick={() => onSelectTab(tab.path)}
                  sx={{
                    alignItems: 'center',
                    gap: 0.8,
                    px: 1.2,
                    height: 32,
                    flexShrink: 0,
                    cursor: 'pointer',
                    borderRadius: '6px 6px 0 0',
                    bgcolor: isActive ? colors.panelAlt : 'transparent',
                    borderBottom: isActive
                      ? `2px solid ${colors.gold}`
                      : '2px solid transparent',
                    color: isActive ? colors.text : colors.muted,
                    '&:hover': { bgcolor: colors.panelAlt },
                  }}
                >
                  <FileCode2 size={14} color="#78a9d6" />

                  <Typography
                    variant="caption"
                    sx={{
                      maxWidth: 150,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {tab.path.split(/[\\/]/).pop()}
                  </Typography>

                  {tabIsDirty && (
                    <Box
                      sx={{
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        bgcolor: colors.gold,
                      }}
                    />
                  )}

                  <IconButton
                    size="small"
                    aria-label={`Close ${tab.path.split(/[\\/]/).pop()}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      onCloseTab(tab.path)
                    }}
                    sx={{
                      p: 0.25,
                      color: colors.muted,
                      '&:hover': { color: colors.text },
                    }}
                  >
                    <X size={13} />
                  </IconButton>
                </Stack>
              )
            })
          ) : (
            <Typography variant="body2" sx={{ color: colors.muted }}>
              {workspacePath ? `${workspaceName} · Editor ${paneNumber}` : 'Welcome'}
            </Typography>
          )}
        </Stack>

        <Stack
          direction="row"
          spacing={1.5}
          sx={{ alignItems: 'center' }}
        >
          {paneCount < 3 && (
            <IconButton size="small" aria-label="Split editor to the right" onClick={onSplitPane} sx={{ color: colors.muted }}>
              <Columns2 size={15} />
            </IconButton>
          )}
          <Typography
            variant="caption"
            sx={{ color: isDirty ? colors.gold : colors.muted }}
          >
            {isDirty ? '● Unsaved changes' : saveStatus || 'EDITOR'}
          </Typography>

          <Button
            size="small"
            variant="outlined"
            startIcon={<Save size={14} />}
            disabled={!isDirty || isSaving}
            onClick={onSaveFile}
            sx={{
              minWidth: 0,
              px: 1.2,
              py: 0.35,
              color: colors.gold,
              borderColor: colors.border,
              '&:hover': {
                borderColor: colors.gold,
                bgcolor: colors.panelAlt,
              },
              '&.Mui-disabled': {
                color: colors.muted,
                borderColor: colors.border,
              },
            }}
          >
            {isSaving ? 'Saving…' : 'Save'}
          </Button>
        </Stack>
      </Stack>

      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          background: dark ? '#0b0b0b' : '#fbfbf9',
          transition: 'background 180ms ease',
        }}
      >
        {fileLoading ? (
          <Typography sx={{ p: 3, color: colors.muted }}>
            Opening {activeFilePath}…
          </Typography>
        ) : fileError ? (
          <Typography sx={{ p: 3, color: '#e57373' }}>
            {fileError}
          </Typography>
        ) : fileContent !== null ? (
          <Box sx={{ width: '100%', height: '100%', overflow: 'hidden' }}>
            <Editor
              height="100%"
              width="100%"
              language={getEditorLanguage(activeFilePath)}
              theme={dark ? 'vs-dark' : 'light'}
              value={fileContent}
              onChange={(value) => {
                if (!activeFilePath) return
                onContentChange(activeFilePath, value ?? '')
              }}
              options={{
                automaticLayout: true,
                bracketPairColorization: { enabled: true },
                cursorBlinking: 'smooth',
                folding: true,
                fontFamily: '"JetBrains Mono", Consolas, monospace',
                fontSize: 13,
                glyphMargin: true,
                lineNumbers: 'on',
                minimap: { enabled: false },
                padding: { top: 16, bottom: 16 },
                renderLineHighlight: 'all',
                scrollBeyondLastLine: false,
                smoothScrolling: true,
                tabSize: 2,
                wordWrap: 'off',
              }}
            />
          </Box>
        ) : (
          <Stack
            spacing={2}
            sx={{
              height: '100%',
              minHeight: 300,
              alignItems: 'center',
              justifyContent: 'center',
              p: 3,
              background: dark
                ? 'radial-gradient(ellipse at center, #19160f 0%, #090909 70%)'
                : 'radial-gradient(ellipse at center, #ffffff 0%, #f5f5f3 70%)',
            }}
          >
            <Box
              sx={{
                width: 68,
                height: 68,
                border: `1px solid ${colors.gold}`,
                borderRadius: 3,
                display: 'grid',
                placeItems: 'center',
                boxShadow: dark
                  ? '0 0 35px rgba(201,164,92,0.10)'
                  : '0 8px 30px rgba(0,0,0,0.06)',
              }}
            >
              <Sparkles size={30} color={colors.gold} />
            </Box>

            <Typography variant="h5" sx={{ fontWeight: 600 }}>
              {workspacePath
                ? 'Workspace selected.'
                : 'No workspace selected.'}
            </Typography>

            <Typography
              variant="body2"
              sx={{ color: colors.muted, textAlign: 'center' }}
            >
              {workspacePath
                ? 'Select a file in Explorer to open it here.'
                : 'Select a workspace to get started.'}
            </Typography>

            <Button
              variant="outlined"
              startIcon={<FolderOpen size={17} />}
              onClick={onOpenProject}
              sx={{
                mt: 1,
                color: colors.gold,
                borderColor: colors.gold,
                '&:hover': {
                  borderColor: colors.goldHover,
                  bgcolor: dark
                    ? 'rgba(201,164,92,0.08)'
                    : 'rgba(201,164,92,0.10)',
                },
              }}
            >
              {workspacePath ? 'Change Workspace' : 'Select Workspace'}
            </Button>
          </Stack>
        )}
      </Box>
    </Box>
  )
}
