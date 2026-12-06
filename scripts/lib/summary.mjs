/** 本地抽取式摘要（无模型 key 时的兜底），原样引自 feishu-rss-mvp/src/summarize.js */
const SENTENCE_SPLIT = /(?<=[。！？!?;；])\s*|\n+/;

/** 本地抽取式兜底：标题 + 前面几句，保证没有模型 key 也能出“核心要点” */
export function extractiveSummary(markdown, { maxPoints = 5, maxChars = 1200 } = {}) {
  const lines = String(markdown ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const headings = lines
    .filter((line) => /^#{1,6}\s+/.test(line))
    .map((line) => line.replace(/^#{1,6}\s+/, ''))
    .slice(0, maxPoints);

  const body = lines.filter((line) => !/^#{1,6}\s+/.test(line) && !/^!\[/.test(line) && !/^\|/.test(line) && line !== '---').join(' ');
  const sentences = body
    .split(SENTENCE_SPLIT)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 8);

  const points = [];
  for (const candidate of [...headings, ...sentences]) {
    const normalized = candidate.replace(/\s+/g, ' ').slice(0, 160);
    if (!normalized) continue;
    if (points.some((point) => point === normalized)) continue;
    points.push(normalized);
    if (points.length >= maxPoints) break;
  }

  const text = points.map((point) => `- ${point}`).join('\n');
  return text.slice(0, maxChars);
}

