"""Release checks through the packaged popup, browser shortcut and visible page."""

import ctypes
import subprocess
import sys
import uuid

from selenium.webdriver.common.actions.action_builder import ActionBuilder
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import Select, WebDriverWait


def element(driver, selector):
    return driver.find_element(By.CSS_SELECTOR, selector)


def wait(driver, condition, message, timeout=15):
    return WebDriverWait(driver, timeout).until(condition, message)


def open_popup(driver, url):
    driver.get(url)
    wait(driver, lambda d: any(element(d, sel).is_displayed() for sel in
                               ("#tesseract-settings", "#paddle-settings")),
         "The popup did not load the saved settings")


def choose(driver, selector, value):
    Select(element(driver, selector)).select_by_value(value)


def assert_setting(driver, selector, value):
    wait(driver, lambda d: element(d, selector).get_property("value") == value,
         f"Expected {selector} to load {value!r}")


def assert_speech_availability(driver):
    def matches_browser(d):
        voice_ids = d.execute_script("""
            return window.speechSynthesis.getVoices()
                .filter(voice => voice.voiceURI && voice.lang.toLowerCase().startsWith('ja-jp'))
                .map(voice => voice.voiceURI);
        """)
        picker = element(d, "#voice-selection")
        preview = element(d, "#voice-demo-button")
        help_text = element(d, "#speech-status")
        if not voice_ids:
            return (not picker.is_displayed() and not preview.is_displayed() and help_text.is_displayed()
                    and "Japanese language pack" in help_text.text)
        return (picker.is_displayed() and preview.is_displayed() and not help_text.is_displayed()
                and [option.get_property("value") for option in Select(picker).options] == voice_ids)

    wait(driver, matches_browser, "The popup did not reflect the browser's Japanese voice availability")


def open_fixture(driver, url, browser):
    driver.get(url)
    wait(driver, lambda d: d.execute_script(
        "return [...document.images].every(img => img.complete && img.naturalWidth > 0)"),
        "The local OCR sample images failed to load")
    if browser == "firefox":
        assert driver.execute_script("return navigator.onLine") is False, "Expected Firefox Work Offline"


def native_snip_shortcut(driver, title):
    # Browser chrome must receive this accelerator to grant activeTab. A key
    # event dispatched to page JavaScript does not grant capture permission.
    assert driver.title == title, "The release fixture is no longer selected"
    if sys.platform == "win32":
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        user32.GetForegroundWindow.restype = wintypes.HWND
        user32.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
        user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
        user32.SetForegroundWindow.argtypes = (wintypes.HWND,)
        matches = []

        @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        def find_fixture(hwnd, _):
            caption = ctypes.create_unicode_buffer(1024)
            user32.GetWindowTextW(hwnd, caption, len(caption))
            if title in caption.value:
                matches.append(hwnd)
            return True

        user32.EnumWindows(find_fixture, 0)
        assert len(matches) == 1, "Cannot identify the isolated browser window"
        target = matches[0]
        foreground = user32.GetForegroundWindow()
        if foreground != target:
            # A WebDriver tab may have DOM focus while Windows still gives
            # keyboard input to the terminal that launched the suite. Share
            # the input queues only while asking Windows to activate our HWND.
            current = ctypes.windll.kernel32.GetCurrentThreadId()
            threads = {user32.GetWindowThreadProcessId(hwnd, None) for hwnd in (target, foreground) if hwnd}
            attached = [t for t in threads - {current} if user32.AttachThreadInput(current, t, True)]
            try:
                user32.SetForegroundWindow(target)
            finally:
                for thread in attached:
                    user32.AttachThreadInput(current, thread, False)
        wait(driver, lambda _: user32.GetForegroundWindow() == target,
             "Cannot focus the isolated browser for Alt+Q", timeout=3)
        alt, q, keyup = 0x12, 0x51, 2
        user32.keybd_event(alt, 0, 0, 0)
        try:
            user32.keybd_event(q, 0, 0, 0)
            user32.keybd_event(q, 0, keyup, 0)
        finally:
            user32.keybd_event(alt, 0, keyup, 0)
    elif sys.platform.startswith("linux"):
        def xdotool(*args):
            return subprocess.check_output(["xdotool", *args], text=True, timeout=10).strip()

        windows = xdotool("search", "--onlyvisible", "--name", title).splitlines()
        assert len(windows) == 1, f"Expected one visible window for {title}"
        xdotool("windowactivate", "--sync", windows[0])
        assert xdotool("getactivewindow") == windows[0], "The release browser lost focus"
        xdotool("key", "--clearmodifiers", "alt+q")
    else:
        raise RuntimeError("Run native shortcut checks on Windows or Linux with X11")


