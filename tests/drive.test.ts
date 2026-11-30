import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestUrl = vi.hoisted(() => vi.fn());

vi.mock('obsidian', () => ({
	Notice: class {},
	requestUrl,
	TAbstractFile: class {},
	TFolder: class {},
}));

import {
	getDriveClient,
	isHiddenPath,
	parseFolderList,
	splitPath,
	unSplitPath,
} from '../helpers/drive/client';
import { validateHiddenFolder } from '../helpers/drive/utils';

const createPlugin = () =>
	({
		accessToken: {
			token: 'access-token',
			expiresAt: Date.now() + 3_600_000,
		},
		app: { vault: { getName: () => 'Test vault' } },
		settings: { refreshToken: 'refresh-token', rootFolderId: '' },
		saveSettings: vi.fn(async () => undefined),
	}) as never;

describe('Drive path properties', () => {
	it('round-trips paths longer than a Drive property value', () => {
		const path = `${'folder/'.repeat(20)}note.md`;

		expect(unSplitPath(splitPath(path))).toBe(path);
		expect(
			Object.values(splitPath(path)).every((part) => part.length <= 100),
		).toBe(true);
	});

	it('splits Unicode paths by UTF-8 byte length', () => {
		const path = `${'资料/😀/'.repeat(20)}笔记.md`;
		const properties = splitPath(path);
		const encoder = new TextEncoder();

		expect(unSplitPath(properties)).toBe(path);
		expect(Object.keys(properties).length).toBeGreaterThan(1);
		expect(
			Object.values(properties).every(
				(part) => encoder.encode(part).length <= 100,
			),
		).toBe(true);
	});
});

describe('Drive batch deletion', () => {
	beforeEach(() => {
		requestUrl.mockReset();
		requestUrl.mockImplementation(
			async ({ body }: { body?: string | ArrayBuffer }) => {
				const requestBody = typeof body === 'string' ? body : '';
				const requestCount =
					requestBody.match(/^DELETE /gm)?.length ?? 0;
				return {
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: {},
					text: Array.from(
						{ length: requestCount },
						() => 'HTTP/1.1 204 No Content',
					).join('\r\n'),
				};
			},
		);
	});

	it('sends raw multipart/mixed requests instead of FormData', async () => {
		const drive = getDriveClient(createPlugin());

		await expect(drive.batchDelete(['file-1', 'file-2'])).resolves.toBe(
			true,
		);

		const request = requestUrl.mock.calls[0]?.[0] as {
			body: string;
			headers: Record<string, string>;
		};
		const boundary = request.headers['Content-Type']?.split('boundary=')[1];

		expect(boundary).toBeTruthy();
		expect(request.body).toContain(`--${boundary}`);
		expect(request.body).toContain('Content-Type: application/http');
		expect(request.body).toContain(
			'DELETE /drive/v3/files/file-1 HTTP/1.1',
		);
		expect(request.body).not.toContain('Content-Disposition: form-data');
		expect(request.body).toMatch(new RegExp(`--${boundary}--\\r\\n$`));
	});

	it('splits more than 100 deletions into multiple requests', async () => {
		const drive = getDriveClient(createPlugin());
		const ids = Array.from({ length: 101 }, (_, index) => `file-${index}`);

		await expect(drive.batchDelete(ids)).resolves.toBe(true);

		const firstRequest = requestUrl.mock.calls[0]?.[0] as
			| { body?: unknown }
			| undefined;
		const secondRequest = requestUrl.mock.calls[1]?.[0] as
			| { body?: unknown }
			| undefined;
		const firstBody =
			typeof firstRequest?.body === 'string' ? firstRequest.body : '';
		const secondBody =
			typeof secondRequest?.body === 'string' ? secondRequest.body : '';

		expect(requestUrl).toHaveBeenCalledTimes(2);
		expect(firstBody.match(/^DELETE /gm)).toHaveLength(100);
		expect(secondBody.match(/^DELETE /gm)).toHaveLength(1);
	});

	it('fails when any nested deletion fails', async () => {
		requestUrl.mockResolvedValueOnce({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			json: {},
			text: ['HTTP/1.1 204 No Content', 'HTTP/1.1 404 Not Found'].join(
				'\r\n',
			),
		});
		const drive = getDriveClient(createPlugin());

		await expect(
			drive.batchDelete(['file-1', 'missing-file']),
		).rejects.toThrow('Batch delete partially failed');
	});
});

