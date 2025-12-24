import proxy from './logic/proxy.js';
import handleCorsRequest from './logic/cors.js';
import { thumbnailHandler } from './logic/thumbnails.js';
import { handleRequest } from './utils/helpers.js';
import { bitmovinProxyHandler, panelHandler, relayHandler } from './logic/bitmovin.js';

const handlePath = {
	'/proxy': proxy,
	'/cors': handleCorsRequest,
	'/image': handleCorsRequest,
	'/thumbnail': thumbnailHandler,
};
export default {
	async fetch(request, env, context) {
		const url = new URL(request.url);
		let path = url.pathname;

		path = path.endsWith('/') && path.length > 1 ? path.slice(0, -1) : path;

		try {
			// Bitmovin reverse-proxy + panel
			if (path === '/panel') {
				return panelHandler(request);
			}
			if (path === '/relay') {
				return relayHandler(request);
			}
			if (path === '/bm' || path.startsWith('/bm/')) {
				return bitmovinProxyHandler(request);
			}

			if (handlePath[path]) {
				if (path === '/proxy') {
					return handlePath[path](request, env, context);
				}
				return handlePath[path](...handleRequest(request));
			}

			if (path === '/favicon.ico') {
				return new Response(null, { status: 200 });
			}

			if (path === '/') {
				return new Response(
					JSON.stringify({
						message: 'Welcome to Roxy',
						endpoints: {
							'/proxy': 'For HLS',
							'/cors': 'For CORS',
							'/image': 'For Manga Images',
							'/thumbnail': 'For Thumbnails',
							'/panel': 'Bitmovin Interceptor Panel',
							'/bm/...': 'Reverse proxy for development.3ss.tv (with interceptor injection)',
							'/relay': 'Generic proxy for arbitrary URLs',
						},
					}),
					{
						status: 200,
						headers: {
							'Content-Type': 'application/json',
							'Access-Control-Allow-Origin': '*',
						},
					}
				);
			}

			return new Response('Not Found', { status: 404 }); // Changed from 403 to 404
		} catch (error) {
			console.error('Handler error:', error);
			return new Response('Internal Server Error', {
				status: 500,
				headers: { 'Access-Control-Allow-Origin': '*' },
			});
		}
	},
};
