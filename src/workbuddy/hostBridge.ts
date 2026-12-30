import type {
  ExecutedWsMessage,
  ExecutionStartWsMessage
} from '@comfyorg/api-client/executionTypes'
import type { NodeExecutionId } from '@comfyorg/graph-model/nodeIdentification'
import { tryNormalizeNodeExecutionId } from '@comfyorg/graph-model/nodeIdentification'
import type { ComfyWorkflowJSON } from '@comfyorg/graph-model/workflowSchema'

import { useToast } from '@/components/ui/toast/toastStore'
import { useWorkflowActionsService } from '@/platform/workflow/core/services/workflowActionsService'
import { useWorkflowStore } from '@/platform/workflow/management/stores/workflowStore'
import { useCanvasStore } from '@/renderer/core/canvas/canvasStore'
import { api } from '@/scripts/api'
import { useApp } from '@/scripts/appInstance'
import { useExecutionStore } from '@/stores/executionStore'
import { useNodeDefStore } from '@/stores/nodeDefStore'
import { useNodeOutputStore } from '@/stores/nodeOutputStore'
import { zDynamicComboInputSpec } from '@comfyorg/object-info-parser'
import { resolveDynamicInputSpec } from '@/core/graph/widgets/dynamicInputSpec'

import { arrangeGraph } from './arrangeGraph'
import { fitHiddenAdvancedNodes } from './classicAdvanced'
import { getLastRun, installRunTracker, resetLastRun } from './executionTracker'
import { applyGraphEdit, graphSnapshot } from './graphOperations'
import {
  applyWorkflowIdentityToGraph,
  getActiveWorkflowId,
  isValidWorkflowId,
  setActiveWorkflowId,
  workflowIdFromJson
} from './workflowIdentity'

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

type CanvasInstance = NonNullable<ReturnType<typeof useCanvasStore>['canvas']>

interface RunObserver {
  promptId?: string
  terminal: string | null
  executed: string[]
  progressSamples: number
  shownSamples: number
  shownNodeIds: Set<string>
}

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

function workflowSummary() {
  const workflow = useWorkflowStore().activeWorkflow
  return (
    workflow && {
      path: workflow.path,
      instanceId: workflow.instanceId,
      id: workflow.activeState.id ?? workflow.initialState.id
    }
  )
}

function viewSummary(canvas: ReturnType<typeof useCanvasStore>['canvas']) {
  return (
    canvas && {
      scale: canvas.ds.scale,
      offset: [canvas.ds.offset[0], canvas.ds.offset[1]],
      frame: canvas.frame,
      dirty: canvas.dirty_canvas,
      backing: [canvas.canvas.width, canvas.canvas.height],
      css: [canvas.canvas.clientWidth, canvas.canvas.clientHeight]
    }
  )
}

function nodeSummaries(graph: CanvasInstance['graph'] | undefined) {
  return graph?.nodes.map((node) => ({
    id: String(node.id),
    type: node.type,
    progress: node.progress ?? null,
    pos: [node.pos[0], node.pos[1]],
    size: [node.size[0], node.size[1]],
    images: node.imgs?.length ?? 0
  }))
}

function progressStateSummary() {
  const { nodeProgressStates } = useExecutionStore()
  return Object.fromEntries(
    Object.entries(nodeProgressStates).map(([id, state]) => [id, state.state])
  )
}

function snapshot() {
  const executionStore = useExecutionStore()
  const canvas = useCanvasStore().canvas
  return {
    workflowId: getActiveWorkflowId(),
    activeJobId: executionStore.activeJobId,
    executingNodeIds: executionStore.executingNodeIds,
    progressStates: progressStateSummary(),
    jobIds: Object.keys(executionStore.queuedJobs),
    workflow: workflowSummary(),
    visibility: document.visibilityState,
    focus: document.hasFocus(),
    view: viewSummary(canvas),
    nodes: nodeSummaries(canvas?.graph)
  }
}

function parseRunTargets(
  args: Record<string, unknown>
):
  | { ok: true; value: NodeExecutionId[] | undefined }
  | { ok: false; error: string } {
  if (args.targets === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(args.targets) || args.targets.length === 0) {
    return { ok: false, error: 'targets 必须是非空的节点 ID 数组' }
  }
  const graph = useApp().rootGraph
  const ids: NodeExecutionId[] = []
  for (const value of args.targets) {
    if (typeof value !== 'string' && typeof value !== 'number') {
      return { ok: false, error: 'targets 包含无效节点 ID' }
    }
    const key = String(value)
    if (!graph.nodes.some((node) => String(node.id) === key)) {
      return { ok: false, error: `找不到节点 ${key}` }
    }
    const id = tryNormalizeNodeExecutionId(value)
    if (!id) return { ok: false, error: `节点 ID 无效：${key}` }
    ids.push(id)
  }
  return { ok: true, value: ids }
}

