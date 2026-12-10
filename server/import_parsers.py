"""Convert supported source formats to Markdown with original-source anchors."""

import csv
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path


MAX_UPLOAD_BYTES = 20 * 1024 * 1024
MAX_DOCUMENT_BYTES = 70 * 1024 * 1024
MAX_IMAGE_PIXELS = 24_000_000
MAX_PDF_PAGES = 100
MAX_BODY_CHARS = 500_000

CODE_TYPES = {
    ".c": "c", ".cpp": "cpp", ".cs": "csharp", ".css": "css",
    ".go": "go", ".h": "c", ".hpp": "cpp", ".java": "java",
    ".js": "javascript", ".json": "json", ".jsx": "jsx", ".kt": "kotlin",
    ".lua": "lua", ".ps1": "powershell", ".py": "python", ".rb": "ruby",
    ".rs": "rust", ".sh": "bash", ".sql": "sql", ".swift": "swift",
    ".toml": "toml", ".ts": "typescript", ".tsx": "tsx", ".xml": "xml",
    ".yaml": "yaml", ".yml": "yaml",
}
IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp"}
TEXT_TYPES = {".txt", ".md", ".markdown", ".html", ".htm", ".log", ".out"}
FILE_TYPES = set(CODE_TYPES) | IMAGE_TYPES | TEXT_TYPES | {".pdf", ".doc", ".docx"}
TEXT_KINDS = {"markdown", "rich_text", "code", "log", "conversation", "web"}


class ParseError(ValueError):
    """Source cannot be parsed without changing the source or environment."""


@dataclass
class Parsed:
    body_md: str
    anchors: list[dict] = field(default_factory=list)
    missing_fields: list[str] = field(default_factory=list)


def decode_text(data: bytes) -> str:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        encodings = ("utf-16",)
    elif b"\x00" in data:
        raise ParseError("文件包含二进制内容，请检查文件类型。")
    else:
        encodings = ("utf-8-sig", "gb18030")
    for encoding in encodings:
        try:
            return data.decode(encoding).replace("\r\n", "\n").replace("\r", "\n")
        except UnicodeDecodeError:
            continue
    raise ParseError("无法识别文本编码，请另存为 UTF-8 后导入。")


def markdown_anchors(text: str) -> list[dict]:
    """Identify headings and paragraph ranges without splitting fenced code."""
    anchors: list[dict] = []
    start = 1
    heading = ""
    fence = None
    in_paragraph = False
    for number, line in enumerate(text.splitlines(), start=1):
        marker = re.match(r"^\s{0,3}(`{3,}|~{3,})(.*)$", line)
        if marker:
            opening = marker[1]
            if fence and opening[0] == fence[0] and len(opening) >= len(fence) and not marker[2].strip():
                fence = None
            elif not fence:
                fence = opening
        title = re.match(r"^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$", line) if not fence else None
        if title or (not line.strip() and not fence):
            if in_paragraph:
                anchors.append({"anchor": f"line-{start}", "heading": heading, "line_start": start, "line_end": number - 1})
                in_paragraph = False
            if title:
                heading = title[1]
        if line.strip() and not in_paragraph:
            start = number
            in_paragraph = True
    if in_paragraph:
        anchors.append({"anchor": f"line-{start}", "heading": heading, "line_start": start, "line_end": len(text.splitlines())})
    return anchors


def fenced(text: str, language: str) -> str:
    language = language if re.fullmatch(r"[a-zA-Z0-9_+#.-]{0,40}", language) else ""
    fence = "`" * max(3, max((len(run) + 1 for run in re.findall(r"`+", text)), default=0))
    return f"{fence}{language}\n{text.rstrip()}\n{fence}"


def rich_text(text: str) -> str:
    from bs4 import BeautifulSoup
    from markdownify import markdownify

    document = BeautifulSoup(text, "html.parser")
    tree = document.body if document.body else document
    for tag in tree(["script", "iframe", "style", "object", "embed", "template", "noscript", "svg"]):
        tag.decompose()
    for tag in tree.find_all(["a", "img"]):
        key = "href" if tag.name == "a" else "src"
        url = str(tag.get(key, "")).strip()
        if tag.name == "img":
            # Web images load only from their original attachment, which avoids
            # remote requests when the Markdown preview is opened later.
            tag.replace_with(tag.get("alt", ""))
        elif not re.match(r"^(?:https?://|mailto:|#)", url, flags=re.IGNORECASE):
            tag.attrs.pop(key, None)
    return markdownify(str(tree), heading_style="ATX").strip()


