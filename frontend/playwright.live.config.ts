import { defineConfig } from '@playwright/test'

export const uiOrigin = 'http://127.0.0.1:5187'
export const apiPort = 3187
export default defineConfig({
  testDir: './integration', workers: 1, reporter: 'list',
  use: {
    baseURL: uiOrigin, viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE },
  },
  webServer: {
    command: 'pnpm exec vite --host 127.0.0.1 --port 5187 --strictPort',
    env: { VITE_API_BASE_URL: 'http://127.0.0.1:' + apiPort },
    url: uiOrigin, reuseExistingServer: false,
  },
})
