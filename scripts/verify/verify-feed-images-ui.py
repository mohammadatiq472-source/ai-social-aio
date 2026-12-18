# -*- coding: utf-8 -*-
"""Publish real photo fixtures through the built AIO UI in light and dark mode.

Run against the local app seeded with scripts/seed-demo.mjs. Use
--capture-baseline against a build from before the layout change to get matching
screenshots with the same photos. BASE, CHROME_PATH and SHOTS_DIR are optional.
"""
import argparse
import os
import re
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("BASE", "http://127.0.0.1:8787")
ROOT = Path(__file__).resolve().parents[2]
# CC0 1.0 photos from Wikimedia Commons, in upload order. JPEGs are resized
# without metadata. The snack and lake also have a portrait and panorama crop.
# 01 Huangdan2060 — https://commons.wikimedia.org/wiki/File:Shenzhen_Skyline_from_Meilin_Reservoir_Dam2.jpg
# 02 Shanice Garcia — https://commons.wikimedia.org/wiki/File:Snacks_and_coffee_on_a_table_(Unsplash).jpg
# 03 Daderot — https://commons.wikimedia.org/wiki/File:Street_market_-_Hanoi,_Vietnam_-_DSC03460.JPG
# 04 Fumikas Sagisavas — https://commons.wikimedia.org/wiki/File:Skyline_in_Shenzhen_(20250327).jpg
# 05 Pixel.la — https://commons.wikimedia.org/wiki/File:Landscape-mountains-nature-lake_(24326735085).jpg
# 06 Javier Molina — https://commons.wikimedia.org/wiki/File:Coffee_cup_(Unsplash).jpg
# 07 Xavier Teo — https://commons.wikimedia.org/wiki/File:The_hustle_(Unsplash).jpg
# 08 Cater Yang — https://commons.wikimedia.org/wiki/File:Coffee_shop_(Unsplash).jpg
# 09 Pixel.la — https://commons.wikimedia.org/wiki/File:Food-lunch-kitchen-eat_(24242392821).jpg
FIXTURES = Path(__file__).with_name("fixtures") / "feed-samples"
CAPTION = "傍晚到梅林水库走了一圈。\n风凉下来，回去前又绕去买了杯咖啡。"


def wait_for_image(image):
    expect(image).to_be_visible()
    size = image.evaluate("async img => { await img.decode(); return [img.naturalWidth, img.naturalHeight]; }")
    assert min(size) > 0, size
    return size


def verify_grid(page, card, grid, tiles, thumb_size, cols, caption):
    content = card.locator(".feed__content").bounding_box()
    name = card.locator(".feed__name").bounding_box()
    actions = card.locator(".feed__actions").bounding_box()
    photos = grid.bounding_box()
    assert card.locator(".feed__avatar").bounding_box()["x"] < name["x"]
    assert all(abs(box["x"] - name["x"]) < 1 for box in (content, actions, photos))
    if caption:
        assert abs(card.locator(".feed__body").bounding_box()["x"] - name["x"]) < 1
    fraction = 1 if cols == 3 else 2 / 3
    assert abs(photos["width"] - fraction * content["width"]) < 1
    expect(grid).to_have_css("gap", "4px")
    expect(tiles.first).to_have_css("border-radius", "5px")
    expect(tiles.first).to_have_css("border-top-width", "0px")
    if cols == 1:
        page.wait_for_function("(tile) => tile.style.getPropertyValue('--feed-photo-aspect')",
                               arg=tiles.first.element_handle())
        tile = tiles.first.bounding_box()
        intended = max(0.5, min(thumb_size[0] / thumb_size[1], 2.25))
        assert abs(tile["width"] / tile["height"] - intended) < 0.025, tile
        assert tile["height"] <= photos["width"] * 4 / 3 + 1, tile
        expect(tiles.first.locator("img")).to_have_css("object-fit", "cover")
        expect(tiles.first.locator("img")).to_have_css("object-position", "50% 50%")
    same_color = card.locator(".feed__time").evaluate("""element => {
        const current = getComputedStyle(element).color;
        element.style.color = 'var(--text-3)';
        const expected = getComputedStyle(element).color;
        element.style.removeProperty('color');
        return current === expected;
    }""")
    assert same_color, "时间使用三级文字色"
    expect(card.locator(".feed__action").nth(0)).to_have_text(re.compile(r"点赞$"))
    expect(card.locator(".feed__action").nth(1)).to_have_text(re.compile(r"评论$"))


