import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { StudioStatus } from '../../types'

const status = atom({ plugin: 'open-view', key: 'status' } as const, null)
const hidden = atom({ plugin: 'open-view', key: 'hidden' } as const, false)
// Which button's work is in flight ('studio', 'dev', 'stop'), or '' when none.
const busy = atom({ plugin: 'open-view', key: 'busy' } as const, '')

async function launch($: EngineInterface, extra: string[]): Promise<StudioStatus> {
  const project = await $.session.root()
  const { stdout, stderr } = await $.process.run(
    ['node', `${$.plugin.root}/scripts/launch.mjs`, '--project', project, '--json', ...extra],
    // Starting the dev server too can take a while on a cold Next.js project.
    { timeoutMs: 180000 },
  )
  try {
    return JSON.parse(stdout.trim().split('\n').pop() || '')
  } catch {
    return { running: false, error: stderr.trim().slice(0, 200) || 'Open View did not answer' }
  }
}

async function refresh($: EngineInterface) {
  const next = await launch($, ['--status'])
  await update($, status, () => next)
}

async function act($: EngineInterface, what: string, extra: string[]) {
  if (await read($, busy)) return
  await update($, busy, () => what)
  try {
    const out = await launch($, extra)
    if (out.error) $.ui.toast(`Open View: ${out.error}`)
  } finally {
    await update($, busy, () => '')
  }
  await refresh($)
}

const bare = (u: string) => u.replace(/^https?:\/\//, '').replace(/\/#token=.*$/, '')

// A band above the prompt: open the Studio or the proxied app, stop them, or start the Studio and the dev server separately.
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await refresh($)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    await refresh($)
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, status)
    if (e.props.hasSurvey || !s || (!s.running && (!s.webProject || (await read($, hidden))))) {
      return next(e)
    }
    const { Box, Button, Link, Text } = $.ui.resolve(e)
    const b = await read($, busy)
    // Starts only the dev server; with a Studio running it comes up attached to that Studio.
    const devButton = s.canStartDev
      ? <Button key="dev" label={b === 'dev' ? 'Starting dev server…' : 'Start dev server'} onPress={() => act($, 'dev', ['--dev-only'])} />
      : null
    const devText = s.target ? `dev server ${bare(s.target)}${s.devPid ? ' (started by Open View)' : ''}` : 'no dev server'

    if (s.running && s.url) {
      return (
        <Box flexDirection="column">
          <Box gap={1}>
            <Text>Open View</Text>
            <Link key="open" href={s.url} label="Open Studio" />
            {s.proxyUrl ? <Link key="app" href={s.proxyUrl} label="Open app (proxy)" /> : null}
            {devButton}
            <Button key="stop" label={b === 'stop' ? 'Stopping…' : 'Stop'} onPress={() => act($, 'stop', ['--stop'])} />
          </Box>
          <Text dimColor wrap="truncate-end">
            Studio {bare(s.url)}
            {s.proxyUrl ? ` · proxy ${bare(s.proxyUrl)}` : ''}
            {s.target ? ` → ${devText}` : ' · no dev server (static analysis only)'}
          </Text>
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        <Box gap={1}>
          <Text dimColor>Open View</Text>
          <Button key="studio" label={b === 'studio' ? 'Starting Studio…' : 'Start Studio'} onPress={() => act($, 'studio', ['--no-dev'])} />
          {devButton}
          {s.devPid ? <Button key="stop" label={b === 'stop' ? 'Stopping…' : 'Stop dev server'} onPress={() => act($, 'stop', ['--stop'])} /> : null}
          <Button key="hide" label="Hide" onPress={() => update($, hidden, () => true)} />
        </Box>
        <Text dimColor wrap="truncate-end">{devText}</Text>
      </Box>
    )
  })
}
