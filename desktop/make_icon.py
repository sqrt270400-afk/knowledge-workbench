"""Generate a multi-resolution Windows .ico matching 知序's soft-clay blurple brand."""

from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter


def build_icon(output: Path) -> None:
    size = 512
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))

    # Soft outer drop shadow
    shadow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    sdraw = ImageDraw.Draw(shadow)
    sdraw.rounded_rectangle((46, 54, size - 38, size - 30), radius=116, fill=(140, 152, 174, 155))
    shadow = shadow.filter(ImageFilter.GaussianBlur(18))
    img.alpha_composite(shadow)

    # Soft top-left highlight glow
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(glow)
    gdraw.rounded_rectangle((32, 32, size - 52, size - 52), radius=116, fill=(255, 255, 255, 195))
    glow = glow.filter(ImageFilter.GaussianBlur(14))
    img.alpha_composite(glow)

    # Soft-clay squircle body (#e0e5ec) with subtle inner rim
    body = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(body)
    bdraw.rounded_rectangle((42, 42, size - 42, size - 42), radius=112, fill=(224, 229, 236, 255))
    bdraw.rounded_rectangle((44, 44, size - 44, size - 44), radius=110, outline=(255, 255, 255, 190), width=4)
    img.alpha_composite(body)

    # Blurple knowledge-graph emblem (#6d5dfc -> #5946f6)
    draw = ImageDraw.Draw(img)
    accent = (109, 93, 252, 255)
    accent_deep = (89, 70, 246, 255)
    mint = (78, 205, 196, 255)

    # Coordinates for stylized inverted GitFork / 3-node graph mark
    top_left = (176, 178)
    top_right = (336, 178)
    bottom = (256, 344)
    mid = (256, 252)

    # Connecting smooth graph strokes
    draw.line([top_left, mid, bottom], fill=accent, width=24, joint="curve")
    draw.line([top_right, mid], fill=accent, width=24, joint="curve")

    # Nodes with crisp white inner highlight ring
    def orb(cx: int, cy: int, r: int, color: tuple[int, int, int, int]) -> None:
        draw.ellipse((cx - r - 6, cy - r - 6, cx + r + 6, cy + r + 6), fill=(255, 255, 255, 230))
        draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=color)
        draw.ellipse((cx - r // 2, cy - r // 2 - 2, cx - r // 8, cy - r // 8 - 2), fill=(255, 255, 255, 165))

    orb(top_left[0], top_left[1], 36, accent)
    orb(top_right[0], top_right[1], 36, mint)
    orb(bottom[0], bottom[1], 44, accent_deep)

    output.parent.mkdir(parents=True, exist_ok=True)
    img.save(
        output,
        format="ICO",
        sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (24, 24), (16, 16)],
    )
    print(f"Generated icon: {output}")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    build_icon(root / "desktop" / "zhixu.ico")
