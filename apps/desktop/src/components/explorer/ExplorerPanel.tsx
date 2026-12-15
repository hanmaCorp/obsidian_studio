
import type { ReactNode } from 'react'
import { Box, Divider, IconButton, Stack, Typography } from '@mui/material'
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  Plus,
  Search,
  Settings,
} from 'lucide-react'

export type WorkspaceEntry = {
  name: string
  type: 'directory' | 'file' | 'other'
  path: string
}

export type ExplorerColors = {
  panel: string
  panelAlt: string
  border: string
  text: string
  muted: string
  gold: string
}

type ExplorerPanelProps = {
  colors: ExplorerColors
  workspaceName: string
  workspacePath: string | null
  workspaceEntries: WorkspaceEntry[]
  workspaceError: string | null
  expandedPaths: Set<string>
  directoryEntries: Record<string, WorkspaceEntry[]>
  loadingDirectories: Set<string>
  activeFilePath: string | null
  onToggleDirectory: (entry: WorkspaceEntry) => void
  onOpenFile: (entry: WorkspaceEntry) => void
}

export default function ExplorerPanel({
  colors,
  workspaceName,
  workspacePath,
  workspaceEntries,
  workspaceError,
  expandedPaths,
  directoryEntries,
  loadingDirectories,
  activeFilePath,
  onToggleDirectory,
  onOpenFile,
}: ExplorerPanelProps) {
  const renderEntries = (
    entries: WorkspaceEntry[],
    depth = 0,
  ): ReactNode =>
    entries.map((entry) => {
      const isDirectory = entry.type === 'directory'
      const isExpanded = expandedPaths.has(entry.path)
      const isLoading = loadingDirectories.has(entry.path)
      const isActive = activeFilePath === entry.path

      return (
        <Box key={entry.path}>
          <Stack
            direction="row"
            onClick={() => {
              if (isDirectory) {
                onToggleDirectory(entry)
              } else if (entry.type === 'file') {
                onOpenFile(entry)
              }
            }}
            sx={{
              alignItems: 'center',
              gap: 0.8,
              pl: 1 + depth * 1.6,
              pr: 1,
              py: 0.55,
              minHeight: 29,
              cursor:
                isDirectory || entry.type === 'file'
                  ? 'pointer'
                  : 'default',
              borderRadius: 1,
              bgcolor: isActive ? colors.panelAlt : 'transparent',
              '&:hover': {
                bgcolor: colors.panelAlt,
              },
            }}
          >
            {isDirectory ? (
              isExpanded ? (
                <ChevronDown size={14} color={colors.muted} />
              ) : (
                <ChevronRight size={14} color={colors.muted} />
              )
            ) : (
              <Box sx={{ width: 14, flexShrink: 0 }} />
            )}

            {isDirectory ? (
              <Folder size={15} color={colors.gold} />
            ) : (
              <FileCode2 size={15} color="#78a9d6" />
            )}

            <Typography
              variant="body2"
              sx={{
                color: colors.text,
                fontSize: '0.78rem',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {entry.name}
            </Typography>

            {isLoading && (
              <Typography
                variant="caption"
                sx={{ color: colors.muted }}
              >
                Loading…
              </Typography>
            )}
          </Stack>

          {isDirectory &&
            isExpanded &&
            directoryEntries[entry.path] &&
            renderEntries(
              directoryEntries[entry.path],
              depth + 1,
            )}
        </Box>
      )
    })

  return (
    <Box
      sx={{
        width: 245,
        flexShrink: 0,
        bgcolor: colors.panel,
        borderRight: `1px solid ${colors.border}`,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <Stack
        direction="row"
        sx={{
          justifyContent: 'space-between',
          alignItems: 'center',
          p: 2,
        }}
      >
        <Typography
          variant="caption"
          sx={{
            fontWeight: 700,
            letterSpacing: 1.2,
            color: colors.muted,
          }}
        >
          EXPLORER
        </Typography>

        <Stack direction="row">
          <IconButton
            size="small"
            sx={{ color: colors.muted }}
            aria-label="Search files"
          >
            <Search size={16} />
          </IconButton>

          <IconButton
            size="small"
            sx={{ color: colors.muted }}
            aria-label="New file"
          >
            <Plus size={16} />
          </IconButton>
        </Stack>
      </Stack>

      <Stack spacing={1} sx={{ px: 1.5 }}>
        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: 'center' }}
        >
          <ChevronDown size={15} color={colors.muted} />
          <Folder size={16} color={colors.gold} />

          <Typography
            variant="body2"
            sx={{
              fontWeight: 600,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {workspaceName.toUpperCase()}
          </Typography>
        </Stack>

        {workspacePath ? (
          <Box sx={{ pl: 0.5, pr: 0.5, pb: 1 }}>
            <Typography
              variant="caption"
              sx={{
                display: 'block',
                color: colors.muted,
                px: 1,
                pb: 1,
                overflowWrap: 'anywhere',
                fontSize: '0.66rem',
              }}
            >
              {workspacePath}
            </Typography>

            {workspaceError && (
              <Typography
                variant="caption"
                sx={{
                  color: '#e57373',
                  px: 1,
                  display: 'block',
                }}
              >
                {workspaceError}
              </Typography>
            )}

            {workspaceEntries.length > 0 ? (
              renderEntries(workspaceEntries)
            ) : (
              !workspaceError && (
                <Typography
                  variant="caption"
                  sx={{ color: colors.muted, px: 1 }}
                >
                  This folder is empty.
                </Typography>
              )
            )}
          </Box>
        ) : (
          <Stack spacing={1.5} sx={{ pl: 3.5 }}>
            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: 'center' }}
            >
              <ChevronRight size={14} color={colors.muted} />
              <Folder size={15} color={colors.gold} />
              <Typography
                variant="body2"
                sx={{ color: colors.muted }}
              >
                src
              </Typography>
            </Stack>

            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: 'center' }}
            >
              <ChevronRight size={14} color={colors.muted} />
              <Folder size={15} color={colors.gold} />
              <Typography
                variant="body2"
                sx={{ color: colors.muted }}
              >
                public
              </Typography>
            </Stack>

            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: 'center' }}
            >
              <FileCode2 size={15} color="#78a9d6" />
              <Typography
                variant="body2"
                sx={{ color: colors.muted }}
              >
                package.json
              </Typography>
            </Stack>

            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: 'center' }}
            >
              <FileCode2 size={15} color="#78a9d6" />
              <Typography
                variant="body2"
                sx={{ color: colors.muted }}
              >
                README.md
              </Typography>
            </Stack>
          </Stack>
        )}
      </Stack>

      <Box sx={{ flex: 1 }} />

      <Divider sx={{ borderColor: colors.border }} />

      <Stack
        direction="row"
        spacing={1.5}
        sx={{ alignItems: 'center', p: 2 }}
      >
        <Settings size={17} color={colors.muted} />
        <Typography
          variant="body2"
          sx={{ color: colors.muted }}
        >
          Workspace Settings
        </Typography>
      </Stack>
    </Box>
  )
}
