"""내전 업로더 — 롤 클라이언트에서 사용자 설정 게임 기록을 읽어 서버로 보낸다.

누가 돌려도 된다. 같은 판을 여러 명이 올려도 서버가 게임 ID로 중복을 거른다.
설정: 처음 켜면 업로드 토큰을 물어보고 같은 폴더의 uploader_config.json에 저장한다.
실행: python uploader.py          (계속 감시, 30초마다 확인)
      python uploader.py --once   (한 번만 확인하고 종료)
"""
import base64
import gzip
import json
import pathlib
import ssl
import string
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = pathlib.Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
CONFIG = HERE / "uploader_config.json"
SENT = HERE / "sent_games.json"
INTERVAL = 30
HISTORY_DEPTH = 100  # recent client history scanned → catches up on missed 내전
VERSION = "2.3"
DEFAULT_SERVER = "https://dolmucho.github.io/naejeon"

_ctx = ssl.create_default_context()
_ctx.check_hostname = False
_ctx.verify_mode = ssl.CERT_NONE


def log(msg):
    print(time.strftime("[%H:%M:%S] ") + msg, flush=True)


def load_json(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def league_dirs(cfg):
    dirs = []
    if cfg.get("league_path"):
        dirs.append(pathlib.Path(cfg["league_path"]))
    installs = load_json(pathlib.Path(r"C:\ProgramData\Riot Games\RiotClientInstalls.json"), {})
    dirs += [pathlib.Path(p) for p in (installs.get("associated_client") or {})]
    dirs += [pathlib.Path(f"{d}:\\Riot Games\\League of Legends") for d in string.ascii_uppercase[2:8]]
    return dirs


def find_lockfile(cfg):
    for d in league_dirs(cfg):
        lf = d / "lockfile"
        if lf.exists():
            return lf
    return None


class LCU:
    def __init__(self, lockfile):
        _, _, port, pw, _ = lockfile.read_text().split(":")
        self.base = f"https://127.0.0.1:{port}"
        self.auth = "Basic " + base64.b64encode(f"riot:{pw}".encode()).decode()

    def get(self, path):
        req = urllib.request.Request(self.base + path, headers={"Authorization": self.auth})
        with urllib.request.urlopen(req, context=_ctx, timeout=15) as r:
            return json.loads(r.read().decode("utf-8"))


# Cloudflare (workers.dev) rejects the default "Python-urllib" agent with error 1010.
UA = f"naejeon-uploader/{VERSION}"


def resolve_server(cfg):
    """`server` may be the GitHub Pages site: its api.json holds the current tunnel URL."""
    base = cfg["server"].rstrip("/")
    if base.startswith("http://127.0.0.1") or base.startswith("http://localhost"):
        return base
    try:
        req = urllib.request.Request(f"{base}/api.json?t={int(time.time())}", headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=10) as r:
            info = json.loads(r.read().decode("utf-8"))
        api = info.get("api")
        cfg["latest"] = info.get("uploader") or {}
        if api:
            return api.rstrip("/")
    except (OSError, ValueError):
        pass
    return base


def post(cfg, payload, path="/api/upload"):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        cfg["api"] + path, data=data, method="POST",
        headers={"Content-Type": "application/json", "X-Upload-Token": cfg["token"], "User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def server_get(cfg, path):
    req = urllib.request.Request(cfg["api"] + path, headers={"X-Upload-Token": cfg["token"], "User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def ranked_of(lcu, puuids):
    """Solo-queue tier for any player, straight from the client (no Riot API key)."""
    out = {}
    for pu in puuids:
        try:
            q = lcu.get(f"/lol-ranked/v1/ranked-stats/{pu}").get("queueMap", {}).get("RANKED_SOLO_5x5", {})
        except (OSError, ValueError):
            continue
        tier = q.get("tier") if q.get("tier") not in (None, "", "NONE") else None
        prev = q.get("previousSeasonEndTier") if q.get("previousSeasonEndTier") not in (None, "", "NONE") else None
        out[pu] = {
            "tier": tier, "division": q.get("division") if tier else None,
            "lp": q.get("leaguePoints") if tier else None,
            "wins": q.get("wins"), "losses": None,  # client does not expose other players' losses
            "prev_tier": prev, "prev_division": q.get("previousSeasonEndDivision") if prev else None,
            "highest_tier": q.get("highestTier") if q.get("highestTier") not in (None, "", "NONE") else None,
        }
    return out


RESOLVE_EVERY = 600  # new members / alts added by Riot ID; every 10 min keeps Worker requests low
_last_resolve = 0


def resolve_manual(cfg, lcu):
    """Players added on the site by Riot ID only: look them up in the client (account, icon, solo tier)."""
    global _last_resolve
    if time.time() - _last_resolve < RESOLVE_EVERY:
        return
    _last_resolve = time.time()
    try:
        todo = server_get(cfg, "/api/sync/unresolved")
    except (OSError, ValueError):
        return
    items = []
    for p in todo:
        name = f"{p['game_name']}#{p['tag_line']}"
        try:
            s = lcu.get("/lol-summoner/v1/summoners?name=" + urllib.parse.quote(name))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                items.append({"manual": p["puuid"], "not_found": True})
            continue
        except (OSError, ValueError):
            continue
        if not s.get("puuid"):
            continue
        items.append({"manual": p["puuid"], "puuid": s["puuid"], "game_name": s.get("gameName") or p["game_name"],
                      "tag_line": s.get("tagLine") or p["tag_line"], "profile_icon": s.get("profileIconId"),
                      "ranked": ranked_of(lcu, [s["puuid"]]).get(s["puuid"])})
    if items:
        try:
            res = post(cfg, {"items": items}, "/api/sync/resolve")
            log(f"새 멤버 {res.get('resolved', 0)}명 정보 채움")
        except (OSError, ValueError) as e:
            log(f"새 멤버 정보 채우기 실패: {e}")


SOLO_SYNC_EVERY = 6 * 3600
_last_solo_sync = 0


def sync_all_solo(cfg, lcu):
    global _last_solo_sync
    if time.time() - _last_solo_sync < SOLO_SYNC_EVERY:
        return
    try:
        puuids = server_get(cfg, "/api/sync/puuids")
        ranked = ranked_of(lcu, puuids)
        res = post(cfg, {"ranked": ranked}, "/api/sync/solo")
        log(f"솔랭 티어 {res.get('updated', 0)}명 갱신")
        _last_solo_sync = time.time()
    except (OSError, ValueError) as e:
        log(f"솔랭 티어 갱신 실패: {e}")


def check(cfg, sent):
    lf = find_lockfile(cfg)
    if not lf:
        return "no-client"
    try:
        lcu = LCU(lf)
        me = lcu.get("/lol-summoner/v1/current-summoner")
        hist = lcu.get(f"/lol-match-history/v1/products/lol/{me['puuid']}/matches"
                       f"?begIndex=0&endIndex={HISTORY_DEPTH}")
    except (OSError, ValueError, KeyError) as e:
        return f"client-not-ready ({e.__class__.__name__})"

    customs = [g for g in hist.get("games", {}).get("games", [])
               if g.get("gameType") == "CUSTOM_GAME" and g.get("mapId") == 11
               and str(g["gameId"]) not in sent]
    # the API address rarely changes: re-read api.json at most every 10 min (or when there is something to send)
    if customs or not cfg.get("api") or time.time() - cfg.get("api_at", 0) > 600:
        cfg["api"] = resolve_server(cfg)
        cfg["api_at"] = time.time()
    for g in reversed(customs):  # oldest first
        gid = g["gameId"]
        try:
            detail = lcu.get(f"/lol-match-history/v1/games/{gid}")
        except (OSError, ValueError) as e:
            log(f"게임 {gid} 상세 읽기 실패: {e}")
            continue
        try:
            timeline = lcu.get(f"/lol-match-history/v1/game-timelines/{gid}")
        except (OSError, ValueError):
            timeline = None
        puuids = [(i.get("player") or {}).get("puuid") for i in detail.get("participantIdentities", [])]
        ranked = ranked_of(lcu, [p for p in puuids if p])
        raw_gz = base64.b64encode(gzip.compress(json.dumps(
            {"game": detail, "timeline": timeline}, ensure_ascii=False).encode("utf-8"))).decode("ascii")
        try:
            res = post(cfg, {"game": detail, "timeline": timeline, "ranked": ranked, "raw_gz": raw_gz,
                             "uploader": f"{me.get('gameName')}#{me.get('tagLine')}"})
        except urllib.error.HTTPError as e:
            if e.code == 401:
                log("업로드 토큰이 틀렸어. 다시 켜서 토큰을 새로 넣어줘.")
                cfg.pop("token", None)
                CONFIG.write_text(json.dumps({k: v for k, v in cfg.items() if k in ("server", "league_path")},
                                             ensure_ascii=False, indent=2), encoding="utf-8")
                return "bad-token"
            log(f"게임 {gid} 전송 실패 (HTTP {e.code}), 다음에 다시 시도")
            continue
        except OSError as e:
            log(f"서버 연결 실패: {e}. 다음에 다시 시도")
            return "server-down"
        status = res.get("status")
        msg = {"new": "새 내전 등록", "pending": "등록 (아는 사람이 적어서 관리자 확인 대기)",
               "dup": "이미 등록됨", "updated": "타임라인 보강",
               "rejected": f"제외 ({res.get('reason')})"}.get(status, status)
        log(f"게임 {gid}: {msg}")
        sent[str(gid)] = status
        SENT.write_text(json.dumps(sent), encoding="utf-8")
    resolve_manual(cfg, lcu)
    sync_all_solo(cfg, lcu)
    return "ok"


def newer(a, b):
    try:
        return tuple(map(int, a.split("."))) > tuple(map(int, b.split(".")))
    except (AttributeError, ValueError):
        return False


def main():
    cfg = load_json(CONFIG, {})
    cfg.setdefault("server", DEFAULT_SERVER)
    if not cfg.get("token") or "여기에" in cfg["token"]:
        print("업로드 토큰을 붙여넣고 엔터를 눌러줘 (디스코드에서 받은 값):")
        token = input("> ").strip()
        if not token:
            return
        cfg["token"] = token
        CONFIG.write_text(json.dumps({k: v for k, v in cfg.items() if k in ("server", "token", "league_path")},
                                     ensure_ascii=False, indent=2), encoding="utf-8")
        log("토큰을 저장했어. 다음부터는 그냥 켜면 돼.")
    sent = load_json(SENT, {})
    once = "--once" in sys.argv
    log(f"내전 업로더 {VERSION} 시작 → {cfg['server']}")
    last = None
    told = False
    while True:
        state = check(cfg, sent)
        latest = cfg.get("latest") or {}
        if not told and newer(latest.get("version"), VERSION):
            log(f"새 업로더 {latest['version']}가 나왔어. 여기서 받아줘: {latest.get('url', '')}")
            told = True
        if state != last and state != "ok":
            log({"no-client": "롤 클라이언트를 기다리는 중...",
                 "server-down": "서버에 연결 못 함"}.get(state, state))
        last = state
        if once or state == "bad-token":
            if state == "bad-token" and not once:
                input("엔터를 누르면 종료")
            break
        time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
