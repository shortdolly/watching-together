import { defineConfig } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const port = 18787
const baseURL = `http://127.0.0.1:${port}`
process.env.WATCH_TEST_DATA ??= join(tmpdir(), `watch-test-${randomUUID()}`)

export default defineConfig({
  testDir: './tests',
  timeout: 90_000,
  workers: 1,
  use: { baseURL, viewport: { width: 1240, height: 850 }, screenshot: 'only-on-failure' },
  projects: [
    { name: 'chrome', use: { channel: 'chromium' } },
    { name: 'edge', use: { channel: 'msedge' } },
  ],
  webServer: {
    command: 'node server.mjs',
    url: `${baseURL}/healthz`,
    env: { PORT: String(port), HOST: '127.0.0.1', DATA_DIR: process.env.WATCH_TEST_DATA },
  },
})
