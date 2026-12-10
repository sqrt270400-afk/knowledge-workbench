# 知序

知序是一个本机运行的个人知识工作台。可以导入文件、网页与对话，将整理后的资料发布为带版本的笔记，在图谱与检索中追溯出处，并把项目任务和排障结果归档为可复用的知识。

## Windows 快速启动

需要 Python 3.11–3.13、Node.js 18 或以上和 PowerShell。首次启动使用 `-Build` 安装依赖并构建前端。

```powershell
.\scripts\start-local.ps1 -Build
```

打开 [http://127.0.0.1:8081](http://127.0.0.1:8081)，创建本机账户和个人库。初始化时可选择加入演示资料。已有前端产物时默认跳过构建，可用 `-Build` 重新构建，通过 `-Port` 修改端口。

本地模式默认用 SQLite，将数据库与附件保存在项目下的 `.data`。检索使用本机 BM25 和精确匹配，知识问答可直接引用检索到的原文。安装并配置 Ollama 后可使用本机生成式对话和问答。默认值和可选配置见 `.env.example`。

Windows 本地服务默认监听所有网络接口，可使用服务器的 IP 或指向该服务器的域名访问。域名需由 DNS 或客户端 hosts 解析，跨网段访问还取决于路由、防火墙与端口转发。公开域名可通过 HTTPS 反向代理接入。`-ListenAddress 127.0.0.1` 可限制为本机访问，`KNOWLEDGE_ALLOWED_HOSTS` 可限制访问域名。所有访问地址均使用现有账户登录，写入接口保留同源校验。

### 导入 IT 知识库

在工作台完成首次初始化后，从项目根目录运行以下命令，把 `IT/` 的 Markdown 笔记和引用图片发布到当前个人知识库。工作台运行时，后台会自动建立索引。

```powershell
.\.venv\Scripts\python.exe -X utf8 -m server.import_vault IT
```

导入按相对路径保留目录、标题、标签和笔记关系。源 Markdown 文件可在对应笔记下载，原目录只读。再次运行会跳过未变更的资料，并保留通过工作台编辑过的版本。登录后可从首页的「浏览 IT 知识库」进入，也可在知识库目录栏选择 `IT`。宽度达到 1280px 的首页优先显示 3D 图谱；列表用于键盘浏览或 WebGL 不可用时的访问。

## Compose 部署

需要 Docker Desktop 的 Linux 容器模式。先填写 `.env` 中的 `POSTGRES_PASSWORD` 和至少 8 字符的 `NEO4J_PASSWORD`。

```powershell
if (-not (Test-Path -LiteralPath '.env')) {
    Copy-Item -LiteralPath '.env.example' -Destination '.env'
}
# 填写 .env 后执行
docker compose config --quiet
docker compose up -d --wait postgres search graph ollama
docker compose exec ollama ollama pull qwen3:4b
docker compose run --build --rm migrate
docker compose up -d --build --wait api worker web
Invoke-RestMethod 'http://127.0.0.1:8080/api/v1/health/ready'
```

Compose 将 Web 端口发布到宿主机的网络接口。PostgreSQL、pgvector、OpenSearch、Neo4j、Ollama、API 和后台进程通过容器网络通信。数据库、附件和索引使用独立持久卷。Docker Desktop 若报告 OpenSearch 的 `vm.max_map_count` 不足，按 [OpenSearch 的宿主机设置说明](https://docs.opensearch.org/latest/install-and-configure/install-opensearch/docker/) 调整后重试。

### 模型与解析

- **本机对话和摘要** → 安装 Ollama、执行 `ollama pull qwen3:4b`，主机模式在 `.env` 设置 `OLLAMA_URL=http://127.0.0.1:11434`。容器模式已预配连接。
- **向量和重排** → 准备已下载的 [multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small) 与 [bge-reranker-v2-m3](https://huggingface.co/BAAI/bge-reranker-v2-m3) 快照。容器模式将目录放在 `models/e5`、`models/reranker`，设置 `INSTALL_ML=1` 和 `KNOWLEDGE_E5_MODEL=/models/e5`、`KNOWLEDGE_RERANKER_MODEL=/models/reranker`。主机模式安装 `server/requirements-ml.txt` 并填入本机快照路径。将 E5 修订记录为 `KNOWLEDGE_E5_REVISION`，模型更新后在设置里重建索引。
- **OCR 和旧 Word** → Compose 已装 Tesseract 的中英文语言包和 LibreOffice。Windows 可安装同样的程序，再在 `.env` 配置 `TESSERACT_CMD` 和 `SOFFICE_CMD`。普通文本 PDF、DOCX 和文本资料可直接导入。
- **可选 DeepSeek 聊天** → 在本机 `.env` 配置 `DEEPSEEK_API_KEY`，重启后在设置中预览脱敏并启用。发送前本机裁剪和脱敏。知识库问答使用本机模型或原文证据。

## 常用流程

1. **采集**。打开工作台的“采集中心”，上传文件或粘贴文本。后台任务完成后，在“待沉淀”审阅标题、来源与重复候选，确认后入库。
2. **搜索与引用**。通过 `Ctrl+K` 进入全局检索。可用演示词 `fc-cache -f` 查找容器字体配置，也可向助手提问“中文预览出现方框怎么办”。引用可以打开具体版本及片段。
3. **项目闭环**。从笔记待办创建项目任务，查询相似故障，记录诊断和验证结果，再把已完成任务转成归档草稿。
4. **复习与整理**。从已验证笔记生成复习卡，审阅并启用后使用四档评分。健康检查可查看重复、孤立、未分类、待复核和失效链接。
5. **备份与恢复**。设置中生成 Markdown、JSON 和原件附件的 ZIP。可在浏览器加密下载。恢复时由浏览器解密，预检通过后确认导入，新的索引由后台重建。

### 浏览器剪藏和 CLI

在 Chrome 或 Edge 的扩展管理页启用开发者模式，加载 `extension` 目录。在工作台“设置 → 采集连接”生成目标空间的令牌，再在扩展内输入启动地址与令牌。网页剪藏支持预览和编辑内容，剪藏后到待沉淀审阅。

```powershell
$env:KNOWLEDGE_CAPTURE_TOKEN = '<工作台生成的令牌>'
.\.venv\Scripts\python.exe -m cli connection
.\.venv\Scripts\python.exe -m cli import 'tests/fixtures/import_note.md'
.\.venv\Scripts\python.exe -m cli watch 'D:/我的资料'
```

使用非默认端口时可通过 `--url` 或 `KNOWLEDGE_CAPTURE_URL` 指定地址。监听器只读指定目录，文件稳定后提交，重复扫描使用本地状态文件去重。

## 验收与开发

```powershell
.\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests/unit -v
.\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests/e2e -v
.\.venv\Scripts\python.exe -X utf8 -m tests.e2e.capture_flow
npm --prefix web run build
.\.venv\Scripts\python.exe -m pip install -r tests/requirements-browser.txt
.\.venv\Scripts\python.exe -m playwright install chromium
.\.venv\Scripts\python.exe -X utf8 -m tests.e2e.browser_workbench
```

真实剪藏可使用支持扩展自动化的 Chromium 或 Chrome 运行 `python -X utf8 -m tests.e2e.browser_extension`。自行安装的浏览器可通过 `CHROME_TEST_BINARY` 指定。

开发时后台命令为 `python -m server.worker`，API 命令为 `python -m uvicorn server.main:app --port 8000`，前端运行 `npm --prefix web run dev`。API 文档位于 `/api/docs`，就绪接口位于 `/api/v1/health/ready`。项目结构、数据设计、降级策略和恢复步骤见 [设计与运行说明](docs/design.md)。实测范围见 [验收记录](docs/verification.md)。




