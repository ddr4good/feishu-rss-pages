/**
 * 飞书文档 -> 静态 RSS（GitHub Actions 定时跑，Pages 静态托管）。
 *
 * 零依赖核心（解析 / 清洗 / 摘要 / RSS 均复用 feishu-rss-mvp 已验证的纯函数，
 * 见 scripts/lib/，原样拷贝，只改了模块后缀）：
 *  - 抓取：匿名 GET 文档页 -> 读 window.DATA 里的 block_map -> Markdown；
 *    拿不到 SSR 时退回正文文本提取。OpenAPI（FEISHU_APP_ID/SECRET 配好时）优先。
 *  - 失败不清空旧内容：抓不到就保留 data/state.json 里的上次正文，feed 不断更，
 *    只在 public/status.json 里记下本次状态和错误。
 *  - 密钥只从环境变量读（GitHub Secrets），绝不打印值、绝不写进仓库文件。
 *    本地调试用 .env（已进 .gitignore），不要提交。
 *  - 接线 Uppcoder（INGEST_URL/INGEST_KEY 配好时）：抓取成功后，内容变化或
 *    之前从未 ingest 成功时，把 {doc_token, content, title, revision, url}
 *    POST 到 <INGEST_URL>/ingest，阅读页在 <INGEST_URL>/read/<docToken>。
 *    ingest 失败不拦 run，只记进 state 和 status.json。
 *  - 元数据-only：state.json / feed.xml / index.html 里不再放全文和摘要，
 *    全文只 POST 到 Uppcoder 服务端，公开仓库只留标题、链接、哈希。
 *
 * 用法（本地）：node scripts/fetch.mjs [--fixture test/fixtures/sample.html]
 * 输出：public/feed.xml、public/index.html、public/status.json、data/state.json
 *       public/audio/*.mp3（仅 TTS_ENABLED=true 时）
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, unlinkSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractSsrPayload } from './lib/ssr.mjs';
import { blocksFromDocx } from './lib/docx.mjs';
import './lib/markdown.js';
import { cleanMarkdown } from './lib/clean.mjs';
import { buildFeed, escapeXml } from './lib/rss.mjs';
import { extractiveSummary } from './lib/summary.mjs';

const { blocksToMarkdown, normalizeMarkdown, extractDocToken } = globalThis.FEISHU_RSS_MD;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UA =
  process.env.RENDER_USER_AGENT ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
const LOGIN_URL = /(\/login|passport|accounts\.feishu|accounts\.larksuite|\/sso)/i;
const LOGIN_MARKERS = /(扫码登录|登录后查看|请先登录|Sign in to continue|Log in to continue)/i;
const DEFAULT_CLEAN_KEYWORDS = [
  '水印', '内部资料', '禁止外传', '版权所有', '扫码关注', '长按识别',
  '点击关注', '关注公众号', '广告', '推广位',
];

const sha256 = (t) => createHash('sha256').update(String(t ?? ''), 'utf8').digest('hex');
const hasSecret = (v) => Boolean(String(v ?? '').trim());
const redact = (v) => (hasSecret(v) ? `已配置(${String(v).length}字符)` : '未配置');

function envInt(name, fallback) {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}
function envBool(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}

/* ---------------- 抓取：OpenAPI / HTTP ---------------- */

async function fetchViaOpenApi(docToken, { appId, appSecret }) {
  const tokenRes = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(15000),
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
    throw new Error(`飞书 OpenAPI 取 token 失败：${tokenJson.code ?? tokenRes.status} ${tokenJson.msg ?? ''}`.trim());
  }
  const token = tokenJson.tenant_access_token;
  const metaRes = await fetch(`https://open.feishu.cn/open-apis/docx/v1/documents/${encodeURIComponent(docToken)}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  const meta = await metaRes.json().catch(() => ({}));
  const rawRes = await fetch(
    `https://open.feishu.cn/open-apis/docx/v1/documents/${encodeURIComponent(docToken)}/raw_content?lang=0`,
    { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) },
  );
  const raw = await rawRes.json().catch(() => ({}));
  if (!rawRes.ok || raw.code !== 0) {
    throw new Error(`飞书 OpenAPI 取正文失败：${raw.code ?? rawRes.status} ${raw.msg ?? ''}`.trim());
  }
  return { title: meta?.data?.document?.title || '', content: raw?.data?.content || '', strategy: 'openapi-raw_content' };
}

