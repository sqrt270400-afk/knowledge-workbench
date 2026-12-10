"""Fictional, locally seeded data for the first-run demonstration."""

from . import core as c
from .workbench import make_project


def seed(db, user, space):
    scope = space["id"]
    folders = {name: c.add(db, "folder", scope, name=name, parent_id=None)["id"]
               for name in ("开发实践", "架构设计", "学习笔记")}
    content = [
        ("容器中文字体配置", "开发实践", ["Docker", "中文字体"],
         "极简容器常常缺少中文字体，PDF 预览出现方框时，先用 fc-list 核对运行环境。安装 Noto Sans CJK 后刷新字体缓存，再用同一页样例验证。",
         "## 验证步骤\n\n```bash\nfc-list :lang=zh\napt-get install -y fonts-noto-cjk\nfc-cache -f\n```\n\n- [ ] 在演示容器中复测中文预览"),
        ("PDF 文字提取与 OCR", "开发实践", ["中文字体", "文档处理"],
         "先区分文本 PDF 和扫描页。优先提取已有文字层，扫描页渲染为位图并用中英文 OCR 语言包识别。",
         "## 处理链路\n\n保留原始页号，回归时核对 OCR 的原图位置与正文定位。"),
        ("Docker Compose 本地部署", "开发实践", ["Docker", "本地优先"],
         "通过 docker compose up -d --wait 等待数据库健康检查，服务间在容器网络中通信。",
         "## 数据存储\n\n备份数据库、附件和模型配置，索引可以由业务数据重新构建。"),
        ("引用证据与版本控制", "架构设计", ["混合检索", "知识管理"],
         "引用定位需要同时保存笔记 ID、不可变版本 ID 和片段 ID。新版本发布后，历史答案仍可定位旧版段落。",
         "## 审阅流程\n\n检查引用所指向的原始资料，再确认结论。"),
        ("本地混合检索", "架构设计", ["混合检索", "本地优先"],
         "BM25 适合精确错误文本和函数名，向量召回覆盖口语表达，再使用 RRF 按名次融合。",
         "## 评估\n\n为每个查询标注可验证的片段，跟踪 Recall@10。"),
        ("Markdown 知识整理", "学习笔记", ["文档处理", "知识管理"],
         "用短标题组织 Markdown。命令使用独立代码块，出处与步骤保留在同一个笔记版本。",
         "## 验证状态\n\n定期复核历史命令和依赖版本。"),
        ("FSRS 间隔复习", "学习笔记", ["知识管理", "学习复盘"],
         "用重来、困难、良好、简单四档评分决定下次到期时间。卡片保留原始笔记与版本链接。",
         "## 复习习惯\n\n先回忆答案，再展开原文核对。"),
        ("知识工作台使用指南", "架构设计", ["知识管理", "学习复盘", "Docker", "混合检索"],
         "在图谱中展开相邻笔记，然后打开原文。也可在采集中心导入资料，并经待沉淀队列审阅后入库。",
         "## 演示路线\n\n从容器中文字体案例出发，搜索 `fc-cache -f`，再进入项目复测并归档。"),
    ]
    published = []
    for title, folder, tags, summary, detail in content:
        note = c.publish(db, scope, {
            "title": title, "folder_id": folders[folder], "tags": tags, "summary": summary,
            "body_md": f"# {title}\n\n{summary}\n\n{detail}",
            "source_type": "personal", "verification_status": "verified",
            "source": {"type": "demo", "label": "本地演示案例"},
            "links": [item["id"] for item in published[-2:]], "entities": tags[:1],
        })
        published.append(note)
    c.add(db, "draft", scope, title="容器预览故障 · 对话摘要", tags=["Docker"], status="pending", folder_id=None,
          body_md="# 容器预览故障\n\n对话中定位到缺少 CJK 字体，待在同版本容器验证。",
          summary="来自一轮本地演示对话，等待补充复测证据。", source_type="ai",
          source={"type": "conversation", "label": "演示对话"}, warnings=["待补充验证结果"], duplicate_candidates=[])
    from .knowledge import new_card
    new_card(db, scope, "如何核对容器中是否安装中文字体？", "运行 fc-list :lang=zh 查看可用中文字体。",
             True, published[0]["id"], published[0]["current_version_id"])
    new_card(db, scope, "知识问答的引用包括哪三个标识？", "笔记 ID、版本 ID 和片段 ID。",
             True, published[3]["id"], published[3]["current_version_id"])
    for name, description, goal in (
        ("文档预览服务", "本地 PDF 预览与文档文字处理。", "验证中文字体预览；建立扫描件处理流程；补齐多平台打包验证。"),
        ("个人学习计划", "记录每周学习目标并复盘。", "整理学习资料；进行 FSRS 复习。"),
    ):
        project = make_project(db, user, {"name": name, "description": description, "goal": goal})
        if name == "文档预览服务":
            workspace = project["workspace_id"]
            c.publish(db, workspace, {"title": "PDF 中文预览回归记录", "body_md": content[0][3] + "\n\n- [ ] 核对新镜像预览",
                                      "tags": ["Docker", "中文字体"], "verification_status": "verified"})
            c.add(db, "incident", workspace, project_id=project["id"], title="容器内中文渲染为方块",
                  symptom="PDF 中文预览出现方块", error_text="Missing glyph", environment="Debian 12 / Docker",
                  reproduction="在最小镜像中预览含中文的 PDF", diagnosis="用 fc-list 检查中文字体",
                  root_cause="缺少 CJK 字体", solution="安装 fonts-noto-cjk，运行 fc-cache -f 并重启进程",
                  verification_result="对照中文样例重新渲染成功", evidence="同一份演示 PDF", task_id=None)
