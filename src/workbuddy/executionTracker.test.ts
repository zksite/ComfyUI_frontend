import { describe, expect, it } from 'vitest'

import { api } from '@/scripts/api'
import {
  getLastRun,
  installRunTracker,
  resetLastRun
} from '@/workbuddy/executionTracker'

const apiEvents: EventTarget = api

function fire(event: string, detail: Record<string, unknown>) {
  apiEvents.dispatchEvent(new CustomEvent(event, { detail }))
}

describe('executionTracker resetLastRun', () => {
  it('ignores late events from a run dropped on workflow switch', () => {
    installRunTracker()
    fire('execution_start', { prompt_id: 'old-run', timestamp: 0 })
    expect(getLastRun().promptId).toBe('old-run')

    resetLastRun(['old-run'])
    expect(getLastRun().promptId).toBeNull()
    expect(getLastRun().status).toBe('idle')

    fire('executed', {
      prompt_id: 'old-run',
      node: '1',
      display_node: '1',
      output: {}
    })
    fire('execution_success', { prompt_id: 'old-run', timestamp: 0 })
    fire('execution_error', {
      prompt_id: 'old-run',
      timestamp: 0,
      node_id: '1',
      node_type: 'CloudVideo',
      executed: [],
      exception_message: 'late failure',
      exception_type: 'RuntimeError'
    })
    expect(getLastRun()).toEqual({
      promptId: null,
      status: 'idle',
      startedAt: null,
      finishedAt: null,
      executed: [],
      error: null
    })

    fire('execution_start', { prompt_id: 'new-run', timestamp: 0 })
    fire('executed', {
      prompt_id: 'new-run',
      node: '2',
      display_node: '2',
      output: {}
    })
    fire('executed', {
      prompt_id: 'old-run',
      node: '1',
      display_node: '1',
      output: {}
    })
    fire('execution_success', { prompt_id: 'new-run', timestamp: 0 })
    expect(getLastRun().promptId).toBe('new-run')
    expect(getLastRun().status).toBe('success')
    expect(getLastRun().executed).toEqual(['2'])
  })
})
