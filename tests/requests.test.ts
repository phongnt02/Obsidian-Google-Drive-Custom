import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('window', globalThis);

const mocks = vi.hoisted(() => ({
	notices: [] as string[],
	requestUrl: vi.fn(),
}));

vi.mock('obsidian', () => ({
	Notice: class {
		constructor(message: string) {
			mocks.notices.push(message);
		}
	},
	requestUrl: mocks.requestUrl,
}));

import { getDriveAgent, refreshAccessToken } from '../helpers/drive/requests';

const response = (status: number, json: unknown = {}, text = '') => ({
	status,
	headers: {},
	arrayBuffer: new ArrayBuffer(0),
	json,
	text,
});

const createPlugin = () => ({
	accessToken: { token: '', expiresAt: 0 },
	settings: {
		refreshToken: 'saved-token',
		clientId: 'custom-client-id',
		clientSecret: 'custom-client-secret',
	},
	saveSettings: vi.fn(async () => undefined),
});

describe('refreshAccessToken', () => {
	beforeEach(() => {
		mocks.notices.length = 0;
		mocks.requestUrl.mockReset();
	});

	it.each([400, 401, 403])(
		'keeps credentials when a token is rejected with HTTP %s',
		async (status) => {
			mocks.requestUrl.mockResolvedValue(response(status));
			const plugin = createPlugin();
			plugin.accessToken = { token: 'cached-access', expiresAt: 1234 };

			await refreshAccessToken(plugin as never);

			expect(plugin.settings.refreshToken).toBe('saved-token');
			expect(plugin.accessToken).toEqual({
				token: 'cached-access',
				expiresAt: 1234,
			});
			expect(plugin.saveSettings).not.toHaveBeenCalled();
		},
	);

	it('explains the 7-day Testing-mode expiry on invalid_grant', async () => {
		mocks.requestUrl.mockResolvedValue(
			response(400, {}, JSON.stringify({ error: 'invalid_grant' })),
		);

		await refreshAccessToken(createPlugin() as never);

		expect(mocks.notices.at(-1)).toContain('7 days');
	});

	it.each([429, 500, 503])(
		'keeps the token after transient HTTP %s',
		async (status) => {
			mocks.requestUrl.mockResolvedValue(response(status));
			const plugin = createPlugin();

			await refreshAccessToken(plugin as never);

			expect(plugin.settings.refreshToken).toBe('saved-token');
			expect(plugin.saveSettings).not.toHaveBeenCalled();
			expect(mocks.notices.at(-1)).toContain('please try again');
		},
	);

	it('does not clear the saved token when a replacement token is rejected', async () => {
		mocks.requestUrl.mockResolvedValue(response(401));
		const plugin = createPlugin();

		await refreshAccessToken(plugin as never, 'replacement-token');

		expect(plugin.settings.refreshToken).toBe('saved-token');
		expect(plugin.accessToken).toEqual({ token: '', expiresAt: 0 });
		expect(plugin.saveSettings).not.toHaveBeenCalled();
	});

	it('keeps the token after a network failure', async () => {
		mocks.requestUrl.mockRejectedValue(new Error('offline'));
		const plugin = createPlugin();

		await refreshAccessToken(plugin as never);

		expect(plugin.settings.refreshToken).toBe('saved-token');
		expect(plugin.saveSettings).not.toHaveBeenCalled();
	});

	it('stores a successful access token and expiry', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(1_000);
		mocks.requestUrl.mockResolvedValue(
			response(200, { access_token: 'access', expires_in: 3600 }),
		);
		const plugin = createPlugin();

		await expect(refreshAccessToken(plugin as never)).resolves.toEqual({
			token: 'access',
			expiresAt: 3_601_000,
		});
		expect(mocks.requestUrl).toHaveBeenCalledWith(
			{
				url: 'https://oauth2.googleapis.com/token',
				method: 'POST',
				contentType: 'application/x-www-form-urlencoded',
				body: new URLSearchParams({
					client_id: 'custom-client-id',
					client_secret: 'custom-client-secret',
					grant_type: 'refresh_token',
					refresh_token: 'saved-token',
				}).toString(),
				throw: false,
			},
		);
	});

	it('rejects when client credentials are missing', async () => {
		mocks.requestUrl.mockResolvedValue(response(400));
		const plugin = createPlugin();
		plugin.settings.clientSecret = '';

		await refreshAccessToken(plugin as never);

		expect(mocks.notices.at(-1)).toContain(
			'Your refresh token was rejected',
		);
	});
});