function resetRunUi(): void {
  const executionStore = useExecutionStore()
  const previousRun = getLastRun()
  const previousJobIds = new Set<string>()
  if (executionStore.activeJobId) previousJobIds.add(executionStore.activeJobId)
  for (const id of Object.keys(executionStore.queuedJobs))
    previousJobIds.add(id)
  for (const id of Object.keys(executionStore.nodeProgressStatesByJob)) {
    previousJobIds.add(id)
  }
  for (const id of executionStore.jobIdToWorkflowId.keys()) {
    previousJobIds.add(id)
  }
  for (const id of executionStore.jobIdToSessionWorkflowPath.keys()) {
    previousJobIds.add(id)
  }
  if (previousRun.promptId) previousJobIds.add(previousRun.promptId)
  executionStore.resetForWorkflowSwitch()
  useNodeOutputStore().resetAllOutputsAndPreviews()
  resetLastRun(previousJobIds)
  useCanvasStore().canvas?.deselectAll()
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

  async workflow_get() {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    return { ok: true, result: graphSnapshot() }
  },

  async workflow_edit(args) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const outcome = applyGraphEdit(args)
    if (!outcome.ok) return outcome
    return { ok: true, result: outcome.value }
  },

  async workflow_arrange() {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    return arrangeGraph()
  },

  async refresh_node_defs() {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const reloaded = await useApp().reloadNodeDefs()
    if (!reloaded) {
      return { ok: false, error: '后端没有返回节点定义' }
    }
    const defs = useNodeDefStore().nodeDefsByName
    for (const node of useApp().rootGraph.nodes) {
      const combos = (
        node as unknown as {
          comfyDynamic?: { dynamicCombo?: Record<string, unknown> }
        }
      ).comfyDynamic?.dynamicCombo
      const def = defs[node.type]
      if (!combos || !node.widgets) continue
      for (const widget of node.widgets) {
        if (!(widget.name in combos)) continue
        const resolved = resolveDynamicInputSpec(
          def.input,
          widget.name,
          (name) => node.widgets?.find((item) => item.name === name)?.value
        )
        const parsed = resolved
          ? zDynamicComboInputSpec.safeParse(resolved.spec)
          : null
        if (parsed?.success) {
          widget.options.values = parsed.data[1].options.map((item) => item.key)
        }
      }
    }
    return { ok: true, result: { refreshed: true } }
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

  async load({ workflow, workflowId }) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const previousId = getActiveWorkflowId()
    const nextId = isValidWorkflowId(workflowId)
      ? workflowId
      : workflowIdFromJson(workflow)
    resetRunUi()
    const loaded = await useApp().loadGraphData(
      workflow as ComfyWorkflowJSON,
      true,
      true
    )
    if (loaded === false) {
      setActiveWorkflowId(previousId)
      resetRunUi()
      return {
        ok: true,
        result: {
          loaded: false,
          workflowId: getActiveWorkflowId(),
          state: snapshot(),
          graph: undefined
        }
      }
    }
    setActiveWorkflowId(nextId)
    if (nextId) applyWorkflowIdentityToGraph(useApp().rootGraph, nextId)
    fitHiddenAdvancedNodes(useApp().rootGraph)
    resetRunUi()
    return {
      ok: true,
      result: {
        loaded: true,
        workflowId: getActiveWorkflowId(),
        state: snapshot(),
        graph: graphSnapshot(),
        workflow: useApp().rootGraph.serialize()
      }
    }
  },

  async workflow_export(args) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const requestedId = isValidWorkflowId(args.workflowId)
      ? args.workflowId
      : getActiveWorkflowId()
    if (requestedId) {
      applyWorkflowIdentityToGraph(useApp().rootGraph, requestedId)
      if (!getActiveWorkflowId()) setActiveWorkflowId(requestedId)
    }
    return {
      ok: true,
      result: {
        workflowId: requestedId,
        graph: graphSnapshot(),
        workflow: useApp().rootGraph.serialize()
      }
    }
  },

  async openTab({ workflow, name }) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const opened = await useWorkflowActionsService().openWorkflowAction(
      workflow as ComfyWorkflowJSON,
      typeof name === 'string' ? name : 'Unsaved Workflow.json'
    )
    fitHiddenAdvancedNodes(useApp().rootGraph)
    return { ok: true, result: { ...opened, state: snapshot() } }
  },

  async run(args) {
    if (!(await waitForCanvas())) {
      return { ok: false, error: 'canvas did not mount' }
    }
    const wait = args.wait !== false
    const timeoutMs =
      typeof args.timeoutMs === 'number' ? args.timeoutMs : 120_000
    const targets = parseRunTargets(args)
    if (!targets.ok) return targets
    const queueNodeIds = targets.value
    const { observer, terminalReached, detach } = observeExecution()
    try {
      const submitted = queueNodeIds
        ? await useApp().queuePrompt(0, 1, { queueNodeIds })
        : await useApp().queuePrompt(0, 1)
      if (submitted && wait) await waitForTerminal(terminalReached, timeoutMs)
      return {
        ok: true,
        result: {
          submitted,
          promptId: observer.promptId,
          terminal: observer.terminal,
          executed: observer.executed,
          progressSamples: observer.progressSamples,
          shownSamples: observer.shownSamples,
          shownNodeIds: [...observer.shownNodeIds],
          lastRun: getLastRun(),
          state: snapshot()
        }
      }
    } finally {
      detach()
    }
  }
}

