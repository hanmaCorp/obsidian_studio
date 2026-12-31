import { sendOllamaMessage } from '../ollamaClient.js'
import { buildContextPlannerMessages } from './plannerPrompt.js'
import type { ContextPlan, RawContextPlan } from './plannerTypes.js'

const CONTEXT_PLANNER_MODEL = 'gemma4:e4b'
const CONTEXT_PLANNER_TIMEOUT_MS = 15_000
// Keep normal local retrieval tool-first and avoid making Gemma wait on a
// second Gemma inference before it can inspect the repository. Enable the
// optional model-assisted query expansion explicitly when desired.
const CONTEXT_PLANNER_ENABLED = process.env.OBSIDIAN_CONTEXT_PLANNER === '1'
const MAX_TERMS = 5
const MAX_TERM_LENGTH = 64

function normalizeSearchTerms(value: unknown): string[] {
  if (!Array.isArray(value)) return []

  const terms = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().replace(/\s+/g, ' '))
    .filter((item) =>
      item.length >= 2 &&
      item.length <= MAX_TERM_LENGTH &&
      /^[a-zA-Z0-9_$./:-]+(?:\s+[a-zA-Z0-9_$./:-]+)*$/.test(item),
    )

  return [...new Set(terms)].slice(0, MAX_TERMS)
}

function normalizeIdentifiers(value: unknown, query: string): string[] {
  if (!Array.isArray(value)) return []

  const identifiers = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) =>
      item.length >= 2 &&
      item.length <= MAX_TERM_LENGTH &&
      /^[a-zA-Z0-9_$./:-]+$/.test(item) &&
      query.includes(item),
    )

  return [...new Set(identifiers)].slice(0, MAX_TERMS)
}

function parseContextPlan(content: string, query: string): RawContextPlan | null {
  const trimmed = content.trim()
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')

  try {
    const parsed: unknown = JSON.parse(withoutFence)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }

    const record = parsed as Record<string, unknown>
    return {
      searchTerms: normalizeSearchTerms(record.searchTerms),
      identifiers: normalizeIdentifiers(record.identifiers, query),
    }
  } catch {
    return null
  }
}

export async function generateContextPlan(
  query: string,
): Promise<ContextPlan | null> {
  if (!CONTEXT_PLANNER_ENABLED || !query.trim()) return null

  const startedAt = Date.now()

  try {
    const response = await sendOllamaMessage(
      CONTEXT_PLANNER_MODEL,
      buildContextPlannerMessages(query),
      CONTEXT_PLANNER_TIMEOUT_MS,
      {
        temperature: 0.1,
        numPredict: 160,
        keepAlive: '30s',
        jsonMode: true,
      },
    )

    const parsed = parseContextPlan(response.message.content, query)
    if (!parsed) {
      console.warn('[ContextPlanner] Invalid model output; using deterministic retrieval only.')
      return null
    }

    const { searchTerms, identifiers } = parsed

    if (searchTerms.length === 0 && identifiers.length === 0) {
      console.warn('[ContextPlanner] Model returned no usable terms; using deterministic retrieval only.')
      return null
    }

    return {
      searchTerms,
      identifiers,
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    console.warn(
      '[ContextPlanner] Planner unavailable; using deterministic retrieval only:',
      error instanceof Error ? error.message : String(error),
    )
    return null
  }
}
