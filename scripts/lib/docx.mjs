/**
 * 飞书 docx 的 block 树 → 统一的 block 列表（再交给 extension/markdown.js 转 Markdown）。
 *
 * 纯 HTTP 抓取拿不到 DOM 里的富文本样式时，这里保证「标题 / 正文 / 列表 / 代码 / 引用 / 分隔线 /
 * 图片 / 表格」这些结构都能还原；行内样式（加粗、斜体、链接）由 DOM 侧补充，见 pipeline。
 */

const HEADING_RE = /^heading([1-9])?$/;
const LIST_TYPES = new Set(['bullet', 'ordered', 'todo', 'list']);
const CONTAINER_TYPES = new Set([
  'page',
  'grid',
  'grid_column',
  'column',
  'column_list',
  'quote_container',
  'callout',
  'synced_block',
  'section',
  'view',
  'desk',
  'wiki_catalog',
  'catalog',
  'folder',
]);

function asNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 把 initialAttributedTexts.text 的数字键按顺序拼回纯文本（样式信息不在这里用）。 */
export function plainTextOf(text) {
  const segments = text?.initialAttributedTexts?.text;
  if (!segments || typeof segments !== 'object') return '';
  return Object.keys(segments)
    .sort((a, b) => asNumber(a, 0) - asNumber(b, 0))
    .map((key) => String(segments[key] ?? ''))
    .join('');
}

function captionOf(block) {
  const caption = block?.data?.image?.caption ?? block?.data?.caption;
  const text = plainTextOf(caption) || String(block?.data?.image?.name ?? '');
  return text.replace(/\s+/g, ' ').trim();
}

function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return '';
  }
}

/**
 * 飞书图片块的下载地址。匿名访问时飞书会返回 401（需要登录），
 * 这时由 images.js 记录一条「图片需登录」并降级成文字说明，不会中断整篇抓取。
 */
export function feishuImageUrl(token, { baseUrl = '', docToken = '' } = {}) {
  const origin = hostOf(baseUrl) || 'https://www.feishu.cn';
  const url = new URL(`/space/api/box/stream/download/all/${encodeURIComponent(token)}`, origin);
  if (docToken) url.searchParams.set('mount_node_token', docToken);
  url.searchParams.set('mount_point', 'docx_image');
  url.searchParams.set('preview_type', 'image');
  return url.toString();
}

function tableRowsOf(block, map) {
  // 飞书表格：table 的 children 是 table_cell，cell 的 children 是内容块
  const rows = [];
  const children = Array.isArray(block?.data?.children) ? block.data.children : [];
  let current = [];

  for (const childId of children) {
    const cell = map[childId];
    const type = cell?.data?.type;
    if (type === 'table_cell') {
      const text = (cell.data.children ?? [])
        .map((id) => plainTextOf(map[id]?.data?.text))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      current.push(text);
    } else if (type === 'table_row') {
      if (current.length) rows.push(current);
      current = [];
    }
  }
  if (current.length) rows.push(current);

  // 兜底：有的版本只给 columns_id / row_size
  if (rows.length === 0 && Array.isArray(block?.data?.rows)) {
    return block.data.rows.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : [String(row ?? '')]));
  }
  return rows.filter((row) => row.some((cell) => cell !== ''));
}

/**
 * @param {object} payload  window.DATA 里的 data（含 block_map）
 * @param {object} options
 * @param {(recordId: string) => string} [options.inlineFor] 用 DOM 富文本覆盖纯文本
 * @param {string} [options.baseUrl]
 * @param {string} [options.docToken]
 * @returns {{ title: string, blocks: object[] }}
 */
function resolveBlockMap(payload) {
  if (!payload || typeof payload !== 'object') return {};
  const wrapped = payload.block_map ?? payload.blockMap;
  if (wrapped && typeof wrapped === 'object') return wrapped;
  // 也允许直接传 block_map 本身
  const values = Object.values(payload);
  const looksLikeMap = values.some((value) => value && typeof value === 'object' && value.data && typeof value.data === 'object');
  return looksLikeMap ? payload : {};
}

export function blocksFromDocx(payload, { inlineFor = null, baseUrl = '', docToken = '' } = {}) {
  const map = resolveBlockMap(payload);
  const mapValues = Object.values(map);
  const page = mapValues.find((block) => block?.data?.type === 'page') ?? null;
  const blocks = [];
  const visited = new Set();

  const textOf = (block) => {
    const id = block?.id ?? '';
    const domText = inlineFor && id ? inlineFor(id) : '';
    return (domText && domText.trim()) || plainTextOf(block?.data?.text);
  };

  const walk = (blockId, depth = 0) => {
    if (visited.has(blockId)) return;
    visited.add(blockId);

    const block = map[blockId];
    const data = block?.data;
    if (!data) return;

    const type = String(data.type || '').toLowerCase();
    const children = Array.isArray(data.children) ? data.children : [];
    const indent = Math.max(0, Math.min(6, depth - 1));

    if (HEADING_RE.test(type)) {
      const level = asNumber(HEADING_RE.exec(type)[1], 1) || 1;
      const text = textOf(block).replace(/\s+/g, ' ').trim();
      if (text) blocks.push({ type: 'heading', level: Math.max(1, Math.min(6, level)), text });
    } else if (type === 'text' || type === 'paragraph') {
      const text = textOf(block).trim();
      if (text) blocks.push({ type: 'paragraph', text });
    } else if (LIST_TYPES.has(type)) {
      const text = textOf(block).replace(/\s+/g, ' ').trim();
      if (text) {
        blocks.push({
          type: 'list',
          ordered: type === 'ordered',
          indent,
          text,
          checked: type === 'todo' ? data.done === true : null,
        });
      }
    } else if (type === 'code') {
      const text = plainTextOf(data.text).replace(/\n+$/, '');
      if (text.trim()) blocks.push({ type: 'code', lang: String(data.language ?? data.lang ?? ''), text });
    } else if (type === 'quote') {
      const text = textOf(block).trim();
      if (text) blocks.push({ type: 'quote', text });
    } else if (type === 'divider') {
      blocks.push({ type: 'divider' });
    } else if (type === 'image') {
      const token = data.image?.token ?? data.token ?? data.image_token ?? '';
      const alt = captionOf(block);
      if (token) {
        blocks.push({ type: 'image', src: feishuImageUrl(token, { baseUrl, docToken }), alt, token });
      }
    } else if (type === 'table') {
      const rows = tableRowsOf(block, map);
      if (rows.length) blocks.push({ type: 'table', rows });
    } else if (type === 'callout' || type === 'sticky') {
      const text = textOf(block).trim();
      if (text) blocks.push({ type: 'quote', text });
    } else if (!CONTAINER_TYPES.has(type)) {
      // 未知块类型：有文字就当普通段落，避免结构变化导致整篇丢失
      const text = textOf(block).trim();
      if (text) blocks.push({ type: 'paragraph', text });
    }

    for (const childId of children) walk(childId, depth + 1);
  };

  if (page) {
    for (const childId of page.data?.children ?? []) walk(childId, 1);
  } else {
    // 没有 page 块时按 parent_id 兜底还原顺序
    const childIds = new Set(mapValues.flatMap((block) => block?.data?.children ?? []));
    const roots = mapValues.filter((block) => !childIds.has(block.id));
    for (const root of roots) walk(root.id, 1);
  }

  const title = page ? plainTextOf(page.data?.text).trim() : '';
  return { title, blocks };
}