function observeExecution(): {
  observer: RunObserver
  terminalReached: Promise<void>
  detach: () => void
} {
  const executionStore = useExecutionStore()
  const observer: RunObserver = {
    terminal: null,
    executed: [],
    progressSamples: 0,
    shownSamples: 0,
    shownNodeIds: new Set()
  }
  let settleTerminal: (() => void) | undefined
  const terminalReached = new Promise<void>((resolve) => {
    settleTerminal = resolve
  })

  const onProgressState = () => {
    observer.progressSamples++
    const ids = Object.keys(executionStore.nodeProgressStates)
    if (ids.length === 0) return
    observer.shownSamples++
    ids.forEach((id) => observer.shownNodeIds.add(id))
  }
  const onStart = (event: CustomEvent<ExecutionStartWsMessage>) => {
    observer.promptId = event.detail.prompt_id
  }
  const onExecuted = (event: CustomEvent<ExecutedWsMessage>) => {
    observer.executed.push(String(event.detail.node))
  }
  const onTerminal = (event: Event) => {
    observer.terminal = event.type
    settleTerminal?.()
  }
  const detach = () => {
    api.removeEventListener('progress_state', onProgressState)
    api.removeEventListener('execution_start', onStart)
    api.removeEventListener('executed', onExecuted)
    TERMINAL_EVENTS.forEach((name) => api.removeEventListener(name, onTerminal))
  }

  api.addEventListener('progress_state', onProgressState)
  api.addEventListener('execution_start', onStart)
  api.addEventListener('executed', onExecuted)
  TERMINAL_EVENTS.forEach((name) => api.addEventListener(name, onTerminal))

  return { observer, terminalReached, detach }
}

function waitForTerminal(
  terminalReached: Promise<void>,
  timeoutMs: number
): Promise<void> {
  return Promise.race([
    terminalReached,
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
  ])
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

function downloadName(anchor: HTMLAnchorElement): string {
  return (
    anchor.download ||
    new URL(anchor.href).pathname.split('/').pop() ||
    'download'
  )
}

function requestHostSave(payload: {
  name: string
  mimeType: string
  base64: string
}): Promise<{ ok: boolean; error?: string }> {
  const id = `dl${++downloadSeq}`
  return new Promise((resolve) => {
    pendingDownloads.set(id, resolve)
    window.parent.postMessage(
      { protocol: PROTOCOL, event: 'download', id, ...payload },
      shellOrigin
    )
  })
}

function reportSaveReply(
  toast: ReturnType<typeof useToast>,
  name: string,
  reply: { ok: boolean; error?: string }
): void {
  if (reply.ok) {
    toast.success(`已保存 ${name}`)
    return
  }
  toast.error('保存失败', {
    description: reply.error ?? 'host refused the download'
  })
}

async function saveThroughHost(anchor: HTMLAnchorElement): Promise<void> {
  const toast = useToast()
  const name = downloadName(anchor)
  try {
    const response = await fetch(anchor.href)
    if (!response.ok) {
      toast.error('保存失败', {
        description: `${response.status} ${response.statusText}`
      })
      return
    }
    const blob = await response.blob()
    const reply = await requestHostSave({
      name,
      mimeType: blob.type || 'application/octet-stream',
      base64: await blobToBase64(blob)
    })
    reportSaveReply(toast, name, reply)
  } catch (error) {
    toast.error('保存失败', { description: String(error) })
  }
}

function installDownloadInterceptor(): void {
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
}

function settleDownloadReply(message: BridgeMessage): void {
  const resolve = pendingDownloads.get(message.id)
  if (!resolve) return
  pendingDownloads.delete(message.id)
  resolve({ ok: message.ok === true, error: message.error })
}

function makeReply(event: MessageEvent, message: BridgeMessage) {
  return (response: { ok: boolean; result?: unknown; error?: string }) => {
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
}

function dispatchCommand(event: MessageEvent, message: BridgeMessage): void {
  if (typeof message.id !== 'string' || typeof message.cmd !== 'string') {
    return
  }
  const reply = makeReply(event, message)
  const handler = handlers[message.cmd]
  if (!handler) {
    reply({ ok: false, error: `unknown command: ${message.cmd}` })
    return
  }
  handler(message.args ?? {}).then(
    (outcome) => reply(outcome),
    (error: unknown) => reply({ ok: false, error: String(error) })
  )
}

function isShellMessage(event: MessageEvent): boolean {
  return (
    event.source === window.parent &&
    isLoopbackOrigin(event.origin) &&
    (event.data as BridgeMessage | null)?.protocol === PROTOCOL
  )
}

function onShellMessage(event: MessageEvent): void {
  if (!isShellMessage(event)) return
  const message = event.data as BridgeMessage
  shellOrigin = event.origin
  if (message.event === 'download') {
    settleDownloadReply(message)
    return
  }
  dispatchCommand(event, message)
}

export function installHostBridge(): void {
  if (window.parent === window) return
  installRunTracker()
  installDownloadInterceptor()
  window.addEventListener('message', onShellMessage)
}
