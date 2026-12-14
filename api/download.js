const https = require("https");
const dns = require("dns").promises;
const net = require("net");

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_REDIRECTS = 4;

function publicIPv4(ip) {
  if (net.isIP(ip) !== 4) return false;
  const p = ip.split(".").map(Number);
  const a = p[0], b = p[1], c = p[2];
  if (a === 0 || a === 10 || a === 127 || a >= 224 || a === 255) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

async function resolvePublicIPv4(host) {
  if (net.isIP(host)) {
    if (!publicIPv4(host)) throw new Error("Private or reserved addresses are not allowed.");
    return host;
  }
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some(r => !publicIPv4(r.address))) {
    throw new Error("This host does not resolve exclusively to public IPv4 addresses.");
  }
  return records[0].address;
}

function filenameFor(url, header) {
  let name = "";
  const match = header && /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(header);
  if (match) {
    try { name = decodeURIComponent(match[1].replace(/^"|"$/g, "")); } catch (_) {}
  }
  if (!name) {
    try { name = decodeURIComponent(url.pathname.split("/").pop() || "video"); }
    catch (_) { name = "video"; }
  }
  name = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "").slice(0, 120);
  return name || "video";
}

function fail(res, status, message) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify({ error: message }));
}

async function stream(url, res, redirectsLeft) {
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("Only public HTTPS video URLs on port 443 are supported.");
  }
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("This host is not allowed.");
  }
  const address = await resolvePublicIPv4(host);

  await new Promise((resolve, reject) => {
    const request = https.request({
      hostname: host,
      port: 443,
      path: url.pathname + url.search,
      method: "GET",
      servername: net.isIP(host) ? undefined : host,
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
      headers: { "User-Agent": "VIDNEX/1.0", "Accept": "video/*,application/octet-stream,application/mp4,*/*;q=0.1" }
    }, upstream => {
      const code = upstream.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code)) {
        const location = upstream.headers.location;
        upstream.resume();
        if (!location || redirectsLeft <= 0) return reject(new Error("The source returned too many or invalid redirects."));
        let next;
        try { next = new URL(location, url); } catch (_) { return reject(new Error("The source returned an invalid redirect.")); }
        stream(next, res, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (code !== 200) {
        upstream.resume();
        return reject(new Error("Source server returned HTTP " + code + ", not a downloadable video."));
      }
      const type = String(upstream.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const allowed = type.startsWith("video/") || ["application/octet-stream", "application/mp4", "application/x-m4v"].includes(type);
      if (!allowed) {
        upstream.resume();
        return reject(new Error("This link did not return a direct video file. Social post pages are not supported."));
      }
      const length = Number(upstream.headers["content-length"] || 0);
      if (length > MAX_BYTES) {
        upstream.resume();
        return reject(new Error("This video exceeds VIDNEX's 200 MB limit."));
      }
      const filename = filenameFor(url, upstream.headers["content-disposition"]).replace(/"/g, "_");
      const headers = {
        "Content-Type": type,
        "Content-Disposition": 'attachment; filename="' + filename + '"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      };
      if (length) headers["Content-Length"] = String(length);
      res.writeHead(200, headers);
      let total = 0;
      upstream.on("data", chunk => {
        total += chunk.length;
        if (total > MAX_BYTES) {
          upstream.destroy();
          res.destroy(new Error("Download exceeded VIDNEX's 200 MB limit."));
        }
      });
      upstream.on("error", reject);
      upstream.on("end", resolve);
      upstream.pipe(res);
    });
    request.setTimeout(30000, () => request.destroy(new Error("The source server timed out.")));
    request.on("error", reject);
    request.end();
  });
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return fail(res, 405, "Method not allowed.");
  }
  let url;
  try { url = new URL(typeof req.query.url === "string" ? req.query.url : ""); }
  catch (_) { return fail(res, 400, "Enter a valid video-file URL."); }
  try {
    await stream(url, res, MAX_REDIRECTS);
    if (!res.writableEnded && !res.destroyed) res.end();
  } catch (error) {
    fail(res, 502, error && error.message ? error.message : "The source could not be downloaded.");
  }
};

module.exports.config = { maxDuration: 60 };
