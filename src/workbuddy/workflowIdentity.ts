import type { LGraph } from '@/lib/litegraph/src/litegraph'
import { forEachNode } from '@/utils/graphTraversalUtil'

const WORKFLOW_ID_RE = /^wf-[a-z0-9][a-z0-9-]{2,63}$/
const WORKFLOW_PREFIX_RE = /^wf-[a-z0-9][a-z0-9-]{2,63}\/images\//

let activeWorkflowId: string | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isWorkbuddyEntry(): boolean {
  const path = window.location.pathname
  return (
    path.endsWith('/workbuddy.html') ||
    path.endsWith('/workbuddy') ||
    path.endsWith('/workbuddy/')
  )
}

export function isValidWorkflowId(value: unknown): value is string {
  return typeof value === 'string' && WORKFLOW_ID_RE.test(value)
}

export function getActiveWorkflowId(): string | null {
  return activeWorkflowId
}

export function setActiveWorkflowId(value: unknown): void {
  activeWorkflowId = isValidWorkflowId(value) ? value : null
}

export function workflowIdFromJson(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.extra)) return null
  const workbuddy = value.extra.workbuddy
  if (!isRecord(workbuddy)) return null
  return isValidWorkflowId(workbuddy.workflowId) ? workbuddy.workflowId : null
}

export function normalizeImagePrefix(raw: unknown, workflowId: string): string {
  let text = typeof raw === 'string' ? raw.replace(/\\/g, '/').trim() : ''
  if (!text || text === 'ComfyUI') text = 'workbuddy'
  text = text.replace(/^\/+/, '').replace(WORKFLOW_PREFIX_RE, '')
  const parts = text
    .split('/')
    .map((part) => part.replace(/[\u0000-\u001f]/g, '_').trim())
    .filter((part) => part && part !== '.' && part !== '..')
  const suffix = parts.join('/') || 'workbuddy'
  return `${workflowId}/images/${suffix}`
}

export function applyWorkflowIdentityToGraph(
  graph: LGraph,
  workflowId: string
): void {
  if (!isValidWorkflowId(workflowId)) return
  const currentExtra = isRecord(graph.extra) ? graph.extra : {}
  const currentWorkbuddy = isRecord(currentExtra.workbuddy)
    ? currentExtra.workbuddy
    : {}
  graph.extra = {
    ...currentExtra,
    workbuddy: { ...currentWorkbuddy, workflowId }
  }
  forEachNode(graph, (node) => {
    if (node.type !== 'SaveImage' || !node.widgets) return
    for (const widget of node.widgets) {
      if (widget.name !== 'filename_prefix') continue
      widget.value = normalizeImagePrefix(widget.value, workflowId)
    }
  })
}
