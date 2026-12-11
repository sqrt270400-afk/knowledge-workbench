"""Exercise the built workbench in Chromium at the specified viewport widths."""

from io import BytesIO
import os
from pathlib import Path
import socket
import threading
import tempfile
import time
from urllib.request import urlopen

from PIL import Image, ImageChops, ImageFilter
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]


def available_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_ready(url, thread):
    for _ in range(100):
        if not thread.is_alive():
            raise RuntimeError("The workbench stopped during startup.")
        try:
            with urlopen(url + "/api/v1/health/ready", timeout=1) as response:
                if response.status == 200:
                    return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError("The workbench did not become ready.")


def start_account(page, url):
    page.goto(url)
    expect(page.get_by_role("heading", name="创建本机知识库")).to_be_visible()
    page.get_by_label("用户名").fill("browser-demo")
    page.get_by_label("密码", exact=False).fill("browser-demo-password")
    page.get_by_role("button", name="继续", exact=True).click()
    expect(page.get_by_text("业务数据库", exact=True)).to_be_visible()
    page.get_by_role("button", name="继续", exact=True).click()
    page.get_by_role("button", name="创建并进入").click()
    expect(page.get_by_role("heading", name="知识图谱", exact=True)).to_be_visible()
    expect(page.locator("canvas").first).to_be_visible()


def assert_fits(page, width):
    overflowing = page.evaluate("""() => {
        const containers = [document.documentElement, ...document.querySelectorAll('main')];
        return containers.filter(node => node.scrollWidth > node.clientWidth + 1)
            .map(node => `${node.tagName}: ${node.scrollWidth}px content in ${node.clientWidth}px`);
    }""")
    assert not overflowing, f"Horizontal overflow at {width}px on {page.url}: {overflowing}"


def neumorphism_checks(page, url):
    page.goto(url)
    search = page.locator(".top-search")
    create = page.get_by_role("button", name="新建与导入")
    expect(search).to_be_visible()
    expected_base = "rgb(224, 229, 236)"

    def style(element, key):
        return element.evaluate("(element, key) => getComputedStyle(element)[key]", key)

    def has_shadow(node, recessed, distance, blur):
        shadow = style(node, "boxShadow")
        assert ("inset" in shadow) == recessed, shadow
        assert f"{distance}px {distance}px {blur}px" in shadow, shadow
        assert f"-{distance}px -{distance}px {blur}px" in shadow, shadow

    assert style(page.locator("body"), "backgroundColor") in (expected_base, "rgba(0, 0, 0, 0)")
    assert style(page.locator(".workbench"), "backgroundColor") in (expected_base, "rgba(0, 0, 0, 0)")
    for element in (page.locator(".topbar"), search, create):
        assert style(element, "backgroundColor") == expected_base
    assert style(create, "borderTopStyle") == "none"
    assert style(create, "borderTopLeftRadius") == "16px"
    has_shadow(create, recessed=False, distance=4, blur=10)
    has_shadow(search, recessed=True, distance=3, blur=8)
    page.keyboard.press("Control+k")
    expect(page.get_by_role("textbox", name="全局搜索")).to_be_focused()
    assert style(search, "outlineStyle") == "solid"
    assert style(search, "outlineColor") == "rgb(109, 93, 252)"

    depth = page.get_by_role("combobox", name="邻域深度")
    expect(depth).to_have_value("1")
    assert style(depth, "borderTopLeftRadius") == "16px"
    if page.evaluate("CSS.supports('appearance', 'base-select')"):
        assert style(depth, "appearance") == "base-select"
        depth.focus()
        page.keyboard.press("Space")
        expect(page.locator("select:open")).to_have_count(1)
        assert depth.evaluate("element => getComputedStyle(element, '::picker(select)').borderRadius") == "16px"
        page.keyboard.press("ArrowDown")
        page.keyboard.press("Enter")
        expect(depth).to_have_value("2")
        expect(page.locator("select:open")).to_have_count(0)
        depth.press("Space")
        expect(page.locator("select:open")).to_have_count(1)
        page.keyboard.press("Escape")
        expect(page.locator("select:open")).to_have_count(0)
        expect(depth).to_be_focused()
        expect(depth).to_have_value("2")
        depth.select_option("1")

    create.click()
    expect(page.locator(".dropdown").get_by_role("link", name="导入资料")).to_be_visible()
    page.keyboard.press("Escape")
    expect(create).to_be_focused()
    expect(create).to_have_attribute("aria-expanded", "false")

    page.goto(url + "/projects")
    card = page.locator(".project-card").first
    expect(card).to_be_visible()
    assert style(card, "backgroundColor") == expected_base
    assert style(card, "borderTopStyle") == "none"
    assert style(card, "borderTopLeftRadius") == "24px"
    has_shadow(card, recessed=False, distance=4, blur=10)

    page.goto(url + "/settings")
    toggle = page.get_by_role("checkbox", name="减少动态效果", exact=False)
    expect(toggle).to_be_visible()
    assert style(toggle, "height") == "32px"
    has_shadow(toggle, recessed=True, distance=3, blur=8)
    page.keyboard.press("Tab")
    toggle.focus()
    page.keyboard.press("Space")
    expect(toggle).to_be_checked()
    assert toggle.evaluate("element => getComputedStyle(element, '::before').backgroundColor") == "rgb(109, 93, 252)"
    page.keyboard.press("Space")
    expect(toggle).not_to_be_checked()
    print("Shallow elevation, native select keyboard controls, menus, focus and keyboard toggle passed.")


