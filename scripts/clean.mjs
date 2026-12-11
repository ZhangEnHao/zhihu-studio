#!/usr/bin/env node
/** 清理构建产物与探针临时目录。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const target of ['dist', '.probe', '.probe-runtime']) {
  const full = path.join(root, target);
  fs.rmSync(full, { recursive: true, force: true });
  console.log(`已清理 ${target}`);
}
