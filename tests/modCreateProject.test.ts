import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createIpcContext } from '../electron/ipcContext'
import { registerModIpc } from '../electron/modIpc'
import { normalizePath } from '../electron/paths'
import type { IpcContext } from '../electron/ipcContext'
import type { RegisterHandler } from '../electron/ipcTypes'
import { createStore } from '../electron/store'
import { createKnowledgePack } from '../electron/knowledgePack'
import { initAiHistory, getHistory } from '../electron/aiHistory'

describe('mod:createProject', () => {
  let tmp: string
  let ctx: IpcContext
  let channels: Map<string, (...args: unknown[]) => Promise<unknown>>
  let pickedPath: string
  let canceled: boolean
  let cleanup: () => Promise<void>

  const invoke = (channel: string, ...args: unknown[]) => {
    const handler = channels.get(channel)
    if (!handler) throw new Error(`Missing IPC handler: ${channel}`)
    return handler({}, ...args)
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'omtx-mod-create-'))
    const parent = path.join(tmp, 'parent')
    await fs.mkdir(parent)
    pickedPath = parent
    canceled = false
    const store = createStore(path.join(tmp, 'state.json'))
    initAiHistory(path.join(tmp, 'ai-history.json'))
    ctx = createIpcContext({
      store,
      knowledgePack: createKnowledgePack(path.join(tmp, 'kp'), path.join(tmp, 'builtin')),
      dialog: {
        showOpenDialog: async () => ({ canceled, filePaths: [pickedPath] }),
        showSaveDialog: async () => ({ canceled: true, filePath: '' }),
        showMessageBox: async () => ({ response: 0, checkboxChecked: false }),
      },
      shell: { trashItem: async () => undefined, openPath: async () => '' },
      app: { getVersion: () => '0.0.0-test', getPath: () => tmp },
      updater: { checkForUpdates: async () => undefined, downloadUpdate: async () => undefined, quitAndInstall: () => undefined, isPackaged: () => false },
      windows: { getAllWindows: () => [] },
    })
    await store.ready()
    channels = new Map()
    const register: RegisterHandler = (channel, handler) => { channels.set(channel, handler as (...args: unknown[]) => Promise<unknown>) }
    registerModIpc(ctx, register)
    cleanup = async () => {
      await store.flush().catch(() => undefined)
      await getHistory().flush().catch(() => undefined)
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  afterEach(async () => cleanup())

  it('creates a separate project under the selected parent and registers only its root', async () => {
    const result = await invoke('mod:createProject', { title: '新模组', description: '测试描述' }) as { rootPath: string; name: string; musicFailed: string[] }
    expect(result).toMatchObject({ rootPath: await fs.realpath(path.join(pickedPath, '新模组')), name: '新模组', musicFailed: [] })
    expect(await fs.readFile(path.join(result.rootPath, 'mod-info.txt'), 'utf8')).toContain('title: 新模组')
    expect(ctx.roots.has(normalizePath(result.rootPath))).toBe(true)
    expect(ctx.roots.has(normalizePath(pickedPath))).toBe(false)
  })

  it('returns null on dialog cancellation without creating or registering a folder', async () => {
    canceled = true
    expect(await invoke('mod:createProject', { title: '取消项目' })).toBeNull()
    await expect(fs.stat(path.join(pickedPath, '取消项目'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(ctx.roots.size).toBe(0)
  })

  it('never overwrites a same-name directory or existing contents', async () => {
    const existing = path.join(pickedPath, '已存在')
    await fs.mkdir(existing)
    await fs.writeFile(path.join(existing, 'keep.txt'), 'original')
    await expect(invoke('mod:createProject', { title: '已存在' })).rejects.toThrow('已存在')
    expect(await fs.readFile(path.join(existing, 'keep.txt'), 'utf8')).toBe('original')
    expect(ctx.roots.size).toBe(0)
  })

  it('rejects invalid directory names before opening the directory picker', async () => {
    await expect(invoke('mod:createProject', { title: 'good', name: 'CON' })).rejects.toThrow('系统保留名')
  })
})
