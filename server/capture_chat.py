"""Conversation capture events and local/authorized remote model streaming."""

import asyncio
import json
import os
import re
from typing import Literal

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .capture import bad, list_results, register_import
from .core import (
    DB, CaptureUser, SessionLocal, User, add, audit, begin_write, digest, idem,
    lock, need_space, new_id, now, put, resource, row, rows,
)
from .integrations import redact, setting


router = APIRouter()
MAX_MESSAGE_CHARS = 40_000
MAX_TURN_CHARS = 160_000
MAX_EVENT_SEQ = 5000
MAX_RESPONSE_CHARS = 120_000
SMALL_TALK = re.compile(r"^(?:你好|您好|谢谢(?:你)?|辛苦了|好的|不用谢|不客气|hi|hello|thanks|thank you)[！!。.,，\s]*$", re.I)


class Event(BaseModel):
    workspace_id: str | None = None
    source_session_id: str = Field(min_length=1, max_length=180)
    turn_id: str = Field(min_length=1, max_length=180)
    message_id: str = Field(min_length=1, max_length=180)
    role: Literal["user", "assistant"]
    seq: int = Field(ge=0, le=MAX_EVENT_SEQ)
    kind: Literal["delta", "final"]
    text: str = Field(default="", max_length=12000)


class NewConversation(BaseModel):
    workspace_id: str | None = None
    space_id: str | None = None
    title: str = Field(default="", max_length=180)
    provider: Literal["ollama", "deepseek"] = "ollama"


class ChatRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_MESSAGE_CHARS)
    provider: Literal["ollama", "deepseek"] | None = None
    capture: bool = False
    allow_cloud: bool = False


class PreviewRequest(BaseModel):
    text: str = Field(max_length=MAX_MESSAGE_CHARS)
    conversation_id: str | None = None


class ModelError(RuntimeError):
    """Public conversation failure message."""


def new_message(role: str, text: str, turn_id: str, *, message_id: str | None = None, status: str = "complete") -> dict:
    return {"id": message_id or new_id(), "turn_id": turn_id, "role": role, "text": text, "status": status, "created_at": now()}


def useful_passage(text: str) -> str:
    paragraphs = text.strip().split("\n\n")
    while paragraphs and SMALL_TALK.fullmatch(paragraphs[0].strip()):
        paragraphs.pop(0)
    while paragraphs and SMALL_TALK.fullmatch(paragraphs[-1].strip()):
        paragraphs.pop()
    return "\n\n".join(paragraphs)


def turn_capture(db, conversation: dict, turn_id: str, *, capture_token_id: str | None = None) -> dict | None:
    existing_id = (conversation.get("turn_imports") or {}).get(turn_id)
    workspace_id = conversation["workspace_id"]
    if existing_id:
        return row(db, "import", existing_id, workspace_id)
    messages = [message for message in conversation["messages"] if message["turn_id"] == turn_id]
    question = next((message for message in messages if message["role"] == "user"), None)
    answer = next((message for message in messages if message["role"] == "assistant"), None)
    if not question or not answer or answer["status"] != "complete":
        return None
    question_text = useful_passage(question["text"])
    answer_text = useful_passage(answer["text"])
    if not question_text or not answer_text:
        return None
    title = re.sub(r"\s+", " ", question_text)[:90]
    record = register_import(
        db, workspace_id, title=title, kind="conversation",
        text=f"## 问题\n\n{question_text}\n\n## 答复\n\n{answer_text}",
        source_metadata={
            "conversation_id": conversation["id"], "source_session_id": conversation.get("source_session_id") or conversation["id"],
            "turn_id": turn_id, "message_ids": [question["id"], answer["id"]], "provider": conversation["provider"],
        },
        capture_token_id=capture_token_id,
    )
    conversation["turn_imports"] = {**(conversation.get("turn_imports") or {}), turn_id: record["id"]}
    return record


def capture_status(record: dict | None) -> dict:
    if not record:
        return {"import_id": None, "draft_id": None, "status": "skipped"}
    return {"import_id": record["id"], "draft_id": record.get("draft_id"), "status": record["status"]}


