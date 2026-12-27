import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

const sdk = JSON.parse(readFileSync('node_modules/@tensorpass/aiconnect/package.json', 'utf8')) as { version: string };

export default defineConfig({
  base: './',
  define: { __SDK_VERSION__: JSON.stringify(sdk.version) },
});