describe('Drive root folder persistence', () => {
	it('validates a persisted root once and then reuses it', async () => {
		requestUrl.mockResolvedValue({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			text: '',
			json: {
				files: [
					{
						id: 'root-id',
						mimeType: 'application/vnd.google-apps.folder',
						trashed: false,
						properties: {
							obsidian: 'vault',
							vault: 'Test vault',
						},
					},
				],
			},
		});
		const plugin = {
			accessToken: {
				token: 'access-token',
				expiresAt: Date.now() + 3_600_000,
			},
			app: { vault: { getName: () => 'Test vault' } },
			settings: {
				refreshToken: 'refresh-token',
			},
			saveSettings: vi.fn(async () => undefined),
		};
		const drive = getDriveClient(plugin as never);

		await expect(drive.getRootFolderId(true)).resolves.toBe('root-id');
		await expect(drive.getRootFolderId()).resolves.toBe('root-id');

		expect(requestUrl).toHaveBeenCalledOnce();
		expect(plugin.saveSettings).toHaveBeenCalledOnce();
	});
});

describe('hidden folders', () => {
	it('detects dot-segments anywhere in the path', () => {
		expect(isHiddenPath('.claude/a.md')).toBe(true);
		expect(isHiddenPath('notes/.assets/a.png')).toBe(true);
		expect(isHiddenPath('notes/a.md')).toBe(false);
	});

	it('parses a comma-separated folder list', () => {
		expect(parseFolderList(' .claude/, , notes/.assets ,.claude')).toEqual([
			'.claude',
			'notes/.assets',
		]);
	});

	it.each([
		['.claude', undefined],
		['notes/.assets', undefined],
		['notes', 'dot-folder'],
		['.claude\\agents', 'forward slashes'],
		['C:/Users/x/.claude', 'forward slashes'],
		['../.claude', 'inside the vault'],
		['cfg/plugins', 'already synced'],
	])('validates %s', (folder, expected) => {
		const error = validateHiddenFolder(folder, 'cfg');
		if (expected) expect(error).toContain(expected);
		else expect(error).toBeUndefined();
	});

	const createHiddenPlugin = (
		syncedHiddenFolders: string,
		hiddenFileMtimes: Record<string, number>,
	) => {
		const files: Record<string, { files: string[]; folders: string[] }> = {
			cfg: { files: [], folders: [] },
			'cfg/plugins': { files: [], folders: [] },
			'.claude': { files: ['.claude/old.md', '.claude/new.md'], folders: ['.claude/sub'] },
			'.claude/sub': { files: ['.claude/sub/changed.md'], folders: [] },
		};
		const mtimes: Record<string, number> = {
			'.claude/old.md': 50,
			'.claude/new.md': 50,
			'.claude/sub/changed.md': 200,
		};
		return {
			app: {
				vault: {
					configDir: 'cfg',
					adapter: {
						list: vi.fn(async (path: string) => files[path]),
						exists: vi.fn(async (path: string) => path in files),
						stat: vi.fn(async (path: string) => ({ mtime: mtimes[path] })),
					},
				},
			},
			settings: { lastSyncedAt: 0, syncedHiddenFolders, hiddenFileMtimes },
		};
	};

	it('includes never-synced hidden files and ones edited since their last sync', async () => {
		const plugin = createHiddenPlugin('.claude, .missing', {
			'.claude/old.md': 50,
			'.claude/sub/changed.md': 100,
		});

		const result = await getDriveClient(plugin as never).getConfigFilesToSync();

		expect(result.sort()).toEqual(['.claude/new.md', '.claude/sub/changed.md']);
	});

	it('lists each file once when folder entries overlap', async () => {
		const plugin = createHiddenPlugin('.claude, .claude/sub', {});

		const result = await getDriveClient(plugin as never).getConfigFilesToSync();

		expect(result.sort()).toEqual([
			'.claude/new.md',
			'.claude/old.md',
			'.claude/sub/changed.md',
		]);
	});

	it('skips hidden files when includeHidden is false (endSync)', async () => {
		const plugin = createHiddenPlugin('.claude', {});

		const result = await getDriveClient(plugin as never).getConfigFilesToSync(false);

		expect(result).toEqual([]);
	});
});