FLOATING = '[data-testid="namida-floating-window"]'
RESULT = '[data-testid="namida-floating-window-text"]'
OVERLAY = '[data-testid="namida-snip-overlay"]'


def snip(driver, target, title):
    bounds = driver.execute_script("""
        arguments[0].scrollIntoView({block: 'center'});
        const r = arguments[0].getBoundingClientRect();
        return [r.left, r.top, r.right, r.bottom].map(Math.round);
    """, element(driver, target))
    native_snip_shortcut(driver, title)
    wait(driver, lambda d: element(d, OVERLAY).is_displayed(), "Alt+Q did not open the snip overlay")
    left, top, right, bottom = bounds
    actions = ActionBuilder(driver)
    actions.pointer_action.move_to_location(left, top)
    actions.pointer_action.pointer_down()
    actions.pointer_action.move_to_location(right, bottom)
    actions.pointer_action.pointer_up()
    actions.perform()
    wait(driver, lambda d: not d.find_elements(By.CSS_SELECTOR, OVERLAY), "Snip overlay remained visible")
    wait(driver, lambda d: d.find_elements(By.CSS_SELECTOR, RESULT),
         f"OCR produced no final result for {target}", timeout=240)


def assert_result(driver, expected):
    # Reading annotations are presentational and must never be copied.
    actual = driver.execute_script("""
        const copy = arguments[0].cloneNode(true);
        copy.querySelectorAll('rt').forEach(reading => reading.remove());
        return copy.textContent;
    """, element(driver, RESULT))
    assert actual == expected, f"Expected OCR {expected!r}, got {actual!r}"
    assert element(driver, RESULT).is_displayed(), "The recognized text was hidden"


def dismiss(driver):
    driver.find_element(By.XPATH, "//*[@data-testid='namida-floating-window']//button[.='×']").click()
    wait(driver, lambda d: not d.find_elements(By.CSS_SELECTOR, FLOATING), "Could not dismiss the result")


def seed_clipboard(driver):
    # A fresh sentinel makes stale, matching text from an earlier run fail.
    element(driver, "#seed").click()
    wait(driver, lambda d: element(d, "#seed").get_attribute("data-ready") == "yes",
         "Could not seed the browser clipboard for the paste check")


def assert_paste(driver, expected):
    # The result renders before the asynchronous clipboard write resolves.
    # Re-paste so a slow system clipboard can update the observed value.
    def pasted(d):
        field = element(d, "#paste")
        field.clear()
        field.send_keys(Keys.CONTROL, "v", Keys.NULL)
        return field.get_property("value") == expected

    wait(driver, pasted, "Pasted clipboard contents did not match the expected plain text")