def conversation_view(db, item: dict) -> dict:
    imports = item.get("turn_imports") or {}
    messages = []
    for message in item.get("messages", []):
        record = row(db, "import", imports.get(message["turn_id"]), item["workspace_id"]) if message["role"] == "assistant" else None
        messages.append(message | (capture_status(record) | {"status": message["status"]} if record else {}))
    return {key: value for key, value in item.items() if key != "turn_imports"} | {"messages": messages}


def stitch(events: list[dict], role: str) -> tuple[str, str] | None:
    selected = [event for event in events if event["role"] == role]
    final = next((event for event in selected if event["kind"] == "final"), None)
    if not final:
        return None
    fragments = sorted((event for event in selected if event["kind"] == "delta"), key=lambda event: event["seq"])
    if [event["seq"] for event in fragments] != list(range(final["seq"])):
        return None
    return final["message_id"], "".join(event["text"] for event in fragments)


@router.post("/conversations/events", status_code=202)
def capture_event(payload: Event, db: DB, user: CaptureUser):
    space_id = need_space(db, user, payload.workspace_id)["id"]
    connection_id = user.get("token_id") or user["id"]
    session_key = digest(json.dumps([space_id, connection_id, payload.source_session_id]))
    turn_key = digest(json.dumps([session_key, payload.turn_id]))
    event_id = digest(json.dumps([turn_key, payload.message_id, payload.seq]))
    lock(db, f"conversation:{session_key}")
    prior = row(db, "conversation_event", event_id, space_id)
    fields = payload.model_dump(exclude={"workspace_id"})
    events = [
        event for event in rows(db, "conversation_event", space_id)
        if event["connection_id"] == connection_id and event["source_session_id"] == payload.source_session_id and event["turn_id"] == payload.turn_id
    ]
    if prior and any(prior.get(key) != value for key, value in fields.items()):
        bad("同一对话分片的内容或完成状态已经变化。", 409)
    if not prior:
        for event in events:
            if event["message_id"] == payload.message_id and event["role"] != payload.role:
                bad("同一消息标识只允许一种角色。", 409)
            if event["role"] != payload.role:
                continue
            if event["message_id"] != payload.message_id:
                bad("同一轮的每种角色只允许一个消息标识。", 409)
            if event["kind"] == "final" and (payload.kind == "final" or payload.seq >= event["seq"]):
                bad("分片序号超出已登记的完成边界。", 409)
            if payload.kind == "final" and event["seq"] >= payload.seq:
                bad("完成序号应在已有分片之后。", 409)
        if payload.kind == "final" and payload.text:
            bad("完成事件仅登记边界，正文应在 delta 分片内。")
        if payload.kind == "delta" and (not payload.text or payload.seq >= MAX_EVENT_SEQ):
            bad("正文分片须非空且序号须小于 5000。")
        if sum(len(event["text"]) for event in events) + len(payload.text) > MAX_TURN_CHARS:
            bad("对话轮超过长度限制，请拆分后重试。", 413)
        events.append(add(db, "conversation_event", space_id, id=event_id, connection_id=connection_id, **fields))
    question = stitch(events, "user")
    answer = stitch(events, "assistant")
    if question is None or answer is None:
        return {"accepted": True, "complete": False, "import_id": None, "draft_id": None}

    conversation = row(db, "conversation", session_key, space_id)
    if not conversation:
        conversation = add(
            db, "conversation", space_id, id=session_key,
            title=re.sub(r"\s+", " ", question[1]).strip()[:90] or "导入对话",
            provider="external", source_session_id=payload.source_session_id, messages=[], turn_imports={},
        )
    if not any(item["turn_id"] == payload.turn_id for item in conversation["messages"]):
        conversation["messages"] += [
            new_message("user", question[1], payload.turn_id, message_id=question[0]),
            new_message("assistant", answer[1], payload.turn_id, message_id=answer[0]),
        ]
    captured = turn_capture(db, conversation, payload.turn_id, capture_token_id=user.get("token_id"))
    conversation["updated_at"] = now()
    put(db, "conversation", conversation)
    return {"accepted": True, "complete": True, "conversation_id": session_key, **capture_status(captured)}


