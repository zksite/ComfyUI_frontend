import { createPinia, setActivePinia } from 'pinia'
import type { Pinia } from 'pinia'
import 'primeicons/primeicons.css'
import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'

import { installTranslationSafeDomOps } from '@/base/dom/translationSafeDomOps'
import { flushProxyWidgetMigration } from '@/core/graph/subgraph/migration/proxyWidgetMigration'
import { autoExposeKnownPreviewNodes } from '@/core/graph/subgraph/promotionUtils'
import { attachLegacyUI } from '@/core/legacyUI/attachLegacyUI'
import { i18n, syncDocumentLanguage } from '@/i18n'
import { LGraph } from '@/lib/litegraph/src/litegraph'
import { firebaseIdentity } from '@/platform/auth/firebaseIdentity'
import { captureSafeExtensionBoot } from '@/platform/customNodes/safeExtensionBoot'
import { refreshRemoteConfig } from '@/platform/remoteConfig/refreshRemoteConfig'
import { installWorkspaceApiAuth } from '@/platform/workspace/api/workspaceApiAuth'
import { api } from '@/scripts/api'
import { useBootstrapStore } from '@/stores/bootstrapStore'

import '@/scripts/app'
import '@/platform/telemetry/initErrorReporter'
import '@/lib/litegraph/public/css/litegraph.css'
import '@/assets/css/style.css'
import './workbuddy.css'

import App from '@/App.vue'
import WorkBuddyCanvas from './WorkBuddyCanvas.vue'
import { installHostBridge } from './hostBridge'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', name: 'GraphView', component: WorkBuddyCanvas },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})

function installSubgraphGraphHooks(): void {
  LGraph.proxyWidgetMigrationFlush = (hostNode, nodeData) =>
    flushProxyWidgetMigration({
      hostNode,
      hostWidgetValues: nodeData?.widgets_values
    })

  LGraph.autoExposePreviewNodes = (hostNode) =>
    autoExposeKnownPreviewNodes(hostNode)
}

async function bootstrap(pinia: Pinia): Promise<void> {
  api.captureLaunchContext()
  captureSafeExtensionBoot()
  installWorkspaceApiAuth()

  await refreshRemoteConfig({ useAuth: false })

  firebaseIdentity.initialize()
  installTranslationSafeDomOps()
  syncDocumentLanguage()

  const app = createApp(App)
  app.use(router).use(pinia).use(i18n)

  installSubgraphGraphHooks()

  void useBootstrapStore(pinia).startStoreBootstrap()

  attachLegacyUI()

  app.mount('#vue-app')
}

const pinia = createPinia()
setActivePinia(pinia)
await bootstrap(pinia)
installHostBridge()
