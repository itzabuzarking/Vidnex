import json
import re
from urllib.parse import parse_qs, quote, urlparse, urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from http.server import BaseHTTPRequestHandler

PROVIDERS = {
    "youtube": {
        "hosts": {"youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"},
        "endpoint": "https://www.youtube.com/oembed",
    },
    "tiktok": {
        "hosts": {"tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"},
        "endpoint": "https://www.tiktok.com/oembed",
    },
    "instagram": {
        "hosts": {"instagram.com", "www.instagram.com"},
        "endpoint": "https://www.instagram.com/api/v1/oembed/",
    },
    "vimeo": {
        "hosts": {"vimeo.com", "www.vimeo.com", "player.vimeo.com"},
        "endpoint": "https://vimeo.com/api/oembed.json",
    },
}

DIRECT_VIDEO_EXTENSIONS = (".mp4", ".webm", ".mov", ".m4v", ".ogv")


def _json_response(status, payload):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    return status, body, [
        ("Content-Type", "application/json; charset=utf-8"),
        ("Cache-Control", "public, max-age=300, s-maxage=300"),
        ("X-Content-Type-Options", "nosniff"),
    ]


def _platform_for(host):
    host = host.lower().rstrip(".")
    for name, config in PROVIDERS.items():
        if host in config["hosts"]:
            return name, config
    return None, None


def _valid_public_url(raw):
    if not isinstance(raw, str) or len(raw) > 2048:
        return None
    try:
        parsed = urlparse(raw.strip())
        if parsed.scheme != "https" or not parsed.hostname:
            return None
        if parsed.username or parsed.password or parsed.port not in (None, 443):
            return None
        host = parsed.hostname.lower().rstrip(".")
        if host == "localhost" or host.endswith(".localhost"):
            return None
        if re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}", host):
            return None
        return parsed
    except (ValueError, TypeError):
        return None


def inspect_url(raw):
    parsed = _valid_public_url(raw)
    if not parsed:
        return 400, {"ok": False, "error": "Enter a valid public HTTPS link."}

    platform, config = _platform_for(parsed.hostname)
    if not platform:
        path = parsed.path.lower()
        if path.endswith(DIRECT_VIDEO_EXTENSIONS):
            return 200, {
                "ok": True,
                "type": "direct_video",
                "platform": "Direct video file",
                "title": parsed.path.rsplit("/", 1)[-1] or "Video file",
                "download_supported": True,
                "message": "This looks like a direct video-file URL. Use the direct download action.",
            }
        return 200, {
            "ok": True,
            "type": "unsupported",
            "platform": "Unknown source",
            "download_supported": False,
            "message": "This link is not from a currently supported metadata provider or a recognizable direct video file.",
        }

    if platform == "instagram" and not re.search(r"/(p|reel|tv)/", parsed.path):
        return 400, {"ok": False, "error": "Paste a public Instagram post or reel URL."}

    api_url = config["endpoint"] + "?url=" + quote(raw.strip(), safe="")
    request = Request(
        api_url,
        headers={
            "User-Agent": "VIDNEX/1.0 (+https://vidnex-orcin.vercel.app)",
            "Accept": "application/json",
        },
        method="GET",
    )

    try:
        with urlopen(request, timeout=8) as response:
            if response.status != 200:
                raise URLError("Provider did not return metadata")
            data = json.loads(response.read(512 * 1024).decode("utf-8"))
    except HTTPError as exc:
        if exc.code in (401, 403, 404, 410):
            return 200, {
                "ok": True,
                "type": "platform",
                "platform": platform,
                "download_supported": False,
                "message": "The platform did not provide public metadata for this link. Use its official download or export options if available.",
            }
        return 502, {"ok": False, "error": "The platform metadata service is temporarily unavailable."}
    except (URLError, TimeoutError, ValueError, UnicodeDecodeError):
        return 502, {"ok": False, "error": "Could not retrieve public metadata from this platform."}

    title = str(data.get("title") or "Video")[:300]
    author = str(data.get("author_name") or "")[:120]
    thumbnail = data.get("thumbnail_url")
    if not isinstance(thumbnail, str) or not thumbnail.startswith("https://"):
        thumbnail = None

    return 200, {
        "ok": True,
        "type": "platform",
        "platform": platform,
        "title": title,
        "author": author,
        "thumbnail": thumbnail,
        "download_supported": False,
        "message": "Public preview metadata found. Downloads must use the platform's official or creator-authorized options.",
    }


class handler(BaseHTTPRequestHandler):
    """Vercel Python function: GET /api/inspect?url=<public URL>."""

    def do_GET(self):
        query = parse_qs(urlsplit(self.path).query)
        raw = query.get("url", [None])[0]
        status, payload = inspect_url(raw)
        _, body, headers = _json_response(status, payload)
        self.send_response(status)
        for key, value in headers:
            self.send_header(key, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        self.send_error(405, "Method not allowed")

    def log_message(self, format, *args):
        return