@router.get("/conversations")
def conversations(
    db: DB, user: User, workspace_id: str | None = None, space_id: str | None = None,
    cursor: str | None = None, limit: int = 80,
):
    space_id = need_space(db, user, workspace_id or space_id)["id"]
    summaries = [
        {key: value for key, value in item.items() if key not in {"messages", "turn_imports"}}
        | {"message_count": len(item.get("messages", []))}
        for item in rows(db, "conversation", space_id)
    ]
    return list_results(summaries, cursor, max(1, min(200, limit)))


@router.post("/conversations", status_code=201)
def start_conversation(payload: NewConversation, request: Request, db: DB, user: User):
    workspace_id = need_space(db, user, payload.workspace_id or payload.space_id)["id"]
    return idem(db, request, user, "conversation.create", payload.model_dump() | {"workspace_id": workspace_id},
                lambda: add(db, "conversation", workspace_id, title=payload.title.strip() or "新对话",
                            provider=payload.provider, messages=[], turn_imports={}))


def chat_context(conversation: dict | None, text: str, *, cloud: bool) -> list[dict]:
    budget = 12000 if cloud else 60000
    clean = redact(text) if cloud else text
    selected = [{"role": "user", "content": clean[:budget]}]
    budget -= len(selected[0]["content"])
    history = conversation.get("messages", []) if conversation else []
    for user_message, answer in reversed(list(zip(history[::2], history[1::2]))[-8:]):
        if answer["status"] != "complete":
            continue
        question_text = redact(user_message["text"]) if cloud else user_message["text"]
        answer_text = redact(answer["text"]) if cloud else answer["text"]
        if len(question_text) + len(answer_text) > budget:
            break
        budget -= len(question_text) + len(answer_text)
        selected[0:0] = [{"role": "user", "content": question_text}, {"role": "assistant", "content": answer_text}]
    return selected


@router.post("/conversations/preview")
def preview_cloud(payload: PreviewRequest, db: DB, user: User):
    conversation = resource(db, user, "conversation", payload.conversation_id) if payload.conversation_id else None
    context = chat_context(conversation, payload.text, cloud=True)
    return {
        "provider": "DeepSeek", "configured": bool(os.environ.get("DEEPSEEK_API_KEY")),
        "enabled": bool(user.get("settings", {}).get("cloud_enabled")),
        "text": context[-1]["content"], "context": context[:-1],
        "data_categories": ["已脱敏的当前输入"] + (["已脱敏的近期完整对话"] if len(context) > 1 else []),
    }


@router.get("/conversations/{conversation_id}")
def get_conversation(conversation_id: str, db: DB, user: User):
    return conversation_view(db, resource(db, user, "conversation", conversation_id))


@router.post("/conversations/{conversation_id}/turns/{turn_id}/draft", status_code=202)
def draft_conversation_turn(conversation_id: str, turn_id: str, db: DB, user: User):
    lock(db, f"conversation:{conversation_id}")
    conversation = resource(db, user, "conversation", conversation_id)
    record = turn_capture(db, conversation, turn_id)
    if not record:
        bad("该轮没有可沉淀的完整问答。")
    put(db, "conversation", conversation)
    return capture_status(record)


def request_config(provider: str, messages: list[dict]) -> tuple[str, dict, dict]:
    if provider == "deepseek":
        key = os.environ.get("DEEPSEEK_API_KEY")
        if not key:
            bad("DeepSeek 尚未配置，请选择本机模型。", 503)
        return "https://api.deepseek.com/chat/completions", {"Authorization": f"Bearer {key}"}, {
            "model": os.environ.get("DEEPSEEK_MODEL", "deepseek-chat"),
            "stream": True, "messages": messages, "max_tokens": 3200,
        }
    url = setting("OLLAMA_URL", "OLLAMA_HOST") or "http://127.0.0.1:11434"
    if "://" not in url:
        url = f"http://{url}"
    return f"{url}/api/chat", {}, {
        "model": setting("OLLAMA_MODEL") or "qwen3:4b", "stream": True, "think": False,
        "messages": messages, "options": {"num_predict": 3200},
    }


