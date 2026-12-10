"""Publish a local Obsidian directory into an initialized workbench."""

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from html.parser import HTMLParser
import json
from pathlib import Path, PurePosixPath
import posixpath
import re
from urllib.parse import quote, unquote, urlsplit

import yaml

from . import core as c
from .backup import FENCE, INLINE_CODE
from .capture import store_attachment

IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
FRONTMATTER = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", re.S)
METADATA_FIELD = re.compile(r"^(title|summary|tags):[ \t]*(.*)$", re.M)
LOCAL_MARKUP = re.compile(
    r"(?<!\\)(?P<wiki>!?\[\[[^\]\r\n]+\]\])"
    r"|(?<!\\)(?P<markdown>!?\[[^\]\r\n]*\]\((?:<[^>\r\n]+>|[^()\r\n]*(?:\([^()\r\n]*\)[^()\r\n]*)*)\))"
    r"|(?P<html><img\b[^>\r\n]+>)", re.I,
)


@dataclass(frozen=True)
class VaultNote:
    raw: bytes
    title: str
    summary: str
    tags: list[str]
    markdown: str


class ImageElement(HTMLParser):
    def __init__(self, value):
        super().__init__(convert_charrefs=True)
        self.attributes = {}
        self.feed(value)

    def handle_starttag(self, tag, attrs):
        if tag == "img":
            self.attributes = dict(attrs)


def read_metadata(value):
    try:
        result = yaml.safe_load(value)
    except yaml.YAMLError:
        # Some vault exporters write colons, quotes and Markdown directly in summary values.
        result = {}
        for field, raw in METADATA_FIELD.findall(value):
            try:
                parsed = yaml.safe_load(raw)
            except yaml.YAMLError:
                parsed = raw
            result[field] = parsed if field == "tags" or isinstance(parsed, str) else raw
    return result if isinstance(result, dict) else {}


def read_note(path):
    raw = path.read_bytes()
    markdown = raw.decode("utf-8-sig")
    front = FRONTMATTER.match(markdown)
    metadata = read_metadata(front[1]) if front else {}
    tags = metadata.get("tags") or []
    if isinstance(tags, str):
        tags = [tags]
    if not isinstance(tags, list):
        tags = []
    tags = list(dict.fromkeys(str(tag).strip()[:75] for tag in tags if str(tag).strip()))[:100]
    return VaultNote(raw, str(metadata.get("title") or path.stem).strip()[:240] or path.stem,
                     str(metadata.get("summary") or "").strip(),
                     tags, markdown[front.end():] if front else markdown)


def scan(root):
    files = {}
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root)
        if any(part.startswith(".") for part in relative.parts) or not path.is_file():
            continue
        if not path.resolve().is_relative_to(root) or path.suffix.casefold() not in IMAGE_TYPES | {".md"}:
            continue
        files[relative.as_posix()] = path
    return files


def rewrite_lines(markdown, replace):
    output = []
    fence = None
    for line in markdown.splitlines(keepends=True):
        marker = FENCE.match(line)
        if marker and fence is None:
            fence = marker[1]
        elif fence and marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence) and not marker[2].strip():
            fence = None
        elif fence is None and not line.startswith(("    ", "\t")):
            fragments, offset = [], 0
            for inline in INLINE_CODE.finditer(line):
                fragments.extend((LOCAL_MARKUP.sub(replace, line[offset:inline.start()]), inline[0]))
                offset = inline.end()
            fragments.append(LOCAL_MARKUP.sub(replace, line[offset:]))
            line = "".join(fragments)
        output.append(line)
    return "".join(output)


def markdown_label(value):
    return value.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")


