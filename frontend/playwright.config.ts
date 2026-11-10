import { defineConfig } from '@playwright/test'

const port = Number(process.env.PLAYWRIGHT_TEST_PORT || 5173)
const url = 'http://127.0.0.1:' + port

const viewports = [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
]

export default defineConfig({
  testDir: './tests',
  reporter: 'list',
  use: {
    baseURL: url,
    browserName: 'chromium',
    reducedMotion: 'reduce',
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    },
  },
  projects: viewports.map((viewport) => ({
    name: viewport.width + 'x' + viewport.height,
    use: { viewport, deviceScaleFactor: 1 },
  })),
  webServer: {
    command: 'pnpm exec vite --host 127.0.0.1 --port ' + port + ' --strictPort',
    url,
    reuseExistingServer: !process.env.CI,
  },
})
