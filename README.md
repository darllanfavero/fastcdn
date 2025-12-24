## Cloudflare Proxy

This application serves as a proxy for HLS streams, Images and enabling secure access to media content.

### Deploy Using Cloudflare deploy button

- Enter valid Cloudflare API key and Account ID.
- Enable github workflows
- Run **`deploy`** workflow in your forked repo actions `https://github.com/[User-Name]/[Repo-Name]/actions/workflows/deploy.yml` .

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Toasty360/Roxy)

> [!TIP]
> Dont' forget to run the workflow

### Deploy Manually

- Setup wrangler on your system.
- Download the source code.
- Run `npm install`
- Run `npm run dev` or `wrangler dev` in your terminal to start a development server
- Open a browser tab at http://localhost:8787/ to see your worker in action
- Run `wrangler deploy` to publish your worker

### Proxy Endpoint

- `/proxy` - for HLS
- `/cors` - for Images/Web pages
- `/image` - for Images/Web pages
- `/thumbnail` - for thumbnail images
- `/panel` - Painel do interceptador (Bitmovin / APIs / Manifest)
- `/bm/...` - Reverse proxy da `development.3ss.tv` (injeta interceptor de `fetch`/`XHR`)
- `/relay` - Proxy genérico para qualquer URL (útil p/ manifest `.mpd` em outro domínio)

Use the following format to access the proxy:

```
/proxy?url=<encoded_m3u8_url>&headers=<encoded_headers>
```

- **`url`**: Base64-encoded M3U8 URL.
- **`headers`**: (Optional) Base64-encoded JSON string for custom headers.

---

### Encoding Instructions

#### Encode M3U8 URL:

```javascript
btoa('https://example.com/stream.m3u8');
```

or you can do this.

```javascript
encodeURIComponent('https://example.com/stream.m3u8');
```

#### Encode Headers (if needed):

```javascript
btoa(JSON.stringify({ Referer: 'https://kiwik.si' }));
```

or you can do this.

```javascript
encodeURIComponent(JSON.stringify({ Referer: 'https://kiwik.si' }));
```

#### Referer header

Just add `ref` to the url

```URL
&ref=example.com
```

---

## Bitmovin Interceptor (painel + proxy)

### Como usar (local)

- Rode `npm install`
- Rode `npm run dev` (ou `wrangler dev`)
- Abra o painel em `http://localhost:8787/panel`
- Clique em **"Abrir app (proxy + intercept)"**

### Como usar em VPS (Ubuntu 20.04 / glibc antiga)

No Ubuntu 20.04, o `wrangler dev` pode falhar por causa do binário `workerd` exigir glibc mais nova.
Para evitar isso, rode o modo **Node server** (sem workerd):

- Rode `npm install`
- Rode `npm run server`
- Abra:
  - `http://SEU_IP:8787/panel` (direto)
  - ou via Nginx (porta 80/443), se você tiver configurado reverse proxy

### O que ele faz

- A rota `/bm/...` carrega a página da `development.3ss.tv` via reverse proxy para manter **same-origin** (evita CORS quebrar a app).
- O HTML é modificado para:
  - reescrever assets `/` → `/bm/...`
  - injetar um interceptor que permite:
    - **override de manifest `.mpd`**
    - troca de **parâmetros da API de playback** (ex: id do canal via querystring)
    - preenchimento automático de **login** (best-effort em JSON)
    - **rewrites genéricos** (de/para) por substring

> Nota: usuário/senha ficam no `localStorage` do navegador (não é armazenado no Worker).

## Hianime Streams Loading Issue

### 🚨 Problem

Hianime video streams fail to load when accessed through Cloudflare Workers proxy instead use Vercel instance.

## Root Cause

Cloudflare Workers ignore custom HTTPS ports (e.g., `:2228`) in `fetch()` requests after deployment.

| Environment                    | Status   |
| ------------------------------ | -------- |
| Development (`wrangler dev`)   | ✅ Works |
| Production (`wrangler deploy`) | ❌ Fails |

## ℹ️ Cloudflare Known Issue

This is a documented limitation of Cloudflare Workers:

[Fetch requests ignore non-standard HTTPS ports](https://developers.cloudflare.com/workers/platform/known-issues/#fetch-requests-ignore-non-standard-https-ports)

[Custom ports for outgoing HTTPS requests from Workers are ignored · Issue #5998 · cloudflare/cloudflare-docs](https://github.com/cloudflare/cloudflare-docs/issues/5998)

**Affected Scenarios:**

- All `fetch()` requests to non-standard HTTPS ports (e.g., `:2228`, `:8443`)
- Any Worker making requests to custom HTTPS ports
