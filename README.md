# 飞书文档转 RSS（GitHub Actions + Pages 静态版）

另一条路：不用常驻服务器。GitHub Actions 每小时定时抓一次飞书文档，生成静态 `feed.xml` + 阅读页，部署到 GitHub Pages。全程 public 仓库、免费、无需绑卡。

- 线上地址：https://ddr4good.github.io/feishu-rss-pages
- RSS：https://ddr4good.github.io/feishu-rss-pages/feed.xml
- 运行状态：https://ddr4good.github.io/feishu-rss-pages/status.json

## 代价（先说清楚）

- 定时任务有 5–15 分钟调度抖动，无法精确到分钟；cron 写的是每小时 23 分。
- Pages 站点 1GB 上限：音频默认关闭；开起来后只保留最近 10 个 mp3、总共 100MB，超了自动删旧的（`TTS_MAX_AUDIO` / `TTS_MAX_AUDIO_MB`）。
- GitHub 免费账号 Actions 每月 2000 分钟：每小时跑一次、每次约 1–2 分钟，一个月约 720–1440 分钟，在限额内；不要改成每 30 分钟，会超。
- 抓取成败看飞书认不认 GitHub 机房 IP：之前 Uppcoder 机房 IP 匿名访问被跳登录、美国住宅代理两次无响应，这次就是来验证 GitHub 跑者 IP 能不能匿名抓到。抓不到也不会断更：`data/state.json` 里留着上次正文，feed 照常出，只在 `status.json` 里记 `fetch_failed` / `AUTH_REQUIRED`。

## 怎么跑

定时：`.github/workflows/fetch.yml`，每小时 23 分；手动：仓库 Actions 页 → fetch-feishu-rss → Run workflow。

抓取分三档，按顺序回落：
1. 配了 `FEISHU_APP_ID` + `FEISHU_APP_SECRET`：走飞书开放平台 docx `raw_content`（应用需被加为文档协作者）。
2. 否则匿名 GET 文档页，读 `window.DATA` 里的 block_map 转 Markdown（复用主项目已验证的解析逻辑）；拿不到 SSR 时退回正文文本提取。
3. 配了 `FEISHU_COOKIE`：请求带上你自己的登录态（私有文档、或匿名被拦时用）。

摘要：没配 LLM 就用本地抽取式“核心要点”；配了 OpenAI 兼容三件套（`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`）就升级成模型摘要。朗读：`TTS_ENABLED=true` 后走 Edge TTS（免费免 Key），先读摘要再读正文；阅读页支持断点续播（进度存浏览器本地）。

## 密钥（Secrets）

仓库 Settings → Secrets and variables → Actions → New repository secret。名字按下面填，值不要出现在聊天记录、issue、代码或 `.env` 提交里；`.env` 只在本地用，已进 `.gitignore`。

| Secret | 用途 | 没有会怎样 |
|---|---|---|
| `FEISHU_COOKIE` | 你自己的飞书登录态，私有文档 / 匿名被拦时用 | 匿名抓，公开文档够用 |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | 飞书开放平台应用 | 走匿名 HTTP 抓取 |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | OpenAI 兼容摘要接口 | 本地抽取式摘要 |
| （无） | `TTS_ENABLED` 是 workflow 里的 env，不是 secret | 默认关，音频不生成 |

万一泄露：立刻去对应平台吊销重建（飞书 Cookie 在浏览器退出登录重登、飞书应用在开放平台重置 Secret、LLM Key 在服务商后台删除），不要只删仓库记录。

## 文件

- `docs.json`：订阅的文档列表（URL + 标题），改这个就能加文档。
- `scripts/fetch.mjs`：抓取 + 生成入口；`scripts/lib/` 是从主项目 `feishu-rss-mvp` 原样拷贝的纯函数（SSR 解析、block 转 Markdown、清洗、RSS 生成、抽取式摘要）。
- `data/state.json`：跨次运行的持久化（上次正文、hash、摘要、音频），由 workflow 每次跑完回写到 main 分支；`public/` 是生成物，不进仓库，部署走 Pages artifact。
- `.github/workflows/fetch.yml`：定时任务本体。

## 本地试跑

```bash
npm install
node scripts/fetch.mjs            # 按 docs.json 真抓一次（看 status.json）
node scripts/fetch.mjs --fixture test/fixtures/sample.html   # 用本地样例 HTML 测解析，不联网抓飞书
```

## 和主项目的关系

主项目（Uppcoder 常驻服务 + 私有仓库 `ddr4good/feishu-doc-rss`）继续跑着，这个仓库只验证 Actions + Pages 这条静态路线。两边订阅的是同一篇测试文档，对照结果看 `status.json`。