async function fetchViaHttp(url, { cookie }) {
  const headers = {
    'user-agent': UA,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6',
  };
  if (cookie) headers.cookie = cookie; // 只留在内存，不写日志
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  const html = await res.text();
  return { status: res.status, finalUrl: res.url || url, html };
}

/* ---------------- 接线：POST 到 Uppcoder /ingest ---------------- */

const INGEST_URL = (process.env.INGEST_URL || 'https://ryqds5ou-express-feishu-rss.apps-6.websson.cloud').replace(/\/+$/, '');

/**
 * 把一篇文档 POST 到 Uppcoder /ingest（服务端 schema：body 必填 doc_token +
 * content，可选 title/revision/url；请求头 x-ingest-key）。
 * 只返回 {attempted, ok, error}，绝不打印密钥值。
 */
async function postIngest({ docToken, title, content, revision, url }) {
  const key = process.env.INGEST_KEY || '';
  if (!key) return { attempted: false, ok: false, error: 'INGEST_KEY 未配置，跳过 ingest' };
  try {
    const res = await fetch(`${INGEST_URL}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-ingest-key': key },
      body: JSON.stringify({ doc_token: docToken, content, title, revision, url }),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(`ingest HTTP ${res.status}${data.error ? `：${data.error}` : ''}`);
    }
    return { attempted: true, ok: true, error: null };
  } catch (err) {
    return { attempted: true, ok: false, error: String(err.message).slice(0, 300) };
  }
}

/* ---------------- 解析：SSR block_map -> Markdown ---------------- */

function parseHtmlToMarkdown(html, url, docToken) {
  const ssr = extractSsrPayload(html);
  if (ssr?.data) {
    const parsed = blocksFromDocx(ssr.data, { baseUrl: url, docToken });
    if (parsed.blocks.length > 0) {
      const title = parsed.title || extractTitle(html);
      return { title, markdown: normalizeMarkdown(blocksToMarkdown(parsed.blocks)), strategy: `ssr-json:${ssr.source}` };
    }
  }
  // 降级：去掉脚本/样式后按标签取文本（无 cheerio 的零依赖实现）
  const title = extractTitle(html);
  let lines = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(h[1-6]|p|li|pre|blockquote|div|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  // 标题行之前是导航/页眉杂行（“懒人找资源 / 分享 / 问问 Dola”之类），直接丢掉
  let titleIdx = lines.findIndex((l) => l === title);
  if (titleIdx < 0 && title && title !== '未命名文档') titleIdx = lines.findIndex((l) => l.includes(title));
  if (titleIdx > 0) lines = lines.slice(titleIdx);
  return { title, markdown: normalizeMarkdown(lines.join('\n')), strategy: 'dom-text' };
}

const GENERIC_TITLES = new Set(['Docs', '飞书云文档', '未命名文档', 'Lark', 'Feishu', '飞书']);

function extractTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html ?? '');
  const raw = (m?.[1] ?? '').replace(/<[^>]+>/g, '').trim();
  const cleaned = raw.replace(/\s*[-–|]\s*(飞书云文档|Lark|Feishu).*$/i, '').trim().slice(0, 200);
  if (cleaned && !GENERIC_TITLES.has(cleaned)) return cleaned;
  // <title> 是通用名（Docs / 飞书云文档）时，用第一个 <h1> 的纯文本
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html ?? '');
  const h1Text = (h1?.[1] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  return h1Text || '未命名文档';
}

function isLoginWall(rendered, markdown) {
  if (rendered.status === 401 || rendered.status === 403) return true;
  if (LOGIN_URL.test(rendered.finalUrl || '')) return true;
  if (!String(markdown).trim() && LOGIN_MARKERS.test(rendered.html || '')) return true;
  return false;
}

/* ---------------- 摘要：本地抽取，配了 LLM 就升级 ---------------- */

async function summarize(markdown) {
  const fallback = extractiveSummary(markdown, { maxPoints: 5, maxChars: 1200 });
  const baseUrl = (process.env.LLM_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = process.env.LLM_API_KEY || '';
  const model = process.env.LLM_MODEL || '';
  if (!baseUrl || !apiKey || !model) return { text: fallback, source: 'fallback' };
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: '你是中文文档摘要助手。只输出 3-5 条核心要点，每条一行、以「- 」开头，不要寒暄、不要复述原文标题、不要编造原文没有的信息。' },
          { role: 'user', content: `请总结下面这篇文档的核心要点：\n\n${String(markdown).slice(0, 12000)}` },
        ],
        temperature: 0.2,
        max_tokens: 800,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content?.trim() ?? '';
    if (!text) throw new Error('LLM 返回空摘要');
    return { text: text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 5).join('\n').slice(0, 1200), source: 'llm' };
  } catch (err) {
    console.warn(`[summary] 大模型摘要失败，回落本地抽取：${err.message}`);
    return { text: fallback, source: 'fallback', error: err.message };
  }
}

/* ---------------- 朗读：默认关；开起来才调 Edge TTS ---------------- */

async function maybeTts(docToken, text, audioDir, { voice, rate }) {
  const { EdgeTTS, Constants } = await import('@andresaya/edge-tts');
  const tts = new EdgeTTS({ timeout: 60000 });
  const result = await tts.generate(text, voice, {
    rate,
    outputFormat: Constants.OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
  });
  const audio = Buffer.from(result.audio);
  if (!audio.length) throw new Error('Edge TTS 返回空音频');
  mkdirSync(audioDir, { recursive: true });
  const file = join(audioDir, `${docToken}.mp3`);
  writeFileSync(file, audio);
  return { file, bytes: audio.length };
}

function pruneAudio(audioDir, maxCount, maxBytes) {
  if (!existsSync(audioDir)) return { kept: 0, removed: 0, totalBytes: 0 };
  const files = readdirSync(audioDir)
    .filter((f) => f.endsWith('.mp3'))
    .map((f) => ({ name: f, path: join(audioDir, f), mtime: statSync(join(audioDir, f)).mtimeMs, size: statSync(join(audioDir, f)).size }))
    .sort((a, b) => b.mtime - a.mtime);
  let total = files.reduce((s, f) => s + f.size, 0);
  let removed = 0;
  for (const f of files.slice(maxCount)) { unlinkSync(f.path); total -= f.size; removed += 1; }
  const kept = files.slice(0, maxCount);
  for (const f of [...kept].sort((a, b) => a.mtime - b.mtime)) {
    if (total <= maxBytes) break;
    unlinkSync(f.path); total -= f.size; removed += 1;
  }
  return { kept: files.length - removed, removed, totalBytes: total };
}


/* ---------------- 静态页 ---------------- */

function renderIndex({ title, description, siteUrl, items, generatedAt }) {
  const cards = items.map((it) => {
    const updated = new Date(it.updatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const badge = it.status === 'ok'
      ? '<span class="badge ok">正常</span>'
      : it.status === 'fetch_failed'
        ? '<span class="badge bad">抓取失败</span>'
        : '<span class="badge warn">朗读失败</span>';
    const audio = it.audio ? `<audio controls preload="metadata" data-doc="${escapeXml(it.docToken)}" src="${escapeXml(it.audio)}"></audio><p class="hint">断点续播：进度存在本机浏览器里，下次打开自动续播。</p>` : '';
    return `<article class="card">
<h2><a href="${escapeXml(it.readerUrl)}">${escapeXml(it.title)}</a></h2>
<p class="meta">${badge}<span>更新于 ${escapeXml(updated)}</span>${it.lastError ? `<span class="err">${escapeXml(it.lastError)}</span>` : ''}</p>
<div class="actions">
<a class="btn primary" href="${escapeXml(it.readerUrl)}">在 Uppcoder 阅读全文 / 朗读</a>
<a class="btn" href="${escapeXml(it.sourceUrl)}" target="_blank" rel="noopener">飞书原文</a>
</div>
${audio}
</article>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeXml(title)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:0 16px 32px;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;line-height:1.7;color:#1f2329;background:#f7f8fa}
header{max-width:720px;margin:0 auto;padding:28px 4px 8px}
h1{font-size:24px;margin:0 0 8px}
.desc{color:#4e5969;margin:0 0 8px}
.links{margin:0 0 4px}
.links a{color:#3370ff}
.meta{color:#86909c;font-size:13px;margin:0}
main{max-width:720px;margin:0 auto}
.card{background:#fff;border:1px solid #e5e6eb;border-radius:12px;padding:18px 20px;margin:16px 0;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.card h2{font-size:19px;line-height:1.4;margin:0 0 8px}
.card h2 a{color:#1f2329;text-decoration:none}
.card h2 a:hover{color:#3370ff}
.card .meta{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;color:#86909c;font-size:13px;margin:0 0 12px}
.card .meta .err{color:#d83931}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;line-height:1.6;color:#fff}
.badge.ok{background:#00b578}
.badge.bad{background:#f53f3f}
.badge.warn{background:#ff7d00}
.actions{display:flex;flex-wrap:wrap;gap:10px}
.btn{display:inline-block;padding:9px 16px;border:1px solid #c9cdd4;border-radius:8px;color:#1f2329;text-decoration:none;font-size:14px;background:#fff}
.btn.primary{background:#3370ff;border-color:#3370ff;color:#fff}
.btn:hover{opacity:.85}
audio{width:100%;margin-top:12px}
.hint{color:#86909c;font-size:12px;margin:4px 0 0}
.empty{max-width:720px;margin:24px auto;color:#86909c}
@media (max-width:560px){
  h1{font-size:21px}
  .card{padding:16px}
  .card h2{font-size:17px}
  .btn{flex:1 1 auto;text-align:center}
}
</style>
</head><body>
<header>
<h1>${escapeXml(title)}</h1>
<p class="desc">${escapeXml(description)}</p>
<p class="links"><a href="feed.xml">RSS 订阅 feed.xml</a> · <a href="status.json">本次运行状态 status.json</a></p>
<p class="meta">生成于 ${new Date(generatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · 全文与朗读在 Uppcoder 阅读页，本站只保留元数据。</p>
</header>
<main>
${cards || '<p class="empty">暂无内容：首次抓取还在等飞书放行，或文档列表为空。</p>'}
</main>
<script>
// 断点续播：每 5 秒存一次进度，打开时续播
document.querySelectorAll('audio[data-doc]').forEach((el) => {
  const key = 'feishu-rss-pos:' + el.dataset.doc;
  const saved = Number(localStorage.getItem(key) || 0);
  el.addEventListener('loadedmetadata', () => { if (saved > 0 && saved < el.duration - 5) el.currentTime = saved; });
  setInterval(() => { if (!el.paused) localStorage.setItem(key, String(Math.floor(el.currentTime))); }, 5000);
  el.addEventListener('ended', () => localStorage.removeItem(key));
});
</script>
</body></html>
`;
}

/* ---------------- 主流程 ---------------- */

async function main() {
  const fixture = process.argv.includes('--fixture')
    ? process.argv[process.argv.indexOf('--fixture') + 1]
    : null;
  const docsFile = process.env.DOCS_FILE || join(ROOT, 'docs.json');
  const stateFile = process.env.STATE_FILE || join(ROOT, 'data', 'state.json');
  const outDir = process.env.OUT_DIR || join(ROOT, 'public');
  const audioDir = join(outDir, 'audio');
  const siteUrl = (process.env.SITE_URL || '').replace(/\/+$/, '');
  const feedTitle = process.env.FEED_TITLE || '飞书文档更新';
  const feedLink = process.env.FEED_LINK || 'https://www.feishu.cn/';
  const feedDesc = process.env.FEED_DESCRIPTION || '飞书文档变更的 RSS 订阅源（GitHub Actions 定时抓取 + Pages 静态托管）';
  const ttsEnabled = envBool('TTS_ENABLED', false);
  const ttsVoice = process.env.TTS_VOICE || 'zh-CN-XiaoxiaoNeural';
  const ttsRate = process.env.TTS_RATE || '+0%';
  const maxAudio = Math.max(1, envInt('TTS_MAX_AUDIO', 10));
  const maxAudioMb = Math.max(10, envInt('TTS_MAX_AUDIO_MB', 100));
  const maxContentChars = Math.max(1000, envInt('MAX_CONTENT_CHARS', 50000));

  const cleanCfg = {
    keywords: process.env.CLEAN_REMOVE_KEYWORDS
      ? String(process.env.CLEAN_REMOVE_KEYWORDS).split(',').map((s) => s.trim()).filter(Boolean)
      : DEFAULT_CLEAN_KEYWORDS,
    regexes: [],
    dropEmptyLines: true,
  };

  let docs = [];
  if (process.env.DOC_URLS) {
    docs = String(process.env.DOC_URLS).split(',').map((u) => u.trim()).filter(Boolean).map((url) => ({ url }));
  } else {
    const raw = JSON.parse(readFileSync(docsFile, 'utf8'));
    docs = Array.isArray(raw) ? raw : raw.docs || [];
  }

  let state = { version: 1, docs: {} };
  if (existsSync(stateFile)) {
    try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { state = { version: 1, docs: {} }; }
  }
  state.docs ||= {};

  console.log(JSON.stringify({
    docs: docs.length, ttsEnabled, siteUrl: siteUrl || '(未设 SITE_URL，feed 自链接为空)',
    feishuCookie: redact(process.env.FEISHU_COOKIE),
    feishuApp: hasSecret(process.env.FEISHU_APP_ID) && hasSecret(process.env.FEISHU_APP_SECRET) ? '已配置' : '未配置',
    llm: hasSecret(process.env.LLM_API_KEY) ? '已配置' : '未配置',
    ingestUrl: INGEST_URL,
    ingestKey: hasSecret(process.env.INGEST_KEY) ? '已配置' : '未配置',
  }));
  if (!hasSecret(process.env.INGEST_KEY)) {
    console.log('[ingest] INGEST_KEY 未配置，跳过 ingest（只写本地 feed，不接 Uppcoder）');
  }

  const now = Date.now();
  const results = [];
  let ingestAttempted = 0;
  let ingestOk = 0;
  let ingestFailed = 0;
  for (const doc of docs) {
    const url = String(doc.url || '').trim();
    const docToken = extractDocToken(url) || createHash('sha1').update(url).digest('hex').slice(0, 20);
    const prev = state.docs[docToken];
    const started = Date.now();
    try {
      let title = doc.title || '';
      let markdown = '';
      let strategy = '';
      if (fixture) {
        const html = readFileSync(fixture, 'utf8');
        ({ title, markdown, strategy } = parseHtmlToMarkdown(html, url, docToken));
        if (!title && doc.title) title = doc.title;
      } else if (hasSecret(process.env.FEISHU_APP_ID) && hasSecret(process.env.FEISHU_APP_SECRET)) {
        try {
          const r = await fetchViaOpenApi(docToken, { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET });
          title = r.title || doc.title || docToken;
          markdown = normalizeMarkdown(r.content);
          strategy = r.strategy;
        } catch (apiErr) {
          console.warn(`[openapi] ${docToken} 失败，回落匿名 HTTP：${apiErr.message}`);
          const rendered = await fetchViaHttp(url, { cookie: process.env.FEISHU_COOKIE || '' });
          ({ title, markdown, strategy } = parseHtmlToMarkdown(rendered.html, rendered.finalUrl || url, docToken));
          if (isLoginWall(rendered, markdown)) throw new Error('AUTH_REQUIRED：飞书要求登录（机房 IP 匿名访问被拦），见 status.json');
        }
      } else {
        const rendered = await fetchViaHttp(url, { cookie: process.env.FEISHU_COOKIE || '' });
        ({ title, markdown, strategy } = parseHtmlToMarkdown(rendered.html, rendered.finalUrl || url, docToken));
        if (isLoginWall(rendered, markdown)) throw new Error('AUTH_REQUIRED：飞书要求登录（机房 IP 匿名访问被拦），见 status.json');
      }

      const cleaned = cleanMarkdown(markdown, cleanCfg).markdown.trim();
      if (!cleaned) throw new Error('没抓到正文：页面结构可能变了，或文档对当前身份不可见');
      const content = cleaned.length > maxContentChars ? `${cleaned.slice(0, maxContentChars)}\n（内容过长，已截断）` : cleaned;
      const hash = sha256(content);
      const changed = !prev || prev.contentHash !== hash;
      const finalTitle = (title?.trim() || prev?.title || doc.title || docToken).slice(0, 200);

      // 摘要只给朗读用（state/feed/index 不再存摘要），内容变了或要补音频时才算
      // 朗读：内容变了（或音频丢了）才重新合成；失败不拦 feed
      let audio = prev?.audio ?? null;
      let audioBytes = prev?.audioBytes ?? 0;
      let ttsError = null;
      if (ttsEnabled && (changed || !audio || !existsSync(join(outDir, audio)))) {
        try {
          const s = await summarize(content);
          const text = s.text ? `${s.text}\n${content}` : content;
          const out = await maybeTts(docToken, text.slice(0, 4000), audioDir, { voice: ttsVoice, rate: ttsRate });
          audio = `audio/${docToken}.mp3`;
          audioBytes = out.bytes;
        } catch (e) { ttsError = e.message; console.warn(`[tts] ${docToken} 失败：${e.message}`); }
      }

      // 接线 Uppcoder：内容变了，或之前从未 ingest 成功，才 POST；失败不拦 run
      let ingest = prev?.ingest ?? null;
      if (changed || !prev?.ingest?.ok) {
        const r = await postIngest({ docToken, title: finalTitle, content, revision: hash.slice(0, 16), url });
        if (r.attempted) {
          ingestAttempted += 1;
          if (r.ok) ingestOk += 1; else ingestFailed += 1;
          ingest = { ok: r.ok, at: new Date(now).toISOString(), error: r.error };
          if (!r.ok) console.warn(`[ingest] ${docToken} 失败（不拦 run）：${r.error}`);
        }
      }

      state.docs[docToken] = {
        docToken, sourceUrl: url, title: finalTitle, contentHash: hash,
        audio, audioBytes, ingest,
        updatedAt: changed ? now : (prev?.updatedAt ?? now),
        lastCheckedAt: now, status: ttsError ? 'ok_tts_failed' : 'ok', strategy,
        lastError: ttsError ? `朗读失败：${ttsError}` : null,
      };
      results.push({ docToken, title: finalTitle, changed, strategy, ms: Date.now() - started, status: state.docs[docToken].status, ingest: ingest ? { ok: ingest.ok, error: ingest.error ?? null } : null });
    } catch (err) {
      // 抓不到不清空旧内容，只记状态
      if (prev) {
        prev.lastCheckedAt = now;
        prev.status = 'fetch_failed';
        prev.lastError = String(err.message).slice(0, 300);
        results.push({ docToken, title: prev.title, changed: false, ms: Date.now() - started, status: 'fetch_failed', error: String(err.message).slice(0, 200), ingest: prev.ingest ? { ok: prev.ingest.ok, error: prev.ingest.error ?? null } : null });
      } else {
        state.docs[docToken] = {
          docToken, sourceUrl: url, title: doc.title || docToken, contentHash: '',
          audio: null, audioBytes: 0, ingest: null,
          updatedAt: now, lastCheckedAt: now, status: 'fetch_failed', strategy: '',
          lastError: String(err.message).slice(0, 300),
        };
        results.push({ docToken, title: doc.title || docToken, changed: false, ms: Date.now() - started, status: 'fetch_failed', error: String(err.message).slice(0, 200), ingest: null });
      }
    }
  }

  const pruned = pruneAudio(audioDir, maxAudio, maxAudioMb * 1024 * 1024);
  // 剪掉的音频要从 state 里清掉 enclosure，避免 feed 指到不存在的文件
  if (pruned.removed > 0) {
    for (const d of Object.values(state.docs)) {
      if (d.audio && !existsSync(join(outDir, d.audio))) { d.audio = null; d.audioBytes = 0; }
    }
  }

  const items = Object.values(state.docs)
    .filter((d) => d.contentHash)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((d) => ({
      docToken: d.docToken, feishuDocId: d.docToken, title: d.title,
      revision: (d.contentHash || '').slice(0, 16), contentHash: d.contentHash,
      readerUrl: `${INGEST_URL}/read/${encodeURIComponent(d.docToken)}`,
      updatedAt: d.updatedAt,
      enclosure: d.audio ? { url: siteUrl ? `${siteUrl}/${d.audio}` : d.audio, length: d.audioBytes || 0, type: 'audio/mpeg' } : null,
    }));

  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(stateFile), { recursive: true });
  const feedXml = buildFeed({
    title: feedTitle, link: feedLink, description: feedDesc,
    items, now, selfUrl: siteUrl ? `${siteUrl}/feed.xml` : '',
  });
  writeFileSync(join(outDir, 'feed.xml'), feedXml);
  const feedItems = items.map((it) => {
    const s = state.docs[it.docToken];
    return { docToken: it.docToken, title: it.title, sourceUrl: s.sourceUrl, readerUrl: it.readerUrl, audio: s.audio, updatedAt: it.updatedAt, status: s.status, lastError: s.lastError };
  });
  writeFileSync(join(outDir, 'index.html'), renderIndex({ title: feedTitle, description: feedDesc, siteUrl, items: feedItems, generatedAt: now }));
  writeFileSync(join(outDir, '.nojekyll'), '');
  const status = {
    generatedAt: new Date(now).toISOString(), docsTotal: docs.length,
    docsOk: results.filter((r) => r.status === 'ok').length,
    docsFailed: results.filter((r) => r.status === 'fetch_failed').length,
    itemsInFeed: items.length, audio: pruned,
    ingest: { configured: hasSecret(process.env.INGEST_KEY), attempted: ingestAttempted, ok: ingestOk, failed: ingestFailed },
    results,
  };
  writeFileSync(join(outDir, 'status.json'), JSON.stringify(status, null, 2));
  writeFileSync(stateFile, JSON.stringify(state, null, 2));

  console.log(JSON.stringify({ ...status, feedBytes: feedXml.length }, null, 2));
  const failed = results.filter((r) => r.status === 'fetch_failed').length;
  if (failed > 0 && items.length === 0) {
    console.error('本次全部抓取失败且 feed 为空（旧内容也没有）。见 status.json。');
    process.exitCode = 2;
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