def run_scenarios(driver, extension_origin, fixture_origin, browser, check):
    token = uuid.uuid4().hex
    title = f"Namida release fixture {token}"
    fixture_url = f"{fixture_origin}/release.html#{token}"
    popup_url = f"{extension_origin}/ui/popup.html"
    settings_tab = driver.current_window_handle
    driver.switch_to.new_window("tab")
    fixture_tab = driver.current_window_handle
    open_fixture(driver, fixture_url, browser)

    # Opening the toolbar popup leaves the user's document and content script
    # alive. Keep that document loaded across settings changes and captures.
    def show_popup():
        driver.switch_to.window(settings_tab)
        open_popup(driver, popup_url)

    def show_fixture():
        driver.switch_to.window(fixture_tab)

    with check("Fresh popup, registered shortcut and speech availability"):
        show_popup()
        assert_setting(driver, "#ocr-backend", "paddleonnx")
        assert element(driver, "#paddle-settings").is_displayed()
        assert not element(driver, "#tesseract-settings").is_displayed()
        wait(driver, lambda d: element(d, "#shortcut-key").text.lower() == "alt+q",
             "The extension did not register its default shortcut")
        assert element(driver, "#build-version").text, "The popup build identity was empty"
        assert_speech_availability(driver)
        if browser == "firefox":
            assert not element(driver, "#change-shortcut").is_displayed()
            assert "about:addons" in element(driver, "body").text
        else:
            popup = driver.current_window_handle
            previous = set(driver.window_handles)
            element(driver, "#change-shortcut").click()
            opened = wait(driver, lambda d: set(d.window_handles) - previous,
                          "The shortcut settings did not open")
            driver.switch_to.window(opened.pop())
            wait(driver, lambda d: d.current_url.rstrip("/") == f"{browser}://extensions/shortcuts",
                 "The popup opened the wrong browser's shortcut settings")
            driver.close()
            driver.switch_to.window(popup)

    with check("First snip uses PaddleOCR with automatic acceleration") as step:
        assert element(driver, "#enable-paddle-gpu").is_selected()
        choose(driver, "#furigana-type", "none")
        show_fixture()
        snip(driver, "#horizontal", title)
        assert_result(driver, "本日は晴天です。")
        dismiss(driver)
        show_popup()
        # Firefox can still be warming its GPU while serving real snips on WASM.
        def provider_status(d):
            value = element(d, "#paddle-gpu-status").text
            active = ("Using GPU.", "Using CPU.", "GPU unavailable. Using CPU.", "GPU ready.")
            return value if value in active else None

        step["acceleration"] = wait(driver, provider_status, "Missing provider after the first PaddleOCR snip")

    with check("Saved popup preferences survive reopening"):
        choose(driver, "#ocr-backend", "tesseract")
        choose(driver, "#window-timeout", "-1")
        choose(driver, "#furigana-type", "katakana")
        show_popup()
        assert_setting(driver, "#ocr-backend", "tesseract")
        assert_setting(driver, "#tesseract-text-direction", "vertical")
        assert_setting(driver, "#upscaling-mode", "canvas")
        assert_setting(driver, "#window-timeout", "-1")
        assert_setting(driver, "#furigana-type", "katakana")
        assert element(driver, "#furigana-example rt").text == "ニ"

    with check("Tesseract vertical snip, katakana readings and clipboard"):
        show_fixture()
        seed_clipboard(driver)
        snip(driver, "#vertical", title)
        assert_result(driver, "現在")
        wait(driver, lambda d: element(d, f"{RESULT} rt").text == "ゲンザイ",
             "Bundled dictionary did not supply the katakana reading")
        assert_paste(driver, "現在")
        dismiss(driver)

    with check("Tesseract snip with the bundled AI upscaler offline"):
        show_popup()
        choose(driver, "#upscaling-mode", "tensorflow")
        show_fixture()
        snip(driver, "#vertical", title)
        assert_result(driver, "現在")
        dismiss(driver)

    with check("Tesseract horizontal snip with the alternative language model"):
        show_popup()
        choose(driver, "#tesseract-text-direction", "horizontal")
        choose(driver, "#upscaling-mode", "none")
        choose(driver, "#furigana-type", "none")
        show_fixture()
        snip(driver, "#horizontal", title)
        assert_result(driver, "本日は晴天です。")
        assert not driver.find_elements(By.CSS_SELECTOR, f"{RESULT} rt")
        dismiss(driver)

    with check("Switch PaddleOCR to CPU and persist the preference"):
        show_popup()
        choose(driver, "#ocr-backend", "paddleonnx")
        element(driver, "#enable-paddle-gpu").click()
        show_popup()
        assert_setting(driver, "#ocr-backend", "paddleonnx")
        assert not element(driver, "#tesseract-settings").is_displayed()
        assert element(driver, "#paddle-settings").is_displayed()
        assert not element(driver, "#enable-paddle-gpu").is_selected()

    with check("PaddleOCR snip and plain-text clipboard with packaged models"):
        show_fixture()
        seed_clipboard(driver)
        snip(driver, "#horizontal", title)
        assert_result(driver, "本日は晴天です。")
        assert_paste(driver, "本日は晴天です。")
        dismiss(driver)

    with check("Consecutive blank snip leaves the previous clipboard text available"):
        snip(driver, "#blank", title)
        assert "Failed to recognize text" in element(driver, FLOATING).text
        assert not element(driver, RESULT).get_property("textContent")
        assert_paste(driver, "本日は晴天です。")
        dismiss(driver)

    with check("Confirm active WASM provider and restore Tesseract preferences"):
        show_popup()
        wait(driver, lambda d: element(d, "#paddle-gpu-status").text == "Using CPU.",
             "PaddleOCR did not report a working WASM session")
        choose(driver, "#ocr-backend", "tesseract")
        assert element(driver, "#upscaling-mode").is_enabled()
        assert_setting(driver, "#tesseract-text-direction", "horizontal")
        assert_setting(driver, "#upscaling-mode", "none")
