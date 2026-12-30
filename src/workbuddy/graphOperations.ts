import { useWorkflowStore } from '@/platform/workflow/management/stores/workflowStore'
import { useCanvasStore } from '@/renderer/core/canvas/canvasStore'
import { useApp } from '@/scripts/appInstance'
import { useExecutionStore } from '@/stores/executionStore'
import { useNodeOutputStore } from '@/stores/nodeOutputStore'
import { LiteGraph } from '@/lib/litegraph/src/litegraphInstance'
import type { LGraph, LGraphNode } from '@/lib/litegraph/src/litegraph'

import { getLastRun } from './executionTracker'
import {
  applyWorkflowIdentityToGraph,
  getActiveWorkflowId
} from './workflowIdentity'

type CanvasInstance = NonNullable<ReturnType<typeof useCanvasStore>['canvas']>
type SlotRef = string | number

type Result<T> = { ok: true; value: T } | { ok: false; error: string }

function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

function fail<T>(error: string): Result<T> {
  return { ok: false, error }
}

interface WidgetLike {
  name: string
  type?: string
  value?: unknown
  serialize?: boolean
  options?: {
    values?: unknown
    min?: unknown
    max?: unknown
  }
  setValue?: (value: unknown, options?: Record<string, unknown>) => void
  callback?: (
    value: unknown,
    canvas?: CanvasInstance,
    node?: LGraphNode
  ) => void
}

interface AddNodeOp {
  op: 'add_node'
  ref?: string
  type: string
  title?: string
  pos?: [number, number]
  size?: [number, number]
  widgets?: Record<string, unknown>
}

interface UpdateNodeOp {
  op: 'update_node'
  node: string | number
  title?: string
  pos?: [number, number]
  size?: [number, number]
  widgets?: Record<string, unknown>
}

interface RemoveNodeOp {
  op: 'remove_node'
  node: string | number
}

interface ConnectOp {
  op: 'connect'
  from: { node: string | number; output: SlotRef }
  to: { node: string | number; input: SlotRef }
}

interface DisconnectOp {
  op: 'disconnect'
  node: string | number
  input: SlotRef
}

type GraphOp =
  | AddNodeOp
  | UpdateNodeOp
  | RemoveNodeOp
  | ConnectOp
  | DisconnectOp

type PreparedOp =
  | {
      kind: 'add'
      node: LGraphNode
      ref?: string
      title?: string
      pos?: [number, number]
      size?: [number, number]
      widgets?: Record<string, unknown>
    }
  | {
      kind: 'update'
      node: LGraphNode
      title?: string
      pos?: [number, number]
      size?: [number, number]
      widgets?: Record<string, unknown>
    }
  | { kind: 'remove'; node: LGraphNode }
  | {
      kind: 'connect'
      from: LGraphNode
      fromSlot: number
      to: LGraphNode
      toSlot: number
    }
  | { kind: 'disconnect'; node: LGraphNode; slot: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneJson<T>(value: T): T | undefined {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value)) as T
}

function rootGraph(): LGraph {
  return useApp().rootGraph
}

function nodeWidgets(node: LGraphNode): WidgetLike[] {
  const widgets = (node.widgets ?? []) as unknown as WidgetLike[]
  return widgets.filter(
    (widget) =>
      typeof widget.name === 'string' &&
      widget.serialize !== false &&
      widget.type !== 'button'
  )
}

function configurableWidgets(node: LGraphNode): WidgetLike[] {
  return nodeWidgets(node).filter((widget) => widget.name)
}

function comboValues(widget: WidgetLike): unknown[] | undefined {
  const values = widget.options?.values
  if (Array.isArray(values)) return values
  if (isRecord(values)) return Object.keys(values)
  return undefined
}

