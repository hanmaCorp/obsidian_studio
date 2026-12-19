/**
 * Pure text-scoring and identifier helpers used by project-context retrieval.
 * Kept independent of Electron and workspace state so retrieval logic can be
 * tested and evolved without expanding the Electron entry point.
 */

export function getProjectContextTokens(query: string): string[] {
  return [...new Set(
    query.toLowerCase().match(/[a-z0-9_.$/-]{2,}/g) ?? [],
  )].slice(0, 80)
}

export function scoreProjectContextText(
  value: string,
  tokens: string[],
): number {
  const normalized = value.toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (!normalized.includes(token)) continue
    score += normalized === token ? 8 : 3
  }
  return score
}

export function getProjectContextReason(score: number, label: string): string {
  return score >= 8
    ? `Strong match for task terms in ${label}.`
    : `Related to task terms in ${label}.`
}

export function getProjectContextFilePenalty(relativePath: string): number {
  const normalized = relativePath.replace(/\\/g, '/').toLowerCase()
  const fileName = normalized.split('/').pop() ?? normalized
  const configurationNames = new Set([
    '.gitignore', '.gitattributes', '.gitmodules', '.npmignore',
    '.vscodeignore', 'package-lock.json', 'pnpm-lock.yaml',
    'yarn.lock', 'bun.lockb', 'bun.lock', 'tsconfig.json',
    'vite.config.ts', 'eslint.config.js', 'eslint.config.mjs',
  ])
  if (configurationNames.has(fileName)) return 7
  if (fileName.endsWith('.lock') || fileName.endsWith('.map') ||
      fileName.endsWith('.min.js') || fileName.endsWith('.min.css')) return 8
  if (fileName.startsWith('.') && !['.env.example', '.env.sample'].includes(fileName)) return 4
  return 0
}

export function splitProjectIdentifier(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length >= 2)
}
