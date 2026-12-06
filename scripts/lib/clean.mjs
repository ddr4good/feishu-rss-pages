/**
 * 正文清洗：去掉水印、页脚、广告推荐位、重复横幅等非正文内容。
 * 规则来自 .env（CLEAN_REMOVE_KEYWORDS / CLEAN_REMOVE_REGEX），可随时调整。
 */

const PAGE_NUMBER = /^(第\s*\d+\s*页(\s*[,，/]?\s*共\s*\d+\s*页)?|\d+\s*\/\s*\d+|page\s+\d+(\s+of\s+\d+)?)$/i;
const COPYRIGHT = /^(©|copyright|版权所有|all rights reserved)/i;
const WATERMARK = /^(水印|watermark)\s*[:：]/i;
const AD_TAIL = /(扫码|长按识别|点击关注|关注公众号|立即领取|限时优惠|加微信|添加客服)/;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} markdown
 * @param {{keywords?: string[], regexes?: string[], dropEmptyLines?: boolean}} options
 * @returns {{markdown: string, removed: {line: string, reason: string}[], stats: {before: number, after: number}}}
 */
export function cleanMarkdown(markdown, options = {}) {
  const keywords = (options.keywords ?? []).filter(Boolean);
  const regexes = (options.regexes ?? [])
    .filter(Boolean)
    .map((pattern) => {
      try {
        return new RegExp(pattern, 'i');
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const removed = [];
  const kept = [];
  const seenShortLines = new Map();
  // 代码块内部原样保留：缩进、花括号、重复的 `}` 都是代码的一部分
  const CODE_PUNCT = /[{}()\[\];=<>`|]/;
  let inFence = false;

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (inFence) {
      kept.push(line);
      continue;
    }

    if (!trimmed) {
      kept.push('');
      continue;
    }

    const drop = (reason) => removed.push({ line: trimmed, reason });

    if (WATERMARK.test(trimmed)) {
      drop('watermark');
      continue;
    }
    if (PAGE_NUMBER.test(trimmed)) {
      drop('page-number');
      continue;
    }
    if (COPYRIGHT.test(trimmed)) {
      drop('copyright');
      continue;
    }
    if (keywords.some((keyword) => trimmed.toLowerCase().includes(keyword.toLowerCase()))) {
      drop('keyword');
      continue;
    }
    if (regexes.some((regex) => regex.test(trimmed))) {
      drop('regex');
      continue;
    }
    // 短句广告尾巴（"扫码关注，回复 1 领取" 这类）
    if (trimmed.length <= 40 && AD_TAIL.test(trimmed)) {
      drop('ad');
      continue;
    }
    // 反复出现的短横幅只保留第一次（导航/推广位常见）
    if (trimmed.length <= 30 && !trimmed.startsWith('#') && !trimmed.startsWith('|') && !CODE_PUNCT.test(trimmed)) {
      const count = (seenShortLines.get(trimmed) ?? 0) + 1;
      seenShortLines.set(trimmed, count);
      if (count > 2) {
        drop('repeated');
        continue;
      }
    }

    kept.push(line);
  }

  const cleaned = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    markdown: cleaned ? `${cleaned}\n` : '',
    removed,
    stats: { before: lines.length, after: kept.length },
  };
}