def responsive_page_checks(browser, url, state, errors):
    pages = (
        ("/library", "知识库", "link", "容器中文字体配置"),
        ("/notes/new", "新建笔记", "button", "保存笔记"),
        ("/imports", "采集中心", "button", "提交采集"),
        ("/projects", "项目", "link", "文档预览服务"),
        ("/review", "复习", "link", "开始复习"),
        ("/settings/data", "数据与恢复", "button", "预检备份"),
    )
    for width in (320, 390, 768, 1024, 1440):
        with browser.new_context(viewport={"width": width, "height": 860},
                                 storage_state=state, reduced_motion="reduce", has_touch=width <= 390) as context:
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            for path, title, role, name in pages:
                page.goto(url + path)
                main = page.get_by_role("main")
                expect(main.get_by_role("heading", name=title, level=1, exact=True)).to_be_visible()
                control = main.get_by_role(role, name=name)
                expect(control).to_be_visible()
                assert_fits(page, width)
                box = control.bounding_box()
                assert box and 0 <= box["x"] and box["x"] + box["width"] <= width + 1, (
                    f"{name} extends past {width}px on {path}: {box}"
                )
            print(f"{width}px: library, editor, import, projects, review and backup fit")


def observe_route_motion(page, expected):
    expect(page.locator(".workbench")).to_have_attribute("data-motion", expected)
    route_surface = page.locator("[data-route-motion]")
    expect(route_surface).to_be_attached()
    page.evaluate("""() => {
        const selector = '[data-route-motion]';
        const initialRoute = document.querySelector(selector);
        const property = /(?:^|;)\\s*(?:translate|transform|opacity)\\s*:/;
        window.routeMotion = { changedAt: null, animated: false };
        new MutationObserver(records => {
            const route = document.querySelector(selector);
            if (!route || route === initialRoute) return;
            window.routeMotion.changedAt ??= performance.now();
            if (property.test(route.getAttribute('style') || '') || records.some(record =>
                record.target === route && property.test(record.oldValue || '')
            )) window.routeMotion.animated = true;
        }).observe(document.body, {
            childList: true, subtree: true, attributes: true,
            attributeOldValue: true, attributeFilter: ['style'],
        });
    }""")
    page.get_by_role("navigation").get_by_role("link", name="采集中心", exact=True).click()
    expect(page.get_by_role("heading", name="采集中心", level=1)).to_be_visible()
    if expected == "full":
        page.wait_for_function("() => window.routeMotion.animated", timeout=3_000)
    else:
        page.wait_for_function(
            "() => window.routeMotion.changedAt !== null && performance.now() - window.routeMotion.changedAt >= 300",
            timeout=3_000,
        )
        assert not page.evaluate("window.routeMotion.animated"), "Reduced-motion navigation ran a route tween"
    expect(route_surface).to_have_css("opacity", "1")
    expect(route_surface).to_have_css("transform", "none")


def motion_checks(browser, url, state, errors):
    for preference, expected in (("no-preference", "full"), ("reduce", "reduced")):
        with browser.new_context(viewport={"width": 1440, "height": 860},
                                 storage_state=state, reduced_motion=preference) as context:
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(url + "/library")
            observe_route_motion(page, expected)

    with browser.new_context(viewport={"width": 1440, "height": 860},
                             storage_state=state, reduced_motion="no-preference") as context:
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(url + "/settings")
        expect(page.locator(".workbench")).to_have_attribute("data-motion", "full")
        try:
            page.get_by_role("checkbox", name="减少动态效果", exact=False).check()
            page.get_by_role("button", name="保存设置", exact=True).click()
            observe_route_motion(page, "reduced")
        finally:
            assert page.request.patch(url + "/api/v1/settings", data={"reduced_motion": False}).ok
    print("Navigation motion respects the operating system and the workbench preference.")


