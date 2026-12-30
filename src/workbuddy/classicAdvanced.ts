import type { LGraph } from '@/lib/litegraph/src/litegraph'
import { forEachNode } from '@/utils/graphTraversalUtil'

export function fitHiddenAdvancedNodes(graph: LGraph): void {
  forEachNode(graph, (node) => {
    if (node.showAdvanced || node.pinned || !node.hasAdvancedWidgets()) return
    const height = node.computeSize()[1]
    if (node.size[1] > height) node.setSize([node.size[0], height])
  })
}
