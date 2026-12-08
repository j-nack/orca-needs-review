// Needs Review panel: first-run setup (download the model) and what the watcher is doing.
import {
  atom, Badge, Button, Callout, Heading, KeyValue, plugin, Progress, read, RelativeTime, Row, set, Stack, Text,
  type PanelContext,
} from 'orca'
import type { Status } from './protocol'

const status = atom<Status | null>(null)
const busy = atom(false)

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

async function call(name: 'setup.download' | 'setup.cancel' | 'scan.now') {
  set(busy, true)
  try { set(status, await plugin.request(name)) } finally { set(busy, false) }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('status.changed', (s) => set(status, s)))
  void plugin.request('status.get').then((s) => set(status, s))
}

const LABEL: Record<Status['mode'], [string, 'neutral' | 'accent' | 'success' | 'warning' | 'danger']> = {
  unsupported: ['Not supported', 'danger'],
  setup: ['Needs setup', 'warning'],
  downloading: ['Downloading', 'accent'],
  preview: ['Preview only', 'neutral'],
  active: ['Watching', 'success'],
}

export default function Panel() {
  const s = read(status)
  const working = read(busy)
  if (!s) return <Text muted>Loading…</Text>
  const [label, tone] = LABEL[s.mode]
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Needs Review</Heading>
        <Badge tone={tone}>{label}</Badge>
      </Row>
      {s.reason ? <Callout tone={s.mode === 'unsupported' ? 'danger' : 'neutral'}>{s.reason}</Callout> : null}

      {s.mode === 'setup' ? (
        <Stack gap="sm">
          <Text>
            This Mac has {s.memoryGb} GB of memory, so the recommended model is {s.modelLabel} ({gb(s.modelBytes)}).
            It runs on this Mac only: your agents' replies never leave it.
          </Text>
          <Text muted size="xs">Downloads llama.cpp (about 40 MB) from GitHub and the model from Hugging Face, and checks each file's fingerprint.</Text>
          <Button icon="download" disabled={working} onPress={() => call('setup.download')}>
            Download ({gb(s.modelBytes)})
          </Button>
        </Stack>
      ) : null}

      {s.mode === 'downloading' && s.download ? (
        <Stack gap="sm">
          <Progress label={`Downloading ${s.download.file}`} value={s.download.total ? s.download.received / s.download.total : undefined} />
          <Text muted size="xs">{gb(s.download.received)} of {gb(s.download.total)}</Text>
          <Button variant="ghost" onPress={() => call('setup.cancel')}>Cancel</Button>
        </Stack>
      ) : null}

      {s.mode === 'active' || s.mode === 'preview' ? (
        <Stack gap="sm">
          <KeyValue items={[
            { label: 'Model', value: s.modelLabel },
            { label: 'Last check', value: s.lastScan ? (s.lastScan.error ? `Failed: ${s.lastScan.error}` : 'OK') : 'Not yet' },
          ]} />
          {s.lastScan ? <Text muted size="xs">Checked <RelativeTime at={s.lastScan.at} /></Text> : null}
          <Button variant="outline" icon="refresh" disabled={working} onPress={() => call('scan.now')}>Check the board now</Button>
        </Stack>
      ) : null}

      {s.lastScan?.error && s.mode === 'setup' ? <Callout tone="warning">{s.lastScan.error}</Callout> : null}
      <Text muted size="xs">Files: {s.dataDir}</Text>
    </Stack>
  )
}
