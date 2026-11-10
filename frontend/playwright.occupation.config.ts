import { defineConfig } from '@playwright/test'
import live from './playwright.live.config'

export const uiOrigin = 'http://127.0.0.1:5193'
export const apiPort = 3193
export default defineConfig({
  ...live,
  testDir: './occupation',
  use: { ...live.use, baseURL: uiOrigin },
  webServer: {
    command: 'pnpm exec vite --host 127.0.0.1 --port 5193 --strictPort',
    env: { VITE_API_BASE_URL: 'http://127.0.0.1:' + apiPort },
    url: uiOrigin, reuseExistingServer: false,
  },
})
