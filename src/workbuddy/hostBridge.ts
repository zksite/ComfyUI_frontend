import type {
  ExecutedWsMessage,
  ExecutionStartWsMessage
} from '@comfyorg/api-client/executionTypes'
import type { ComfyWorkflowJSON } from '@comfyorg/graph-model/workflowSchema'

import { useToast } from '@/components/ui/toast/toastStore'
import { useWorkflowActionsService } from '@/platform/workflow/core/services/workflowActionsService'
import { useWorkflowStore } from '@/platform/workflow/management/stores/workflowStore'
import { useCanvasStore } from '@/renderer/core/canvas/canvasStore'
import { api } from '@/scripts/api'
import { useApp } from '@/scripts/appInstance'
import { useExecutionStore } from '@/stores/executionStore'

const PROTOCOL = 'workbuddy-bridge'
const TERMINAL_EVENTS = [
  'execution_success',
  'execution_error',
  'execution_interrupted'
] as const

interface BridgeRequest {
  protocol: string
  id: string
  cmd: string
  args?: Record<string, unknown>
}

interface ShellDownloadReply {
  event: 'download'
  ok?: boolean
  error?: string
}

type BridgeMessage = BridgeRequest & Partial<ShellDownloadReply>

type CommandOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: string }

type CommandHandler = (args: Record<string, unknown>) => Promise<CommandOutcome>

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    return (
      url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
    )
  } catch {
    return false
  }
}

async function waitForCanvas(): Promise<boolean> {
  for (let waited = 0; !useCanvasStore().canvas; waited += 100) {
    if (waited >= 20_000) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

function snapshot() {
  const executionStore = useExecutionStore()
  const workflow = useWorkflowStore().activeWorkflow
  const canvas = useCanvasStore().canvas
  const graph = canvas?.graph
  return {
    activeJobId: executionStore.activeJobId,
    executingNodeIds: executionStore.executingNodeIds,
    progressStates: Object.fromEntries(
      Object.entries(executionStore.nodeProgressStates).map(([id, state]) => [
        id,
        state.state
      ])
    ),
    jobIds: Object.keys(executionStore.queuedJobs),
    workflow: workflow && {
      path: workflow.path,
      instanceId: workflow.instanceId,
      id: workflow.activeState.id ?? workflow.initialState.id
    },
    visibility: document.visibilityState,
    focus: document.hasFocus(),
    view: canvas && {
      scale: canvas.ds.scale,
      offset: [canvas.ds.offset[0], canvas.ds.offset[1]],
      frame: canvas.frame,
      dirty: canvas.dirty_canvas,
      backing: [canvas.canvas.width, canvas.canvas.height],
      css: [canvas.canvas.clientWidth, canvas.canvas.clientHeight]
    },
    nodes: graph?.nodes.map((node) => ({
      id: String(node.id),
      type: node.type,
      progress: node.progress ?? null,
      pos: [node.pos[0], node.pos[1]],
      size: [node.size[0], node.size[1]],
      images: node.imgs?.length ?? 0
    }))
  }
}

const handlers: Record<string, CommandHandler | undefined> = {
  async ping() {
    return {
      ok: true,
      result: {
        origin: location.origin,
        ready: !!useCanvasStore().canvas,
        state: snapshot()
      }
    }
  },

  async state() {
    return { ok: true, result: snapshot() }
  },

  async shot(args) {
    const canvas = useCanvasStore().canvas
    if (!canvas) return { ok: false, error: 'canvas did not mount' }
    const maxSize = typeof args.maxSize === 'number' ? args.maxSize : 700
    const source = canvas.canvas
    const ratio = Math.min(1, maxSize / Math.max(source.width, source.height))
    const out = document.createElement('canvas')
    out.width = Math.round(source.width * ratio)
    out.height = Math.round(source.height * ratio)
    const ctx = out.getContext('2d')
    if (!ctx) return { ok: false, error: '2d context unavailable' }
    ctx.drawImage(source, 0, 0, out.width, out.height)
    return {
      ok: true,
      result: {
        width: out.width,
        height: out.height,
        dataUrl: out.toDataURL('image/jpeg', 0.85)
      }
    }
  },

  async load({ workflow }) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const loaded = await useApp().loadGraphData(
      workflow as ComfyWorkflowJSON,
      true,
      true
    )
    return { ok: true, result: { loaded: loaded !== false, state: snapshot() } }
  },

  async openTab({ workflow, name }) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const opened = await useWorkflowActionsService().openWorkflowAction(
      workflow as ComfyWorkflowJSON,
      typeof name === 'string' ? name : 'Unsaved Workflow.json'
    )
    return { ok: true, result: { ...opened, state: snapshot() } }
  },

  async run(args) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const wait = args.wait !== false
    const timeoutMs =
      typeof args.timeoutMs === 'number' ? args.timeoutMs : 120_000

    const executionStore = useExecutionStore()
    const shownNodeIds = new Set<string>()
    const executed: string[] = []
    let promptId: string | undefined
    let terminal: string | null = null
    let progressSamples = 0
    let shownSamples = 0
    let settleTerminal: (() => void) | undefined
    const terminalReached = new Promise<void>((resolve) => {
      settleTerminal = resolve
    })

    const handleProgressState = () => {
      progressSamples++
      const ids = Object.keys(executionStore.nodeProgressStates)
      if (ids.length === 0) return
      shownSamples++
      ids.forEach((id) => shownNodeIds.add(id))
    }
    const handleStart = (event: CustomEvent<ExecutionStartWsMessage>) => {
      promptId = event.detail.prompt_id
    }
    const handleExecuted = (event: CustomEvent<ExecutedWsMessage>) => {
      executed.push(String(event.detail.node))
    }
    const handleTerminal = (event: Event) => {
      terminal = event.type
      settleTerminal?.()
    }

    api.addEventListener('progress_state', handleProgressState)
    api.addEventListener('execution_start', handleStart)
    api.addEventListener('executed', handleExecuted)
    TERMINAL_EVENTS.forEach((name) =>
      api.addEventListener(name, handleTerminal)
    )
    try {
      const submitted = await useApp().queuePrompt(0, 1)
      if (submitted && wait) {
        await Promise.race([
          terminalReached,
          new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
        ])
      }
      return {
        ok: true,
        result: {
          submitted,
          promptId,
          terminal,
          executed,
          progressSamples,
          shownSamples,
          shownNodeIds: [...shownNodeIds],
          state: snapshot()
        }
      }
    } finally {
      api.removeEventListener('progress_state', handleProgressState)
      api.removeEventListener('execution_start', handleStart)
      api.removeEventListener('executed', handleExecuted)
      TERMINAL_EVENTS.forEach((name) =>
        api.removeEventListener(name, handleTerminal)
      )
    }
  }
}

