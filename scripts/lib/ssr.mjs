/**
 * 飞书文档页面的内嵌数据（SSR payload）提取。
 *
 * 飞书 docx 页面在服务端渲染时会把整篇文档的 block 树塞进一个内联脚本，常见形式：
 *   window.DATA = { clientVars: Object({"data":{"block_map":{...}}}) }
 *   window.__INITIAL_STATE__ = {...}
 *   window.__SSR_DATA__ = {...}
 *
 * 这里只做「找到 + 解析成对象」，不做任何业务映射；解析失败返回 null，由调用方降级到 DOM 解析。
 * 注意：不使用 eval / new Function，避免把页面内容当代码执行。
 */

const CANDIDATE_PATTERNS = [
  { name: 'window.DATA', pattern: /window\.DATA\s*=\s*/g },
  { name: 'window.__INITIAL_STATE__', pattern: /window\.__INITIAL_STATE__\s*=\s*/g },
  { name: 'window.__SSR_DATA__', pattern: /window\.__SSR_DATA__\s*=\s*/g },
  { name: 'window.__DATA__', pattern: /window\.__DATA__\s*=\s*/g },
  { name: 'window.pageData', pattern: /window\.pageData\s*=\s*/g },
  { name: '__INITIAL_STATE__', pattern: /(?:var|let|const)\s+__INITIAL_STATE__\s*=\s*/g },
];

const MAX_PAYLOAD_CHARS = 8 * 1024 * 1024;

function skipSpace(source, index) {
  let i = index;
  while (i < source.length && /\s/.test(source[i])) i += 1;
  return i;
}

/**
 * 从 start 位置的 { 或 [ 开始，按括号配对取出完整字面量。
 * 跳过字符串、模板字符串与注释，避免被正文里的括号带偏。
 */
export function scanBalanced(source, start) {
  const open = source[start];
  if (open !== '{' && open !== '[') return null;
  const stack = [open];
  let quote = null;
  let escaped = false;

  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i];

    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      if (end === -1) return null;
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }
    if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      stack.pop();
      if (stack.length === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 页面里常常是「JS 对象字面量」而不是纯 JSON：
 *   { clientVars: Object({"data":...}) }
 * 这里把里面包着的 Object({...}) 抠出来单独解析。
 */
function extractWrappedJson(literal) {
  const source = String(literal ?? '');
  let index = source.indexOf('Object(');
  while (index !== -1) {
    const paren = source.indexOf('(', index);
    const innerStart = skipSpace(source, paren + 1);
    const inner = scanBalanced(source, innerStart);
    if (inner) {
      try {
        const parsed = JSON.parse(inner.replace(/;\s*$/, ''));
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // 继续找下一个
      }
    }
    index = source.indexOf('Object(', index + 1);
  }
  return null;
}

function tryParse(literal) {
  const attempts = [literal];

  // Object({...}) / Object({"data": ...}) 这种包装，取里面的 JSON
  const objectWrapper = /^Object\s*\(\s*([\s\S]*?)\s*\)$/.exec(literal);
  if (objectWrapper) attempts.push(objectWrapper[1]);
  // JSON.parse(JSON.stringify(...)) 之外的 URL 编码形式
  try {
    attempts.push(decodeURIComponent(literal));
  } catch {
    // 不是编码串，忽略
  }

  for (const attempt of attempts) {
    const text = String(attempt ?? '').trim().replace(/;\s*$/, '');
    if (!text.startsWith('{') && !text.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 试下一个
    }
  }
  return extractWrappedJson(literal);
}

/**
 * @returns {{ data: object, source: string } | null}
 */
export function extractSsrPayload(html) {
  const source = String(html ?? '');
  if (!source) return null;

  for (const { name, pattern } of CANDIDATE_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(source)) !== null) {
      let cursor = skipSpace(source, match.index + match[0].length);

      // Object( ... ) 包装：先取括号内的对象
      if (source.startsWith('Object', cursor)) {
        const paren = source.indexOf('(', cursor);
        if (paren !== -1) {
          const innerStart = skipSpace(source, paren + 1);
          const inner = scanBalanced(source, innerStart);
          const parsed = inner ? tryParse(inner) : null;
          if (parsed) return { data: normalizePayload(parsed), source: name };
        }
        continue;
      }

      const literal = scanBalanced(source, cursor);
      if (!literal || literal.length > MAX_PAYLOAD_CHARS) continue;
      const parsed = tryParse(literal);
      if (parsed) return { data: normalizePayload(parsed), source: name };
    }
  }
  return null;
}

/**
 * 不同版本的包装层不一样，这里统一成「能取到 block_map 的那一层」。
 */
export function normalizePayload(payload) {
  let current = payload;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if (current.block_map || current.blockMap) return current;
    current = current.data ?? current.clientVars ?? current.docs ?? null;
  }
  return payload;
}

export function extractBlockMap(payload) {
  const normalized = normalizePayload(payload);
  return normalized?.block_map ?? normalized?.blockMap ?? null;
}
