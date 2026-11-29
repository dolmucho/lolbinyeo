"""방장 PC에서 실행: 서버 + Cloudflare 임시 터널을 켜고, 새 터널 주소를 GitHub Pages(api.json)에 올린다.

친구들은 항상 같은 주소 https://<github>.github.io/<repo>/ 로 접속하고,
페이지와 업로더가 api.json을 읽어 현재 터널 주소를 찾아간다.
종료: Ctrl+C (서버와 터널 같이 꺼짐)
"""
import json
import pathlib
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
CFG = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
REPO = CFG.get("pages_repo", "")
PAGES_DIR = ROOT / "data" / "pages"
STATIC = ROOT / "server" / "static"
PY = ROOT / ".venv" / "Scripts" / "python.exe"
UPLOADER_VERSION = re.search(r'VERSION = "([\d.]+)"', (ROOT / "uploader" / "uploader.py").read_text(encoding="utf-8")).group(1)
UPLOADER_URL = f"https://github.com/{REPO}/releases/latest/download/naejeon-uploader.exe"


def find_cloudflared():
    for c in (str(ROOT / "tools" / "cloudflared.exe"), shutil.which("cloudflared"),
              r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
              r"C:\Program Files\cloudflared\cloudflared.exe"):
        if c and pathlib.Path(c).exists():
            return c
    sys.exit("cloudflared가 없어. winget install Cloudflare.cloudflared")


def server_up():
    try:
        urllib.request.urlopen("http://127.0.0.1:8000/api/players", timeout=3)
        return True
    except OSError:
        return False


def git(*args):
    return subprocess.run(["git", "-C", str(PAGES_DIR), *args], check=True, capture_output=True, text=True)


def publish(api_url):
    if not REPO:
        print("config.json에 pages_repo가 없어서 Pages 갱신은 건너뜀")
        return
    if not (PAGES_DIR / ".git").exists():
        subprocess.run(["gh", "repo", "clone", REPO, str(PAGES_DIR)], check=True)
    shutil.copy2(STATIC / "index.html", PAGES_DIR / "index.html")
    (PAGES_DIR / "static").mkdir(exist_ok=True)
    for f in ("app.js", "engine.js", "style.css"):
        shutil.copy2(STATIC / f, PAGES_DIR / "static" / f)
    (PAGES_DIR / ".nojekyll").write_text("")
    (PAGES_DIR / "api.json").write_text(json.dumps({
        "api": api_url, "updated": time.strftime("%Y-%m-%d %H:%M:%S"),
        # uploader ≥2.1 reads this and tells people when a newer build exists
        "uploader": {"version": UPLOADER_VERSION, "url": UPLOADER_URL}}))
    git("add", "-A")
    if git("status", "--porcelain").stdout.strip():
        git("commit", "-m", "update tunnel url")
        git("push", "-q", "origin", "HEAD")
    print(f"Pages 갱신 완료 → https://{REPO.split('/')[0]}.github.io/{REPO.split('/')[1]}/")


def main():
    procs = []
    if not server_up():
        procs.append(subprocess.Popen([str(PY), "-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", "8000"],
                                      cwd=ROOT))
        for _ in range(30):
            if server_up():
                break
            time.sleep(1)
    print("서버 켜짐: http://127.0.0.1:8000")

    tunnel = subprocess.Popen([find_cloudflared(), "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:8000"],
                              stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True, encoding="utf-8", errors="replace")
    procs.append(tunnel)
    url = None
    for line in tunnel.stderr:
        m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
        if m:
            url = m.group(0)
            break
    if not url:
        sys.exit("터널 주소를 못 받았어")
    print(f"터널 주소: {url}")
    threading.Thread(target=lambda: [None for _ in tunnel.stderr], daemon=True).start()  # drain logs
    publish(url)
    print("켜두면 계속 접속 가능. 끄려면 Ctrl+C")
    try:
        tunnel.wait()
    except KeyboardInterrupt:
        pass
    finally:
        for p in procs:
            p.terminate()


if __name__ == "__main__":
    main()