let shellOrigin = '*'
let downloadSeq = 0
const pendingDownloads = new Map<
  string,
  (reply: { ok: boolean; error?: string }) => void
>()

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result)
      resolve(dataUrl.slice(dataUrl.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

async function saveThroughHost(anchor: HTMLAnchorElement): Promise<void> {
  const toast = useToast()
  const name =
    anchor.download ||
    new URL(anchor.href).pathname.split('/').pop() ||
    'download'
  try {
    const response = await fetch(anchor.href)
    if (!response.ok) {
      toast.error('保存失败', {
        description: `${response.status} ${response.statusText}`
      })
      return
    }
    const blob = await response.blob()
    const id = `dl${++downloadSeq}`
    const base64 = await blobToBase64(blob)
    const reply = await new Promise<{ ok: boolean; error?: string }>(
      (resolve) => {
        pendingDownloads.set(id, resolve)
        window.parent.postMessage(
          {
            protocol: PROTOCOL,
            event: 'download',
            id,
            name,
            mimeType: blob.type || 'application/octet-stream',
            base64
          },
          shellOrigin
        )
      }
    )
    if (reply.ok) {
      toast.success(`已保存 ${name}`)
    } else {
      toast.error('保存失败', {
        description: reply.error ?? 'host refused the download'
      })
    }
  } catch (error) {
    toast.error('保存失败', { description: String(error) })
  }
}

export function installHostBridge(): void {
  if (window.parent === window) return

  document.addEventListener(
    'click',
    (event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const anchor = target.closest('a[download]')
      if (!(anchor instanceof HTMLAnchorElement)) return
      event.preventDefault()
      void saveThroughHost(anchor)
    },
    true
  )

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window.parent || !isLoopbackOrigin(event.origin))
      return
    const message = event.data as BridgeMessage | null
    if (!message || message.protocol !== PROTOCOL) return
    shellOrigin = event.origin

    if (message.event === 'download') {
      const resolve = pendingDownloads.get(message.id)
      if (resolve) {
        pendingDownloads.delete(message.id)
        resolve({ ok: message.ok === true, error: message.error })
      }
      return
    }

    if (typeof message.id !== 'string' || typeof message.cmd !== 'string') {
      return
    }

    const reply = (response: {
      ok: boolean
      result?: unknown
      error?: string
    }) => {
      const target = event.source as Window
      try {
        target.postMessage(
          { protocol: PROTOCOL, id: message.id, ...response },
          event.origin
        )
      } catch (error) {
        target.postMessage(
          {
            protocol: PROTOCOL,
            id: message.id,
            ok: false,
            error: `reply not cloneable: ${error}`
          },
          event.origin
        )
      }
    }

    const handler = handlers[message.cmd]
    if (!handler) {
      reply({ ok: false, error: `unknown command: ${message.cmd}` })
      return
    }
    handler(message.args ?? {}).then(
      (outcome) => reply(outcome),
      (error: unknown) => reply({ ok: false, error: String(error) })
    )
  })
}