def project_capture_and_review(page, url):
    page.goto(url + "/projects")
    page.get_by_role("link", name="文档预览服务", exact=False).click()
    expect(page.locator(".page-heading").get_by_role("heading", name="文档预览服务")).to_be_visible()
    page.locator(".page-heading").get_by_role("link", name="导入资料").click()
    expect(page.locator(".page-heading").get_by_text("文档预览服务 · 导入资料并审阅入库")).to_be_visible()
    page.get_by_role("button", name="粘贴文本").click()
    page.get_by_label("资料标题").fill("项目内采集验收")
    page.get_by_label("资料正文").fill("容器预览项目里的新资料，标记 project_capture_probe。")
    page.get_by_role("button", name="提交采集").click()
    expect(page.get_by_text("项目内采集验收 已加入解析队列。")).to_be_visible()
    page.get_by_role("button", name="项目内采集验收", exact=False).click()
    page.get_by_role("dialog").get_by_role("link", name="审阅草稿").click(timeout=15000)
    page.get_by_role("button", name="确认入库").click()
    page.wait_for_url("**/notes/*")
    heading = page.locator(".page-heading")
    expect(heading.get_by_role("heading", name="项目内采集验收")).to_be_visible()
    expect(heading.get_by_text("文档预览服务", exact=False)).to_be_visible()

    spaces = page.request.get(url + "/api/v1/session").json()["workspaces"]
    personal = next(space["id"] for space in spaces if space["kind"] == "personal")
    page.goto(url + "/review?workspace_id=" + personal)
    page.get_by_role("link", name="开始复习").click()
    page.get_by_role("button", name="显示答案").click()
    page.get_by_role("button", name="良好").click()
    expect(page.get_by_text("第 2 张 / 共 2 张")).to_be_visible()
    print("Browser project capture and FSRS review passed.")


def encrypted_backup(page, url):
    passphrase = "browser-only-key"
    page.goto(url + "/settings/data")
    page.get_by_label("使用密码在本设备加密").check()
    page.get_by_label("加密密码", exact=True).fill(passphrase)
    page.get_by_label("确认密码", exact=True).fill(passphrase)
    page.get_by_role("button", name="生成导出包", exact=True).click()
    expect(page.get_by_text("备份包已准备好。")).to_be_visible()
    with tempfile.TemporaryDirectory(prefix="zhixu-browser-backup-") as directory:
        with page.expect_download() as downloaded:
            page.get_by_role("button", name="加密并下载").click()
        encrypted_path = Path(directory) / "backup.zhixu"
        downloaded.value.save_as(encrypted_path)
        payload = encrypted_path.read_bytes()
        assert payload.startswith(b"ZHIXU-BACKUP-1\n")
        assert b"browser_probe_721" not in payload

        error = page.get_by_role("alert").filter(has_text="密码错误或加密备份已损坏")
        package = page.get_by_label("选择备份文件")
        package.set_input_files(encrypted_path)
        page.get_by_label("解密密码").fill("incorrect-password")
        page.get_by_role("button", name="预检备份").click()
        expect(error).to_be_visible()

        damaged = Path(directory) / "damaged.zhixu"
        damaged.write_bytes(payload[:-1] + bytes([payload[-1] ^ 1]))
        package.set_input_files(damaged)
        page.get_by_label("解密密码").fill(passphrase)
        page.get_by_role("button", name="预检备份").click()
        expect(error).to_be_visible()

        package.set_input_files(encrypted_path)
        page.get_by_label("解密密码").fill(passphrase)
        page.get_by_role("button", name="预检备份").click()
        expect(page.get_by_role("heading", name="恢复预检")).to_be_visible()
        confirm = page.get_by_role("button", name="确认恢复")
        confirm.click()
        dialog = page.get_by_role("dialog", name="确认写入恢复数据")
        expect(dialog).to_be_visible()
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        expect(confirm).to_be_focused()
        confirm.click()
        dialog.get_by_role("button", name="确认恢复").click()
        expect(page.get_by_text("备份已恢复，索引更新可在后台任务中查看。")).to_be_visible()
    print("Encrypted backup: browser encryption, wrong password, tamper rejection, preview and restore passed.")


def assert_3d_only_mode(page):
    expect(page.get_by_role("button", name="2D", exact=True)).to_have_count(0)
    modes = page.locator(".graph-toolbar-modes")
    expect(modes).to_be_visible()
    expect(modes.get_by_role("button")).to_have_count(2)
    expect(modes.get_by_role("button", name="3D", exact=True)).to_be_visible()
    expect(modes.get_by_role("button", name="列表", exact=True)).to_be_visible()
    assert "2D" not in modes.inner_text(), f"Unexpected 2D option in toolbar modes: {modes.inner_text()}"


