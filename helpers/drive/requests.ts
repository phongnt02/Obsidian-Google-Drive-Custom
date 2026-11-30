import type ObsidianGoogleDrive from '../../main';
import { Notice, requestUrl, RequestUrlResponse } from 'obsidian';
import { DriveError } from './types';

interface RequestOptions {
	body?: BodyInit;
	headers?: Record<string, string>;
	json?: unknown;
}

interface DriveResponse {
	readonly ok: boolean;
	readonly status: number;
	arrayBuffer(): Promise<ArrayBuffer>;
	json<T>(): Promise<T>;
	text(): Promise<string>;
}

const serializeBody = async (
	options: RequestOptions,
): Promise<{ body?: string | ArrayBuffer; contentType?: string }> => {
	if (options.json !== undefined) {
		return {
			body: JSON.stringify(options.json),
			contentType: 'application/json',
		};
	}

	if (options.body === undefined || options.body === null) return {};
	if (typeof options.body === 'string') return { body: options.body };
	if (options.body instanceof ArrayBuffer) return { body: options.body };
	if (ArrayBuffer.isView(options.body)) {
		return {
			body: options.body.buffer.slice(
				options.body.byteOffset,
				options.body.byteOffset + options.body.byteLength,
			),
		};
	}

	const encoded = new Request('https://localhost', {
		method: 'POST',
		body: options.body,
	});
	return {
		body: await encoded.arrayBuffer(),
		contentType: encoded.headers.get('Content-Type') ?? undefined,
	};
};

const toDriveResponse = (response: RequestUrlResponse): DriveResponse => ({
	ok: response.status >= 200 && response.status < 300,
	status: response.status,
	arrayBuffer: async () => response.arrayBuffer,
	json: async <T>() => response.json as T,
	text: async () => response.text,
});

const MAX_RETRIES = 4;
const RATE_LIMIT_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded'];

export const sleep = (ms: number) =>
	new Promise<void>((resolve) => window.setTimeout(resolve, ms));

// Exponential backoff with jitter, as recommended by the Drive API docs.
const backoffDelay = (attempt: number) =>
	2 ** attempt * 1000 + Math.random() * 1000;

const retryAfterMs = (response: RequestUrlResponse) => {
	const header = Object.entries(response.headers ?? {}).find(
		([key]) => key.toLowerCase() === 'retry-after',
	)?.[1];
	const seconds = Number(header);
	return header && Number.isFinite(seconds) ? seconds * 1000 : undefined;
};

const isRetryable = (response: RequestUrlResponse) => {
	if (response.status === 429 || response.status >= 500) return true;
	if (response.status !== 403) return false;
	// Drive also reports rate limits as 403; other 403s (permissions) are permanent.
	try {
		const { error } = JSON.parse(response.text) as {
			error?: { errors?: { reason?: string }[] };
		};
		return !!error?.errors?.some(({ reason }) =>
			RATE_LIMIT_REASONS.includes(reason ?? ''),
		);
	} catch {
		return false;
	}
};

let pendingRefresh: Promise<unknown> | undefined;

// Parallel requests (batchAsync runs 10 at a time) would otherwise each hit the token endpoint.
const refreshOnce = (t: ObsidianGoogleDrive) => {
	pendingRefresh ??= refreshAccessToken(t).finally(() => {
		pendingRefresh = undefined;
	});
	return pendingRefresh;
};

