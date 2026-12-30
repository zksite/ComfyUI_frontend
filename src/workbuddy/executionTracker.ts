import type {
  ExecutedWsMessage,
  ExecutionErrorWsMessage,
  ExecutionInterruptedWsMessage,
  ExecutionStartWsMessage,
  ExecutionSuccessWsMessage
} from '@comfyorg/api-client/executionTypes'

import { api } from '@/scripts/api'

export interface RunErrorState {
  message: string
  type: string
  nodeId: string | null
}

export interface LastRunState {
  promptId: string | null
  status: 'idle' | 'running' | 'success' | 'error' | 'interrupted'
  startedAt: number | null
  finishedAt: number | null
  executed: string[]
  error: RunErrorState | null
}

const initialRun: LastRunState = {
  promptId: null,
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  executed: [],
  error: null
}

let lastRun: LastRunState = { ...initialRun, executed: [] }
let installed = false
const ignoredPromptIds = new Set<string>()

export function getLastRun(): LastRunState {
  return { ...lastRun, executed: [...lastRun.executed] }
}

export function resetLastRun(ignored: Iterable<string> = []): void {
  for (const promptId of ignored) {
    if (promptId) ignoredPromptIds.add(promptId)
  }
  lastRun = { ...initialRun, executed: [] }
}

export function installRunTracker(): void {
  if (installed) return
  installed = true

  api.addEventListener(
    'execution_start',
    (event: CustomEvent<ExecutionStartWsMessage>) => {
      const promptId = event.detail.prompt_id
      if (ignoredPromptIds.has(promptId)) return
      lastRun = {
        promptId,
        status: 'running',
        startedAt: Date.now(),
        finishedAt: null,
        executed: [],
        error: null
      }
    }
  )

  api.addEventListener('executed', (event: CustomEvent<ExecutedWsMessage>) => {
    if (!lastRun.promptId || event.detail.prompt_id !== lastRun.promptId) return
    const nodeId = String(event.detail.node)
    if (!lastRun.executed.includes(nodeId)) lastRun.executed.push(nodeId)
  })

  api.addEventListener(
    'execution_success',
    (event: CustomEvent<ExecutionSuccessWsMessage>) => {
      const promptId = event.detail.prompt_id
      if (ignoredPromptIds.has(promptId)) {
        ignoredPromptIds.delete(promptId)
        return
      }
      if (!lastRun.promptId || promptId !== lastRun.promptId) return
      lastRun = {
        ...lastRun,
        status: 'success',
        finishedAt: Date.now(),
        error: null
      }
    }
  )

  api.addEventListener(
    'execution_error',
    (event: CustomEvent<ExecutionErrorWsMessage>) => {
      const promptId = event.detail.prompt_id
      if (ignoredPromptIds.has(promptId)) {
        ignoredPromptIds.delete(promptId)
        return
      }
      if (!lastRun.promptId || promptId !== lastRun.promptId) return
      lastRun = {
        ...lastRun,
        status: 'error',
        finishedAt: Date.now(),
        error: {
          message: event.detail.exception_message,
          type: event.detail.exception_type,
          nodeId: event.detail.node_id ? String(event.detail.node_id) : null
        }
      }
    }
  )

  api.addEventListener(
    'execution_interrupted',
    (event: CustomEvent<ExecutionInterruptedWsMessage>) => {
      const promptId = event.detail.prompt_id
      if (ignoredPromptIds.has(promptId)) {
        ignoredPromptIds.delete(promptId)
        return
      }
      if (!lastRun.promptId || promptId !== lastRun.promptId) return
      lastRun = {
        ...lastRun,
        status: 'interrupted',
        finishedAt: Date.now()
      }
    }
  )
}
