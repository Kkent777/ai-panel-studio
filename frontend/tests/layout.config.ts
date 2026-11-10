import { defineConfig } from '@playwright/test'
import { resolve } from 'node:path'
import offline from '../playwright.config'

const port = Number(process.env.PLAYWRIGHT_TEST_PORT || 5298)
export const uiOrigin = 'http://127.0.0.1:' + port
export const apiPort = 10000 + port

export default defineConfig({
  ...offline,
  testDir: '.',
  testMatch: 'layout.cases.ts',
  workers: 1,
  use: { ...offline.use, baseURL: uiOrigin },
  webServer: {
    cwd: resolve(import.meta.dirname, '..'),
    command: 'pnpm exec vite --host 127.0.0.1 --port ' + port + ' --strictPort',
    env: { VITE_API_BASE_URL: 'http://127.0.0.1:' + apiPort },
    url: uiOrigin,
    reuseExistingServer: false,
  },
})