async def model_stream(url: str, headers: dict, options: dict, *, cloud: bool):
    complete = False
    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=8, read=90, write=20, pool=8), trust_env=False) as client:
        async with client.stream("POST", url, headers=headers, json=options) as response:
            response.raise_for_status()
            async for line in response.aiter_lines():
                if not line.strip():
                    continue
                if cloud:
                    if not line.startswith("data:"):
                        continue
                    content = line[5:].strip()
                    if content == "[DONE]":
                        complete = True
                        break
                    event = json.loads(content)
                    choices = event.get("choices") or []
                    if event.get("error"):
                        raise ModelError("云端模型生成失败。")
                    token = (choices[0].get("delta") or {}).get("content") if choices else None
                else:
                    event = json.loads(line)
                    if event.get("error"):
                        raise ModelError("本机模型生成失败。")
                    token = (event.get("message") or {}).get("content")
                    complete = bool(event.get("done"))
                if isinstance(token, str) and token:
                    yield token
                if complete:
                    break
    if not complete:
        raise ModelError("模型连接中断，已保留接收的答复。")


def finish_chat(conversation_id: str, workspace_id: str, turn_id: str, text: str, complete: bool, capture: bool) -> tuple[dict | None, dict | None]:
    with SessionLocal.begin() as db:
        begin_write(db)
        lock(db, f"conversation:{conversation_id}")
        conversation = row(db, "conversation", conversation_id, workspace_id)
        if not conversation:
            return None, None
        for message in conversation["messages"]:
            if message["turn_id"] == turn_id and message["role"] == "assistant":
                message.update(text=text, status="complete" if complete else "incomplete")
                break
        record = turn_capture(db, conversation, turn_id) if complete and capture else None
        conversation["updated_at"] = now()
        put(db, "conversation", conversation)
        audit(db, workspace_id, "conversation.finished", conversation_id, turn_id=turn_id, complete=complete)
        return conversation_view(db, conversation), record


def ndjson(kind: str, **fields) -> str:
    return json.dumps({"kind": kind, **fields}, ensure_ascii=False) + "\n"


@router.post("/conversations/{conversation_id}/chat")
def chat(conversation_id: str, payload: ChatRequest, db: DB, user: User):
    lock(db, f"conversation:{conversation_id}")
    conversation = resource(db, user, "conversation", conversation_id)
    question = payload.text.strip()
    if not question:
        bad("请输入消息。")
    provider = payload.provider or conversation.get("provider", "ollama")
    cloud = provider == "deepseek"
    if cloud and not user.get("settings", {}).get("cloud_enabled"):
        bad("请先在设置中启用云端模型。", 403)
    if cloud and not payload.allow_cloud:
        bad("请先确认本次发送的脱敏内容。", 403)
    messages = chat_context(conversation, question, cloud=cloud)
    url, headers, config = request_config(provider, messages)
    turn_id = new_id()
    workspace_id = conversation["workspace_id"]
    conversation["messages"] += [
        new_message("user", question, turn_id),
        new_message("assistant", "", turn_id, status="incomplete"),
    ]
    if conversation["title"] == "新对话":
        conversation["title"] = re.sub(r"\s+", " ", question)[:90]
    conversation.update(provider="deepseek" if cloud else "ollama", updated_at=now())
    put(db, "conversation", conversation)
    db.commit()  # The response may outlive this request and must release its write lock.

    async def stream():
        parts = []
        size = 0
        failure = None
        complete = False
        try:
            async with asyncio.timeout(240):
                async for token in model_stream(url, headers, config, cloud=cloud):
                    size += len(token)
                    if size > MAX_RESPONSE_CHARS:
                        raise ModelError("答复超出长度限制，已保留先前内容。")
                    parts.append(token)
                    yield ndjson("delta", text=token)
            complete = bool("".join(parts).strip())
            if not complete:
                failure = "模型返回了空答复，可以重试。"
        except ModelError as error:
            failure = str(error)
        except (httpx.HTTPError, TimeoutError, ValueError):
            failure = "模型暂时不可用或响应超时，可以重试。"
        finally:
            # Also runs when the HTTP client cancels an active stream.
            item, captured = finish_chat(conversation_id, workspace_id, turn_id, "".join(parts), complete, payload.capture)
        if failure:
            yield ndjson("error", detail=failure, conversation=item)
        else:
            yield ndjson("done", conversation=item, **capture_status(captured))

    return StreamingResponse(stream(), media_type="application/x-ndjson",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
