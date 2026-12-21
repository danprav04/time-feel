import { defineConfig, type Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function swPrecachePlugin(): Plugin {
  return {
    name: 'time-feel-sw-precache',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve(process.cwd(), 'dist');
      const swPath = path.join(distDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;

      const assets: string[] = [
        './',
        './index.html',
        './manifest.webmanifest',
        './icon.svg',
        './icon-192.png',
        './icon-512.png',
        './icon-maskable-512.png',
        './apple-touch-icon.png',
      ];

      const collect = (dir: string, relPrefix: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const rel = `${relPrefix}/${entry.name}`;
          if (entry.isDirectory()) {
            collect(full, rel);
          } else if (!entry.name.endsWith('.map')) {
            assets.push(rel);
          }
        }
      };

      collect(path.join(distDir, 'assets'), './assets');

      const hash = crypto
        .createHash('sha256')
        .update(assets.join('|'))
        .update(fs.readFileSync(path.join(distDir, 'index.html')))
        .digest('hex')
        .slice(0, 10);

      let swContent = fs.readFileSync(swPath, 'utf8');
      swContent = swContent
        .replace('__CACHE_VERSION__', `time-feel-${hash}`)
        .replace('/*__PRECACHE_ASSETS__*/[]', JSON.stringify(assets, null, 2));

      fs.writeFileSync(swPath, swContent, 'utf8');
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [swPrecachePlugin()],
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist',
    emptyOutDir: true,
  },
  worker: {
    format: 'es',
  },
});
