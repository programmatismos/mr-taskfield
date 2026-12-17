import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

function browserOptions() {
  if (process.env.BROWSER_PATH && existsSync(process.env.BROWSER_PATH)) {
    return { launchOptions: { executablePath: process.env.BROWSER_PATH } };
  }
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { launchOptions: { executablePath: candidate } };
  }
  return { channel: 'chrome' };
}

export default defineConfig({
  testDir: './tests',
  testMatch: /browser-smoke\.spec\.mjs/,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  use: {
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...browserOptions(),
  },
});
