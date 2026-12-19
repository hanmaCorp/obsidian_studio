export function buildContextPlannerMessages(query: string) {
  return [
    {
      role: 'system' as const,
      content: [
        'You are a codebase retrieval query planner.',
        'Your only task is to produce a few concise search concepts for a deterministic source-code index.',
        'Do not answer the task, write code, or invent filenames, file paths, APIs, framework names, or code identifiers.',
        'Return valid JSON only, with exactly this shape:',
        '{"searchTerms":["..."],"identifiers":[]}',
        'Use at most 5 searchTerms and always return identifiers as an empty array.',
        'Search terms may be short phrases of 2 to 5 words.',
        'Prefer concepts explicitly described in the task, such as message handling, workspace inventory, project context selection, prompt assembly, and API requests.',
        'Do not repeat terms. Do not include generic filler words.',
        'Keep the response short so the JSON is complete.',
      ].join(' '),
    },
    {
      role: 'user' as const,
      content: `Task description:\n${query}`,
    },
  ]
}
