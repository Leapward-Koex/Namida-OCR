"""Launch a fresh, local browser profile with the packaged production extension."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from selenium import webdriver


def _driver_path(browser, executable, runner_variable):
    override = os.getenv(f"NAMIDA_{browser.upper()}_DRIVER")
    if override:
        return override
    # Hosted runner images can keep the matching driver outside PATH.
    runner_dir = os.getenv(runner_variable)
    if runner_dir:
        driver = shutil.which(executable, path=runner_dir)
        if driver:
            return driver
    return shutil.which(executable)  # Selenium Manager handles local discovery otherwise.


def _start(browser):
    if browser == "firefox":
        options = webdriver.FirefoxOptions()
        options.set_preference("network.proxy.type", 1)
        for protocol in ("http", "ssl"):
            options.set_preference(f"network.proxy.{protocol}", "127.0.0.1")
            options.set_preference(f"network.proxy.{protocol}_port", 9)
        options.set_preference("network.proxy.no_proxies_on", "localhost,127.0.0.1")
        options.set_preference("network.disable-localhost-when-offline", False)
        driver_class = webdriver.Firefox
        browser_executable = "firefox"
        service = webdriver.FirefoxService(
            executable_path=_driver_path(browser, "geckodriver", "GECKOWEBDRIVER"),
            service_args=["--allow-system-access"],
            env={**os.environ, "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"},
        )
    else:
        if browser == "chrome":
            options = webdriver.ChromeOptions()
            driver_class = webdriver.Chrome
            browser_executable = "google-chrome"
            service = webdriver.ChromeService(executable_path=_driver_path(browser, "chromedriver", "CHROMEWEBDRIVER"))
        elif browser == "edge":
            options = webdriver.EdgeOptions()
            driver_class = webdriver.Edge
            browser_executable = "microsoft-edge"
            driver_log = os.getenv("NAMIDA_EDGE_DRIVER_LOG")
            service = webdriver.EdgeService(
                executable_path=_driver_path(browser, "msedgedriver", "EDGEWEBDRIVER"),
                service_args=["--verbose"] if driver_log else None,
                log_output=driver_log,
            )
        else:
            raise ValueError(f"Unsupported release browser {browser!r}")

        options.enable_webextensions = True
        options.enable_bidi = True
        options.add_argument("--no-first-run")
        options.add_argument("--disable-dev-shm-usage")
        # An unavailable proxy blocks external requests across tabs and extension
        # workers. Chromium's implicit loopback bypass keeps fixtures accessible.
        options.add_argument("--proxy-server=http://127.0.0.1:9")
        options.add_experimental_option("prefs", {"extensions.ui.developer_mode": True})

    binary = os.getenv(f"NAMIDA_{browser.upper()}_BINARY") or shutil.which(browser_executable)
    if binary:
        options.binary_location = binary
    return driver_class(options=options, service=service)


def _install_firefox(driver, extension_dir, archive, scratch):
    manifest = json.loads((extension_dir / "manifest.json").read_text(encoding="utf-8"))
    expected_id = manifest["browser_specific_settings"]["gecko"]["id"]
    xpi = scratch / "namida.xpi"
    shutil.copyfile(archive, xpi)

    # Exercise Gecko's Work Offline handling on a cold, packaged install.
    with driver.context(driver.CONTEXT_CHROME):
        driver.execute_script("Services.io.manageOfflineStatus = false; Services.io.offline = true;")
    # GeckoDriver runs locally, so it can install by path without base64-encoding
    # the entire OCR bundle and copying it into the HTTP command.
    addon_id = driver.execute("INSTALL_ADDON", {"path": str(xpi), "temporary": True})["value"]
    if addon_id != expected_id:
        raise RuntimeError(f"Firefox installed {addon_id!r}, expected {expected_id!r}")
    with driver.context(driver.CONTEXT_CHROME):
        hostname = driver.execute_script(
            "return WebExtensionPolicy.getByID(arguments[0]).mozExtensionHostname;", addon_id
        )
    return f"moz-extension://{hostname}"


@contextmanager
def launch_browser(browser, extension_dir, *, archive):
    """Yield (WebDriver, extension origin). WebDriver owns and removes its temporary profile."""
    extension_dir = Path(extension_dir).resolve(strict=True)
    with TemporaryDirectory(prefix="namida-install-") as scratch, _start(browser) as driver:
        driver.set_window_size(1280, 900)
        driver.set_script_timeout(120)
        if browser == "firefox":
            origin = _install_firefox(driver, extension_dir, archive, Path(scratch))
        else:
            result = driver.webextension.install(path=str(extension_dir))
            origin = f"chrome-extension://{result['extension']}"

        driver.get(f"{origin}/ui/popup.html")
        expected_browser = {"chrome": "chrome", "edge": "microsoftedge", "firefox": "firefox"}[browser]
        actual = driver.capabilities.get("browserName", "").lower()
        if actual != expected_browser:
            raise RuntimeError(f"Requested {browser}, but WebDriver launched {actual!r}")
        if browser != "firefox":
            brands = driver.execute_script("return navigator.userAgentData.brands.map(entry => entry.brand)")
            expected_brand = "Google Chrome" if browser == "chrome" else "Microsoft Edge"
            if expected_brand not in brands:
                raise RuntimeError(f"Expected {expected_brand!r} branding, got {brands}")
        elif driver.execute_script("return navigator.onLine"):
            raise RuntimeError("Firefox did not enter Work Offline mode")
        yield driver, origin
