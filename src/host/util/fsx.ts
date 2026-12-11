/** 文件与 JSON 读写工具：原子落盘、并发安全的目录初始化。 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function exists(file: string): boolean {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

export function readJsonSync<T>(file: string, fallback: T): T {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return fallback;
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const text = await fsp.readFile(file, 'utf8');
    if (!text.trim()) return fallback;
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * 原子写：先写临时文件再 rename。
 * 大面积抓取时进程随时可能被杀，半截 JSON 会让工作区直接坏掉。
 */
export function writeJsonAtomicSync(file: string, data: unknown, indent = 0): void {
  writeTextAtomicSync(file, JSON.stringify(data, null, indent));
}

export function writeTextAtomicSync(file: string, text: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用时会失败，退化为直接覆盖
    fs.writeFileSync(file, text, 'utf8');
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

export async function writeJsonAtomic(file: string, data: unknown, indent = 0): Promise<void> {
  await writeTextAtomic(file, JSON.stringify(data, null, indent));
}

export async function writeTextAtomic(file: string, text: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  try {
    await fsp.rename(tmp, file);
  } catch {
    await fsp.writeFile(file, text, 'utf8');
    await fsp.rm(tmp, { force: true });
  }
}

export async function writeBufferAtomic(file: string, data: Uint8Array): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fsp.writeFile(tmp, data);
  try {
    await fsp.rename(tmp, file);
  } catch {
    await fsp.writeFile(file, data);
    await fsp.rm(tmp, { force: true });
  }
}

export async function listDir(dir: string, ext?: string): Promise<string[]> {
  try {
    const rows = await fsp.readdir(dir, { withFileTypes: true });
    return rows
      .filter((row) => row.isFile() && (!ext || row.name.endsWith(ext)))
      .map((row) => row.name);
  } catch {
    return [];
  }
}

export async function removeDir(dir: string): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
}

export function pathSizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

export function walkSizeSync(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop() as string;
    let rows: fs.Dirent[];
    try {
      rows = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const row of rows) {
      const full = path.join(current, row.name);
      if (row.isDirectory()) {
        stack.push(full);
      } else if (row.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { files, bytes };
}
