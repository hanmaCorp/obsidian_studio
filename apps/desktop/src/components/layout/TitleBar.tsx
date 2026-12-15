import { Box, Divider, IconButton, Stack, Typography } from '@mui/material'
import { Settings, Sun } from 'lucide-react'

export type TitleBarColors = {
  panel: string
  border: string
  text: string
  muted: string
  gold: string
}

type TitleBarProps = {
  colors: TitleBarColors
  dark: boolean
  workspaceName: string
  onToggleTheme: () => void
}

export default function TitleBar({
  colors,
  dark,
  workspaceName,
  onToggleTheme,
}: TitleBarProps) {
  return (
    <Box
      sx={{
        height: 52,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        px: 2,
        borderBottom: `1px solid ${colors.border}`,
        bgcolor: colors.panel,
      }}
    >
      <Stack
        direction="row"
        spacing={1.5}
        sx={{ alignItems: 'center', minWidth: 0 }}
      >
        <Box
          sx={{
            width: 27,
            height: 27,
            flexShrink: 0,
            borderRadius: 1,
            bgcolor: colors.gold,
            color: '#090909',
            display: 'grid',
            placeItems: 'center',
            fontWeight: 900,
            boxShadow: dark
              ? '0 0 16px rgba(201,164,92,0.15)'
              : '0 2px 8px rgba(0,0,0,0.10)',
          }}
        >
          O
        </Box>

        <Typography sx={{ fontWeight: 700, letterSpacing: 0.4 }}>
          OBSIDIAN{' '}
          <Box component="span" sx={{ color: colors.gold }}>
            STUDIO
          </Box>
        </Typography>

        <Divider
          orientation="vertical"
          flexItem
          sx={{ borderColor: colors.border }}
        />

        <Typography
          variant="caption"
          sx={{
            color: colors.muted,
            maxWidth: 220,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {workspaceName}
        </Typography>
      </Stack>

      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: 'center', flexShrink: 0 }}
      >
        <Typography variant="caption" sx={{ color: colors.muted }}>
          LOCAL ENVIRONMENT
        </Typography>

        <Box
          sx={{
            width: 7,
            height: 7,
            borderRadius: '50%',
            bgcolor: '#6eaa78',
          }}
        />

        <IconButton
          size="small"
          aria-label="Toggle light and dark theme"
          onClick={onToggleTheme}
          sx={{ color: colors.text }}
        >
          <Sun size={18} />
        </IconButton>

        <IconButton
          size="small"
          aria-label="Settings"
          sx={{ color: colors.text }}
        >
          <Settings size={18} />
        </IconButton>
      </Stack>
    </Box>
  )
}
