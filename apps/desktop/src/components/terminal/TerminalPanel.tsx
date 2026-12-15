import { Box, Divider, Stack, Typography } from '@mui/material'
import { Bug, Terminal } from 'lucide-react'

export type TerminalPanelColors = {
  panel: string
  border: string
  muted: string
  gold: string
}

type TerminalPanelProps = {
  colors: TerminalPanelColors
}

export default function TerminalPanel({ colors }: TerminalPanelProps) {
  return (
    <Box
      sx={{
        height: 190,
        flexShrink: 0,
        bgcolor: colors.panel,
        borderTop: `1px solid ${colors.border}`,
      }}
    >
      <Stack
        direction="row"
        spacing={3}
        sx={{ px: 2, py: 1.5 }}
      >
        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: 'center' }}
        >
          <Terminal size={15} color={colors.gold} />
          <Typography variant="caption" sx={{ fontWeight: 600 }}>
            TERMINAL
          </Typography>
        </Stack>

        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: 'center' }}
        >
          <Bug size={15} color={colors.muted} />
          <Typography variant="caption" sx={{ color: colors.muted }}>
            DEBUG
          </Typography>
        </Stack>

        <Typography variant="caption" sx={{ color: colors.muted }}>
          PROBLEMS
        </Typography>

        <Typography variant="caption" sx={{ color: colors.muted }}>
          TESTS
        </Typography>
      </Stack>

      <Divider sx={{ borderColor: colors.border }} />

      <Typography
        variant="body2"
        sx={{
          p: 2,
          color: colors.muted,
          fontFamily: 'JetBrains Mono, Consolas, monospace',
        }}
      >
        Terminal ready...
      </Typography>
    </Box>
  )
}
