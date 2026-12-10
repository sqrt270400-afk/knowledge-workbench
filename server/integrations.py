"""Optional local search, model and graph adapters."""

import base64
import json
import logging
import math
import os
import re
from functools import lru_cache
from pathlib import Path

import httpx


log = logging.getLogger(__name__)
SEARCH_INDEX = os.getenv("KNOWLEDGE_SEARCH_INDEX", "knowledge-chunks-v1")
GRAPH_NAMESPACE = os.getenv("KNOWLEDGE_GRAPH_NAMESPACE", "knowledge-workspace-v1")
VECTOR_DIMENSIONS = 384


def setting(*names):
    return next((os.environ[name].strip().rstrip("/") for name in names if os.getenv(name)), "")


def search_url():
    return setting("OPENSEARCH_URL", "OPEN_SEARCH_URL", "SEARCH_URL")


def graph_url():
    return setting("NEO4J_HTTP_URL", "NEO4J_URL", "GRAPH_URL")


def local_request(method, url, *, timeout=4, **kwargs):
    with httpx.Client(timeout=timeout, trust_env=False, follow_redirects=False) as client:
        return client.request(method, url, **kwargs)


def generate_local(prompt, *, system="", json_mode=False):
    url = setting("OLLAMA_URL", "OLLAMA_HOST")
    if not url:
        return None
    settings = {
        "model": setting("OLLAMA_MODEL") or "qwen3:4b",
        "prompt": prompt,
        "system": system,
        "stream": False,
        "think": False,
        "options": {"temperature": 0.1, "num_predict": 900},
    }
    if json_mode:
        settings["format"] = "json"
    try:
        response = local_request("POST", f"{url}/api/generate", json=settings, timeout=60)
        response.raise_for_status()
        answer = response.json().get("response")
        return answer.strip() if isinstance(answer, str) else None
    except (httpx.HTTPError, ValueError):
        log.info("本机生成服务不可用")
        return None


SECRET_FIELDS = re.compile(
    r"""(?ix)
    (?P<name>["']?(?:api[_ -]?key|access[_ -]?key|secret[_ -]?key|password|passwd|token|"""
    r"""authorization|密码|密钥|令牌)["']?\s*[:=]\s*)
    (?P<value>"[^"\r\n]*"|'[^'\r\n]*'|(?:bearer\s+|basic\s+)?[^\s,;}&]+)
    """
)
SENSITIVE_VALUES = (
    re.compile(r"-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?-----END [^-]+PRIVATE KEY-----"),
    re.compile(r"(?i)\b(?:sk-[a-z\d_-]{12,}|gh[pousr]_[a-z\d]{16,}|AKIA[A-Z\d]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b"),
    re.compile(r"(?i)\b[a-z\d._%+-]+@[a-z\d.-]+\.[a-z]{2,}\b"),
    re.compile(r"(?<!\d)(?:(?:\+?86)[- ]?)?1[3-9]\d{9}(?!\d)"),
    re.compile(r"(?<!\d)\d{17}[0-9Xx](?!\d)"),
)


def redact(text):
    sanitized = SECRET_FIELDS.sub(lambda match: f"{match['name']}[已脱敏]", text)
    for pattern in SENSITIVE_VALUES:
        sanitized = pattern.sub("[已脱敏]", sanitized)
    return sanitized


def open_search_auth():
    username = setting("OPENSEARCH_USER", "OPEN_SEARCH_USER")
    password = setting("OPENSEARCH_PASSWORD", "OPEN_SEARCH_PASSWORD")
    return (username, password) if username and password else None


def sync_open_search(workspace_id, note_id, version_id, title, tags, chunks):
    url = search_url()
    if not url:
        return
    auth = open_search_auth()
    index = f"{url}/{SEARCH_INDEX}"
    schema = {
        "mappings": {
            "properties": {
                "workspace_id": {"type": "keyword"},
                "note_id": {"type": "keyword"},
                "version_id": {"type": "keyword"},
                "chunk_id": {"type": "keyword"},
                "text": {"type": "text", "analyzer": "cjk"},
                "title": {"type": "text", "analyzer": "cjk"},
                "tags": {"type": "text", "analyzer": "cjk"},
                "exact": {"type": "wildcard"},
            },
        },
    }
    with httpx.Client(timeout=5, auth=auth, trust_env=False) as client:
        response = client.head(index)
        if response.status_code == 404:
            response = client.put(index, json=schema)
            if response.status_code != 400 or response.json().get("error", {}).get("type") != "resource_already_exists_exception":
                response.raise_for_status()
        else:
            response.raise_for_status()
        items = []
        for chunk in chunks:
            chunk_id = chunk.get("chunk_id") or chunk["id"]
            items.extend((
                json.dumps({"index": {"_index": SEARCH_INDEX, "_id": chunk_id}}),
                json.dumps({
                    "workspace_id": workspace_id, "note_id": note_id,
                    "version_id": version_id, "chunk_id": chunk_id, "title": title,
                    "text": chunk["text"], "tags": tags, "exact": chunk["text"].casefold(),
                }, ensure_ascii=False),
            ))
        if items:
            response = client.post(
                f"{url}/_bulk?refresh=wait_for",
                content=("\n".join(items) + "\n").encode(),
                headers={"Content-Type": "application/x-ndjson"},
            )
            response.raise_for_status()
            if response.json().get("errors"):
                raise RuntimeError("OpenSearch 片段写入失败")


