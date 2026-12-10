"""Reproduce the binary document and OCR samples shipped with this project."""

import argparse
import io
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from docx import Document
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject as PDFDict, NameObject as Name


ROOT = Path(__file__).parent


def word_sample():
    document = Document()
    document.add_heading("中文预览验证", level=1)
    document.add_heading("诊断步骤", level=2)
    document.add_paragraph("用 fc-list 核对运行环境中的中文字体，再重新生成报表。")
    table = document.add_table(rows=2, cols=2)
    for row, values in zip(table.rows, [("检查项", "结果"), ("字体嵌入", "通过")]):
        for cell, value in zip(row.cells, values):
            cell.text = value
    document.save(ROOT / "import_word.docx")


def pdf_and_image_samples():
    image = Image.new("RGB", (850, 300), "white")
    drawing = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=38)
    drawing.text((30, 38), "OCR sample: report preview", fill="black", font=font)
    drawing.text((30, 111), "Install and verify CJK fonts.", fill="black", font=font)
    cjk_fonts = (
        Path(os.getenv("WINDIR", "C:/Windows")) / "Fonts" / "msyh.ttc",
        Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
    )
    for candidate in cjk_fonts:
        if candidate.is_file():
            drawing.text((30, 181), "中文报告字体核对", fill="black", font=ImageFont.truetype(str(candidate), 48))
            break
    image.save(ROOT / "import_image.png")

    scan = io.BytesIO()
    image.save(scan, format="PDF")
    scan.seek(0)
    scanned_page = PdfReader(scan).pages[0]
    writer = PdfWriter()
    page = writer.add_blank_page(width=612, height=792)
    page[Name("/Resources")] = PDFDict({
        Name("/Font"): PDFDict({
            Name("/F1"): PDFDict({
                Name("/Type"): Name("/Font"),
                Name("/Subtype"): Name("/Type1"),
                Name("/BaseFont"): Name("/Helvetica"),
            }),
        }),
    })
    data = DecodedStreamObject()
    data.set_data(b"BT /F1 14 Tf 50 740 Td (A report preview needs an embedded CJK font.) Tj ET")
    page[Name("/Contents")] = writer._add_object(data)
    writer.write(ROOT / "import_text.pdf")
    writer.add_page(scanned_page)
    writer.write(ROOT / "import_scan.pdf")


def legacy_sample():
    command = os.environ.get("SOFFICE_CMD") or shutil.which("soffice") or shutil.which("libreoffice")
    if not command:
        raise SystemExit("生成 .doc 需要 LibreOffice。可通过 SOFFICE_CMD 指定执行文件。")
    with tempfile.TemporaryDirectory(prefix="zhixu-fixture-") as directory:
        subprocess.run(
            [command, "-env:UserInstallation=" + Path(directory).as_uri(), "--headless", "--convert-to",
             "doc:MS Word 97", "--outdir", str(ROOT), str(ROOT / "import_word.docx")],
            timeout=45, check=True,
        )
    if not (ROOT / "import_word.doc").is_file():
        raise SystemExit("LibreOffice 未能生成 .doc 样例。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy", action="store_true", help="通过 LibreOffice 额外生成旧版 Word 样例")
    args = parser.parse_args()
    word_sample()
    pdf_and_image_samples()
    if args.legacy:
        legacy_sample()
