import { defineConfig, presetWind3 } from 'unocss';

export default defineConfig({
  presets: [presetWind3()],
  theme: { colors: { canvas: '#f6f7f8', ink: '#23262c', muted: '#667085', line: '#e4e7ec' } },
});