function parseGraphOp(raw: unknown, index: number): Result<GraphOp> {
  if (!isRecord(raw)) return fail(`第 ${index + 1} 个操作必须是对象`)
  const op = raw.op
  if (op === 'add_node') {
    if (typeof raw.type !== 'string' || !raw.type.trim()) {
      return fail(`第 ${index + 1} 个操作缺少 type`)
    }
    const pos = parsePoint(raw.pos, `第 ${index + 1} 个操作 pos`)
    if (!pos.ok) return pos
    const size = parsePoint(raw.size, `第 ${index + 1} 个操作 size`)
    if (!size.ok) return size
    const widgets = parseWidgetMap(raw.widgets, index)
    if (!widgets.ok) return widgets
    return ok({
      op,
      type: raw.type,
      ref: typeof raw.ref === 'string' ? raw.ref : undefined,
      title: typeof raw.title === 'string' ? raw.title : undefined,
      pos: pos.value,
      size: size.value,
      widgets: widgets.value
    })
  }
  if (op === 'update_node') {
    const node = parseNodeRef(raw.node, index)
    if (!node.ok) return node
    const pos = parsePoint(raw.pos, `第 ${index + 1} 个操作 pos`)
    if (!pos.ok) return pos
    const size = parsePoint(raw.size, `第 ${index + 1} 个操作 size`)
    if (!size.ok) return size
    const widgets = parseWidgetMap(raw.widgets, index)
    if (!widgets.ok) return widgets
    return ok({
      op,
      node: node.value,
      title: typeof raw.title === 'string' ? raw.title : undefined,
      pos: pos.value,
      size: size.value,
      widgets: widgets.value
    })
  }
  if (op === 'remove_node') {
    const node = parseNodeRef(raw.node, index)
    if (!node.ok) return node
    return ok({ op, node: node.value })
  }
  if (op === 'connect') {
    const from = parseEndpoint(raw.from, 'from', index)
    if (!from.ok) return from
    const to = parseEndpoint(raw.to, 'to', index)
    if (!to.ok) return to
    return ok({
      op,
      from: { node: from.value.node, output: from.value.slot },
      to: { node: to.value.node, input: to.value.slot }
    })
  }
  if (op === 'disconnect') {
    const node = parseNodeRef(raw.node, index)
    if (!node.ok) return node
    const input = parseSlotRef(raw.input, `第 ${index + 1} 个操作 input`)
    if (!input.ok) return input
    return ok({ op, node: node.value, input: input.value })
  }
  return fail(`第 ${index + 1} 个操作 op 不支持：${String(op)}`)
}

function parseNodeRef(value: unknown, index: number): Result<string | number> {
  if (typeof value === 'string' && value) return ok(value)
  if (typeof value === 'number' && Number.isFinite(value)) return ok(value)
  return fail(`第 ${index + 1} 个操作缺少有效的 node`)
}

function parseSlotRef(value: unknown, label: string): Result<SlotRef> {
  if (typeof value === 'string' && value) return ok(value)
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return ok(value)
  }
  return fail(`${label} 必须是槽位名称或索引`)
}

function parseEndpoint(
  raw: unknown,
  side: string,
  index: number
): Result<{ node: string | number; slot: SlotRef }> {
  if (!isRecord(raw)) return fail(`第 ${index + 1} 个操作缺少 ${side}`)
  const node = parseNodeRef(raw.node, index)
  if (!node.ok) return node
  const slot = side === 'from' ? raw.output : raw.input
  const parsed = parseSlotRef(slot, `第 ${index + 1} 个操作 ${side} 槽位`)
  if (!parsed.ok) return parsed
  return ok({ node: node.value, slot: parsed.value })
}

function parsePoint(
  value: unknown,
  label: string
): Result<[number, number] | undefined> {
  if (value === undefined) return ok(undefined)
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== 'number' ||
    typeof value[1] !== 'number' ||
    !Number.isFinite(value[0]) ||
    !Number.isFinite(value[1])
  ) {
    return fail(`${label} 必须是两个数字`)
  }
  return ok([value[0], value[1]])
}

function parseWidgetMap(
  value: unknown,
  index: number
): Result<Record<string, unknown> | undefined> {
  if (value === undefined) return ok(undefined)
  if (!isRecord(value)) {
    return fail(`第 ${index + 1} 个操作 widgets 必须是对象`)
  }
  return ok(value)
}

