import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { identifier } from './store.mjs';

const maxBytes = 6 * 1024 * 1024;
const totalBytes = 256 * 1024 * 1024;
const plain = new Set(['.txt', '.log', '.md', '.csv', '.json', '.diff', '.patch', '.yaml', '.yml']);
const types = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};
export const filesInput = z
  .array(
    z
      .object({
        name: z.string().trim().min(1).max(120),
        base64: z
          .string()
          .min(4)
          .max((maxBytes * 4) / 3)
          .optional()
          .describe('Standard base64, or use text for small text files. No paths or URLs.'),
        text: z
          .string()
          .min(1)
          .max(256 * 1024)
          .optional()
          .describe(
            'UTF-8 text content for .md, .txt, .log, .json, .yaml, .yml, .csv, .diff or .patch. Omit base64.',
          ),
      })
      .strict(),
  )
  .max(3)
  .optional();
export const fileSelection = { fileId: identifier };
export const fileQuery = { ...fileSelection, offset: z.number().int().min(0).max(maxBytes).default(0) };

function validate(name, bytes) {
  if (
    /[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ||
    /[. ]$/.test(name)
  )
    throw Error('请使用不含路径和控制字符的附件文件名。');
  const ext = path.extname(name).toLowerCase();
  if (plain.has(ext)) {
    if (bytes.includes(0)) throw Error('请使用 UTF-8 文本文件。');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw Error('请使用 UTF-8 文本文件。');
    }
    return 'text/plain';
  }
  const starts = (signature) => bytes.subarray(0, signature.length).equals(signature);
  const type = types[ext];
  if (
    (type === 'image/png' && starts(Buffer.from('89504e470d0a1a0a', 'hex'))) ||
    (type === 'image/jpeg' && starts(Buffer.from('ffd8ff', 'hex'))) ||
    (type === 'image/webp' &&
      starts(Buffer.from('RIFF')) &&
      bytes.subarray(8, 12).equals(Buffer.from('WEBP'))) ||
    (type === 'application/pdf' && starts(Buffer.from('%PDF-')))
  )
    return type;
  throw Error('不支持该附件，或文件内容和扩展名不匹配。请选 PNG、JPEG、WebP、PDF 或 UTF-8 文本。');
}

export function decodeFiles(files = []) {
  let used = 0;
  return files.map(({ name, base64, text }) => {
    if ((base64 === undefined) === (text === undefined))
      throw Error('请为每个附件提供 text 或 base64，二选一。');
    if (text !== undefined && !plain.has(path.extname(name).toLowerCase()))
      throw Error('仅文本文件可以使用 text。');
    const bytes = text !== undefined ? Buffer.from(text, 'utf8') : Buffer.from(base64, 'base64');
    if (!bytes.length || (base64 !== undefined && bytes.toString('base64') !== base64))
      throw Error('无效的附件内容。');
    if ((used += bytes.length) > maxBytes) throw Error('每条消息的附件合计不能超过 6 MB。');
    return {
      name,
      bytes,
      type: validate(name, bytes),
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
}

export function saveFiles(db, messageId, files) {
  if (!files.length) return;
  const used = db
    .prepare('SELECT coalesce(sum(size),0) n FROM workbench_group_files WHERE removedAt IS NULL')
    .get().n;
  const total = files.reduce((acc, f) => acc + f.size, 0);
  if (total > maxBytes) throw Error('每条消息的附件合计不能超过 6 MB。');
  if (used + total > totalBytes) throw Error('工作群附件已达 256 MB，请先撤回不再需要的附件。');
  const insert = db.prepare(
    'INSERT INTO workbench_group_files(id,messageId,name,type,size,sha256,content) VALUES (?,?,?,?,?,?,?)',
  );
  for (const file of files)
    insert.run(randomUUID(), messageId, file.name, file.type, file.size, file.sha256, file.bytes);
}

export function fileRecord(db, groupId, fileId) {
  const file = db
    .prepare(
      'SELECT f.id,f.messageId,f.name,f.type,f.size,f.sha256,f.removedAt,m.authorId,m.sessionKey ' +
        'FROM workbench_group_files f JOIN workbench_group_messages m ON m.id=f.messageId WHERE f.id=? AND m.groupId=?',
    )
    .get(fileId, groupId);
  if (!file) throw Error('本群中找不到该附件。');
  return file;
}

export function readFileChunk(db, groupId, fileId, offset, full = false) {
  const { authorId, sessionKey, ...file } = fileRecord(db, groupId, fileId);
  if (file.removedAt) throw Error('该附件已撤回。');
  if (offset >= file.size) throw Error('附件偏移量超出范围。');
  const size = full ? file.size : Math.min(file.size - offset, 24 * 1024);
  const { content } = db
    .prepare('SELECT substr(content,?,?) content FROM workbench_group_files WHERE id=?')
    .get(offset + 1, size, file.id);
  if (!content) throw Error('该附件已撤回。');
  const bytes = Buffer.from(content);
  return {
    ...file,
    offset,
    nextOffset: offset + bytes.length,
    hasMore: offset + bytes.length < file.size,
    base64: bytes.toString('base64'),
  };
}
