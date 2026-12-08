import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const BAND = {
  plugin: 'open-view',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
} as const

const RUNNING = { running: true, webProject: true, url: 'http://localhost:4317/#token=abc', target: 'http://127.0.0.1:3001', proxyUrl: 'http://localhost:3000', devPid: 42 }
const IDLE_WEB = { running: false, webProject: true, canStartDev: true }
const STATIC = { running: true, webProject: true, url: 'http://localhost:4317/#token=abc', target: null, proxyUrl: null, canStartDev: true }

// The launcher is the engine-side process here: each test answers `$.process.run` with what it would print.
function launcher(on: Parameters<TestBody>[1], answers: object[], calls: string[][]) {
  on('session.root', () => ({ value: '/proj' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_, e) => {
    calls.push([...e.argv])
    return { value: { exitCode: 0, stdout: JSON.stringify(answers.shift() ?? answers[0] ?? {}), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
}

test('a running Studio shows its URLs, Studio and app links, and Stop', async ($, on) => {
  const calls: string[][] = []
  launcher(on, [RUNNING, { stopped: true }, { running: false, webProject: true }], calls)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const urls = (await ui.find({ type: 'Text', text: /127\.0\.0\.1:3001/ }))?.text
  expect(urls).toContain('localhost:4317')
  expect(urls).toContain('localhost:3000')
  expect((await ui.find({ type: 'Link', text: 'Open Studio' }))?.props?.href).toContain('localhost:4317')
  expect((await ui.find({ type: 'Link', text: 'Open app' }))?.props?.href).toBe('http://localhost:3000')
  // A connected dev server leaves nothing to start.
  expect(await ui.find({ key: 'dev' })).toBeUndefined()
  await ui.press({ key: 'stop' })
  expect(calls.some((argv) => argv.includes('--stop'))).toBe(true)
  await ui.unmount()
})

test('an idle web project starts the Studio and the dev server from separate buttons; Hide removes the band', async ($, on) => {
  const calls: string[][] = []
  launcher(on, [IDLE_WEB, {}, IDLE_WEB, {}, IDLE_WEB], calls)
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ key: 'studio' }))?.props?.label).toBe('Start Studio')
  expect((await ui.find({ key: 'dev' }))?.props?.label).toBe('Start dev server')

  await ui.press({ key: 'studio' })
  const studio = calls.find((argv) => argv.includes('--no-dev'))
  expect(studio?.includes('--dev-only')).toBe(false)

  await ui.press({ key: 'dev' })
  const dev = calls.find((argv) => argv.includes('--dev-only'))
  expect(dev?.includes('--no-dev')).toBe(false)

  await ui.press({ key: 'hide' })
  expect(await ui.find({ key: 'studio' })).toBeUndefined()
  await ui.unmount()
})

test('a Studio without a dev server offers Start dev server', async ($, on) => {
  const calls: string[][] = []
  launcher(on, [STATIC, RUNNING, RUNNING], calls)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /no dev server/ })).toBeDefined()
  await ui.press({ key: 'dev' })
  expect(calls.some((argv) => argv.includes('--dev-only'))).toBe(true)
  await ui.unmount()
})

test('no band outside a web project', async ($, on) => {
  launcher(on, [{ running: false, webProject: false }], [])
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ key: 'studio' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Open View/ })).toBeUndefined()
  await ui.unmount()
})
