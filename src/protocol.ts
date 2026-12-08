// Panel <-> worker contract.
export {}

export type Status = {
  mode: 'unsupported' | 'setup' | 'downloading' | 'preview' | 'active'
  reason: string | null
  memoryGb: number
  model: string
  modelLabel: string
  modelBytes: number
  installed: { runtime: boolean; model: boolean }
  download: { file: string; received: number; total: number } | null
  lastScan: { at: number; counts: Record<string, number>; error: string | null } | null
  dataDir: string
}

declare module 'orca' {
  interface PluginRequests {
    'status.get': { output: Status }
    'setup.download': { output: Status }
    'setup.cancel': { output: Status }
    'scan.now': { output: Status }
  }
  interface PluginPanelEvents {
    'status.changed': Status
  }
}
