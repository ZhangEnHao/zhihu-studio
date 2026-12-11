/** 静态资源服务（前端零构建：dist/web 下就是可被浏览器直接加载的 ESM）。 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ServerResponse } from 'node:http';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export async function serveStatic(root: string, pathname: string, res: ServerResponse): Promise<boolean> {
  const relative = pathname.replace(/^\/+/, '');
  const target = path.resolve(root, relative || 'index.html');
  const rootResolved = path.resolve(root);
  if (!target.startsWith(rootResolved)) {
    res.writeHead(403);
    res.end('forbidden');
    return true;
  }
  let filePath = target;
  let stat = await safeStat(filePath);
  if (!stat) {
    // 目录 → index.html；找不到就用 SPA 入口兜底
    filePath = path.join(rootResolved, 'index.html');
    stat = await safeStat(filePath);
    if (!stat) return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=60',
    'content-length': stat.size,
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

async function safeStat(file: string): Promise<{ size: number } | null> {
  try {
    const stat = await fsp.stat(file);
    if (stat.isDirectory()) {
      const index = path.join(file, 'index.html');
      const indexStat = await fsp.stat(index).catch(() => null);
      return indexStat?.isFile() ? indexStat : null;
    }
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}
