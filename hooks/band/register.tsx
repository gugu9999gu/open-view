import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { StudioStatus } from '../../types'

const status = atom({ plugin: 'open-view', key: 'status' } as const, null)
const hidden = atom({ plugin: 'open-view', key: 'hidden' } as const, false)
const busy = atom({ plugin: 'open-view', key: 'busy' } as const, false)

async function launch($: EngineInterface, extra: string[]): Promise<StudioStatus> {
  const project = await $.session.root()
  const { stdout, stderr } = await $.process.run(
    ['node', `${$.plugin.root}/scripts/launch.mjs`, '--project', project, '--json', ...extra],
    { timeoutMs: 120000 },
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

async function act($: EngineInterface, extra: string[]) {
  await update($, busy, () => true)
  const out = await launch($, extra)
  if (out.error) $.ui.toast(`Open View: ${out.error}`)
  await update($, busy, () => false)
  await refresh($)
}

// A one-line band above the prompt: open or stop this project's Studio, or start one in a web project.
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

    if (s.running && s.url) {
      return (
        <Box>
          <Text>Open View · {s.target ? s.target.replace(/^https?:\/\//, '') : 'static analysis'} </Text>
          <Link key="open" href={s.url} label="Open Studio" />
          <Text> </Text>
          <Button key="stop" label="Stop" onPress={() => act($, ['--stop'])} />
        </Box>
      )
    }
    return (
      <Box>
        <Text dimColor>Open View </Text>
        <Button key="start" label={(await read($, busy)) ? 'Starting…' : 'Start Studio'} onPress={() => act($, [])} />
        <Text> </Text>
        <Button key="hide" label="Hide" onPress={() => update($, hidden, () => true)} />
      </Box>
    )
  })
}