function widgetValueValid(
  node: LGraphNode,
  widget: WidgetLike,
  value: unknown
): boolean {
  const options = comboValues(widget)
  if (options) {
    if (options.includes(value)) return true
    return (
      ((node.type === 'LoadImage' && widget.name === 'image') ||
        (node.type === 'LoadVideo' && widget.name === 'file')) &&
      typeof value === 'string' &&
      value.length > 0
    )
  }
  if (widget.type === 'number' || widget.type === 'slider') {
    if (typeof value === 'boolean') return false
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return false
    const min =
      typeof widget.options?.min === 'number' ? widget.options.min : undefined
    const max =
      typeof widget.options?.max === 'number' ? widget.options.max : undefined
    if (min !== undefined && numeric < min) return false
    if (max !== undefined && numeric > max) return false
    return true
  }
  if (widget.type === 'toggle' || widget.type === 'boolean') {
    return typeof value === 'boolean'
  }
  if (
    ['string', 'text', 'customtext', 'textarea'].includes(widget.type ?? '')
  ) {
    return typeof value === 'string'
  }
  return true
}

function validateWidgets(
  node: LGraphNode,
  nodeLabel: string,
  widgets: Record<string, unknown> | undefined
): Result<void> {
  if (!widgets) return ok(undefined)
  const available = configurableWidgets(node)
  for (const [name, value] of Object.entries(widgets)) {
    const widget = available.find(
      (item) => item.name === name && item.type !== 'button'
    )
    if (!widget) {
      const names = available.map((item) => item.name).join('、') || '无'
      return fail(`${nodeLabel} 没有参数 ${name}（可用：${names}）`)
    }
    if (!widgetValueValid(node, widget, value)) {
      const options = comboValues(widget)
      const hint = options
        ? options.length > 0
          ? `可选值：${options.join('、')}`
          : '当前没有可选项'
        : `类型：${widget.type ?? '未知'}`
      return fail(`${nodeLabel} 的参数 ${name} 值不合法（${hint}）`)
    }
  }
  return ok(undefined)
}

function resolveSlot(
  node: LGraphNode,
  slot: SlotRef,
  side: 'input' | 'output'
): Result<number> {
  const slots = side === 'input' ? node.inputs : node.outputs
  if (typeof slot === 'number') {
    if (slot < slots.length) return ok(slot)
    return fail(`${node.type}(${node.id}) 没有 ${side} 槽位 ${slot}`)
  }
  const index =
    side === 'input' ? node.findInputSlot(slot) : node.findOutputSlot(slot)
  if (index >= 0) return ok(index)
  const names = slots.map((item) => item.name).join('、') || '无'
  return fail(
    `${node.type}(${node.id}) 没有 ${side} 槽位 ${slot}（可用：${names}）`
  )
}

function validateOperation(
  graph: LGraph,
  op: GraphOp,
  nodesByRef: Map<string, LGraphNode>,
  nodesById: Map<string, LGraphNode>,
  removed: Set<LGraphNode>,
  pendingNew: Set<LGraphNode>,
  prepared: PreparedOp[]
): Result<void> {
  if (op.op === 'add_node') {
    const node = LiteGraph.createNode(op.type, undefined, {
      targetGraph: graph
    })
    if (!node) return fail(`未知节点类型：${op.type}`)
    if (op.ref) {
      if (nodesByRef.has(op.ref) || nodesById.has(op.ref)) {
        return fail(`ref ${op.ref} 与现有节点 ID 重复`)
      }
      nodesByRef.set(op.ref, node)
    }
    const validated = validateWidgets(
      node,
      `新节点 ${op.ref ?? op.type}`,
      op.widgets
    )
    if (!validated.ok) return validated
    pendingNew.add(node)
    prepared.push({
      kind: 'add',
      node,
      ref: op.ref,
      title: op.title,
      pos: op.pos,
      size: op.size,
      widgets: op.widgets
    })
    return ok(undefined)
  }

  const resolve = (ref: string | number): Result<LGraphNode> => {
    const key = String(ref)
    const node = nodesByRef.get(key) ?? nodesById.get(key)
    if (!node) return fail(`找不到节点 ${key}`)
    if (removed.has(node)) return fail(`节点 ${key} 已在本批移除`)
    return ok(node)
  }

  if (op.op === 'update_node') {
    const node = resolve(op.node)
    if (!node.ok) return node
    const validated = validateWidgets(node.value, `节点 ${op.node}`, op.widgets)
    if (!validated.ok) return validated
    prepared.push({
      kind: 'update',
      node: node.value,
      title: op.title,
      pos: op.pos,
      size: op.size,
      widgets: op.widgets
    })
    return ok(undefined)
  }

  if (op.op === 'remove_node') {
    const node = resolve(op.node)
    if (!node.ok) return node
    if (pendingNew.has(node.value)) {
      return fail(`不能移除本批新增的节点 ${op.node}`)
    }
    removed.add(node.value)
    prepared.push({ kind: 'remove', node: node.value })
    return ok(undefined)
  }

  if (op.op === 'connect') {
    const from = resolve(op.from.node)
    if (!from.ok) return from
    const to = resolve(op.to.node)
    if (!to.ok) return to
    const fromSlot = resolveSlot(from.value, op.from.output, 'output')
    if (!fromSlot.ok) return fromSlot
    const toSlot = resolveSlot(to.value, op.to.input, 'input')
    if (!toSlot.ok) return toSlot
    const fromType = String(from.value.outputs[fromSlot.value]?.type ?? '')
    const toType = String(to.value.inputs[toSlot.value]?.type ?? '')
    if (!LiteGraph.isValidConnection(fromType, toType)) {
      return fail(
        `类型不匹配：${from.value.type} 输出 ${fromSlot.value}(${fromType}) -> ${to.value.type} 输入 ${toSlot.value}(${toType})`
      )
    }
    prepared.push({
      kind: 'connect',
      from: from.value,
      fromSlot: fromSlot.value,
      to: to.value,
      toSlot: toSlot.value
    })
    return ok(undefined)
  }

  const node = resolve(op.node)
  if (!node.ok) return node
  const slot = resolveSlot(node.value, op.input, 'input')
  if (!slot.ok) return slot
  prepared.push({ kind: 'disconnect', node: node.value, slot: slot.value })
  return ok(undefined)
}