describe('getDriveAgent', () => {
	it('adds authorization and serializes JSON requests', async () => {
		mocks.requestUrl.mockResolvedValue(response(200, { id: 'file-id' }));
		const plugin = createPlugin();
		plugin.accessToken = {
			token: 'access-token',
			expiresAt: Date.now() + 3_600_000,
		};

		const result = await getDriveAgent(plugin as never)
			.post('drive/v3/files', { json: { name: 'note.md' } })
			.json<{ id: string }>();

		expect(result).toEqual({ id: 'file-id' });
		expect(mocks.requestUrl).toHaveBeenCalledWith(
			expect.objectContaining({
				url: 'https://www.googleapis.com/drive/v3/files',
				method: 'POST',
				headers: { Authorization: 'Bearer access-token' },
				body: '{"name":"note.md"}',
				contentType: 'application/json',
				throw: false,
			}),
		);
	});

	describe('retries', () => {
		const authed = () => {
			const plugin = createPlugin();
			plugin.accessToken = {
				token: 'access-token',
				expiresAt: Date.now() + 3_600_000,
			};
			return plugin;
		};
		const run = async (promise: Promise<unknown>) => {
			const settled = promise.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			await vi.runAllTimersAsync();
			return settled;
		};
		const rateLimited = response(
			403,
			{},
			JSON.stringify({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }),
		);

		beforeEach(() => {
			mocks.requestUrl.mockReset();
			vi.useFakeTimers();
		});
		afterEach(() => vi.useRealTimers());

		it.each([
			['429', response(429)],
			['503', response(503)],
			['403 rate limit', rateLimited],
		])('retries after %s then succeeds', async (_label, failure) => {
			mocks.requestUrl
				.mockResolvedValueOnce(failure)
				.mockResolvedValueOnce(response(200, { id: 'ok' }));

			const result = await run(
				getDriveAgent(authed() as never).get('drive/v3/files').json(),
			);

			expect(result).toEqual({ value: { id: 'ok' } });
			expect(mocks.requestUrl).toHaveBeenCalledTimes(2);
		});

		it('does not retry a permission 403', async () => {
			mocks.requestUrl.mockResolvedValue(
				response(403, {}, JSON.stringify({ error: { errors: [{ reason: 'forbidden' }] } })),
			);

			const result = await run(
				getDriveAgent(authed() as never).get('drive/v3/files').json(),
			);

			expect(result).toHaveProperty('error');
			expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
		});

		it('gives up after the retry limit', async () => {
			mocks.requestUrl.mockResolvedValue(response(500));

			const result = await run(
				getDriveAgent(authed() as never).get('drive/v3/files').json(),
			);

			expect(result).toHaveProperty('error');
			expect(mocks.requestUrl).toHaveBeenCalledTimes(5);
		});

		it('retries network errors for GET but not for POST', async () => {
			mocks.requestUrl
				.mockRejectedValueOnce(new Error('offline'))
				.mockResolvedValueOnce(response(200, { id: 'ok' }));
			const agent = getDriveAgent(authed() as never);

			expect(await run(agent.get('drive/v3/files').json())).toEqual({
				value: { id: 'ok' },
			});

			mocks.requestUrl.mockReset();
			mocks.requestUrl.mockRejectedValueOnce(new Error('offline'));
			expect(await run(agent.post('drive/v3/files').json())).toHaveProperty('error');
			expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
		});

		it('refreshes the access token once on 401 and retries', async () => {
			mocks.requestUrl
				.mockResolvedValueOnce(response(401))
				.mockResolvedValueOnce(response(200, { access_token: 'fresh', expires_in: 3600 }))
				.mockResolvedValueOnce(response(200, { id: 'ok' }));

			const result = await run(
				getDriveAgent(authed() as never).get('drive/v3/files').json(),
			);

			expect(result).toEqual({ value: { id: 'ok' } });
			expect(mocks.requestUrl).toHaveBeenLastCalledWith(
				expect.objectContaining({ headers: { Authorization: 'Bearer fresh' } }),
			);
		});

		it('shares one token refresh across parallel requests', async () => {
			mocks.requestUrl.mockImplementation(async ({ url }: { url: string }) =>
				url.includes('oauth2')
					? response(200, { access_token: 'fresh', expires_in: 3600 })
					: response(200, { id: 'ok' }),
			);
			const agent = getDriveAgent(createPlugin() as never);

			await run(
				Promise.all([1, 2, 3].map(() => agent.get('drive/v3/files').json())),
			);

			const refreshCalls = mocks.requestUrl.mock.calls.filter(([options]) =>
				(options as { url: string }).url.includes('oauth2'),
			);
			expect(refreshCalls).toHaveLength(1);
		});
	});
});
