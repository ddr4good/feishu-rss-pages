/**
 * 飞书文档 → Markdown 的纯函数层（无 DOM 依赖，可在 Node 里单测）。
 * content.js 负责从 DOM 抽 block，这里负责把 block 拼成 Markdown。
 */
(function (global) {
  'use strict';

  const MD_ESCAPES = /([\\`*_[\]<>])/g;

  function escapeMdText(text) {
    return String(text ?? '').replace(MD_ESCAPES, '\\$1');
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function tableToMarkdown(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const header = rows[0].map((cell) => String(cell ?? '').replace(/\|/g, '\\|').trim());
    const body = rows.slice(1).map((row) => row.map((cell) => String(cell ?? '').replace(/\|/g, '\\|').trim()));
    const lines = [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`];
    for (const row of body) {
      const padded = [...row];
      while (padded.length < header.length) padded.push('');
      lines.push(`| ${padded.join(' | ')} |`);
    }
    return lines;
  }

  /**
   * blocks: [{ type, text, level, lang, indent, ordered, checked, rows, src, alt }]
   * 返回 Markdown 文本（未做最终归一化）
   */
  function blocksToMarkdown(blocks) {
    const lines = [];
    let orderStack = []; // [{ indent, next }]

    const resetOrder = () => {
      orderStack = [];
    };

    for (const block of blocks ?? []) {
      if (!block) continue;
      const type = String(block.type || 'paragraph').toLowerCase();

      if (!['list'].includes(type)) resetOrder();

      switch (type) {
        case 'heading': {
          const level = clamp(Number(block.level) || 1, 1, 6);
          const text = String(block.text ?? '').trim();
          if (text) lines.push(`${'#'.repeat(level)} ${text}`, '');
          break;
        }
        case 'code': {
          const lang = String(block.lang ?? '').trim();
          lines.push(`\`\`\`${lang}`, String(block.text ?? '').replace(/\n+$/, ''), '```', '');
          break;
        }
        case 'quote': {
          const text = String(block.text ?? '').trim();
          if (text) lines.push(...text.split('\n').map((line) => `> ${line}`), '');
          break;
        }
        case 'divider':
          lines.push('---', '');
          break;
        case 'image': {
          const src = String(block.src ?? '').trim();
          if (src) lines.push(`![${escapeMdText(block.alt ?? '')}](${src})`, '');
          break;
        }
        case 'table':
          lines.push(...tableToMarkdown(block.rows), '');
          break;
        case 'html': {
          const text = String(block.text ?? '').trim();
          if (text) lines.push(text, '');
          break;
        }
        case 'list': {
          const indent = clamp(Number(block.indent) || 0, 0, 6);
          const text = String(block.text ?? '').trim();
          if (!text) break;
          let marker = '- ';
          if (block.ordered) {
            const top = orderStack[orderStack.length - 1];
            if (top && top.indent === indent) top.next += 1;
            else {
              while (orderStack.length > 0 && orderStack[orderStack.length - 1].indent > indent) orderStack.pop();
              orderStack.push({ indent, next: 1 });
            }
            marker = `${orderStack[orderStack.length - 1].next}. `;
          } else {
            while (orderStack.length > 0 && orderStack[orderStack.length - 1].indent >= indent) orderStack.pop();
          }
          const checkbox = block.checked === true ? '[x] ' : block.checked === false ? '[ ] ' : '';
          lines.push(`${'  '.repeat(indent)}${marker}${checkbox}${text}`);
          break;
        }
        case 'paragraph':
        default: {
          const text = String(block.text ?? '').trim();
          if (text) lines.push(text, '');
          break;
        }
      }
    }

    return lines.join('\n');
  }

  function normalizeMarkdown(markdown) {
    const text = String(markdown ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return text ? `${text}\n` : '';
  }

  /** 从飞书文档 URL 里取 doc_token（docx / wiki 都支持） */
  function extractDocToken(url) {
    try {
      const { pathname } = new URL(String(url));
      const match = /\/(?:docx|wiki|docs|sheets|base)\/([A-Za-z0-9_-]+)/.exec(pathname);
      return match ? match[1] : '';
    } catch {
      return '';
    }
  }

  /** 与服务端一致的 sha256（十六进制小写） */
  async function sha256Hex(text) {
    const data = new TextEncoder().encode(String(text ?? ''));
    const digest = await global.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }

  global.FEISHU_RSS_MD = { blocksToMarkdown, normalizeMarkdown, extractDocToken, sha256Hex, escapeMdText };
})(globalThis);
