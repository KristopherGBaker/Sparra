export type LoopUnit = {
  id: string
  name: string
  status: 'done' | 'running' | 'open' | 'later'
  score?: number
  rounds: number
  /** Summed role-run cost from the loop's `ledger.jsonl` (absent without a ledger record). */
  costUsd?: number
}

export type LoopSnapshot = {
  dir: string
  /** The loop dir's id (`.sparra/loop/<loopId>/`). */
  loopId: string
  title: string
  updatedAt: number
  units: LoopUnit[]
  handoff?: string
  rules: string[]
  workers: number
  /** Every other loop's id, newest first. */
  otherLoops: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'sparra-loop-companion': {
      snapshot: LoopSnapshot | null
    }
  }
}
