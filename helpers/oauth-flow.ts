import { Notice, requestUrl } from 'obsidian';
import * as http from 'http';
import { URL } from 'url';

const REDIRECT_PORT = 48321;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}`;
const SCOPES = ['https://www.googleapis.com/auth/drive'];

export interface OAuthTokens {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	token_type: string;
	scope: string;
}

export interface OAuthResult {
	code: string;
	codeVerifier: string;
}

const base64Url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');

const randomString = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

const codeChallengeFor = async (verifier: string) =>
	base64Url(
		new Uint8Array(
			await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
		),
	);

const escapeHtml = (value: string) =>
	value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');

export const getAuthorizationUrl = (
	clientId: string,
	state: string,
	codeChallenge: string,
): string => {
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		response_type: 'code',
		scope: SCOPES.join(' '),
		access_type: 'offline',
		prompt: 'consent',
		// state guards against forged callbacks; PKCE binds the code to this login attempt.
		state,
		code_challenge: codeChallenge,
		code_challenge_method: 'S256',
	});

	return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
};

export const exchangeCodeForTokens = async (
	clientId: string,
	clientSecret: string,
	code: string,
	codeVerifier: string,
): Promise<OAuthTokens | null> => {
	try {
		const response = await requestUrl({
			url: 'https://oauth2.googleapis.com/token',
			method: 'POST',
			contentType: 'application/x-www-form-urlencoded',
			body: new URLSearchParams({
				client_id: clientId,
				client_secret: clientSecret,
				code,
				grant_type: 'authorization_code',
				redirect_uri: REDIRECT_URI,
				code_verifier: codeVerifier,
			}).toString(),
			throw: false,
		});

		if (response.status < 200 || response.status >= 300) {
			console.error('Token exchange failed:', response.text);
			new Notice(`Failed to exchange authorization code: ${response.text}`);
			return null;
		}

		return response.json as OAuthTokens;
	} catch (error) {
		console.error('Token exchange error:', error);
		new Notice('Failed to exchange authorization code. Please try again.');
		return null;
	}
};

export const startOAuthFlow = async (
	clientId: string,
): Promise<OAuthResult> => {
	const state = randomString();
	const codeVerifier = randomString();
	const codeChallenge = await codeChallengeFor(codeVerifier);

	return new Promise((resolve, reject) => {
		let server: http.Server | null = null;
		let timeoutId: ReturnType<typeof setTimeout> | null = null;

		const cleanup = () => {
			if (timeoutId) {
				clearTimeout(timeoutId);
				timeoutId = null;
			}
			if (server) {
				server.close();
				server = null;
			}
		};

		server = http.createServer((req, res) => {
			const url = new URL(req.url!, `http://localhost:${REDIRECT_PORT}`);
			const code = url.searchParams.get('code');
			const error = url.searchParams.get('error');

			if ((code || error) && url.searchParams.get('state') !== state) {
				// Not our callback (stale tab or forged request): ignore and keep waiting.
				res.writeHead(400, { 'Content-Type': 'text/plain' });
				res.end('Invalid state');
				return;
			}

			if (error) {
				res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(`
					<html>
					<head><title>OAuth Error</title></head>
					<body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 400px; margin: 50px auto; text-align: center;">
						<h2>Authorization Failed</h2>
						<p>Error: ${escapeHtml(error)}</p>
						<p>You can close this window and try again.</p>
					</body>
					</html>
				`);
				cleanup();
				reject(new Error(error));
				return;
			}

			if (code) {
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(`
					<html>
					<head><title>OAuth Success</title></head>
					<body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 400px; margin: 50px auto; text-align: center;">
						<h2>Authorization Successful!</h2>
						<p>You can close this window and return to Obsidian.</p>
						<script>setTimeout(() => window.close(), 2000);</script>
					</body>
					</html>
				`);
				cleanup();
				resolve({ code, codeVerifier });
				return;
			}

			res.writeHead(404, { 'Content-Type': 'text/plain' });
			res.end('Not found');
		});

		server.listen(REDIRECT_PORT, '127.0.0.1', () => {
			const authUrl = getAuthorizationUrl(clientId, state, codeChallenge);
			window.open(authUrl, '_blank');
		});

		server.on('error', (err) => {
			console.error('OAuth server error:', err);
			cleanup();
			new Notice('Failed to start local server for OAuth. Please try again.');
			reject(err);
		});

		timeoutId = setTimeout(() => {
			cleanup();
			new Notice('OAuth timed out. Please try again.');
			reject(new Error('OAuth timeout'));
		}, 120_000);
	});
};