def verify_upload_recovery(page, picker, publish, photo):
    # A rejected upload remains selected and can be retried, then removed.
    page.route("**/api/attachments", lambda route: route.fulfill(status=503, content_type="application/json",
                                                                body='{"error":"test_upload_failure"}'), times=1)
    picker.set_input_files(photo)
    retry = page.get_by_role("button", name="重试上传图片 1")
    expect(retry).to_be_visible()
    expect(publish).to_be_disabled()
    retry.click()
    expect(publish).to_be_enabled()
    page.get_by_role("button", name="删除图片 1").click()
    expect(publish).to_be_disabled()
    print("PASS  上传失败可重试，已选图片可删除")

    # Hold a request in the browser until the user cancels it.
    held = []
    hold = lambda route: held.append(route)
    page.route("**/api/attachments", hold, times=1)
    with page.expect_request(lambda request: request.url.endswith("/api/attachments")):
        picker.set_input_files(photo)
    page.get_by_role("button", name="取消上传图片 1").click()
    expect(page.get_by_role("list", name="待发布图片")).to_have_count(0)
    expect(publish).to_be_disabled()
    assert len(held) == 1
    held[0].abort()
    page.unroute("**/api/attachments", hold)
    print("PASS  在途上传可取消并释放预览")


def verify_post(page, picker, publish, files, cols, shots, name, baseline, caption=""):
    count = len(files)
    if caption:
        page.get_by_role("textbox", name="说说正文").fill(caption)
    picker.set_input_files(files)
    expect(publish).to_be_enabled(timeout=20_000)
    drafts = page.get_by_role("list", name="待发布图片")
    if not baseline:
        expect(drafts).to_have_css("gap", "4px")
        expect(drafts.locator("img").first).to_have_css("border-radius", "5px")
        assert len(drafts.evaluate("el => getComputedStyle(el).gridTemplateColumns.split(' ')")) == cols
    if count == 4:
        page.locator(".toast").first.wait_for(state="hidden")
        page.get_by_role("textbox", name="说说正文").blur()
        page.get_by_role("region", name="发布说说").screenshot(path=shots / f"{name}-draft.png", animations="disabled")
    with page.expect_response(lambda r: r.url.endswith("/api/feeds") and r.request.method == "POST") as sent:
        publish.click()
    assert sent.value.ok, sent.value.status
    expect(publish).to_be_disabled()
    expect(drafts).to_have_count(0)
    card = page.locator(".feed").first
    if caption:
        expect(card.locator(".feed__body")).to_have_text(caption)
    grid = card.get_by_label("说说图片")
    thumbs = grid.locator("img")
    expect(thumbs).to_have_count(count)
    grid.scroll_into_view_if_needed()
    thumbs.last.scroll_into_view_if_needed()
    assert len(grid.evaluate("el => getComputedStyle(el).gridTemplateColumns.split(' ')")) == cols
    thumb_sizes = [wait_for_image(thumb) for thumb in thumbs.all()]
    for thumb in thumbs.all():
        assert parse_qs(urlparse(thumb.get_attribute("src")).query).get("v") == ["thumb"]
    tiles = grid.get_by_role("button", name=re.compile("查看图片"))
    if not baseline:
        verify_grid(page, card, grid, tiles, thumb_sizes[0], cols, caption)
    card.screenshot(path=shots / f"{name}-grid.png", animations="disabled")
    tile = tiles.last
    size = tile.bounding_box()
    assert size and min(size["width"], size["height"]) >= 40
    tile.click()
    dialog = page.get_by_role("dialog", name="查看大图")
    original = dialog.locator("img")
    original_size = wait_for_image(original)
    assert max(original_size) > max(thumb_sizes[-1]), (original_size, thumb_sizes[-1])
    assert "v" not in parse_qs(urlparse(original.get_attribute("src")).query)
    page.screenshot(path=shots / f"{name}-lightbox.png", animations="disabled")
    if not baseline:
        expect(original).to_have_css("border-radius", "5px")
        status = dialog.get_by_role("status")
        if count > 1:
            last_url = original.get_attribute("src")
            expect(status).to_have_text(f"{count} / {count}")
            dialog.get_by_role("button", name="上一张").click()
            expect(status).to_have_text(f"{count - 1} / {count}")
            assert original.get_attribute("src") != last_url
            dialog.get_by_role("button", name="下一张").click()
            expect(status).to_have_text(f"{count} / {count}")
            page.keyboard.press("ArrowLeft")
            expect(status).to_have_text(f"{count - 1} / {count}")
            page.keyboard.press("ArrowRight")
            expect(status).to_have_text(f"{count} / {count}")
            assert original.get_attribute("src") == last_url
            wait_for_image(original)
        else:
            expect(status).to_have_count(0)
    if count == 4:
        dialog.get_by_role("button", name="关闭").click()
    else:
        page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    expect(tile).to_be_focused()
    print(f"PASS  {name}，{cols} 列，缩略图、原图灯箱与关闭")


