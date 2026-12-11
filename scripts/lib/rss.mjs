const XML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

export function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
}

/** RFC 822 / RFC 1123 时间，GMT 时区 */
export function toRfc822(timestamp) {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  return date.toUTCString();
}

/** 纯文本 -> 简单 HTML 段落（content:encoded 里放 HTML） */
export function contentToHtml(text) {
  const paragraphs = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeXml(line)}</p>`);
  return paragraphs.length > 0 ? paragraphs.join('\n') : '<p></p>';
}

function cdata(html) {
  // CDATA 内不能出现 "]]>"，拆开拼接
  return `<![CDATA[${String(html).replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

export function documentLink(docId) {
  return `https://feishu.cn/docx/${encodeURIComponent(docId)}`;
}

/**
 * 组装 RSS 2.0。
 * items: [{ docToken, feishuDocId, title, revision, contentHash, content, updatedAt }]
 * 元数据-only：没有 content/html 的 item 不输出 content:encoded；
 * 有 readerUrl 时 <link> 指向 Uppcoder 阅读页，否则回落飞书原文链接。
 */
export function buildFeed({ title, link, description, items, now = Date.now(), selfUrl = '' }) {
  const lastBuild = items.length > 0 ? Math.max(...items.map((item) => item.updatedAt ?? now)) : now;
  const itemXml = items
    .map((item) => {
      const itemLink = item.readerUrl || documentLink(item.feishuDocId || item.docToken);
      const guid = `${item.docToken}-${item.contentHash}`;
      const bodyHtml = item.html ?? (item.content ? contentToHtml(item.content) : '');
      const summaryHtml = item.summaryHtml
        ? `<blockquote><p><strong>核心要点</strong></p>\n${item.summaryHtml}</blockquote>\n`
        : '';
      const encoded = summaryHtml || bodyHtml
        ? `      <content:encoded>${cdata(summaryHtml + bodyHtml)}</content:encoded>`
        : null;
      const enclosure = item.enclosure
        ? `      <enclosure url="${escapeXml(item.enclosure.url)}" length="${Number(item.enclosure.length) || 0}" type="${escapeXml(item.enclosure.type || 'audio/mpeg')}"/>`
        : null;
      return [
        '    <item>',
        `      <title>${escapeXml(item.title || item.docToken)}</title>`,
        `      <link>${escapeXml(itemLink)}</link>`,
        `      <guid isPermaLink="false">${escapeXml(guid)}</guid>`,
        `      <pubDate>${toRfc822(item.updatedAt ?? now)}</pubDate>`,
        ...(encoded ? [encoded] : []),
        ...(enclosure ? [enclosure] : []),
        '    </item>',
      ].join('\n');
    })
    .join('\n');

  const selfLink = selfUrl
    ? `\n    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>`
    : '';

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${escapeXml(title)}</title>`,
    `    <link>${escapeXml(link)}</link>`,
    `    <description>${escapeXml(description)}</description>`,
    '    <language>zh-CN</language>',
    `    <lastBuildDate>${toRfc822(lastBuild)}</lastBuildDate>`,
    '    <generator>feishu-rss-mvp/0.2.0</generator>',
    selfLink.trim(),
    itemXml,
    '  </channel>',
    '</rss>',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** /rss/demo.xml 专用：完全不依赖飞书凭证，用来验证服务和阅读器链路 */
export function buildDemoFeed({ now = Date.now(), selfUrl = '' } = {}) {
  const base = Date.now();
  const items = [
    {
      docToken: 'demo-docxcn000000000001',
      feishuDocId: 'docxcn000000000001',
      title: '【Demo】飞书文档 RSS 已跑通',
      contentHash: 'demo-hash-0001',
      updatedAt: base,
      content: [
        '能看到这条，说明服务已经起来了，RSS 渲染和 content:encoded 都正常。',
        '接下来把 .env 里的 FEISHU_APP_ID / FEISHU_APP_SECRET / DOC_TOKENS / FEED_TOKEN 填好，再访问 /rss/<FEED_TOKEN>.xml。',
      ].join('\n'),
    },
    {
      docToken: 'demo-docxcn000000000002',
      feishuDocId: 'docxcn000000000002',
      title: '【Demo】第二条示例文档',
      contentHash: 'demo-hash-0002',
      updatedAt: base - 3600 * 1000,
      content: '这条用来确认多条目、时间倒序和 GUID 的唯一性。',
    },
  ];
  return buildFeed({
    title: '飞书文档更新（Demo）',
    link: 'https://www.feishu.cn/',
    description: '演示数据，不读取飞书接口',
    items,
    now,
    selfUrl,
  });
}
