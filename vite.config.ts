import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const require = createRequire(import.meta.url);
const pdfjsPkgPath = require.resolve('pdfjs-dist/package.json');
const pdfjsRoot = path.dirname(pdfjsPkgPath);
const pdfjsVersion =
  (JSON.parse(fs.readFileSync(pdfjsPkgPath, 'utf8')) as { version?: string }).version || '0';
const pdfjsAssetBase = `/assets/pdfjs-${pdfjsVersion}`;

function emitPdfJsAssetsPlugin(): Plugin {
  let outDir = path.resolve(__dirname, 'dist/client');
  let isBuild = false;

  return {
    name: 'agy-emit-pdfjs-assets',
    configResolved(resolved) {
      outDir = resolved.build.outDir;
      isBuild = resolved.command === 'build';
    },
    configureServer(server) {
      server.middlewares.use(pdfjsAssetBase, (req, res, next) => {
        const rawUrl = (req.url || '').split('?')[0];
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawUrl);
        } catch {
          res.statusCode = 400;
          res.end('Bad Request');
          return;
        }
        const rel = decoded.replace(/^\/+/, '');
        const target = path.resolve(pdfjsRoot, rel);
        const relCheck = path.relative(pdfjsRoot, target).replace(/\\/g, '/');
        if (
          !relCheck ||
          relCheck.startsWith('..') ||
          path.isAbsolute(relCheck) ||
          (!relCheck.startsWith('cmaps/') && !relCheck.startsWith('standard_fonts/'))
        ) {
          res.statusCode = 403;
          res.end('Forbidden');
          return;
        }
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          next();
          return;
        }
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('Content-Type', 'application/octet-stream');
        fs.createReadStream(target).pipe(res);
      });
    },
    closeBundle() {
      if (!isBuild) return;
      const targetBase = path.join(outDir, 'assets', `pdfjs-${pdfjsVersion}`);
      for (const subdir of ['cmaps', 'standard_fonts']) {
        const src = path.join(pdfjsRoot, subdir);
        const dst = path.join(targetBase, subdir);
        if (!fs.existsSync(src)) continue;
        fs.mkdirSync(dst, { recursive: true });
        fs.cpSync(src, dst, { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, 'client'),
  publicDir: path.resolve(__dirname, 'public'),
  plugins: [react(), tailwindcss(), emitPdfJsAssetsPlugin()],
  define: {
    __PDFJS_ASSET_BASE__: JSON.stringify(pdfjsAssetBase),
  },
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'shared'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/client'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3080',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3080',
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
