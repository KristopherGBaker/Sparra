export type RoleRun = {
  id: string
  label: string
  roleKind: string
  backend: string
  model: string
  startedAt: number
  endedAt?: number
  verdict?: string
  score?: number
  costUsd?: number
  budgetUsd?: number
  sameModel?: boolean
  flags: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'sparra-loop-guard': {
      runs: RoleRun[]
      wallOff: boolean
      tick: number
    }
  }
}
