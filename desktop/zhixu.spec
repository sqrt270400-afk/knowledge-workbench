# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller build spec for 知序 · 个人知识工作台 Windows 桌面软件."""

from pathlib import Path
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules, copy_metadata

ROOT = Path(SPECPATH).resolve().parent

datas = [
    (str(ROOT / "web" / "dist"), "web/dist"),
    (str(ROOT / "alembic.ini"), "."),
    (str(ROOT / "server" / "migrations"), "server/migrations"),
    (str(ROOT / "desktop" / "zhixu.ico"), "desktop"),
]
binaries = []
hiddenimports = [
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "sqlalchemy.dialects.sqlite",
    "sqlalchemy.sql.default_comparator",
    "alembic",
    "alembic.runtime.migration",
    "mako",
    "multipart",
    "python_multipart",
    "pypdf",
    "docx",
    "lxml",
    "bs4",
    "markdownify",
    "fsrs",
    "yaml",
    "PIL",
    "clr",
    "webview.platforms.edgechromium",
    "webview.platforms.winforms",
    *collect_submodules("server"),
]

for pkg in ("webview", "pythonnet", "clr_loader", "pypdfium2"):
    pkg_datas, pkg_bins, pkg_hidden = collect_all(pkg)
    datas += pkg_datas
    binaries += pkg_bins
    hiddenimports += pkg_hidden

datas += collect_data_files("tzdata")
datas += collect_data_files("certifi")
datas += copy_metadata("fsrs")

a = Analysis(
    [str(ROOT / "server" / "desktop.py")],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "playwright",
        "pytest",
        "tkinter",
        "matplotlib",
        "scipy",
        "numpy",
        "IPython",
    ],
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="知序",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=str(ROOT / "desktop" / "zhixu.ico"),
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="知序",
)
