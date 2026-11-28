import { defineConfig } from 'vitest/config';
import path from 'path';
import { nucleationDtsPlugin } from './nucleation-dts-plugin';

export default defineConfig({
  plugins: [nucleationDtsPlugin()],
  test: {
    globals: true,
    environment: 'jsdom',
  },
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './src') },
      {
        find: /^\.\/diplomat\.config\.mjs$/,
        replacement: path.resolve(__dirname, './nucleation-diplomat-config.node.mjs'),
      },
    ],
  },
});