class VaultImport:
    def __init__(self, root, files, notes):
        self.root = root
        self.files = files
        self.notes = notes
        self.files_by_name = defaultdict(list)
        self.names = {name.casefold(): name for name in files}
        for name in files:
            self.files_by_name[PurePosixPath(name).name.casefold()].append(name)

    def resolve(self, value, origin, suffix, *, relative_first=False):
        value = unquote(value).replace("\\", "/").removeprefix("/")
        if not value:
            return origin if suffix == ".md" else None
        variants = [value]
        if suffix and not value.casefold().endswith(suffix):
            variants.append(value + suffix)
        parent = posixpath.dirname(origin)
        for name in variants:
            candidates = [name, posixpath.join(parent, name)]
            if relative_first:
                candidates.reverse()
            if name.casefold().startswith(self.root.name.casefold() + "/"):
                candidates.append(name.split("/", 1)[1])
            for key in candidates:
                if found := self.names.get(posixpath.normpath(key).casefold()):
                    return found
        for name in variants:
            matches = self.files_by_name[PurePosixPath(name).name.casefold()]
            if len(matches) == 1:
                return matches[0]
        return None

    def run(self, db, space):
        workspace_id = space["id"]
        c.lock(db, f"folders:{workspace_id}")
        folder_ids = {(entry.get("parent_id"), entry["name"]): entry["id"] for entry in c.rows(db, "folder", workspace_id)}
        existing_notes = c.rows(db, "note", workspace_id)
        previous = {entry.get("source", {}).get("vault_path"): entry for entry in existing_notes}
        existing_ids = {entry["id"] for entry in existing_notes}
        note_ids = {}
        for name in self.notes:
            existing = previous.get(f"{self.root.name}/{name}")
            note_ids[name] = existing["id"] if existing else c.new_id()
        known_ids = existing_ids | set(note_ids.values())
        stored_attachments = {entry["sha256"]: entry["id"] for entry in c.rows(db, "attachment", workspace_id)}
        images = {}
        report = Counter()

        def folder(parent_id, name):
            key = parent_id, name
            if key not in folder_ids:
                entry = c.add(db, "folder", workspace_id, name=name, parent_id=parent_id)
                folder_ids[key] = entry["id"]
                report["folders_created"] += 1
            return folder_ids[key]

        def attach(filename, data):
            digest = c.digest(data)
            if digest not in stored_attachments:
                item = store_attachment(db, workspace_id, filename, data, digest)
                stored_attachments[digest] = item["id"]
                report["attachments_created"] += 1
            return stored_attachments[digest]

        root_id = folder(None, self.root.name)
        for name, note in self.notes.items():
            relative = PurePosixPath(name)
            path = f"{self.root.name}/{name}"
            prior = previous.get(path)
            raw_hash = c.digest(note.raw)
            if prior and c.vault_snapshot(prior) != prior["source"].get("vault_snapshot"):
                report["edited_preserved"] += 1
                continue
            linked = {}
            embedded = {}

            def rewrite(match):
                original = match[0]
                if match["wiki"]:
                    image = original.startswith("!")
                    target, _, shown = original[3 if image else 2:-2].partition("|")
                    destination, _, fragment = target.strip().partition("#")
                elif match["html"]:
                    attributes = ImageElement(original).attributes
                    destination, fragment = attributes.get("src") or "", ""
                    image, shown = True, attributes.get("alt") or ""
                else:
                    image = original.startswith("!")
                    start = 2 if image else 1
                    shown, value = original[start:-1].split("](", 1)
                    value = value.strip().removeprefix("<").removesuffix(">")
                    destination, _, fragment = value.partition("#")
                    if not destination:
                        return original
                try:
                    url = urlsplit(destination)
                except ValueError:
                    return original
                if url.scheme or url.netloc:
                    return original
                found = self.resolve(destination, name, None if image else ".md", relative_first=not match["wiki"])
                if image and found and self.files[found].suffix.casefold() in IMAGE_TYPES:
                    if found not in images:
                        image_path = self.files[found]
                        images[found] = attach(image_path.name, image_path.read_bytes())
                    attachment_id = images[found]
                    embedded[attachment_id] = None
                    alt = markdown_label(shown or PurePosixPath(found).stem)
                    report["image_links_resolved"] += 1
                    return f"![{alt}](/api/v1/attachments/{attachment_id}?inline=1)"
                if not image and found in self.notes:
                    note_id = note_ids[found]
                    if found != name:
                        linked[note_id] = None
                    label = markdown_label(shown or self.notes[found].title)
                    anchor = "#" + quote(unquote(fragment), safe="") if fragment else ""
                    report["note_links_resolved"] += 1
                    return f"[{label}](/notes/{note_id}{anchor})"
                if match["wiki"] or image:
                    report["unresolved_images" if image else "unresolved_notes"] += 1
                return original

            body = rewrite_lines(note.markdown, rewrite)
            folder_id = root_id
            for parent in relative.parts[:-1]:
                folder_id = folder(folder_id, parent)
            summary = note.summary or re.sub(r"\s+", " ", body).strip()[:180]
            payload = {
                "title": note.title, "body_md": body, "summary": summary, "tags": note.tags,
                "links": list(linked)[:500], "folder_id": folder_id,
            }
            if prior and raw_hash == prior["source"].get("vault_hash") and c.vault_snapshot(payload) == c.vault_snapshot(prior):
                report["unchanged"] += 1
                continue
            original_id = attach(relative.name, note.raw)
            payload.update(source_type="file", source={
                "kind": "file", "filename": relative.name, "vault_path": path,
                "attachment_id": original_id, "attachment_ids": list(embedded),
                "sha256": raw_hash, "vault_hash": raw_hash, "vault_snapshot": c.vault_snapshot(payload),
            })
            c.publish(db, workspace_id, payload, prior, note_id=note_ids[name], known_note_ids=known_ids)
            report["updated" if prior else "created"] += 1

        entry = next((name for name in self.notes if "/" not in name and PurePosixPath(name).stem.casefold() in {"欢迎", "readme", "index"}), None)
        if entry is None:
            entry = next(iter(self.notes))
        workspace = {**space, "library_root_id": root_id, "library_home_note_id": note_ids[entry]}
        if workspace != space:
            c.put(db, "workspace", workspace)
        report["markdown_files"] = len(self.notes)
        report["image_files_used"] = len(images)
        return dict(report)


def import_vault(path, workspace_id=None):
    root = Path(path).resolve(strict=True)
    if not root.is_dir():
        raise ValueError("导入路径必须是目录。")
    files = scan(root)
    notes = {name: read_note(path) for name, path in files.items() if path.suffix.casefold() == ".md"}
    if not notes:
        raise ValueError("目录中没有 Markdown 笔记。")
    with c.SessionLocal.begin() as db:
        c.begin_write(db)
        c.lock(db, "vault.import")
        spaces = c.rows(db, "workspace")
        candidates = [space for space in spaces
                      if (space["id"] == workspace_id if workspace_id else space["kind"] == "personal")]
        if len(candidates) != 1:
            raise ValueError("请先在工作台完成初始化，或用 --workspace-id 指定唯一的目标空间。")
        return VaultImport(root, files, notes).run(db, candidates[0])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--workspace-id")
    args = parser.parse_args()
    try:
        report = import_vault(args.directory, args.workspace_id)
    except (OSError, ValueError, yaml.YAMLError) as exc:
        parser.exit(1, f"导入失败（{type(exc).__name__}）。请检查目录、文件编码和目标空间。\n")
    print(json.dumps(report, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
