/**
 * 最小 ZIP 写入器（零依赖，只用 node:zlib）。
 *
 * EPUB 的硬性要求：`mimetype` 必须是第一个条目且不压缩。自己写 ZIP 的另一个好处是
 * 打包 3000 篇的大书时不需要把整本书塞进一次 zip 库调用里排队，构建速度快一个量级。
 */
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (CRC_TABLE[(crc ^ data[i]) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time: time & 0xffff, date: day & 0xffff };
}

export interface ZipEntryInput {
  name: string;
  data: Uint8Array | string;
  /** true 时不压缩（mimetype、图片）。 */
  store?: boolean;
}

interface PreparedEntry {
  name: Uint8Array;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  offset: number;
  data: Buffer;
  time: number;
  date: number;
}

export class ZipWriter {
  private readonly entries: PreparedEntry[] = [];
  private readonly chunks: Buffer[] = [];
  private offset = 0;
  private readonly stamp: { time: number; date: number };

  constructor(date = new Date()) {
    this.stamp = dosDateTime(date);
  }

  add(input: ZipEntryInput): void {
    const raw = typeof input.data === 'string' ? Buffer.from(input.data, 'utf8') : Buffer.from(input.data);
    const nameBytes = Buffer.from(input.name.replace(/\\/g, '/'), 'utf8');
    const crc = crc32(raw);
    let method = 0;
    let payload = raw;
    if (!input.store && raw.length > 32) {
      const deflated = zlib.deflateRawSync(raw, { level: 6 });
      // 压缩没收益就存原文（小 HTML 常见）
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(this.stamp.time, 10);
    header.writeUInt16LE(this.stamp.date, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);

    this.entries.push({
      name: nameBytes,
      method,
      crc,
      compressedSize: payload.length,
      uncompressedSize: raw.length,
      offset: this.offset,
      data: payload,
      time: this.stamp.time,
      date: this.stamp.date,
    });

    this.chunks.push(header, nameBytes, payload);
    this.offset += header.length + nameBytes.length + payload.length;
  }

  /** 落成最终 buffer：本地条目 + 中央目录 + EOCD。 */
  finish(): Buffer {
    const centralChunks: Buffer[] = [];
    let centralSize = 0;
    for (const entry of this.entries) {
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(0x0800, 8);
      central.writeUInt16LE(entry.method, 10);
      central.writeUInt16LE(entry.time, 12);
      central.writeUInt16LE(entry.date, 14);
      central.writeUInt32LE(entry.crc, 16);
      central.writeUInt32LE(entry.compressedSize, 20);
      central.writeUInt32LE(entry.uncompressedSize, 24);
      central.writeUInt16LE(entry.name.length, 28);
      central.writeUInt16LE(0, 30);
      central.writeUInt16LE(0, 32);
      central.writeUInt16LE(0, 34);
      central.writeUInt16LE(0, 36);
      central.writeUInt32LE(0, 38);
      central.writeUInt32LE(entry.offset, 42);
      centralChunks.push(central, Buffer.from(entry.name));
      centralSize += central.length + entry.name.length;
    }

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(this.offset, 16);
    end.writeUInt16LE(0, 20);

    return Buffer.concat([...this.chunks, ...centralChunks, end]);
  }

  size(): number {
    return this.offset;
  }

  entryNames(): string[] {
    return this.entries.map((entry) => Buffer.from(entry.name).toString('utf8'));
  }
}

export interface ZipReadEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  crc: number;
  data: Buffer;
}

/**
 * 最小 ZIP 读取器：只用于自检（EPUB 结构校验、测试）。
 * 不支持 ZIP64 / 加密 / 分卷——足够的场景就是校验自己刚写出来的包。
 */
export function readZip(buffer: Buffer): ZipReadEntry[] {
  const out: ZipReadEntry[] = [];
  let offset = 0;
  while (offset + 30 <= buffer.length) {
    const signature = buffer.readUInt32LE(offset);
    if (signature === 0x02014b50 || signature === 0x06054b50) break;
    if (signature !== 0x04034b50) break;
    const method = buffer.readUInt16LE(offset + 8);
    const crc = buffer.readUInt32LE(offset + 14);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const uncompressedSize = buffer.readUInt32LE(offset + 22);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 30, offset + 30 + nameLength);
    const dataStart = offset + 30 + nameLength + extraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`不支持的压缩方法 ${method}（${name}）`);
    out.push({ name, method, compressedSize, uncompressedSize, crc, data });
    offset = dataStart + compressedSize;
  }
  return out;
}
