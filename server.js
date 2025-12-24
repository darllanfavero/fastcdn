import http from 'node:http';
import { Readable } from 'node:stream';

import worker from './src/index.js';

function buildFullUrl(req) {
	const host = req.headers.host || '127.0.0.1';
	const proto = (req.headers['x-forwarded-proto'] || 'http').toString().split(',')[0].trim() || 'http';
	return new URL(req.url || '/', `${proto}://${host}`);
}

function nodeHeadersToWebHeaders(nodeHeaders) {
	const headers = new Headers();
	for (const [key, value] of Object.entries(nodeHeaders)) {
		if (typeof value === 'undefined') continue;
		if (Array.isArray(value)) headers.set(key, value.join(','));
		else headers.set(key, String(value));
	}
	return headers;
}

function writeResponse(res, response) {
	res.statusCode = response.status;
	// statusMessage is optional; Node may ignore non-standard messages.
	try {
		res.statusMessage = response.statusText || res.statusMessage;
	} catch {
		// ignore
	}

	response.headers.forEach((value, key) => {
		// Node handles these itself and setting them can cause issues.
		if (key.toLowerCase() === 'transfer-encoding') return;
		if (key.toLowerCase() === 'content-length') return;
		res.setHeader(key, value);
	});

	if (!response.body) {
		res.end();
		return;
	}

	Readable.fromWeb(response.body).pipe(res);
}

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1';

const server = http.createServer(async (req, res) => {
	try {
		const url = buildFullUrl(req);
		const headers = nodeHeadersToWebHeaders(req.headers);

		const init = {
			method: req.method || 'GET',
			headers,
		};

		// Only attach body for methods that can have a body.
		if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
			// Node's fetch requires duplex when body is a stream
			init.body = req;
			init.duplex = 'half';
		}

		const request = new Request(url, init);
		const response = await worker.fetch(request, {}, {});
		writeResponse(res, response);
	} catch (err) {
		console.error('Server error:', err);
		res.statusCode = 500;
		res.setHeader('Content-Type', 'text/plain; charset=utf-8');
		res.end('Internal Server Error');
	}
});

server.listen(port, host, () => {
	console.log(`Servidor ativo em http://${host}:${port}`);
});

