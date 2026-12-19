/**
 * Static execution-flow discovery for project-context retrieval.
 * This module has no Electron dependency; workspace reads and AST naming helpers
 * are supplied by the main process to preserve its existing safety checks.
 */
import * as path from 'node:path'
import * as ts from 'typescript'
import { splitProjectIdentifier } from './textUtils.js'

interface ExecutionFlowInventory {
  workspaceRoot: string
  files: Array<{ path: string; extension: string; sizeBytes: number }>
}

interface ExecutionFlowSymbolIndex {
  imports: Array<{
    path: string
    moduleSpecifier: string
    line: number
    names: string[]
    isTypeOnly: boolean
  }>
}

interface ExecutionFlowDependencyGraph {
  nodes: Array<{ id: string; path: string | null }>
  edges: Array<{ source: string; target: string; moduleSpecifier: string }>
}

export interface ProjectExecutionCall {
  name: string
  line: number
}

export interface ProjectExecutionFunction {
  id: string
  name: string
  path: string
  line: number
  endLine: number
  exported: boolean
  bodyText: string
  calls: ProjectExecutionCall[]
}

export interface ProjectExecutionFlowResult {
  functions: ProjectExecutionFunction[]
  scoresByFunctionId: Map<string, number>
  depthByFunctionId: Map<string, number>
  pathsByFile: Map<string, number>
}


function getProjectExecutionFunctionName(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  getProjectSymbolName: (name: ts.BindingName | ts.PropertyName | undefined) => string | null,
): string | null {
  if (ts.isFunctionDeclaration(node)) return node.name?.text ?? null
  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return node.name.getText(sourceFile).replace(/^['"]|['"]$/g, '')
  }
  if (ts.isConstructorDeclaration(node)) return 'constructor'
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent && ts.isVariableDeclaration(node.parent)) {
    return getProjectSymbolName(node.parent.name)
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
      return `${parent.expression.name.text}@${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`
    }
    return `callback@${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`
  }
  return null
}

function getProjectExecutionCallName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression && ts.isStringLiteral(expression.argumentExpression)) {
    return expression.argumentExpression.text
  }
  return null
}