def verify(page, shots, baseline, scheme):
    page.goto(BASE, wait_until="domcontentloaded")
    page.locator('input[type="email"]').fill(os.environ.get("EMAIL", "demo@qqmini.dev"))
    page.locator('input[type="password"]').fill(os.environ.get("PASSWORD", "demo-qqmini-2026"))
    page.locator('button[type="submit"]').click()
    page.get_by_role("button", name="空间", exact=True).click()
    picker = page.get_by_label("选择说说图片")
    publish = page.get_by_role("button", name="发布", exact=True)
    files = sorted(FIXTURES.glob("*.jpg"))
    assert len(files) == 9, files
    if not baseline and scheme == "dark":
        verify_upload_recovery(page, picker, publish, files[0])

    for count, cols in [(1, 1), (4, 2), (9, 3)]:
        verify_post(page, picker, publish, files[:count], cols, shots, f"feed-{count}", baseline,
                    caption=CAPTION if count == 4 else "")
    if not baseline and scheme == "dark":
        verify_post(page, picker, publish, files[1:2], 1, shots, "feed-1-portrait", baseline)
        verify_post(page, picker, publish, files[4:5], 1, shots, "feed-1-panorama", baseline)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--capture-baseline", action="store_true")
    baseline = parser.parse_args().capture_baseline
    version = "before" if baseline else "after"
    shots = Path(os.environ.get("SHOTS_DIR", ROOT / "tmp" / "shots-feed-images" / "v2" / version))
    chrome = os.environ.get("CHROME_PATH")
    if not chrome:
        installed_chrome = Path("C:/Program Files/Google/Chrome/Application/chrome.exe")
        chrome = str(installed_chrome) if installed_chrome.is_file() else None
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=chrome)
        for scheme in ("dark", "light"):
            folder = shots / scheme
            folder.mkdir(parents=True, exist_ok=True)
            page = browser.new_page(viewport={"width": 390, "height": 844}, locale="zh-CN", color_scheme=scheme)
            page_errors = []
            page.on("pageerror", lambda error: page_errors.append(str(error)))
            print(f"主题 {scheme}")
            verify(page, folder, baseline, scheme)
            assert not page_errors, page_errors
            page.close()
        browser.close()
    print(f"截图目录 {shots}")