def parse_text(text: str, kind: str, *, language: str = "", environment: str = "") -> Parsed:
    text = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        raise ParseError("资料正文为空。")
    if len(text) > MAX_BODY_CHARS:
        raise ParseError("文本超过 50 万字符，请拆分后导入。")
    if kind == "rich_text":
        text = rich_text(text)
    if kind in {"code", "log"}:
        if kind == "code" and not language:
            hint = re.match(r"^#![^\n]*\b(python\d*|bash|sh|node)\b", text)
            if hint:
                language = "javascript" if hint[1] == "node" else re.sub(r"\d+$", "", hint[1])
        prefix = f"**运行环境** {environment.strip()}\n\n" if environment.strip() else ""
        length = len(text.splitlines())
        missing = (["运行环境"] if not environment.strip() else []) + (["代码语言"] if kind == "code" and not language else [])
        return Parsed(
            prefix + fenced(text, language or ("text" if kind == "log" else "")),
            [{"anchor": "line-1", "line_start": 1, "line_end": length}],
            missing,
        )
    if not text.strip():
        raise ParseError("资料没有可导入的正文。")
    return Parsed(text, markdown_anchors(text))


def check_docx(data: bytes) -> None:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            members = archive.infolist()
            if len(members) > 4000 or sum(member.file_size for member in members) > MAX_DOCUMENT_BYTES:
                raise ParseError("Word 文件解包后超过大小限制。")
            if "word/document.xml" not in archive.namelist():
                raise ParseError("文件不是有效的 Word 文档。")
            if any(member.flag_bits & 1 for member in members):
                raise ParseError("请解除 Word 文件的加密后重试。")
    except zipfile.BadZipFile as exc:
        raise ParseError("Word 文件损坏或格式不正确。") from exc


def parse_docx(data: bytes) -> Parsed:
    from docx import Document
    from docx.table import Table

    check_docx(data)
    try:
        document = Document(io.BytesIO(data))
        parts = []
        anchors = []
        for index, item in enumerate(document.iter_inner_content(), start=1):
            if isinstance(item, Table):
                cells = [[cell.text.replace("|", r"\|").replace("\n", " ") for cell in row.cells] for row in item.rows]
                if not cells or not cells[0]:
                    continue
                divider = ["---"] * len(cells[0])
                parts.append("\n".join("| " + " | ".join(row) + " |" for row in [cells[0], divider, *cells[1:]]))
            else:
                paragraph = item.text.strip()
                if not paragraph:
                    continue
                style = item.style.name if item.style else ""
                heading = re.fullmatch(r"(?:Heading|标题)\s*([1-6])", style)
                if heading:
                    paragraph = "#" * int(heading[1]) + " " + paragraph
                elif style == "Title":
                    paragraph = "# " + paragraph
                elif style.startswith(("List Bullet", "项目符号")):
                    paragraph = "- " + paragraph
                elif style.startswith(("List Number", "编号")):
                    paragraph = "1. " + paragraph
                parts.append(paragraph)
            anchors.append({"anchor": f"paragraph-{index}", "paragraph": index})
        return Parsed("\n\n".join(parts), anchors)
    except Exception as exc:
        if isinstance(exc, ParseError):
            raise
        raise ParseError("无法读取 Word 内容，请在文字处理器中另存为 .docx 后重试。") from exc


def executable(env_key: str, *names: str) -> str | None:
    configured = os.environ.get(env_key)
    if configured:
        return configured
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    program_files = os.environ.get("ProgramFiles")
    if program_files and os.name == "nt":
        candidates = {"TESSERACT_CMD": Path("Tesseract-OCR/tesseract.exe"), "SOFFICE_CMD": Path("LibreOffice/program/soffice.com")}
        path = Path(program_files) / candidates[env_key]
        if path.is_file():
            return str(path)
    return None