def assert_3d_canvas_or_fallback(page, timeout=15_000):
    fallback = page.get_by_text("3D 画布不可用，已切换到列表。", exact=True)
    webgl_canvas = page.locator("canvas[data-engine]")
    expect(webgl_canvas.or_(fallback)).to_be_visible(timeout=timeout)
    if webgl_canvas.is_visible():
        expect(page.get_by_role("button", name="3D", exact=True)).to_have_attribute("aria-pressed", "true")
        return webgl_canvas
    expect(page.get_by_role("button", name="列表", exact=True)).to_have_attribute("aria-pressed", "true")
    return None


def assert_zoom_tools_fit(page, width, height):
    footer_box = page.locator(".graph-footer").bounding_box()
    assert footer_box is not None, "Missing .graph-footer bounding box"
    boxes = []
    for name in ("缩小", "放大", "适应窗口", "重置视角"):
        button = page.get_by_role("button", name=name, exact=True)
        expect(button).to_be_visible()
        expect(button).to_be_in_viewport(ratio=1)
        box = button.bounding_box()
        assert box is not None, f"Missing bounding box for zoom button {name}"
        assert box["x"] >= -0.5 and box["y"] >= -0.5, f"Zoom button {name} clipped at top/left: {box}"
        assert box["x"] + box["width"] <= width + 0.5, f"Zoom button {name} overflows {width}px: {box}"
        assert box["y"] + box["height"] <= height + 0.5, f"Zoom button {name} overflows {height}px: {box}"
        overlaps_footer = (
            box["x"] < footer_box["x"] + footer_box["width"] - 1
            and box["x"] + box["width"] > footer_box["x"] + 1
            and box["y"] < footer_box["y"] + footer_box["height"] - 1
            and box["y"] + box["height"] > footer_box["y"] + 1
        )
        assert not overlaps_footer, f"Zoom button {name} ({box}) overlaps .graph-footer ({footer_box})"
        for prev_name, prev in boxes:
            overlaps_prev = (
                box["x"] < prev["x"] + prev["width"] - 1
                and box["x"] + box["width"] > prev["x"] + 1
                and box["y"] < prev["y"] + prev["height"] - 1
                and box["y"] + box["height"] > prev["y"] + 1
            )
            assert not overlaps_prev, f"Zoom buttons {prev_name} ({prev}) and {name} ({box}) overlap"
        boxes.append((name, box))


def canvas_image(canvas):
    return Image.open(BytesIO(canvas.screenshot())).convert("RGB")


def canvas_change_ratio(before, after, channel_threshold=12):
    diff = ImageChops.difference(before, after)
    changed = sum(1 for red, green, blue in diff.getdata() if max(red, green, blue) > channel_threshold)
    return changed / max(1, before.width * before.height)


def canvas_changed(before, after, min_changed_ratio=0.002, channel_threshold=12):
    return canvas_change_ratio(before, after, channel_threshold) >= min_changed_ratio


