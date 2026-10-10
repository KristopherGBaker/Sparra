export type LoopUnit = {
  id: string
  name: string
  status: 'done' | 'running' | 'open' | 'later'
  score?: number
  rounds: number
}

export type LoopSnapshot = {
  dir: string
  title: string
  updatedAt: number
  units: LoopUnit[]
  handoff?: string
  rules: string[]
  workers: number
}

declare module 'claude-code' {
  interface PluginState {
    'sparra-loop-companion': {
      snapshot: LoopSnapshot | null
    }
  }
}
