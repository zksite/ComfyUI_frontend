<template>
  <div class="comfyui-body isolate grid size-full overflow-hidden">
    <div id="comfyui-body-top" class="comfyui-body-top z-3" />
    <div id="comfyui-body-bottom" class="comfyui-body-bottom z-2" />
    <div id="comfyui-body-left" class="comfyui-body-left z-1" />
    <div id="comfyui-body-right" class="comfyui-body-right z-1" />
    <div id="graph-canvas-container" class="graph-canvas-container isolate">
      <GraphCanvas @ready="onGraphReady" />
      <div class="workbuddy-arrange-button floating-panel">
        <Button
          variant="muted-textonly"
          size="icon"
          icon="icon-[lucide--layout-dashboard]"
          tooltip="整理画布"
          tooltip-side="bottom"
          aria-label="整理画布"
          :disabled="canvasStore.isReadOnly"
          @click="arrangeCanvas"
        />
      </div>
    </div>
    <AppToaster />
  </div>
</template>

<script setup lang="ts">
import { useEventListener } from '@vueuse/core'
import { onBeforeUnmount, onMounted, watchEffect } from 'vue'

import { useProgressTextPreviews } from '@/composables/node/useProgressTextPreviews'
import { useCoreCommands } from '@/composables/useCoreCommands'
import { useServerReconnectLifecycle } from '@/composables/useServerReconnectLifecycle'
import { setActiveLocale } from '@/i18n'
import { useAssetsStore } from '@/platform/assets/stores/assetsStore'
import { useCommandStore } from '@/platform/keybindings/commandStore'
import { useKeybindingService } from '@/platform/keybindings/keybindingService'
import { useQueuePolling } from '@/platform/queue/runtime/useQueuePolling'
import {
  useQueuePendingTaskCountStore,
  useQueueStore
} from '@/platform/queue/stores/queueStore'
import { useSettingStore } from '@/platform/settings/settingStore'
import { api } from '@/scripts/api'
import { useExecutionStore } from '@/stores/executionStore'
import { useMenuItemStore } from '@/stores/menuItemStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useCanvasStore } from '@/renderer/core/canvas/canvasStore'
import AppToaster from '@/components/common/AppToaster.vue'
import GraphCanvas from '@/components/graph/GraphCanvas.vue'
import Button from '@comfyorg/design-system/button/Button'
import { useToast } from '@/components/ui/toast/toastStore'
import type { StatusWsMessageStatus } from '@comfyorg/api-client/executionTypes'

import { arrangeGraph } from './arrangeGraph'

useProgressTextPreviews()
useServerReconnectLifecycle()

useWorkspaceStore().focusMode = true

const settingStore = useSettingStore()
const executionStore = useExecutionStore()
const queueStore = useQueueStore()
const assetsStore = useAssetsStore()
const queuePendingTaskCountStore = useQueuePendingTaskCountStore()
const canvasStore = useCanvasStore()
const toast = useToast()

watchEffect(() => {
  const canvas = canvasStore.canvas
  if (canvas) canvas.renderInfo = () => {}
})

useCommandStore().registerCommands(useCoreCommands())
useMenuItemStore().registerCoreMenuCommands()
useKeybindingService().registerCoreKeybindings()
useQueuePolling()

const onStatus = async (e: CustomEvent<StatusWsMessageStatus | null>) => {
  queuePendingTaskCountStore.update(e)
  if (!e.detail) return
  await queueStore.update()
  await assetsStore.outputAssets.loadNew()
}

const onExecutionSuccess = async () => {
  await queueStore.update()
  await assetsStore.outputAssets.loadNew()
}

useEventListener(api, 'status', onStatus)
useEventListener(api, 'execution_success', onExecutionSuccess)
useEventListener(window, 'keydown', useKeybindingService().keybindHandler)

onMounted(() => {
  executionStore.bindExecutionEvents()
})

onBeforeUnmount(() => {
  executionStore.unbindExecutionEvents()
})

watchEffect(() => {
  const fontSize = settingStore.get('Comfy.TextareaWidget.FontSize')
  document.documentElement.style.setProperty(
    '--comfy-textarea-font-size',
    `${fontSize}px`
  )
})

watchEffect(() => {
  const padding = settingStore.get('Comfy.TreeExplorer.ItemPadding')
  document.documentElement.style.setProperty(
    '--tree-item-padding',
    `${padding}px`
  )
})

watchEffect(async () => {
  const locale = settingStore.get('Comfy.Locale')
  if (!locale) return
  try {
    await setActiveLocale(locale)
  } catch (error) {
    console.error(`Failed to switch to locale "${locale}":`, error)
  }
})

function onGraphReady() {
  useKeybindingService().registerUserKeybindings()
}

function arrangeCanvas() {
  const outcome = arrangeGraph()
  if (!outcome.ok) {
    toast.error('整理画布失败', {
      description: outcome.error,
      duration: 4000
    })
    return
  }
  if (outcome.result.graph.nodes.length === 0) {
    toast.info('画布没有可整理的节点', { duration: 2500 })
    return
  }
  toast.success('已整理画布', { duration: 2500 })
}
</script>

<style scoped>
.comfyui-body {
  grid-template-columns: auto 1fr auto;
  grid-template-rows: auto 1fr auto;
}

.comfyui-body-top {
  order: -5;
  grid-column: 1/-1;
  grid-row: 1;
  display: flex;
  flex-direction: column;
}

.comfyui-body-left {
  order: -4;
  grid-column: 1;
  grid-row: 2;
  display: flex;
}

.graph-canvas-container {
  width: 100%;
  height: 100%;
  order: -3;
  grid-column: 2;
  grid-row: 2;
  position: relative;
  overflow: clip;
}

.comfyui-body-right {
  order: -2;
  grid-column: 3;
  grid-row: 2;
}

.comfyui-body-bottom {
  order: 4;
  grid-column: 1/-1;
  grid-row: 3;
  display: flex;
  flex-direction: column;
}
</style>