function applyNodeMetadata(
  node: LGraphNode,
  meta: {
    title?: string
    pos?: [number, number]
    size?: [number, number]
  }
): void {
  if (meta.title !== undefined) node.title = meta.title
  if (meta.pos) node.pos = [meta.pos[0], meta.pos[1]]
  if (meta.size) node.setSize([meta.size[0], meta.size[1]])
}

function applyWidgetValues(
  node: LGraphNode,
  canvas: CanvasInstance | undefined | null,
  widgets: Record<string, unknown> | undefined
): void {
  if (!widgets) return
  const available = configurableWidgets(node)
  for (const [name, value] of Object.entries(widgets)) {
    const widget = available.find((item) => item.name === name)
    if (!widget) continue
    if (typeof widget.setValue === 'function') {
      widget.setValue(value, {
        node,
        canvas: canvas ?? undefined
      })
      continue
    }
    const oldValue = widget.value
    widget.value = value
    widget.callback?.(value, canvas ?? undefined, node)
    node.onWidgetChanged?.(name, value, oldValue, widget as never)
    node.graph?.incrementVersion()
  }
}

function commitOperations(
  graph: LGraph,
  canvas: CanvasInstance | undefined | null,
  prepared: PreparedOp[],
  touched: Set<LGraphNode>
): Result<Array<{ ref: string | null; id: string; type: string }>> {
  const added: Array<{ ref: string | null; id: string; type: string }> = []
  graph.beforeChange()
  canvas?.emitBeforeChange()
  try {
    for (const item of prepared) {
      if (item.kind === 'add') {
        applyNodeMetadata(item.node, item)
        item.node.pos = item.pos ?? [100, 100]
        graph.add(item.node)
        applyWidgetValues(item.node, canvas, item.widgets)
        added.push({
          ref: item.ref ?? null,
          id: String(item.node.id),
          type: item.node.type
        })
        touched.add(item.node)
        continue
      }
      if (item.kind === 'update') {
        applyNodeMetadata(item.node, item)
        applyWidgetValues(item.node, canvas, item.widgets)
        touched.add(item.node)
        continue
      }
      if (item.kind === 'remove') {
        graph.remove(item.node)
        touched.delete(item.node)
        continue
      }
      if (item.kind === 'connect') {
        const link = item.from.connect(item.fromSlot, item.to, item.toSlot)
        if (!link) return fail('连接失败')
        touched.add(item.from)
        touched.add(item.to)
        continue
      }
      item.node.disconnectInput(item.slot)
      touched.add(item.node)
    }
    for (const node of touched) {
      node.onGraphConfigured?.()
      node.onAfterGraphConfigured?.()
    }
  } finally {
    graph.afterChange()
    canvas?.emitAfterChange()
    canvas?.setDirty(true, true)
  }
  return ok(added)
}