function collectProjectExecutionFunctions(
  relativePath: string,
  content: string,
  getProjectSymbolName: (name: ts.BindingName | ts.PropertyName | undefined) => string | null,
  hasExportModifier: (node: ts.Node) => boolean,
): ProjectExecutionFunction[] {
  const extension = path.extname(relativePath).toLowerCase()
  const scriptKind = extension === '.tsx'
    ? ts.ScriptKind.TSX
    : extension === '.jsx'
      ? ts.ScriptKind.JSX
      : ['.js', '.mjs', '.cjs'].includes(extension)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(relativePath, content, ts.ScriptTarget.Latest, true, scriptKind)
  const functions: ProjectExecutionFunction[] = []

  const visit = (node: ts.Node): void => {
    const isFunction = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    if (isFunction && (node as ts.FunctionLikeDeclaration).body) {
      const functionNode = node as ts.FunctionLikeDeclaration
      const name = getProjectExecutionFunctionName(node, sourceFile, getProjectSymbolName)
      if (name) {
        const calls: ProjectExecutionCall[] = []
        const collectCalls = (child: ts.Node): void => {
          if (child !== functionNode.body && (
            ts.isFunctionDeclaration(child) || ts.isMethodDeclaration(child) ||
            ts.isArrowFunction(child) || ts.isFunctionExpression(child)
          )) return
          if (ts.isCallExpression(child)) {
            const callName = getProjectExecutionCallName(child.expression)
            if (callName) {
              calls.push({
                name: callName,
                line: sourceFile.getLineAndCharacterOfPosition(child.getStart(sourceFile)).line + 1,
              })
            }
          }
          ts.forEachChild(child, collectCalls)
        }
        collectCalls(functionNode.body!)
        const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1
        functions.push({
          id: `${relativePath}#${name}@${start}`,
          name,
          path: relativePath,
          line: start,
          endLine: end,
          exported: hasExportModifier(node) || (ts.isVariableDeclaration(node.parent) && hasExportModifier(node.parent.parent.parent)),
          bodyText: functionNode.body!.getText(sourceFile),
          calls,
        })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return functions
}

export async function buildProjectExecutionFlow(
  inventory: ExecutionFlowInventory,
  symbolIndex: ExecutionFlowSymbolIndex,
  dependencyGraph: ExecutionFlowDependencyGraph | null,
  query: string,
  tokens: string[],
  options: {
    sourceFileMaxBytes: number
    readSourceFile: (root: string, relativePath: string) => Promise<{ content: string; sizeBytes: number } | null>
    getProjectSymbolName: (name: ts.BindingName | ts.PropertyName | undefined) => string | null
    hasExportModifier: (node: ts.Node) => boolean
  },
): Promise<ProjectExecutionFlowResult> {
  const supportedExtensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
  const candidates = inventory.files
    .filter((file) => supportedExtensions.has(file.extension.toLowerCase()) && file.sizeBytes <= options.sourceFileMaxBytes)
    .slice(0, 1_000)
  const functions: ProjectExecutionFunction[] = []
  let bytesRead = 0
  const maxBytes = 8 * 1024 * 1024
  const startedAt = Date.now()

  for (const file of candidates) {
    if (Date.now() - startedAt > 8_000 || bytesRead >= maxBytes) break
    try {
      const source = await options.readSourceFile(inventory.workspaceRoot, file.path)
      if (!source || bytesRead + source.sizeBytes > maxBytes) continue
      bytesRead += source.sizeBytes
      functions.push(...collectProjectExecutionFunctions(file.path, source.content, options.getProjectSymbolName, options.hasExportModifier))
      if (functions.length >= 12_000) break
    } catch {
      // A source file that fails the existing safe-read checks is simply omitted.
    }
  }

  const byName = new Map<string, ProjectExecutionFunction[]>()
  for (const fn of functions) {
    const name = fn.name.toLowerCase()
    const named = byName.get(name) ?? []
    named.push(fn)
    byName.set(name, named)
  }

  const dependencyTargets = new Map<string, string[]>()
  if (dependencyGraph) {
    const nodes = new Map(dependencyGraph.nodes.map((node) => [node.id, node]))
    for (const edge of dependencyGraph.edges) {
      const sourcePath = nodes.get(edge.source)?.path
      const targetPath = nodes.get(edge.target)?.path
      if (!sourcePath || !targetPath) continue
      const key = `${sourcePath}::${edge.moduleSpecifier}`
      const values = dependencyTargets.get(key) ?? []
      values.push(targetPath)
      dependencyTargets.set(key, values)
    }
  }

  const importsByFile = new Map<string, ProjectImportEntry[]>()
  for (const entry of symbolIndex.imports) {
    const values = importsByFile.get(entry.path) ?? []
    values.push(entry)
    importsByFile.set(entry.path, values)
  }

  const adjacency = new Map<string, Array<{ target: string; callLine: number }>>()
  for (const caller of functions) {
    const edges: Array<{ target: string; callLine: number }> = []
    const imports = importsByFile.get(caller.path) ?? []
    for (const call of caller.calls) {
      const sameFile = (byName.get(call.name.toLowerCase()) ?? []).filter((candidate) => candidate.path === caller.path)
      let targets = sameFile
      if (targets.length === 0) {
        const imported = imports.find((entry) => entry.names.some((item) => {
          const pieces = item.split(/\s+as\s+/i)
          return (pieces[1] ?? pieces[0]).replace(/^\*\s+as\s+/i, '') === call.name
        }))
        if (imported) {
          const targetPaths = dependencyTargets.get(`${caller.path}::${imported.moduleSpecifier}`) ?? []
          const originalName = imported.names.find((item) => {
            const pieces = item.split(/\s+as\s+/i)
            return (pieces[1] ?? pieces[0]).replace(/^\*\s+as\s+/i, '') === call.name
          })?.split(/\s+as\s+/i)[0] ?? call.name
          targets = (byName.get(originalName.toLowerCase()) ?? []).filter((candidate) =>
            targetPaths.includes(candidate.path) && candidate.exported,
          )
        }
      }
      if (targets.length === 1) edges.push({ target: targets[0].id, callLine: call.line })
    }
    adjacency.set(caller.id, edges)
  }

  // Webview-to-extension messages cross an event boundary rather than a direct
  // function call. Link matching command names conservatively when both sides
  // are visible in source: postMessage sender and switch/case receiver.
  const messageSenders = functions.filter((fn) => /postMessage/i.test(fn.bodyText))
  const messageReceivers = functions.filter((fn) =>
    /case\s*['"](?:[A-Za-z]+Message|[A-Za-z]+Request)['"]|(?:\.command|\[['"]command['"]\])\s*={2,3}\s*['"](?:[A-Za-z]+Message|[A-Za-z]+Request)['"]/.test(fn.bodyText),
  )
  for (const sender of messageSenders) {
    const commands = [...sender.bodyText.matchAll(/command\s*:\s*['"]([^'"]+)['"]/g)].map((match) => match[1])
    if (commands.length === 0) continue
    for (const receiver of messageReceivers) {
      if (sender.id === receiver.id) continue
      if (!commands.some((command) => receiver.bodyText.includes(`'${command}'`) || receiver.bodyText.includes(`"${command}"`))) continue
      // Preserve the real sender -> receiver direction, and add a reverse
      // retrieval edge so a query seeded by the receiver can recover the
      // originating webview function as part of the same message flow.
      const senderEdges = adjacency.get(sender.id) ?? []
      if (!senderEdges.some((edge) => edge.target === receiver.id)) {
        senderEdges.push({ target: receiver.id, callLine: sender.line })
      }
      adjacency.set(sender.id, senderEdges)

      const receiverEdges = adjacency.get(receiver.id) ?? []
      if (!receiverEdges.some((edge) => edge.target === sender.id)) {
        receiverEdges.push({ target: sender.id, callLine: sender.line })
      }
      adjacency.set(receiver.id, receiverEdges)
    }
  }

  const queryWords = new Set(tokens.flatMap(splitProjectIdentifier))
  const flowIntent = /\b(prompt|message|chat|request|response|stream|send|receive|return|call|flow|trace|data)\b/i.test(query)
  const scoresByFunctionId = new Map<string, number>()
  const depthByFunctionId = new Map<string, number>()
  const queue: Array<{ id: string; depth: number }> = []

  for (const fn of functions) {
    const nameWords = splitProjectIdentifier(fn.name)
    const bodyWords = splitProjectIdentifier(fn.bodyText.slice(0, 20_000))
    const nameMatches = nameWords.filter((word) => queryWords.has(word)).length
    const bodyMatches = [...new Set(bodyWords)].filter((word) => queryWords.has(word)).length
    const semanticNameBoost = flowIntent && /^(handle|send|receive|stream|chat|message|prompt|request|response|on|process|dispatch)/i.test(fn.name) ? 2 : 0
    const flowMarkerBoost = flowIntent && /onDidReceiveMessage|handleWebviewMessage|streamOllamaChat|sendMessage|postMessage/i.test(`${fn.name} ${fn.bodyText.slice(0, 8_000)}`) ? 8 : 0
    const score = nameMatches * 5 + Math.min(bodyMatches, 12) + semanticNameBoost + flowMarkerBoost

    // Seed execution paths only from meaningful function-name matches or
    // explicit message/streaming flow markers. Body-text overlap remains
    // supporting evidence for ranking, but cannot independently promote a
    // function into the execution graph.
    const isStrongNameMatch = nameMatches >= 2
    const isSemanticNameMatch = nameMatches >= 1 && semanticNameBoost > 0
    const hasExplicitFlowMarker = flowMarkerBoost > 0

    if (isStrongNameMatch || isSemanticNameMatch || hasExplicitFlowMarker) {
      scoresByFunctionId.set(fn.id, score)
      depthByFunctionId.set(fn.id, 0)
      queue.push({ id: fn.id, depth: 0 })
    }
  }

  const functionById = new Map(functions.map((fn) => [fn.id, fn]))
  let visitedEdges = 0
  while (queue.length && visitedEdges < 5_000) {
    const current = queue.shift()!
    if (current.depth >= 5) continue
    for (const edge of adjacency.get(current.id) ?? []) {
      visitedEdges += 1
      const nextDepth = current.depth + 1
      const nextScore = Math.max(1, (scoresByFunctionId.get(current.id) ?? 0) - nextDepth * 2 + 5)
      const previousDepth = depthByFunctionId.get(edge.target)
      if (previousDepth !== undefined && previousDepth <= nextDepth) continue
      depthByFunctionId.set(edge.target, nextDepth)
      scoresByFunctionId.set(edge.target, Math.max(scoresByFunctionId.get(edge.target) ?? 0, nextScore))
      queue.push({ id: edge.target, depth: nextDepth })
    }
  }

  const pathsByFile = new Map<string, number>()
  for (const [id, score] of scoresByFunctionId) {
    const fn = functionById.get(id)
    if (!fn) continue
    pathsByFile.set(fn.path, Math.max(pathsByFile.get(fn.path) ?? 0, score))
  }

  return { functions, scoresByFunctionId, depthByFunctionId, pathsByFile }
}

