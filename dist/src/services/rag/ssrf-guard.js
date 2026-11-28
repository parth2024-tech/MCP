"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_MAX_REDIRECTS = exports.DEFAULT_MAX_BYTES = exports.DEFAULT_TOTAL_TIMEOUT_MS = exports.DEFAULT_CONNECT_TIMEOUT_MS = exports.SsrfFetchError = void 0;
exports.isPrivateOrReservedIpv4 = isPrivateOrReservedIpv4;
exports.isPrivateOrReservedIp = isPrivateOrReservedIp;
exports.assertAllowedUrl = assertAllowedUrl;
exports.createSsrfLookupHook = createSsrfLookupHook;
exports.defaultHttpRequestExecutor = defaultHttpRequestExecutor;
exports.ssrfSafeFetch = ssrfSafeFetch;
const dns_1 = __importDefault(require("dns"));
const http_1 = __importDefault(require("http"));
const https_1 = __importDefault(require("https"));
const net_1 = __importDefault(require("net"));
class SsrfFetchError extends Error {
    code;
    statusCode;
    constructor(code, message, statusCode) {
        super(message);
        this.name = 'SsrfFetchError';
        this.code = code;
        this.statusCode = statusCode;
    }
}
exports.SsrfFetchError = SsrfFetchError;
exports.DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
exports.DEFAULT_TOTAL_TIMEOUT_MS = 8_000;
exports.DEFAULT_MAX_BYTES = 1_572_864; // 1.5 MiB
exports.DEFAULT_MAX_REDIRECTS = 3;
const ALLOWED_WEB_CONTENT_TYPES = new Set([
    'text/html',
    'text/plain',
    'text/markdown',
    'text/x-markdown',
    'application/xhtml+xml',
]);
function parseIpv4Octets(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4)
        return null;
    const nums = [];
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p))
            return null;
        const n = Number.parseInt(p, 10);
        if (n < 0 || n > 255)
            return null;
        nums.push(n);
    }
    return [nums[0], nums[1], nums[2], nums[3]];
}
function isPrivateOrReservedIpv4(oct) {
    const [a, b, c] = oct;
    if (a === 0)
        return true; // 0.0.0.0/8
    if (a === 10)
        return true; // 10.0.0.0/8 RFC 1918
    if (a === 100 && b >= 64 && b <= 127)
        return true; // 100.64.0.0/10 CGNAT RFC 6598
    if (a === 127)
        return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254)
        return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31)
        return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 0 && (c === 0 || c === 2))
        return true; // 192.0.0.0/24, TEST-NET-1
    if (a === 192 && b === 88 && c === 99)
        return true; // 192.88.99.0/24 6to4 relay
    if (a === 192 && b === 168)
        return true; // 192.168.0.0/16 RFC 1918
    if (a === 198 && (b === 18 || b === 19))
        return true; // 198.18.0.0/15 benchmark
    if (a === 198 && b === 51 && c === 100)
        return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113)
        return true; // TEST-NET-3
    if (a >= 224 && a <= 239)
        return true; // 224.0.0.0/4 multicast
    if (a >= 240)
        return true; // 240.0.0.0/4 reserved / broadcast
    return false;
}
function parseIpv6Hextets(raw) {
    const zoneIdx = raw.indexOf('%');
    const clean = (zoneIdx !== -1 ? raw.slice(0, zoneIdx) : raw).toLowerCase();
    const dblIdx = clean.indexOf('::');
    if (dblIdx !== -1 && clean.indexOf('::', dblIdx + 2) !== -1) {
        return null;
    }
    const expandHalf = (half) => {
        if (!half)
            return [];
        const tokens = half.split(':');
        const out = [];
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (tok.includes('.')) {
                if (i !== tokens.length - 1)
                    return null;
                const v4 = parseIpv4Octets(tok);
                if (!v4)
                    return null;
                out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
            }
            else {
                if (!/^[0-9a-f]{1,4}$/.test(tok))
                    return null;
                out.push(Number.parseInt(tok, 16));
            }
        }
        return out;
    };
    let left;
    let right;
    if (dblIdx === -1) {
        left = expandHalf(clean);
        if (!left || left.length !== 8)
            return null;
        return Uint16Array.from(left);
    }
    left = expandHalf(clean.slice(0, dblIdx));
    right = expandHalf(clean.slice(dblIdx + 2));
    if (!left || !right)
        return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1)
        return null;
    return Uint16Array.from([...left, ...new Array(missing).fill(0), ...right]);
}
function isPrivateOrReservedIp(rawIp) {
    const stripped = rawIp.replace(/^\[|\]$/g, '').trim();
    const v4 = parseIpv4Octets(stripped);
    if (v4) {
        return isPrivateOrReservedIpv4(v4);
    }
    const h = parseIpv6Hextets(stripped);
    if (!h) {
        // Fail closed on unparseable IP forms
        return true;
    }
    // ::/128 (unspecified) and ::1/128 (loopback)
    const prefixZeros = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (prefixZeros && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) {
        return true;
    }
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
    if (prefixZeros && (h[5] === 0xffff || h[5] === 0)) {
        const mappedV4 = [
            (h[6] >> 8) & 0xff,
            h[6] & 0xff,
            (h[7] >> 8) & 0xff,
            h[7] & 0xff,
        ];
        return isPrivateOrReservedIpv4(mappedV4);
    }
    // NAT64 well-known / local-use prefixes (64:ff9b::/96, 64:ff9b:1::/48)
    const isWellKnownNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    const isLocalNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001;
    if (isWellKnownNat64 || isLocalNat64 || (h[0] === 0x0064 && h[1] === 0xff9b)) {
        return true;
    }
    // Discard prefix 100::/64
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
        return true;
    }
    // Documentation 2001:db8::/32
    if (h[0] === 0x2001 && h[1] === 0x0db8) {
        return true;
    }
    // IPv6 ULA fc00::/7
    if ((h[0] & 0xfe00) === 0xfc00) {
        return true;
    }
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) {
        return true;
    }
    // Multicast ff00::/8
    if ((h[0] & 0xff00) === 0xff00) {
        return true;
    }
    return false;
}
function assertAllowedUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        throw new SsrfFetchError('INVALID_URL', `Malformed URL: ${rawUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new SsrfFetchError('BLOCKED_PROTOCOL', `Blocked protocol "${parsed.protocol}"`);
    }
    if (parsed.username || parsed.password) {
        throw new SsrfFetchError('INVALID_URL', 'URLs with embedded credentials are prohibited');
    }
    const effectivePort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (effectivePort !== '80' && effectivePort !== '443') {
        throw new SsrfFetchError('BLOCKED_PORT', `Blocked non-standard port "${effectivePort}"`);
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host || host.toLowerCase() === 'localhost' || host.toLowerCase().endsWith('.localhost')) {
        throw new SsrfFetchError('BLOCKED_IP', `Blocked local hostname "${parsed.hostname}"`);
    }
    if (net_1.default.isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
        throw new SsrfFetchError('BLOCKED_IP', `Blocked private/reserved IP literal "${host}"`);
    }
    return parsed;
}
const defaultDnsLookupAll = async (hostname) => {
    const results = await dns_1.default.promises.lookup(hostname, { all: true, verbatim: true });
    return results.map((r) => ({
        address: r.address,
        family: r.family === 6 ? 6 : 4,
    }));
};
/**
 * Socket-dial lookup hook validating every DNS result immediately prior to socket connect,
 * preventing DNS rebinding / TOCTOU races while preserving TLS SNI and Host headers.
 */
function createSsrfLookupHook(dnsResolver = defaultDnsLookupAll) {
    return function ssrfLookup(hostname, options, callback) {
        const cb = typeof options === 'function' ? options : callback;
        const opts = typeof options === 'function' ? {} : options;
        if (!cb)
            return;
        const cleanHost = hostname.replace(/^\[|\]$/g, '');
        if (net_1.default.isIP(cleanHost) !== 0) {
            if (isPrivateOrReservedIp(cleanHost)) {
                cb(new SsrfFetchError('BLOCKED_IP', `Blocked private/reserved IP "${cleanHost}"`), '');
                return;
            }
            const fam = net_1.default.isIP(cleanHost) === 6 ? 6 : 4;
            if (opts.all) {
                cb(null, [{ address: cleanHost, family: fam }]);
            }
            else {
                cb(null, cleanHost, fam);
            }
            return;
        }
        dnsResolver(cleanHost)
            .then((addrs) => {
            if (!addrs || addrs.length === 0) {
                cb(new SsrfFetchError('NETWORK_ERROR', `DNS returned no addresses for "${cleanHost}"`), '');
                return;
            }
            // Fail closed if ANY returned record points to a private/reserved IP (anti-rebinding)
            for (const a of addrs) {
                if (isPrivateOrReservedIp(a.address)) {
                    cb(new SsrfFetchError('BLOCKED_IP', `DNS resolution for "${cleanHost}" included blocked IP "${a.address}"`), '');
                    return;
                }
            }
            const filtered = opts.family === 4 || opts.family === 6
                ? addrs.filter((a) => a.family === opts.family)
                : addrs;
            const chosen = filtered.length > 0 ? filtered : addrs;
            if (opts.all) {
                cb(null, [...chosen]);
            }
            else {
                cb(null, chosen[0].address, chosen[0].family);
            }
        })
            .catch((err) => {
            cb(err, '');
        });
    };
}
function defaultHttpRequestExecutor(url, opts) {
    return new Promise((resolve, reject) => {
        if (opts.signal?.aborted) {
            reject(new SsrfFetchError('TOTAL_TIMEOUT', 'Request aborted prior to dispatch'));
            return;
        }
        let settled = false;
        const finishErr = (err) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(totalTimer);
            clearTimeout(connectTimer);
            opts.signal?.removeEventListener('abort', onExternalAbort);
            reject(err);
        };
        const finishOk = (res) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(totalTimer);
            clearTimeout(connectTimer);
            opts.signal?.removeEventListener('abort', onExternalAbort);
            resolve(res);
        };
        const headers = { ...opts.headers };
        if (opts.body !== undefined && !headers['Content-Length'] && !headers['content-length']) {
            headers['Content-Length'] = String(Buffer.byteLength(opts.body, 'utf8'));
        }
        const reqFn = url.protocol === 'https:' ? https_1.default.request : http_1.default.request;
        const req = reqFn(url, {
            method: opts.method,
            headers,
            lookup: opts.lookup,
            servername: url.protocol === 'https:' ? url.hostname : undefined,
        });
        const onExternalAbort = () => {
            req.destroy(new SsrfFetchError('TOTAL_TIMEOUT', 'Request aborted by caller signal'));
        };
        opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
        const connectTimer = setTimeout(() => {
            req.destroy(new SsrfFetchError('CONNECT_TIMEOUT', `Connect timeout after ${opts.connectTimeoutMs}ms`));
        }, opts.connectTimeoutMs);
        const totalTimer = setTimeout(() => {
            req.destroy(new SsrfFetchError('TOTAL_TIMEOUT', `Total timeout after ${opts.totalTimeoutMs}ms`));
        }, opts.totalTimeoutMs);
        req.on('socket', (sock) => {
            sock.once('connect', () => {
                clearTimeout(connectTimer);
            });
        });
        req.on('error', (err) => {
            if (err instanceof SsrfFetchError) {
                finishErr(err);
            }
            else {
                const msg = err instanceof Error ? err.message : String(err);
                finishErr(new SsrfFetchError('NETWORK_ERROR', msg));
            }
        });
        req.on('response', (res) => {
            clearTimeout(connectTimer);
            const chunks = [];
            let totalBytes = 0;
            res.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > opts.maxBytes) {
                    req.destroy(new SsrfFetchError('BODY_TOO_LARGE', `Stream exceeded ${opts.maxBytes} bytes cap`));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                finishOk({
                    statusCode: res.statusCode ?? 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks, totalBytes),
                });
            });
            res.on('error', (err) => {
                if (err instanceof SsrfFetchError) {
                    finishErr(err);
                }
                else {
                    const msg = err instanceof Error ? err.message : String(err);
                    finishErr(new SsrfFetchError('NETWORK_ERROR', msg));
                }
            });
        });
        if (opts.body !== undefined) {
            req.write(opts.body);
        }
        req.end();
    });
}
async function ssrfSafeFetch(rawUrl, options = {}) {
    const method = options.method ?? 'GET';
    const connectTimeoutMs = options.connectTimeoutMs ?? exports.DEFAULT_CONNECT_TIMEOUT_MS;
    const totalTimeoutMs = options.totalTimeoutMs ?? exports.DEFAULT_TOTAL_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? exports.DEFAULT_MAX_BYTES;
    const maxRedirects = options.maxRedirects ?? exports.DEFAULT_MAX_REDIRECTS;
    const allowedTypes = options.allowedContentTypes ?? (options.acceptJson
        ? new Set(['application/json', 'text/plain'])
        : ALLOWED_WEB_CONTENT_TYPES);
    const lookup = createSsrfLookupHook(options.dnsResolver);
    const execute = options.requestExecutor ?? defaultHttpRequestExecutor;
    let currentUrl = assertAllowedUrl(rawUrl);
    const deadlineMs = Date.now() + totalTimeoutMs;
    for (let hop = 0; hop <= maxRedirects; hop++) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
            throw new SsrfFetchError('TOTAL_TIMEOUT', `Total timeout after ${totalTimeoutMs}ms`);
        }
        const res = await execute(currentUrl, {
            method: hop === 0 ? method : 'GET',
            headers: {
                'User-Agent': 'ASE-RAG-Bot/1.0 (+https://github.com/parth2024-tech/MCP)',
                Accept: options.acceptJson
                    ? 'application/json'
                    : 'text/markdown, text/html;q=0.9, text/plain;q=0.8',
                ...(options.headers ?? {}),
            },
            body: hop === 0 ? options.body : undefined,
            connectTimeoutMs: Math.min(connectTimeoutMs, remainingMs),
            totalTimeoutMs: remainingMs,
            maxBytes,
            signal: options.signal,
            lookup,
        });
        // Manual redirect handling: strictly validate next Location before dialing
        if (res.statusCode >= 300 && res.statusCode < 400) {
            if (hop >= maxRedirects) {
                throw new SsrfFetchError('TOO_MANY_REDIRECTS', `Exceeded ${maxRedirects} redirects`);
            }
            const locHeader = res.headers['location'];
            const rawLoc = Array.isArray(locHeader) ? locHeader[0] : locHeader;
            if (!rawLoc) {
                throw new SsrfFetchError('HTTP_STATUS', `Redirect status ${res.statusCode} missing Location`, res.statusCode);
            }
            const resolvedNext = new URL(rawLoc, currentUrl).toString();
            currentUrl = assertAllowedUrl(resolvedNext);
            continue;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
            throw new SsrfFetchError('HTTP_STATUS', `HTTP ${res.statusCode} from ${currentUrl.hostname}`, res.statusCode);
        }
        const ctHeader = res.headers['content-type'];
        const rawCt = (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader) ?? '';
        const mimeType = rawCt.split(';')[0].trim().toLowerCase();
        if (!allowedTypes.has(mimeType)) {
            throw new SsrfFetchError('UNSUPPORTED_CONTENT_TYPE', `Rejected Content-Type "${mimeType || 'missing'}"`);
        }
        return {
            finalUrl: currentUrl.toString(),
            statusCode: res.statusCode,
            contentType: mimeType,
            bodyText: res.body.toString('utf8'),
            byteLength: res.body.byteLength,
        };
    }
    throw new SsrfFetchError('TOO_MANY_REDIRECTS', `Exceeded ${maxRedirects} redirects`);
}