export const getDriveAgent = (t: ObsidianGoogleDrive) => {
	const send = (
		method: string,
		path: string,
		options: RequestOptions = {},
	) => {
		const response = (async () => {
			const { body, contentType } = await serializeBody(options);

			for (let attempt = 0; ; attempt++) {
				const needsToken =
					!t.accessToken.token ||
					t.accessToken.expiresAt - Date.now() < 60_000;
				if (needsToken && t.settings.refreshToken) {
					await refreshOnce(t);
				}

				const headers = { ...options.headers };
				if (t.accessToken.token) {
					headers.Authorization = `Bearer ${t.accessToken.token}`;
				}

				let result: RequestUrlResponse;
				try {
					result = await requestUrl({
						url: new URL(path, 'https://www.googleapis.com/').toString(),
						method,
						headers,
						body,
						contentType,
						throw: false,
					});
				} catch (error) {
					// A POST that died in flight may already have created the file on
					// Drive, so only idempotent methods are retried on network errors.
					if (method !== 'POST' && attempt < MAX_RETRIES) {
						await sleep(backoffDelay(attempt));
						continue;
					}
					throw error;
				}

				if (result.status >= 200 && result.status < 300) {
					return toDriveResponse(result);
				}

				// Access token revoked or expired early: refresh and retry once.
				if (result.status === 401 && attempt === 0 && t.settings.refreshToken) {
					t.accessToken = { token: '', expiresAt: 0 };
					continue;
				}

				if (attempt < MAX_RETRIES && isRetryable(result)) {
					console.warn(
						`Google Drive ${method} ${path} returned HTTP ${result.status}, retrying (attempt ${attempt + 1}/${MAX_RETRIES})`,
					);
					await sleep(retryAfterMs(result) ?? backoffDelay(attempt));
					continue;
				}

				throw new DriveError(
					`Google Drive API error: ${result.status}`,
					'httpRequest',
					{ httpStatus: result.status },
				);
			}
		})();

		return {
			arrayBuffer: () => response.then((result) => result.arrayBuffer()),
			json: <T>() => response.then((result) => result.json<T>()),
			text: () => response.then((result) => result.text()),
			then: response.then.bind(response),
		};
	};

	return {
		get: (path: string, options?: RequestOptions) =>
			send('GET', path, options),
		post: (path: string, options?: RequestOptions) =>
			send('POST', path, options),
		patch: (path: string, options?: RequestOptions) =>
			send('PATCH', path, options),
		delete: (path: string, options?: RequestOptions) =>
			send('DELETE', path, options),
	};
};

const isInvalidGrant = (body: string) => {
	try {
		return (JSON.parse(body) as { error?: string }).error === 'invalid_grant';
	} catch {
		return false;
	}
};

export const refreshAccessToken = async (
	t: ObsidianGoogleDrive,
	refreshToken?: string,
) => {
	try {
		const token = refreshToken || t.settings.refreshToken;
		const response = await requestUrl({
			url: 'https://oauth2.googleapis.com/token',
			method: 'POST',
			contentType: 'application/x-www-form-urlencoded',
			body: new URLSearchParams({
				client_id: t.settings.clientId,
				client_secret: t.settings.clientSecret,
				grant_type: 'refresh_token',
				refresh_token: token,
			}).toString(),
			throw: false,
		});

		if ([400, 401, 403].includes(response.status)) {
			console.error(
				`Refresh token rejected (HTTP ${response.status}): ${response.text}`,
			);
			new Notice(
				isInvalidGrant(response.text)
					? 'Google expired or revoked your refresh token. If your OAuth consent screen is still in "Testing" mode, Google expires tokens after 7 days: publish the app to "In production" in Google Cloud Console, then log in again.'
					: 'Your refresh token was rejected. Please add a new refresh token and try again.',
				0,
			);
			return;
		}

		if (response.status < 200 || response.status >= 300) {
			new Notice(
				`Could not refresh your access token (HTTP ${response.status}). Your refresh token was kept; please try again.`,
			);
			return;
		}

		const { expires_in, access_token } = response.json as {
			expires_in: number;
			access_token: string;
		};

		t.accessToken = {
			token: access_token,
			expiresAt: Date.now() + expires_in * 1000,
		};
		return t.accessToken;
	} catch {
		new Notice(
			'Could not refresh your access token. Your refresh token was kept; check your connection and try again.',
		);
	}
	return;
};