def parse_doc(data: bytes) -> Parsed:
    command = executable("SOFFICE_CMD", "soffice", "libreoffice")
    if not command:
        raise ParseError("需要安装 LibreOffice 才能解析旧版 .doc。配置 SOFFICE_CMD 后可从原件重试。")
    if not data.startswith(bytes.fromhex("D0CF11E0A1B11AE1")):
        raise ParseError("文件不是有效的旧版 Word 文档。")
    with tempfile.TemporaryDirectory(prefix="pkm-convert-") as directory:
        work = Path(directory)
        source = work / "original.doc"
        source.write_bytes(data)
        target = work / "original.docx"
        try:
            subprocess.run(
                [command, "-env:UserInstallation=" + (work / "office-profile").as_uri(),
                 "--headless", "--convert-to", "docx", "--outdir", str(work), str(source)],
                capture_output=True, timeout=45, check=True,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ParseError("旧版 Word 转换失败或超过时间限制。") from exc
        if not target.is_file():
            raise ParseError("LibreOffice 未生成转换结果，请检查 Word 原件。")
        if target.stat().st_size > MAX_UPLOAD_BYTES:
            raise ParseError("转换得到的 Word 文件超过大小限制。")
        return parse_docx(target.read_bytes())


def ocr_image(image, *, timeout: float = 35) -> tuple[str, list[dict]]:
    command = executable("TESSERACT_CMD", "tesseract")
    if not command:
        raise ParseError("未找到 Tesseract，请安装后从原件重试。")
    if image.width * image.height > MAX_IMAGE_PIXELS:
        raise ParseError("图像分辨率过高，请缩小后导入。")
    data = io.BytesIO()
    image.convert("RGB").save(data, format="PNG")
    language = os.environ.get("OCR_LANGUAGES", "chi_sim+eng")
    try:
        result = subprocess.run(
            [command, "stdin", "stdout", "-l", language, "tsv"],
            input=data.getvalue(), capture_output=True, timeout=timeout, check=True,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
        )
    except subprocess.TimeoutExpired as exc:
        raise ParseError("OCR 超过时间限制，请拆分或缩小资料后重试。") from exc
    except (OSError, subprocess.CalledProcessError) as exc:
        raise ParseError(f"OCR 无法运行，请检查 Tesseract 和 {language} 语言包。") from exc

    lines: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
    rows = csv.DictReader(io.StringIO(result.stdout.decode("utf-8", errors="replace")), delimiter="\t", quoting=csv.QUOTE_NONE)
    for row in rows:
        if row.get("level") == "5" and (row.get("text") or "").strip():
            lines[(row["block_num"], row["par_num"], row["line_num"])].append(row)
    bounds = []
    for words in list(lines.values())[:3000]:
        left = min(int(word["left"]) for word in words)
        top = min(int(word["top"]) for word in words)
        right = max(int(word["left"]) + int(word["width"]) for word in words)
        bottom = max(int(word["top"]) + int(word["height"]) for word in words)
        bounds.append({
            "text": " ".join(word["text"] for word in words),
            "bbox": [
                round(left / image.width, 5), round(top / image.height, 5),
                round((right - left) / image.width, 5), round((bottom - top) / image.height, 5),
            ],
        })
    return "\n".join(line["text"] for line in bounds), bounds


def parse_image(data: bytes) -> Parsed:
    from PIL import Image, UnidentifiedImageError

    try:
        with Image.open(io.BytesIO(data)) as image:
            image_format = image.format
            if image_format not in {"PNG", "JPEG", "WEBP", "TIFF", "BMP"}:
                raise ParseError("不支持此图片编码。")
            if getattr(image, "n_frames", 1) > 20:
                raise ParseError("图片页数超过 20，请拆分后导入。")
            anchors = []
            parts = []
            for index in range(getattr(image, "n_frames", 1)):
                image.seek(index)
                text, bounds = ocr_image(image)
                if text:
                    parts.append(f"## 图像 {index + 1}\n\n{text}")
                anchors.append({"anchor": f"image-{index + 1}", "page": index + 1, "ocr": True, "regions": bounds})
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ParseError("图片损坏或分辨率超出限制。") from exc
    if not parts:
        raise ParseError("图片中未识别到文字，可尝试更清晰的原件。")
    return Parsed("\n\n".join(parts), anchors)


def parse_pdf(data: bytes) -> Parsed:
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError
    from pypdfium2 import PdfDocument

    parts = []
    anchors = []
    pdfium = None
    scan_count = 0
    total_chars = 0
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise ParseError("请解除 PDF 的加密后重试。")
        if len(reader.pages) > MAX_PDF_PAGES:
            raise ParseError(f"PDF 页数超过 {MAX_PDF_PAGES}，请拆分后导入。")
        for index, page in enumerate(reader.pages):
            page_number = index + 1
            content = page.get_contents()
            if content and len(content.get_data()) > MAX_DOCUMENT_BYTES:
                raise ParseError(f"PDF 第 {page_number} 页解码后超过大小限制。")
            text = (page.extract_text() or "").strip()
            regions = []
            scan = len(text) < 20 and len(page.images) > 0
            if scan:
                scan_count += 1
                if scan_count > 20:
                    raise ParseError("PDF 扫描页超过 20 页，请拆分后导入。")
                if pdfium is None:
                    pdfium = PdfDocument(data)
                render_page = pdfium[index]
                try:
                    width, height = render_page.get_size()
                    scale = min(2.6, (MAX_IMAGE_PIXELS / max(1, width * height)) ** 0.5 * 0.95)
                    image = render_page.render(scale=scale)
                    try:
                        scanned_text, regions = ocr_image(image.to_pil())
                        text = scanned_text or text
                    finally:
                        image.close()
                finally:
                    render_page.close()
            if text:
                total_chars += len(text)
                if total_chars > MAX_BODY_CHARS:
                    raise ParseError("PDF 正文超过 50 万字符，请拆分后导入。")
                prefix = "\n\n".join(parts)
                line_start = prefix.count("\n") + 3 if prefix else 1
                segment = f"## 第 {page_number} 页\n\n{text}"
                parts.append(segment)
                anchors.append({
                    "anchor": f"page-{page_number}", "page": page_number, "ocr": scan, "regions": regions,
                    "line_start": line_start, "line_end": line_start + segment.count("\n"),
                })
    except (PdfReadError, ValueError, RuntimeError) as exc:
        if isinstance(exc, ParseError):
            raise
        raise ParseError("无法读取 PDF 内容，请检查原件是否完整。") from exc
    finally:
        if pdfium is not None:
            pdfium.close()
    return Parsed("\n\n".join(parts), anchors)


def parse_file(filename: str, data: bytes, *, language: str = "", environment: str = "", kind_hint: str = "") -> Parsed:
    suffix = Path(filename).suffix.lower()
    if suffix not in FILE_TYPES:
        raise ParseError("不支持此文件格式。")
    if not data or len(data) > MAX_UPLOAD_BYTES:
        raise ParseError("文件须大于 0 字节，且不超过 20 MiB。")
    if suffix == ".docx":
        result = parse_docx(data)
    elif suffix == ".doc":
        result = parse_doc(data)
    elif suffix == ".pdf":
        result = parse_pdf(data)
    elif suffix in IMAGE_TYPES:
        result = parse_image(data)
    else:
        language = language or CODE_TYPES.get(suffix, "")
        inferred = "log" if suffix in {".log", ".out"} else "code" if language else "rich_text" if suffix in {".html", ".htm"} else "markdown"
        kind = kind_hint if kind_hint in TEXT_KINDS else inferred
        result = parse_text(decode_text(data), kind, language=language, environment=environment)
    if not result.body_md.strip():
        raise ParseError("文件没有可导入的正文。")
    if len(result.body_md) > MAX_BODY_CHARS:
        raise ParseError("解析正文超过 50 万字符，请拆分后导入。")
    return result


def parse_isolated(kind: str, data: bytes, *, filename: str = "", language: str = "", environment: str = "", kind_hint: str = "") -> Parsed:
    metadata = json.dumps({
        "kind": kind, "filename": filename, "language": language, "environment": environment, "kind_hint": kind_hint,
    }, ensure_ascii=False).encode("utf-8")
    try:
        result = subprocess.run(
            [sys.executable, "-m", "server.import_parsers"],
            input=metadata + b"\n" + data, capture_output=True, timeout=115, check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ParseError("解析超时，请拆分资料后重试。") from exc
    try:
        payload = json.loads(result.stdout)
    except ValueError as exc:
        raise ParseError("解析进程退出，可能已达到内存或文档大小限制。") from exc
    if "error" in payload:
        raise ParseError(payload["error"])
    return Parsed(**payload)


def child_main() -> None:
    if sys.platform.startswith("linux"):
        import resource

        resource.setrlimit(resource.RLIMIT_AS, (768 * 1024 * 1024, 768 * 1024 * 1024))
        resource.setrlimit(resource.RLIMIT_CPU, (100, 105))
    try:
        configuration = json.loads(sys.stdin.buffer.readline(20480))
        data = sys.stdin.buffer.read(MAX_UPLOAD_BYTES + 1)
        if len(data) > MAX_UPLOAD_BYTES:
            raise ParseError("文件超过 20 MiB。")
        kind = configuration["kind"]
        details = {"language": configuration["language"], "environment": configuration["environment"]}
        if kind == "file":
            result = parse_file(configuration["filename"], data, kind_hint=configuration["kind_hint"], **details)
        else:
            result = parse_text(decode_text(data), kind, **details)
        payload = {
            "body_md": result.body_md, "anchors": result.anchors[:5000], "missing_fields": result.missing_fields,
        }
    except ParseError as exc:
        payload = {"error": str(exc)}
    except Exception:
        payload = {"error": "解析器无法读取资料，请检查原件格式后重试。"}
    sys.stdout.buffer.write(json.dumps(payload, ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    child_main()