export function applyGraphEdit(args: Record<string, unknown>): Result<{
  applied: number
  added: Array<{ ref: string | null; id: string; type: string }>
  graph: ReturnType<typeof graphSnapshot>
  workflow: ReturnType<LGraph['serialize']>
}> {
  if (!Array.isArray(args.ops) || args.ops.length === 0) {
    return fail('ops 不能为空')
  }
  const graph = rootGraph()
  const canvas = useCanvasStore().canvas
  const ops: GraphOp[] = []
  for (const [index, raw] of args.ops.entries()) {
    const parsed = parseGraphOp(raw, index)
    if (!parsed.ok) return parsed
    ops.push(parsed.value)
  }
  const nodesById = new Map(
    graph.nodes.map((node) => [String(node.id), node] as const)
  )
  const nodesByRef = new Map<string, LGraphNode>()
  const removed = new Set<LGraphNode>()
  const pendingNew = new Set<LGraphNode>()
  const prepared: PreparedOp[] = []
  for (const op of ops) {
    const validated = validateOperation(
      graph,
      op,
      nodesByRef,
      nodesById,
      removed,
      pendingNew,
      prepared
    )
    if (!validated.ok) return validated
  }
  const committed = commitOperations(graph, canvas, prepared, new Set())
  if (!committed.ok) return committed
  const workflowId = getActiveWorkflowId()
  if (workflowId) applyWorkflowIdentityToGraph(graph, workflowId)
  return ok({
    applied: ops.length,
    added: committed.value,
    graph: graphSnapshot(),
    workflow: graph.serialize()
  })
}

function serializeNode(
  node: LGraphNode,
  outputStore: ReturnType<typeof useNodeOutputStore>
) {
  const widgets: Record<string, unknown> = {}
  const widgetOptions: Record<string, unknown[]> = {}
  for (const widget of configurableWidgets(node)) {
    widgets[widget.name] = cloneJson(widget.value) ?? null
    const values = comboValues(widget)
    if (values) widgetOptions[widget.name] = cloneJson(values) ?? []
  }
  const output = outputStore.getNodeOutputs(node)
  return {
    id: String(node.id),
    type: node.type,
    title: node.title,
    pos: [node.pos[0], node.pos[1]] as [number, number],
    size: [node.size[0], node.size[1]] as [number, number],
    widgets,
    widgetOptions,
    inputs: node.inputs.map((input, slot) => ({
      slot,
      name: input.name,
      type: input.type,
      link: input.link ?? null
    })),
    outputs: node.outputs.map((outputSlot, slot) => ({
      slot,
      name: outputSlot.name,
      type: outputSlot.type,
      links: (outputSlot.links ?? []).map((linkId) => String(linkId))
    })),
    output: output ? (cloneJson(output) ?? null) : null
  }
}

export function graphSnapshot() {
  const graph = rootGraph()
  const outputStore = useNodeOutputStore()
  const executionStore = useExecutionStore()
  const workflow = useWorkflowStore().activeWorkflow
  return {
    workflowId: getActiveWorkflowId(),
    workflow: workflow && {
      path: workflow.path,
      instanceId: workflow.instanceId,
      id: workflow.activeState.id ?? workflow.initialState.id
    },
    nodes: graph.nodes.map((node) => serializeNode(node, outputStore)),
    links: Array.from(graph.links.values()).map((link) => ({
      id: String(link.id),
      from: [String(link.origin_id), link.origin_slot] as [string, number],
      to: [String(link.target_id), link.target_slot] as [string, number],
      type: link.type
    })),
    execution: {
      activeJobId: executionStore.activeJobId,
      executingNodeIds: [...executionStore.executingNodeIds],
      progressStates: Object.fromEntries(
        Object.entries(executionStore.nodeProgressStates).map(([id, state]) => [
          id,
          state.state
        ])
      ),
      jobIds: Object.keys(executionStore.queuedJobs),
      lastRun: getLastRun()
    }
  }
}