def sphere_position(canvas, near=None):
    screenshot = canvas_image(canvas)
    width_px, height_px = screenshot.size
    raw_pixels = list(screenshot.getdata())

    def find_components(strict):
        # Isolate the PBR + ACESFilmic #6d5dfc focus sphere from neutral nodes and softer #9d92f0 neighbours.
        mask = Image.new("L", (width_px, height_px))
        if strict:
            mask.putdata([
                255 if (
                    30 <= red <= 170
                    and blue >= 130
                    and blue - red >= 85
                    and blue - green >= 95
                    and blue >= red * 1.65
                ) else 0
                for red, green, blue in raw_pixels
            ])
        else:
            mask.putdata([
                255 if (
                    30 <= red <= 175
                    and blue >= 120
                    and blue - red >= 60
                    and blue - green >= 70
                ) else 0
                for red, green, blue in raw_pixels
            ])
        # Erode the highlight mask to exclude one-pixel links lit up during dragging or selection.
        mask = mask.filter(ImageFilter.MinFilter(3))
        points = {
            (index % width_px, index // width_px)
            for index, value in enumerate(mask.getdata())
            if value
        }
        if not points:
            return []

        components = []
        unvisited = set(points)
        while unvisited:
            seed = unvisited.pop()
            stack = [seed]
            component = []
            while stack:
                px, py = stack.pop()
                component.append((px, py))
                for dx in (-2, -1, 0, 1, 2):
                    for dy in (-2, -1, 0, 1, 2):
                        if dx == 0 and dy == 0:
                            continue
                        neighbour = (px + dx, py + dy)
                        if neighbour in unvisited:
                            unvisited.remove(neighbour)
                            stack.append(neighbour)
            components.append(component)
        return components

    components = find_components(strict=True)
    if not components:
        components = find_components(strict=False)
    if not components:
        return None

    box = canvas.bounding_box()
    candidates = []
    for component in components:
        cx = box["x"] + sum(px + 0.5 for px, _ in component) / len(component) * box["width"] / width_px
        cy = box["y"] + sum(py + 0.5 for _, py in component) / len(component) * box["height"] / height_px
        chroma_mass = sum(
            raw_pixels[py * width_px + px][2] - raw_pixels[py * width_px + px][0]
            for px, py in component
        )
        candidates.append((cx, cy, len(component), chroma_mass))

    if near is not None:
        nx, ny = near
        nearby = [item for item in candidates if abs(item[0] - nx) <= 45 and abs(item[1] - ny) <= 45]
        if nearby:
            best = max(nearby, key=lambda item: (item[3], item[2]))
            return best[0], best[1]
        best = min(candidates, key=lambda item: (item[0] - nx) ** 2 + (item[1] - ny) ** 2)
        return best[0], best[1]

    best = max(candidates, key=lambda item: (item[3], item[2]))
    return best[0], best[1]


def graph_camera_checks(page, canvas):
    box = canvas.bounding_box()
    assert box is not None
    tooltip = page.locator(".float-tooltip-kap")
    for _ in range(10):
        if sphere_position(canvas) is not None:
            break
        page.wait_for_timeout(150)
    else:
        raise AssertionError("3D WebGL scene did not render the focus sphere before camera checks.")

    # Drag on empty canvas space to orbit the 3D camera.
    orbit_start_x = box["x"] + 18
    orbit_start_y = box["y"] + 18
    page.mouse.move(orbit_start_x, orbit_start_y)
    expect(tooltip).to_be_empty()
    before_orbit = canvas_image(canvas)
    page.mouse.down()
    try:
        page.mouse.move(orbit_start_x + 140, orbit_start_y + 90, steps=12)
    finally:
        page.mouse.up()
    page.wait_for_timeout(250)
    after_orbit = canvas_image(canvas)
    assert canvas_changed(before_orbit, after_orbit), "3D orbit drag did not change the rendered WebGL frame."
    page.wait_for_timeout(150)
    assert not canvas_changed(after_orbit, canvas_image(canvas)), (
        "3D orbit kept moving after release with reduced motion enabled."
    )

    # Mouse wheel zoom on the canvas.
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.mouse.wheel(0, -480)
    page.wait_for_timeout(250)
    after_wheel = canvas_image(canvas)
    assert canvas_changed(after_orbit, after_wheel), "Mouse wheel zoom did not change the rendered WebGL frame."

    # Overlay .zoom-tools controls: zoom in, zoom out, fit, and reset view.
    zoom_in = page.get_by_role("button", name="放大", exact=True)
    zoom_out = page.get_by_role("button", name="缩小", exact=True)
    fit_btn = page.get_by_role("button", name="适应窗口", exact=True)
    reset_btn = page.get_by_role("button", name="重置视角", exact=True)
    for button in (zoom_in, zoom_out, fit_btn, reset_btn):
        expect(button).to_be_visible()

    zoom_in.click()
    page.wait_for_timeout(350)
    after_zoom_in = canvas_image(canvas)
    assert canvas_changed(after_wheel, after_zoom_in), "3D zoom-in button did not change the rendered WebGL frame."

    zoom_out.click()
    page.wait_for_timeout(350)
    after_zoom_out = canvas_image(canvas)
    assert canvas_changed(after_zoom_in, after_zoom_out), "3D zoom-out button did not change the rendered WebGL frame."

    fit_btn.click()
    page.wait_for_timeout(350)

    reset_btn.click()
    page.wait_for_timeout(350)
    after_reset = canvas_image(canvas)
    assert sphere_position(canvas) is not None, "Focus sphere was not visible after resetting the 3D perspective."

    screenshots = os.getenv("ZHIXU_TEST_SCREENSHOTS")
    if screenshots:
        output = Path(screenshots)
        output.mkdir(parents=True, exist_ok=True)
        before_orbit.save(output / "3d-orbit-before.png")
        after_orbit.save(output / "3d-orbit-after.png")
        after_zoom_in.save(output / "3d-zoom-in.png")
        after_reset.save(output / "3d-reset.png")
    print("3D spatial orbit rotation, wheel zoom, and 4-button camera controls passed.")


def graph_inertia_checks(browser, url, state):
    with browser.new_context(viewport={"width": 1440, "height": 900},
                             storage_state=state, reduced_motion="no-preference") as context:
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(url)
        expect(page.get_by_role("heading", name="知识图谱", exact=True)).to_be_visible()
        canvas = assert_3d_canvas_or_fallback(page)
        if canvas is None:
            print("3D fallback in use; skipped orbit inertia check.")
            return
        for _ in range(10):
            if sphere_position(canvas) is not None:
                break
            page.wait_for_timeout(150)
        else:
            raise AssertionError("3D WebGL scene did not render before orbit inertia checks.")

        box = canvas.bounding_box()
        assert box is not None
        start_x = box["x"] + 18
        start_y = box["y"] + 18
        tooltip = page.locator(".float-tooltip-kap")
        page.mouse.move(start_x, start_y)
        expect(tooltip).to_be_empty()
        page.mouse.down()
        try:
            page.mouse.move(start_x + 150, start_y + 95, steps=14)
        finally:
            page.mouse.up()

        page.wait_for_timeout(80)
        gliding = canvas_image(canvas)
        page.wait_for_timeout(180)
        gliding_more = canvas_image(canvas)
        early = canvas_change_ratio(gliding, gliding_more)
        assert early >= .002, "3D orbit release stopped immediately despite full motion being enabled."

        # Damping advances with rendered frames, so the software-rendered check
        # watches the motion decay instead of assuming a fixed settle time.
        page.wait_for_timeout(2500)
        late = canvas_image(canvas)
        page.wait_for_timeout(300)
        still = canvas_image(canvas)
        late_ratio = canvas_change_ratio(late, still)
        assert late_ratio < early * .5, (
            f"3D orbit inertia did not decay after release (early {early:.4f}, late {late_ratio:.4f})."
        )
        assert not errors, f"3D orbit inertia checks produced page errors: {errors}"
        print(f"3D orbit inertia continued after release and decayed from {early:.4f} to {late_ratio:.4f}.")


def storage_sanitization_checks(page, url):
    page.goto(url)
    expect(page.get_by_role("heading", name="知识图谱", exact=True)).to_be_visible()
    page.evaluate("() => { localStorage.clear(); sessionStorage.clear(); }")
    page.reload()
    expect(page.get_by_role("heading", name="知识图谱", exact=True)).to_be_visible()
    assert_3d_only_mode(page)
    assert_3d_canvas_or_fallback(page)

    workspaces = page.request.get(url + "/api/v1/session").json()["workspaces"]
    keys = page.evaluate("""(workspaceIds) => {
        const existing = Object.keys(sessionStorage).filter(key => key.startsWith("graph:"));
        const targets = existing.length ? existing : workspaceIds.map(id => `graph:${id}`);
        for (const key of targets) {
            let current = {};
            try { current = JSON.parse(sessionStorage.getItem(key) || "{}"); } catch {}
            sessionStorage.setItem(key, JSON.stringify({ ...current, mode: "2d" }));
        }
        return targets;
    }""", [space["id"] for space in workspaces])
    page.reload()
    expect(page.get_by_role("heading", name="知识图谱", exact=True)).to_be_visible()
    assert_3d_only_mode(page)
    assert_3d_canvas_or_fallback(page)
    stored_modes = page.evaluate("""(keys) => keys.map(key => {
        try { return JSON.parse(sessionStorage.getItem(key) || "{}").mode; } catch { return null; }
    })""", keys)
    assert all(mode != "2d" for mode in stored_modes), f"Legacy 2d mode persisted in sessionStorage: {stored_modes}"
    print("Storage clear and legacy '2d' sessionStorage sanitization passed.")


def graph_click_checks(page, canvas, url):
    # Locate the real focus sphere by its purple material in the rendered WebGL frame.
    focus = page.locator(".graph-footer-focus span")
    expect(focus).to_be_visible()
    title = focus.inner_text()
    tooltip = page.locator(".float-tooltip-kap")

    for _ in range(5):
        position = sphere_position(canvas)
        if position:
            x, y = position
            page.mouse.move(x, y)
            try:
                expect(tooltip).to_have_text(title, timeout=1000)
                break
            except AssertionError:
                continue
    else:
        raise AssertionError("Could not hover the purple focus sphere in the 3D graph.")

    box = canvas.bounding_box()
    horizontal_drag = 60 if x < box["x"] + box["width"] / 2 else -60
    vertical_drag = 42 if y < box["y"] + box["height"] / 2 else -42
    page.mouse.down()
    try:
        page.mouse.move(x + horizontal_drag, y + vertical_drag, steps=10)
        held = sphere_position(canvas)
    finally:
        page.mouse.up()
    assert held and abs(held[0] - x) > 30, "The focus sphere did not follow the drag."
    page.wait_for_timeout(300)
    dropped = sphere_position(canvas, near=held)
    assert dropped and max(abs(dropped[0] - held[0]), abs(dropped[1] - held[1])) < 3, "The focus sphere moved after release."
    x, y = dropped
    page.mouse.move(x, y)
    expect(tooltip).to_have_text(title)
    page.mouse.click(x, y)
    expect(page.get_by_text("个相邻节点", exact=False)).to_be_visible()
    expect(page.get_by_role("complementary", name="图谱详情")).to_have_count(0)
    expect(page).to_have_url(url + "/")
    page.mouse.move(box["x"] + 8, box["y"] + 8)
    expect(tooltip).to_be_empty()
    # Verify post-click highlightId centroid isolation against neighbour emissive spheres.
    post_click = sphere_position(canvas)
    assert post_click and max(abs(post_click[0] - x), abs(post_click[1] - y)) < 10, (
        f"Focus sphere centroid drifted during neighbour highlight: expected near {(x, y)}, got {post_click}"
    )
    page.mouse.click(box["x"] + 8, box["y"] + 8)
    expect(page.get_by_text("个相邻节点", exact=False)).to_have_count(0)
    page.mouse.move(x, y)
    expect(tooltip).to_have_text(title)
    page.mouse.dblclick(x, y)
    page.wait_for_url("**/notes/*")
    expect(page.locator(".document-paper")).to_be_visible()
    page.goto(url)
    expect(canvas).to_be_visible()
    # Verify clicking the footer focus chip opens and closes the detail drawer cleanly.
    page.locator(".graph-footer-focus").click()
    detail = page.get_by_role("complementary", name="图谱详情")
    expect(detail).to_be_visible()
    detail.get_by_role("button", name="关闭详情", exact=True).click()
    expect(detail).to_have_count(0)
    page.wait_for_timeout(150)
    graph_camera_checks(page, canvas)
    print("3D drag retained the drop position, single click highlighted neighbors, detail drawer opened, and double click opened the note.")


def browser_checks(browser, url):
    context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
    page = context.new_page()
    errors = []
    ignore_expected_console = [False]
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda msg: (
        errors.append(f"console.{msg.type}: {msg.text}")
        if msg.type == "error" and not ignore_expected_console[0]
        else None
    ))
    start_account(page, url)
    assert_3d_only_mode(page)
    webgl_canvas = assert_3d_canvas_or_fallback(page)
    if webgl_canvas is not None:
        graph_click_checks(page, webgl_canvas, url)
        print("3D graph rendered with WebGL")
    else:
        print("3D fallback switched to the accessible list without WebGL")
    page.get_by_role("link", name="专注图谱").click()
    expect(page.get_by_role("heading", name="专注图谱", exact=True)).to_be_visible()
    assert_3d_only_mode(page)
    assert_3d_canvas_or_fallback(page)
    storage_sanitization_checks(page, url)
    state = context.storage_state()
    graph_inertia_checks(browser, url, state)
    neumorphism_checks(page, url)
    responsive_page_checks(browser, url, state, errors)
    widths = (320, 360, 390, 768, 1024, 1280, 1440, 1920)
    viewports = [(320, 568)] + [(width, 860) for width in widths]
    for width, height in viewports:
        with browser.new_context(viewport={"width": width, "height": height},
                                 storage_state=state, reduced_motion="reduce", has_touch=width <= 390) as responsive:
            tab = responsive.new_page()
            tab.on("pageerror", lambda error: errors.append(str(error)))
            tab.on("console", lambda msg: (
                errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None
            ))
            tab.goto(url)
            expect(tab.get_by_role("heading", name="知识图谱", exact=True)).to_be_visible()
            assert_3d_only_mode(tab)
            tab_canvas = assert_3d_canvas_or_fallback(tab)
            assert_fits(tab, width)
            if width >= 1280:
                assert tab.locator(".graph-canvas").evaluate("canvas => canvas.clientWidth >= canvas.closest('main').clientWidth - 64")
            if (width, height) in ((320, 568), (1440, 860)) and tab.evaluate("CSS.supports('appearance', 'base-select')"):
                depth = tab.get_by_role("combobox", name="邻域深度")
                depth.click()
                expect(tab.locator("select:open")).to_have_count(1)
                expect(tab.get_by_role("option", name="两跳")).to_be_in_viewport(ratio=1)
                tab.keyboard.press("Escape")
                tab.locator(".sidebar-toggle").click()
                workspace_picker = tab.get_by_role("combobox", name="切换空间")
                workspace_picker.click()
                expect(tab.locator("select:open")).to_have_count(1)
                tab.keyboard.press("Escape")
                expect(tab.locator("select:open")).to_have_count(0)
                expect(workspace_picker).to_be_focused()
                tab.locator(".sidebar-toggle").click()
            if tab_canvas is not None:
                assert_zoom_tools_fit(tab, width, height)
            if height == 568:
                fit = tab.get_by_role("button", name="适应窗口", exact=True)
                expect(fit).to_be_in_viewport(ratio=1)
                fit.click()
            screenshots = os.getenv("ZHIXU_TEST_SCREENSHOTS")
            if screenshots:
                output = Path(screenshots)
                output.mkdir(parents=True, exist_ok=True)
                tab.screenshot(path=output / f"home-{width}x{height}.png")
            tab.goto(url + "/graph")
            expect(tab.get_by_role("heading", name="专注图谱", exact=True)).to_be_visible()
            assert_3d_only_mode(tab)
            assert_3d_canvas_or_fallback(tab)
            assert_fits(tab, width)
            if screenshots:
                tab.screenshot(path=output / f"graph-{width}x{height}.png")
            tab.goto(url)
            expect(tab.get_by_role("heading", name="知识图谱", exact=True)).to_be_visible()
            tab.get_by_role("button", name="列表", exact=True).click()
            tab.get_by_role("button", name="全库概览").click()
            tab.get_by_label("筛选节点").fill("容器中文字体配置")
            shown_nodes = tab.locator(".graph-list .row-action")
            expect(shown_nodes).to_have_count(1)
            note = shown_nodes.filter(has_text="容器中文字体配置")
            expect(note).to_be_visible()
            note.focus()
            tab.keyboard.press("Enter")
            detail = tab.get_by_role("complementary", name="图谱详情")
            expect(detail).to_be_visible()
            if screenshots:
                tab.screenshot(path=output / f"detail-{width}x{height}.png")
            detail.get_by_role("link", name="打开笔记", exact=False).click()
            expect(tab.locator(".page-heading").get_by_role("heading", name="容器中文字体配置", level=1)).to_be_visible()
            assert_fits(tab, width)
            print(f"{width}x{height}: graph, keyboard selection, and note navigation passed")
    page.goto(url + "/notes/new")
    page.get_by_label("标题", exact=True).fill("浏览器验收笔记")
    page.get_by_label("Markdown 正文").fill("浏览器验收记录，标记 browser_probe_721。")
    page.get_by_role("button", name="保存笔记").click()
    expect(page.locator(".page-heading").get_by_role("heading", name="浏览器验收笔记", level=1)).to_be_visible()
    page.keyboard.press("Control+k")
    expect(page.get_by_placeholder("搜索笔记、代码或问题")).to_be_focused()
    page.goto(url + "/search")
    page.get_by_label("搜索关键词或问题").fill("browser_probe_721")
    page.get_by_role("button", name="搜索", exact=True).click()
    expect(page.get_by_role("link", name="浏览器验收笔记", exact=True).first).to_be_visible()
    page.get_by_role("link", name="定位原文", exact=False).first.click()
    expect(page.locator(".page-heading").get_by_role("heading", name="浏览器验收笔记", level=1)).to_be_visible()
    project_capture_and_review(page, url)
    ignore_expected_console[0] = True
    try:
        encrypted_backup(page, url)
    finally:
        ignore_expected_console[0] = False
    motion_checks(browser, url, state, errors)
    assert not errors, errors
    context.close()
    print("Browser workflow: setup, graph, note editor, search and citation passed.")


