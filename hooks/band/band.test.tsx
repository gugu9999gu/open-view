import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const BAND = {
  plugin: 'open-view',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

const RUNNING = { running: true, webProject: true, url: 'http://127.0.0.1:4317/#token=abc', target: 'http://127.0.0.1:3000' }
const IDLE_WEB = { running: false, webProject: true }

// The launcher is the engine-side process here: each test answers `$.process.run` with what it would print.
function launcher(on: Parameters<TestBody>[1], answers: object[], calls: string[][]) {
  on('session.root', () => ({ value: '/proj' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    calls.push([...e.argv])
    return { value: { exitCode: 0, stdout: JSON.stringify(answers.shift() ?? answers[0] ?? {}), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
}

test('a running Studio shows its dev server, an Open link and Stop', async ($, on) => {
  const calls: string[][] = []
  launcher(on, [RUNNING, { stopped: true }, { running: false, webProject: true }], calls)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /127\.0\.0\.1:3000/ }))?.text).toContain('Open View')
  const link = await ui.find({ type: 'Link' })
  expect(link?.props?.href ?? link?.text).toContain('127.0.0.1:4317')
  await ui.press({ key: 'stop' })
  expect(calls.some((argv) => argv.includes('--stop'))).toBe(true)
  await ui.unmount()
})

test('an idle web project offers Start; Hide removes the band', async ($, on) => {
  const calls: string[][] = []
  launcher(on, [IDLE_WEB], calls)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ key: 'start' })).toBeDefined()
  await ui.press({ key: 'hide' })
  expect(await ui.find({ key: 'start' })).toBeUndefined()
  await ui.unmount()
})

test('no band outside a web project', async ($, on) => {
  launcher(on, [{ running: false, webProject: false }], [])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'start' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Open View/ })).toBeUndefined()
  await ui.unmount()
})
