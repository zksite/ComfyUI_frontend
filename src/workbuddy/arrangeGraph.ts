import { useWorkflowStore } from '@/platform/workflow/management/stores/workflowStore'
import { useCanvasStore } from '@/renderer/core/canvas/canvasStore'
import { useApp } from '@/scripts/appInstance'

import { graphSnapshot } from './graphOperations'
import {
  applyWorkflowIdentityToGraph,
  getActiveWorkflowId
} from './workflowIdentity'

export type ArrangeOutcome =
  | {
      ok: true
      result: {
        graph: ReturnType<typeof graphSnapshot>
        workflow: ReturnType<
          ReturnType<typeof useApp>['rootGraph']['serialize']
        >
        workflowId: string | null
      }
    }
  | { ok: false; error: string }

export function arrangeGraph(): ArrangeOutcome {
  const canvasStore = useCanvasStore()
  if (canvasStore.isReadOnly) {
    return { ok: false, error: '画布只读，无法整理' }
  }
  const rootGraph = useApp().rootGraph
  const canvas = canvasStore.canvas
  if (!canvas) return { ok: false, error: '画布尚未就绪' }
  rootGraph.arrange()
  const workflowId = getActiveWorkflowId()
  if (workflowId) applyWorkflowIdentityToGraph(rootGraph, workflowId)
  canvas.setDirty(true, true)
  useWorkflowStore().activeWorkflow?.changeTracker.captureCanvasState()
  return {
    ok: true,
    result: {
      graph: graphSnapshot(),
      workflow: rootGraph.serialize(),
      workflowId
    }
  }
}