def open_search_ranks(query, workspace_ids, chunk_ids, *, exact=False):
    url = search_url()
    if not url or not chunk_ids or len(chunk_ids) > 32768:
        return None
    exact_query = "*" + re.sub(r"([*?\\])", r"\\\1", query.casefold()) + "*"
    exact_match = {"wildcard": {"exact": {"value": exact_query, "boost": 4.0}}}
    lexical_match = {"multi_match": {"query": query, "fields": ["title^3", "tags^2", "text"]}}
    body = {
        "size": 30,
        "_source": ["chunk_id"],
        "query": {"bool": {
            "filter": [{"terms": {"workspace_id": workspace_ids}}, {"terms": {"chunk_id": chunk_ids}}],
            "should": [exact_match] if exact else [exact_match, lexical_match],
            "minimum_should_match": 1,
        }},
    }
    try:
        response = local_request("POST", f"{url}/{SEARCH_INDEX}/_search", json=body, auth=open_search_auth())
        response.raise_for_status()
        return [hit["_source"]["chunk_id"] for hit in response.json()["hits"]["hits"]]
    except (httpx.HTTPError, KeyError, ValueError):
        return None


@lru_cache(maxsize=2)
def embedding_model(path):
    if not Path(path).exists():
        return None
    from sentence_transformers import SentenceTransformer
    return SentenceTransformer(path, local_files_only=True)


@lru_cache(maxsize=2)
def reranker_model(path):
    if not Path(path).exists():
        return None
    from sentence_transformers import CrossEncoder
    return CrossEncoder(path, local_files_only=True)


def embedding_revision():
    return setting("KNOWLEDGE_E5_REVISION") or "intfloat/multilingual-e5-small"


def embeddings(texts, *, query=False):
    path = setting("KNOWLEDGE_E5_MODEL")
    if not path or not texts:
        return None
    try:
        model = embedding_model(path)
        if model is None:
            return None
        prefix = "query: " if query else "passage: "
        values = model.encode([f"{prefix}{text}" for text in texts], normalize_embeddings=True)
        if len(values) != len(texts) or any(
            len(vector) != VECTOR_DIMENSIONS or not all(math.isfinite(value) for value in vector)
            for vector in values
        ):
            return None
        return [[float(value) for value in vector] for vector in values]
    except (ImportError, OSError, ValueError, RuntimeError):
        log.info("E5 向量服务不可用")
        return None


def rerank(query, candidates):
    path = setting("KNOWLEDGE_RERANKER_MODEL")
    if not path or not candidates:
        return None
    try:
        model = reranker_model(path)
        if model is None:
            return None
        scores = model.predict([(query, text) for text in candidates])
        values = [float(score) for score in scores]
        return values if all(math.isfinite(score) for score in values) else None
    except (ImportError, OSError, ValueError, RuntimeError):
        log.info("重排序服务不可用")
        return None


def neo4j(statements):
    url = graph_url()
    if not url:
        return None
    auth = setting("NEO4J_AUTH")
    username = setting("NEO4J_USER") or "neo4j"
    password = setting("NEO4J_PASSWORD")
    if not password and "/" in auth:
        username, password = auth.split("/", 1)
    headers = {"Accept": "application/json"}
    if password:
        credentials = base64.b64encode(f"{username}:{password}".encode()).decode("ascii")
        headers["Authorization"] = f"Basic {credentials}"
    database = setting("NEO4J_DATABASE") or "neo4j"
    response = local_request(
        "POST", f"{url}/db/{database}/tx/commit",
        json={"statements": [{"statement": text, "parameters": params} for text, params in statements]},
        headers=headers,
        timeout=6,
    )
    response.raise_for_status()
    result = response.json()
    if result.get("errors"):
        raise RuntimeError("Neo4j 图谱投影失败")
    return result.get("results", [])


def sync_graph(workspace_id, nodes, edges):
    if not graph_url():
        return
    params = {"namespace": GRAPH_NAMESPACE, "workspace": workspace_id}
    neo4j([
        ("MATCH (n:KnowledgeNode {namespace:$namespace, workspace:$workspace}) "
         "DETACH DELETE n", params),
        ("UNWIND $nodes AS item "
         "CREATE (n:KnowledgeNode {namespace:$namespace, workspace:$workspace, id:item.id}) "
         "SET n.title=item.title, n.kind=item.type", {**params, "nodes": nodes}),
        ("UNWIND $edges AS item "
         "MATCH (a:KnowledgeNode {namespace:$namespace, workspace:$workspace, id:item.source}), "
         "(b:KnowledgeNode {namespace:$namespace, workspace:$workspace, id:item.target}) "
         "CREATE (a)-[:KNOWLEDGE_RELATION {id:item.id, kind:item.type}]->(b)",
         {**params, "edges": edges}),
    ])


def projected_graph_ids(workspace_id):
    if not graph_url():
        return None
    try:
        result = neo4j([(
            "MATCH (n:KnowledgeNode {namespace:$namespace, workspace:$workspace}) "
            "OPTIONAL MATCH (n)-[r:KNOWLEDGE_RELATION]->() RETURN n.id, collect(r.id)",
            {"namespace": GRAPH_NAMESPACE, "workspace": workspace_id},
        )])
        return [(entry["row"][0], entry["row"][1]) for entry in result[0]["data"]]
    except (httpx.HTTPError, RuntimeError, ValueError, KeyError, IndexError):
        return None
