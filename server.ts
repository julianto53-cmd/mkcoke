import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { ensureSeeded } from './src/db/seed.ts';
import { createApiRouter } from './src/routes/api.ts';
import { createLegacyRouter } from './src/routes/legacy.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;

const distPath = path.resolve(__dirname, 'dist');
const rawBasePath = (
  process.env.BASE_PATH ||
  process.env.PASSENGER_BASE_URI ||
  ''
).trim();
const configuredBasePath =
  rawBasePath && rawBasePath !== '/'
    ? `/${rawBasePath.replace(/^\/+|\/+$/g, '')}`
    : '';

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    frameguard: false,
  })
);
app.use(express.json({ limit: '10mb' }));

app.use((req: Request, res: Response, next: NextFunction) => {
  const qIndex = req.url.indexOf('?');
  const pathname = qIndex >= 0 ? req.url.slice(0, qIndex) : req.url;
  const search = qIndex >= 0 ? req.url.slice(qIndex) : '';

  if (configuredBasePath) {
    if (pathname === configuredBasePath && req.method === 'GET') {
      return res.redirect(302, `${configuredBasePath}/${search}`);
    }
    if (
      pathname === `${configuredBasePath}/` ||
      pathname.startsWith(`${configuredBasePath}/`)
    ) {
      req.url = (pathname.slice(configuredBasePath.length) || '/') + search;
      return next();
    }
  }

  const apiIdx = pathname.indexOf('/api/');
  if (apiIdx > 0) {
    req.url = pathname.slice(apiIdx) + search;
    return next();
  }

  const assetsIdx = pathname.indexOf('/assets/');
  if (assetsIdx > 0) {
    req.url = pathname.slice(assetsIdx) + search;
    return next();
  }

  if (
    process.env.NODE_ENV === 'production' &&
    req.method === 'GET' &&
    pathname !== '/' &&
    !pathname.startsWith('/api') &&
    !pathname.endsWith('/') &&
    !path.posix.basename(pathname).includes('.') &&
    !fs.existsSync(path.join(distPath, pathname))
  ) {
    return res.redirect(302, `${pathname}/${search}`);
  }

  next();
});

app.use((req: Request, res: Response, next: NextFunction) => {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip')) {
    return next();
  }

  const originalJson = res.json.bind(res);
  res.json = (body: any) => {
    const jsonStr = JSON.stringify(body);
    if (!jsonStr || jsonStr.length < 1024 || res.headersSent) {
      return originalJson(body);
    }
    const buf = Buffer.from(jsonStr, 'utf8');
    zlib.gzip(buf, { level: 4 }, (err, compressed) => {
      if (err || res.headersSent) {
        return originalJson(body);
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      return res.send(compressed);
    });
    return res;
  };
  return next();
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    engine: 'sqlite-sqljs',
    serverTime: new Date().toISOString(),
  });
});

app.use('/api/legacy', createLegacyRouter());
app.use('/api', createApiRouter());

async function startServer() {
  await ensureSeeded();

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : { server: httpServer },
        ws: hmrDisabled ? false : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(distPath, {
        maxAge: '7d',
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/assets/')) {
        return res.status(404).end();
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = 60_000;

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `Port ${PORT} sudah digunakan oleh proses lain di server. Ubah PORT di file .env (misalnya PORT=3100) atau hentikan proses lama sebelum menjalankan ulang.`
      );
      process.exit(1);
    }
    throw err;
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`MKC CBT Node.js Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start MKC CBT server:', err);
  process.exit(1);
});
