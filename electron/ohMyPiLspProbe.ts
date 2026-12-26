import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

type AnyRecord = Record<string, unknown>
type ServerConfig = AnyRecord & {
  command: string
  args?: string[]
  fileTypes: string[]
  rootMarkers: string[]
  resolvedCommand?: string
}

const FILE_NAMES = ['lsp.json', '.lsp.json', 'lsp.yaml', '.lsp.yaml', 'lsp.yml', '.lsp.yml']

function moduleUrl(root: string, relative: string): string {
  return pathToFileURL(path.join(root, relative)).href
}

function isRecord(value: unknown): value is AnyRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseArgs(argv: string[]): { mode: string; cwd: string; packageRoot: string; agentDir?: string } {
  const values = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (!key?.startsWith('--')) continue
    const value = argv[i + 1]
    if (value && !value.startsWith('--')) {
      values.set(key.slice(2), value)
      i += 1
    }
  }
  const mode = values.get('mode')
  const cwd = values.get('cwd')
  const packageRoot = values.get('package-root')
  if (!mode || !cwd || !packageRoot) throw new Error('缺少 oh-my-pi 辅助进程参数')
  return { mode, cwd: path.resolve(cwd), packageRoot: path.resolve(packageRoot), agentDir: values.get('agent-dir') }
}

function serverFields(server: ServerConfig): AnyRecord {
  const fields: AnyRecord = {
    command: server.command,
    args: server.args ?? [],
    fileTypes: server.fileTypes,
    rootMarkers: server.rootMarkers,
  }
  for (const key of ['languageId', 'initOptions', 'settings', 'warmupTimeoutMs', 'workspaceReadyTimings', 'capabilities', 'isLinter', 'watchFiles']) {
    if (server[key] !== undefined) fields[key] = server[key]
  }
  return fields
}

async function sourceFiles(cwd: string, packageRoot: string, parseConfigContent: (content: string, filePath: string) => unknown): Promise<{
  files: string[]
  pluginRoots: string[]
  byServer: Map<string, string[]>
}> {
  const config = await import(moduleUrl(packageRoot, 'src/config.ts')) as { getConfigDirPaths: (subpath: string, options: AnyRecord) => string[] }
  const discovery = await import(moduleUrl(packageRoot, 'src/discovery/helpers.ts')) as { getPreloadedPluginRoots?: () => Array<{ path: string }> }
  const pluginRoots = (discovery.getPreloadedPluginRoots?.() ?? []).map((root) => root.path)
  const dirs = new Set<string>([
    cwd,
    ...config.getConfigDirPaths('', { user: false, project: true, cwd }),
    ...config.getConfigDirPaths('', { user: true, project: false }),
    os.homedir(),
    ...pluginRoots,
  ])

  const files: string[] = []
  const byServer = new Map<string, string[]>()
  for (const dir of dirs) {
    for (const name of FILE_NAMES) {
      const filePath = path.join(dir, name)
      let content: string
      try {
        content = await fs.readFile(filePath, 'utf8')
      } catch {
        continue
      }
      files.push(filePath)
      try {
        const parsed = parseConfigContent(content, filePath)
        if (!isRecord(parsed)) continue
        const servers = isRecord(parsed.servers) ? parsed.servers : parsed
        for (const serverName of Object.keys(servers)) {
          const entries = byServer.get(serverName) ?? []
          entries.push(filePath)
          byServer.set(serverName, entries)
        }
      } catch {
        // The upstream parser also ignores malformed files; the probe reports the valid sources only.
      }
    }
  }
  return { files, pluginRoots, byServer }
}

async function inspect(cwd: string, packageRoot: string): Promise<void> {
  const lsp = await import(moduleUrl(packageRoot, 'src/lsp/config.ts')) as {
    loadConfig: (cwd: string, policy: { projectConfig: boolean; localBinaries: boolean }) => AnyRecord
    parseConfigContent: (content: string, filePath: string) => unknown
    resolveCommand: (command: string, cwd: string, options?: AnyRecord) => string | null
  }
  const defaults = JSON.parse(await fs.readFile(path.join(packageRoot, 'src/lsp/defaults.json'), 'utf8')) as AnyRecord
  const config = lsp.loadConfig(cwd, { projectConfig: true, localBinaries: false })
  const sources = await sourceFiles(cwd, packageRoot, lsp.parseConfigContent)
  const servers: AnyRecord[] = []
  const unresolved: AnyRecord[] = []
  const addServer = (name: string, server: ServerConfig, active: boolean): void => {
    const resolvedCommand = server.resolvedCommand ?? lsp.resolveCommand(server.command, cwd, { localRoots: [] })
    if (!resolvedCommand) {
      unresolved.push({ name, ...serverFields(server), active })
      return
    }
    servers.push({
      name,
      ...serverFields(server),
      resolvedCommand,
      active,
      sourceFiles: sources.byServer.get(name) ?? (Object.hasOwn(defaults, name) ? [] : sources.pluginRoots),
    })
  }

  for (const [name, server] of Object.entries((config.servers ?? {}) as Record<string, ServerConfig>)) addServer(name, server, true)
  const nested = isRecord(config.nested) ? config.nested : {}
  for (const [name, server] of Object.entries((nested.candidates ?? {}) as Record<string, ServerConfig>)) {
    if (servers.some((entry) => entry.name === name) || unresolved.some((entry) => entry.name === name)) continue
    addServer(name, server, false)
  }
  for (const [name, server] of Object.entries((config.unresolved ?? {}) as Record<string, ServerConfig>)) {
    if (!unresolved.some((entry) => entry.name === name)) unresolved.push({ name, ...serverFields(server), active: true })
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    cwd,
    sourceFiles: sources.files,
    defaultServerNames: Object.keys(defaults),
    servers,
    unresolved,
  })}\n`)
}

async function seedAuth(packageRoot: string, agentDir: string): Promise<void> {
  const key = fsSync.readFileSync(0, 'utf8').trim()
  if (!key) throw new Error('缺少 DeepSeek API Key')
  await fs.mkdir(agentDir, { recursive: true })
  const auth = await import(moduleUrl(path.join(packageRoot, '..', 'pi-ai'), 'src/auth-storage.ts')) as {
    AuthStorage: { create(dbPath: string): Promise<{ credentials: { set(provider: string, credential: AnyRecord): Promise<void> }; close(): void }> }
  }
  const storage = await auth.AuthStorage.create(path.join(agentDir, 'agent.db'))
  try {
    await storage.credentials.set('deepseek', { type: 'api_key', key })
  } finally {
    storage.close()
  }
  process.stdout.write('{"ok":true}\n')
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.mode === 'inspect') {
    await inspect(args.cwd, args.packageRoot)
    return
  }
  if (args.mode === 'seed-auth' && args.agentDir) {
    await seedAuth(args.packageRoot, path.resolve(args.agentDir))
    return
  }
  throw new Error('未知 oh-my-pi 辅助进程模式')
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