def main():
    if not (ROOT / "web" / "dist" / "index.html").is_file():
        raise SystemExit("Build web/ before running browser checks.")
    port = available_port()
    url = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory(prefix="zhixu-browser-") as directory:
        os.environ["KNOWLEDGE_DATA_DIR"] = directory
        os.environ["DATABASE_URL"] = "sqlite:///" + (Path(directory) / "browser.sqlite3").as_posix()
        for name in ("OPENSEARCH_URL", "OPEN_SEARCH_URL", "NEO4J_URL", "OLLAMA_URL",
                     "KNOWLEDGE_E5_MODEL", "KNOWLEDGE_RERANKER_MODEL", "KNOWLEDGE_POSTGRES_HOST"):
            os.environ[name] = ""
        import uvicorn
        from server.core import engine
        from server.main import app
        from server.worker import claim, process

        stop = threading.Event()

        def run_worker():
            while not stop.is_set():
                job = claim()
                if job:
                    process(job)
                else:
                    stop.wait(0.2)

        api = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, access_log=False))
        api_thread = threading.Thread(target=api.run, name="browser-api", daemon=True)
        worker = threading.Thread(target=run_worker, name="browser-worker", daemon=True)
        api_thread.start()
        try:
            wait_ready(url, api_thread)
            worker.start()
            with sync_playwright() as playwright:
                system_chrome = os.getenv("CHROMIUM_PATH")
                launch = {"args": ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]}
                if system_chrome:
                    launch["executable_path"] = system_chrome
                with playwright.chromium.launch(**launch) as browser:
                    browser_checks(browser, url)
        finally:
            stop.set()
            api.should_exit = True
            if worker.ident:
                worker.join(timeout=15)
            api_thread.join(timeout=15)
            engine.dispose()


if __name__ == "__main__":
    main()






