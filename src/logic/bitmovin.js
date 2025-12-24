import { cleanResponseHeaders, handleRequest } from '../utils/helpers.js';
import { CORS_HEADERS, USER_AGENTS, HTTP_STATUS } from '../utils/constants.js';

const REMOTE_ORIGIN = 'https://development.3ss.tv';
const DEFAULT_REMOTE_PATH = '/claro-smarttv/feature/CS-1408-only-bitmovin-player/';
const CONFIG_STORAGE_KEY = 'bm_proxy_config_v1';

function stripSecurityHeaders(headersObj) {
	// CSP / framing headers commonly break script injection + iframes.
	delete headersObj['content-security-policy'];
	delete headersObj['content-security-policy-report-only'];
	delete headersObj['x-frame-options'];
	delete headersObj['x-content-type-options'];
	delete headersObj['referrer-policy'];
	delete headersObj['permissions-policy'];
	delete headersObj['cross-origin-embedder-policy'];
	delete headersObj['cross-origin-opener-policy'];
	delete headersObj['cross-origin-resource-policy'];
}

function removeCspMeta(html) {
	// Remove meta CSP tags if present.
	return html.replace(/<meta[^>]+http-equiv=["']content-security-policy["'][^>]*>/gi, '');
}

function injectInterceptor(html, origin, requestPathname) {
	const script = `
<script>
(() => {
  "use strict";
  const STORAGE_KEY = ${JSON.stringify(CONFIG_STORAGE_KEY)};
  const REMOTE_ORIGIN = ${JSON.stringify(REMOTE_ORIGIN)};
  const THIS_ORIGIN = ${JSON.stringify(origin)};

  function safeJsonParse(str, fallback) {
    try { return JSON.parse(str); } catch { return fallback; }
  }

  function getConfig() {
    const raw = localStorage.getItem(STORAGE_KEY);
    const cfg = safeJsonParse(raw, {}) || {};
    if (!cfg || typeof cfg !== "object") return {};
    return cfg;
  }

  function isAbsoluteUrl(u) {
    return /^https?:\\/\\//i.test(u);
  }

  function toUrlString(input, base) {
    if (typeof input === "string") return input;
    if (input && typeof input.url === "string") return input.url; // Request
    try { return String(input); } catch { return base || ""; }
  }

  function proxify(urlStr) {
    try {
      const u = new URL(urlStr, THIS_ORIGIN);
      if (u.origin === THIS_ORIGIN) return u.toString();
      if (u.origin === REMOTE_ORIGIN) {
        return THIS_ORIGIN + "/bm" + u.pathname + u.search + u.hash;
      }
      // fallback for any other origin
      return THIS_ORIGIN + "/relay?url=" + encodeURIComponent(u.toString());
    } catch {
      return urlStr;
    }
  }

  function maybeOverrideManifestUrl(urlStr, cfg) {
    if (!cfg?.manifest?.enabled) return urlStr;
    const custom = (cfg.manifest?.url || "").trim();
    if (!custom) return urlStr;
    const match = (cfg.manifest?.matchContains || "").trim();
    const looksLikeMpd = /\\.mpd(\\?|#|$)/i.test(urlStr) || /manifest\\.mpd/i.test(urlStr);
    const matches = match ? urlStr.includes(match) : looksLikeMpd;
    if (!matches) return urlStr;
    return proxify(custom);
  }

  function applyPlaybackOverrides(urlStr, cfg) {
    if (!cfg?.playback?.enabled) return urlStr;
    const contains = (cfg.playback?.urlContains || "playback").trim();
    if (contains && !urlStr.includes(contains)) return urlStr;
    const channelParam = (cfg.playback?.channelParam || "channelId").trim();
    const channelValue = (cfg.playback?.channelId || "").trim();
    if (!channelParam || !channelValue) return urlStr;
    try {
      const u = new URL(urlStr, THIS_ORIGIN);
      u.searchParams.set(channelParam, channelValue);
      return u.toString();
    } catch {
      return urlStr;
    }
  }

  function applyGenericRewrite(urlStr, cfg) {
    const rules = Array.isArray(cfg?.rewrites) ? cfg.rewrites : [];
    let out = urlStr;
    for (const r of rules) {
      if (!r?.enabled) continue;
      const from = String(r.from || "");
      const to = String(r.to || "");
      if (!from || !to) continue;
      if (out.includes(from)) out = out.split(from).join(to);
    }
    return out;
  }

  function maybeMutateJsonBody(bodyText, cfg, urlStr) {
    const isLogin = cfg?.login?.enabled && urlStr.includes((cfg.login?.urlContains || "login").trim());
    if (!isLogin) return bodyText;
    const username = (cfg.login?.username || "").trim();
    const password = (cfg.login?.password || "").trim();
    if (!username || !password) return bodyText;

    const userKey = (cfg.login?.userKey || "username").trim();
    const passKey = (cfg.login?.passKey || "password").trim();
    if (!userKey || !passKey) return bodyText;

    try {
      const obj = JSON.parse(bodyText);
      if (!obj || typeof obj !== "object") return bodyText;
      obj[userKey] = username;
      obj[passKey] = password;
      return JSON.stringify(obj);
    } catch {
      return bodyText;
    }
  }

  function rewriteUrl(urlStr) {
    const cfg = getConfig();
    let out = urlStr;
    // Always proxify development.3ss.tv to keep same-origin (evita CORS quebrar a app).
    try {
      const u = new URL(out, THIS_ORIGIN);
      if (u.origin === REMOTE_ORIGIN) out = proxify(u.toString());
    } catch {}
    out = applyGenericRewrite(out, cfg);
    out = applyPlaybackOverrides(out, cfg);
    out = maybeOverrideManifestUrl(out, cfg);
    return out;
  }

  async function rewriteJsonResponseIfNeeded(resp, cfg) {
    try {
      const ct = resp.headers.get("content-type") || "";
      if (!ct.includes("application/json")) return resp;
      const clone = resp.clone();
      const data = await clone.json();
      const enabled = !!cfg?.manifest?.enabled && (cfg.manifest?.url || "").trim();
      if (!enabled) return resp;

      const custom = String(cfg.manifest.url).trim();
      const walk = (v) => {
        if (typeof v === "string") {
          // Replace any embedded .mpd-ish string (best-effort)
          if (/\\.mpd(\\?|#|$)/i.test(v) || /manifest\\.mpd/i.test(v)) return custom;
          return v;
        }
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === "object") {
          for (const k of Object.keys(v)) v[k] = walk(v[k]);
          return v;
        }
        return v;
      };
      const patched = walk(data);
      const body = JSON.stringify(patched);
      const h = new Headers(resp.headers);
      h.set("content-length", String(body.length));
      return new Response(body, { status: resp.status, statusText: resp.statusText, headers: h });
    } catch {
      return resp;
    }
  }

  // --- fetch interception ---
  const _fetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const cfg = getConfig();
    const originalUrl = toUrlString(input, location.href);
    let nextUrl = rewriteUrl(originalUrl);

    let nextInit = init ? { ...init } : undefined;
    // If input is a Request, clone into init so we can safely override URL/body/headers
    if (input instanceof Request) {
      const req = input;
      nextInit = nextInit || {};
      nextInit.method = nextInit.method || req.method;
      nextInit.headers = nextInit.headers || req.headers;
      // Only forward body if not already set and method allows it
      if (!("body" in (nextInit || {})) && req.method !== "GET" && req.method !== "HEAD") {
        try { nextInit.body = await req.clone().text(); } catch {}
      }
    }

    // Login JSON body override (best-effort)
    const ct = (nextInit?.headers && (nextInit.headers["Content-Type"] || nextInit.headers["content-type"])) || "";
    const body = nextInit?.body;
    if (body && typeof body === "string" && String(ct).includes("application/json")) {
      nextInit.body = maybeMutateJsonBody(body, cfg, nextUrl);
    }

    if (cfg?.debug?.enabled) {
      console.log("[bm-proxy] fetch", { from: originalUrl, to: nextUrl, init: nextInit });
    }

    const resp = await _fetch(nextUrl, nextInit);
    return rewriteJsonResponseIfNeeded(resp, cfg);
  };

  // --- XHR interception ---
  const _open = XMLHttpRequest.prototype.open;
  const _send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    try {
      const cfg = getConfig();
      const originalUrl = String(url);
      const nextUrl = rewriteUrl(originalUrl);
      if (cfg?.debug?.enabled) console.log("[bm-proxy] xhr.open", { from: originalUrl, to: nextUrl });
      return _open.call(this, method, nextUrl, ...rest);
    } catch {
      return _open.call(this, method, url, ...rest);
    }
  };
  XMLHttpRequest.prototype.send = function(body) {
    try {
      const cfg = getConfig();
      if (cfg?.debug?.enabled) console.log("[bm-proxy] xhr.send", { body });
    } catch {}
    return _send.call(this, body);
  };

  // Small banner in console so user knows it is active
  console.info("[bm-proxy] interceptor ativo em", ${JSON.stringify(requestPathname)});
})();
</script>
`.trim();

	const cleaned = removeCspMeta(html);
	const marker = '</head>';
	if (cleaned.toLowerCase().includes(marker)) {
		return cleaned.replace(/<\/head>/i, `${script}\n</head>`);
	}
	return `${script}\n${cleaned}`;
}

function rewriteHtmlResourceUrls(html) {
	let out = html;
	// Absolute references to the remote origin -> /bm/...
	out = out.replaceAll('https://development.3ss.tv/', '/bm/');
	out = out.replaceAll('http://development.3ss.tv/', '/bm/');
	out = out.replaceAll('//development.3ss.tv/', '/bm/');

	// Root-relative references in common attributes -> prefix with /bm (avoid double prefix)
	out = out.replace(/\b(src|href|action)=("|\')\/(?!bm\/)/gi, '$1=$2/bm/');
	return out;
}

export function panelHandler(request) {
	const url = new URL(request.url);
	const targetPath = url.searchParams.get('path') || DEFAULT_REMOTE_PATH;

	const html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bitmovin Interceptor Panel</title>
  <style>
    :root { color-scheme: dark; --bg:#0b1020; --card:#121a33; --muted:#9aa7c7; --text:#e8ecff; --acc:#7aa2ff; --ok:#2dd4bf; --bad:#fb7185; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial; background: radial-gradient(1000px 600px at 20% 0%, #1b2a55 0%, var(--bg) 55%); color: var(--text); }
    header { padding: 22px 18px; border-bottom: 1px solid rgba(255,255,255,.08); }
    header h1 { margin:0; font-size: 18px; letter-spacing:.2px; }
    header p { margin:8px 0 0; color: var(--muted); font-size: 13px; line-height: 1.4; }
    main { display:grid; grid-template-columns: 1fr 1fr; gap: 14px; padding: 16px; max-width: 1100px; margin: 0 auto; }
    .card { background: rgba(18,26,51,.92); border: 1px solid rgba(255,255,255,.08); border-radius: 14px; padding: 14px; }
    .card h2 { margin:0 0 10px; font-size: 14px; color: #dbe3ff; }
    label { display:block; font-size: 12px; color: var(--muted); margin: 10px 0 6px; }
    input, textarea { width: 100%; box-sizing: border-box; padding: 10px 10px; border-radius: 10px; border: 1px solid rgba(255,255,255,.12); background: rgba(8,12,26,.8); color: var(--text); outline:none; }
    textarea { min-height: 110px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; font-size: 12px; }
    .row { display:grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .actions { display:flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
    button { padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,.14); background: rgba(122,162,255,.14); color: var(--text); cursor:pointer; }
    button.primary { background: rgba(122,162,255,.28); border-color: rgba(122,162,255,.5); }
    button.good { background: rgba(45,212,191,.16); border-color: rgba(45,212,191,.5); }
    button.bad { background: rgba(251,113,133,.14); border-color: rgba(251,113,133,.5); }
    .pill { display:inline-flex; gap:8px; align-items:center; padding: 8px 10px; border-radius: 999px; border: 1px solid rgba(255,255,255,.10); background: rgba(8,12,26,.55); font-size: 12px; color: var(--muted); }
    .pill strong { color: var(--text); font-weight: 600; }
    .hint { font-size: 12px; color: var(--muted); margin-top: 8px; line-height: 1.35; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; }
    @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <header>
    <h1>Painel — Interceptador (Bitmovin / APIs / Manifest)</h1>
    <p>Configure overrides em tempo real (manifest <span class="mono">.mpd</span>, parâmetros do playback, login, rewrites) e abra a app proxificada com interceptação de <span class="mono">fetch</span>/<span class="mono">XHR</span>.</p>
  </header>
  <main>
    <section class="card">
      <h2>Executar / Abrir app</h2>
      <label>Path inicial (na development.3ss.tv)</label>
      <input id="targetPath" placeholder="/claro-smarttv/feature/..." />
      <div class="actions">
        <button class="primary" id="openApp">Abrir app (proxy + intercept)</button>
        <button id="openDirect">Abrir direto (sem proxy)</button>
      </div>
      <div class="hint">
        - O modo proxy evita problemas de CORS porque tudo roda como <strong>same-origin</strong> (sua URL local).<br/>
        - O modo direto abre a URL original e <em>não</em> permite interceptação confiável.
      </div>
      <div style="margin-top:12px" class="pill"><strong>Atalho</strong><span class="mono" id="appUrl"></span></div>
    </section>

    <section class="card">
      <h2>Override de Manifest (DASH .mpd)</h2>
      <div class="row">
        <div>
          <label><input type="checkbox" id="manifestEnabled" /> Ativar override</label>
          <label>URL do Manifest custom (ex: .../manifest.mpd)</label>
          <input id="manifestUrl" placeholder="https://.../manifest.mpd" />
          <div class="hint">Se o domínio for diferente, o Worker usa <span class="mono">/relay</span> automaticamente.</div>
        </div>
        <div>
          <label>Match (opcional) — só override quando a URL contiver</label>
          <input id="manifestMatch" placeholder="ex: playback/manifest.mpd" />
          <div class="hint">Se vazio, usa heurística: termina com <span class="mono">.mpd</span> ou contém <span class="mono">manifest.mpd</span>.</div>
        </div>
      </div>
    </section>

    <section class="card">
      <h2>API Playback (ex: gera URL do manifest)</h2>
      <label><input type="checkbox" id="playbackEnabled" /> Ativar override de parâmetros</label>
      <div class="row">
        <div>
          <label>URL contém (match simples)</label>
          <input id="playbackContains" placeholder="playback" />
        </div>
        <div>
          <label>Nome do parâmetro (query) do canal</label>
          <input id="playbackParam" placeholder="channelId" />
        </div>
      </div>
      <label>ID do canal (valor)</label>
      <input id="playbackChannelId" placeholder="ex: 1234" />
      <div class="hint">Quando a request bater no match, o parâmetro é setado/alterado. Se a API for POST JSON, posso estender depois (por enquanto é query string).</div>
    </section>

    <section class="card">
      <h2>API Login</h2>
      <label><input type="checkbox" id="loginEnabled" /> Ativar preenchimento automático (JSON)</label>
      <label>URL contém (match simples)</label>
      <input id="loginContains" placeholder="login" />
      <div class="row">
        <div>
          <label>Usuário</label>
          <input id="loginUser" placeholder="seu usuario" />
        </div>
        <div>
          <label>Senha</label>
          <input id="loginPass" placeholder="sua senha" type="password" />
        </div>
      </div>
      <div class="row">
        <div>
          <label>Chave JSON do usuário</label>
          <input id="loginUserKey" placeholder="username" />
        </div>
        <div>
          <label>Chave JSON da senha</label>
          <input id="loginPassKey" placeholder="password" />
        </div>
      </div>
      <div class="hint">Best-effort: só altera body quando for <span class="mono">Content-Type: application/json</span> e o body for string JSON.</div>
    </section>

    <section class="card">
      <h2>Rewrites genéricos</h2>
      <label>Regras (JSON array). Exemplo: [{ "enabled": true, "from": "old", "to": "new" }]</label>
      <textarea id="rewrites"></textarea>
      <div class="hint">Útil pra trocar endpoints, domínios ou paths sem hardcode no interceptor.</div>
    </section>

    <section class="card">
      <h2>Debug / Export / Import</h2>
      <label><input type="checkbox" id="debugEnabled" /> Logar interceptações no console</label>
      <div class="actions">
        <button class="good" id="save">Salvar</button>
        <button id="reload">Recarregar do storage</button>
        <button class="bad" id="reset">Resetar</button>
      </div>
      <label>Config atual (somente leitura)</label>
      <textarea id="configPreview" readonly></textarea>
      <div class="hint">A app lê a config em <strong>tempo real</strong> do <span class="mono">localStorage</span> (mesma origem), então basta salvar aqui e recarregar/acionar requests lá.</div>
    </section>
  </main>

  <script>
    const STORAGE_KEY = ${JSON.stringify(CONFIG_STORAGE_KEY)};
    const DEFAULTS = {
      targetPath: ${JSON.stringify(targetPath)},
      manifest: { enabled: false, url: "", matchContains: "" },
      playback: { enabled: false, urlContains: "playback", channelParam: "channelId", channelId: "" },
      login: { enabled: false, urlContains: "login", username: "", password: "", userKey: "username", passKey: "password" },
      rewrites: [],
      debug: { enabled: false }
    };

    const $ = (id) => document.getElementById(id);

    function safeParse(str, fallback) { try { return JSON.parse(str); } catch { return fallback; } }
    function load() {
      const raw = localStorage.getItem(STORAGE_KEY);
      const cfg = Object.assign({}, DEFAULTS, safeParse(raw, {}));

      $("targetPath").value = cfg.targetPath || DEFAULTS.targetPath;
      $("manifestEnabled").checked = !!cfg.manifest?.enabled;
      $("manifestUrl").value = cfg.manifest?.url || "";
      $("manifestMatch").value = cfg.manifest?.matchContains || "";

      $("playbackEnabled").checked = !!cfg.playback?.enabled;
      $("playbackContains").value = cfg.playback?.urlContains || "playback";
      $("playbackParam").value = cfg.playback?.channelParam || "channelId";
      $("playbackChannelId").value = cfg.playback?.channelId || "";

      $("loginEnabled").checked = !!cfg.login?.enabled;
      $("loginContains").value = cfg.login?.urlContains || "login";
      $("loginUser").value = cfg.login?.username || "";
      $("loginPass").value = cfg.login?.password || "";
      $("loginUserKey").value = cfg.login?.userKey || "username";
      $("loginPassKey").value = cfg.login?.passKey || "password";

      $("debugEnabled").checked = !!cfg.debug?.enabled;
      $("rewrites").value = JSON.stringify(cfg.rewrites || [], null, 2);

      refreshUrls();
      preview(cfg);
      return cfg;
    }

    function buildCfgFromForm() {
      const cfg = {
        targetPath: $("targetPath").value.trim() || DEFAULTS.targetPath,
        manifest: {
          enabled: $("manifestEnabled").checked,
          url: $("manifestUrl").value.trim(),
          matchContains: $("manifestMatch").value.trim()
        },
        playback: {
          enabled: $("playbackEnabled").checked,
          urlContains: $("playbackContains").value.trim() || "playback",
          channelParam: $("playbackParam").value.trim() || "channelId",
          channelId: $("playbackChannelId").value.trim()
        },
        login: {
          enabled: $("loginEnabled").checked,
          urlContains: $("loginContains").value.trim() || "login",
          username: $("loginUser").value.trim(),
          password: $("loginPass").value,
          userKey: $("loginUserKey").value.trim() || "username",
          passKey: $("loginPassKey").value.trim() || "password"
        },
        rewrites: safeParse($("rewrites").value, []),
        debug: { enabled: $("debugEnabled").checked }
      };
      if (!Array.isArray(cfg.rewrites)) cfg.rewrites = [];
      return cfg;
    }

    function save() {
      const cfg = buildCfgFromForm();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
      preview(cfg);
      refreshUrls();
      return cfg;
    }

    function preview(cfg) {
      $("configPreview").value = JSON.stringify(cfg, null, 2);
    }

    function refreshUrls() {
      const path = ($("targetPath").value.trim() || DEFAULTS.targetPath);
      const appUrl = location.origin + "/bm" + (path.startsWith("/") ? path : ("/" + path));
      $("appUrl").textContent = appUrl;
    }

    $("save").addEventListener("click", save);
    $("reload").addEventListener("click", load);
    $("reset").addEventListener("click", () => {
      localStorage.removeItem(STORAGE_KEY);
      load();
    });
    $("targetPath").addEventListener("input", refreshUrls);

    $("openApp").addEventListener("click", () => {
      const cfg = save();
      const p = cfg.targetPath || DEFAULTS.targetPath;
      const url = location.origin + "/bm" + (p.startsWith("/") ? p : ("/" + p));
      window.open(url, "_blank", "noopener,noreferrer");
    });
    $("openDirect").addEventListener("click", () => {
      const p = ($("targetPath").value.trim() || DEFAULTS.targetPath);
      window.open(${JSON.stringify(REMOTE_ORIGIN)} + (p.startsWith("/") ? p : ("/" + p)), "_blank", "noopener,noreferrer");
    });

    load();
  </script>
</body>
</html>`;

	return new Response(html, {
		status: HTTP_STATUS.OK,
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Access-Control-Allow-Origin': '*',
			'Cache-Control': 'no-store',
		},
	});
}

export async function relayHandler(request) {
	// Generic proxy for arbitrary URLs (supports methods and body).
	if (request.method === 'OPTIONS') {
		return new Response(null, { status: HTTP_STATUS.NO_CONTENT, headers: CORS_HEADERS });
	}

	try {
		const [targetUrl, decodedHeaders] = handleRequest(request);
		const url = new URL(request.url);

		const incomingHeaders = new Headers(request.headers);
		// Prevent leaking local host/origin; let fetch set Host.
		incomingHeaders.delete('host');
		incomingHeaders.delete('content-length');

		// Merge decoded headers (query param) on top.
		for (const [k, v] of Object.entries(decodedHeaders || {})) incomingHeaders.set(k, v);
		if (!incomingHeaders.get('user-agent')) incomingHeaders.set('User-Agent', USER_AGENTS.FIREFOX);

		const init = {
			method: request.method,
			headers: incomingHeaders,
			redirect: 'follow',
		};
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			init.body = request.body;
		}

		const resp = await fetch(targetUrl, init);
		const cleanHeaders = cleanResponseHeaders(resp.headers);
		stripSecurityHeaders(cleanHeaders);

		return new Response(resp.body, {
			status: resp.status,
			statusText: resp.statusText,
			headers: {
				...cleanHeaders,
				...CORS_HEADERS,
				'Access-Control-Expose-Headers': Object.keys(cleanHeaders).join(', '),
			},
		});
	} catch (error) {
		console.error('Error in relay:', error);
		return new Response(
			JSON.stringify({
				error: 'Relay error',
				message: error.message,
			}),
			{
				status: HTTP_STATUS.SERVER_ERROR,
				headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
			}
		);
	}
}

export async function bitmovinProxyHandler(request) {
	// Reverse proxy for https://development.3ss.tv/*
	if (request.method === 'OPTIONS') {
		return new Response(null, { status: HTTP_STATUS.NO_CONTENT, headers: CORS_HEADERS });
	}

	const url = new URL(request.url);
	const path = url.pathname === '/bm' ? '/bm/' : url.pathname;
	const upstreamPath = path.startsWith('/bm/') ? path.slice('/bm'.length) : '/';
	const upstreamUrl = `${REMOTE_ORIGIN}${upstreamPath}${url.search}`;

	const headers = new Headers(request.headers);
	headers.delete('host');
	headers.delete('content-length');
	if (!headers.get('user-agent')) headers.set('User-Agent', USER_AGENTS.FIREFOX);

	const init = {
		method: request.method,
		headers,
		redirect: 'follow',
	};
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		init.body = request.body;
	}

	const resp = await fetch(upstreamUrl, init);
	const contentType = resp.headers.get('content-type') || '';

	// Copy headers (cleaned), remove CSP-like restrictions, add CORS
	const cleanHeaders = cleanResponseHeaders(resp.headers);
	stripSecurityHeaders(cleanHeaders);

	// For HTML, inject interceptor + rewrite resource URLs.
	if (contentType.includes('text/html')) {
		const upstreamHtml = await resp.text();
		const rewritten = rewriteHtmlResourceUrls(upstreamHtml);
		const injected = injectInterceptor(rewritten, url.origin, url.pathname);
		return new Response(injected, {
			status: resp.status,
			statusText: resp.statusText,
			headers: {
				...cleanHeaders,
				...CORS_HEADERS,
				'Content-Type': 'text/html; charset=utf-8',
				'Cache-Control': 'no-store',
			},
		});
	}

	// Default: stream through (JS/CSS/images/etc)
	return new Response(resp.body, {
		status: resp.status,
		statusText: resp.statusText,
		headers: {
			...cleanHeaders,
			...CORS_HEADERS,
			'Access-Control-Expose-Headers': Object.keys(cleanHeaders).join(', '),
		},
	});
}

