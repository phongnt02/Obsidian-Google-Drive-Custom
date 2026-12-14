import { describe, expect, it, vi } from 'vitest';
import { DriveError } from '../helpers/drive/types';

vi.stubGlobal('window', globalThis);

vi.mock('obsidian', () => {
	class TAbstractFile {
		path: string;
		constructor(path: string) {
			this.path = path;
		}
	}
	class TFile extends TAbstractFile {}
	return {
		App: class {},
		Menu: class {},
		Modal: class {},
		Notice: class {},
		Plugin: class {},
		PluginSettingTab: class {},
		Setting: class {},
		TAbstractFile,
		TFile,
		TFolder: class extends TAbstractFile {},
		debounce: (callback: unknown) => callback,
		requestUrl: vi.fn(),
		setIcon: vi.fn(),
	};
});

import { TFile } from 'obsidian';
import ObsidianGoogleDrive from '../main';

const createPlugin = () =>
	Object.assign(Object.create(ObsidianGoogleDrive.prototype), {
		settings: {
			refreshToken: 'refresh',
			clientId: 'test-client-id',
			clientSecret: 'test-client-secret',
			autoPush: false,
			operations: {},
			driveIdToPath: {},
			rootFolderId: '',
			lastSyncedAt: 0,
			changesToken: 'old-token',
		},
		debouncedSaveSettings: vi.fn(),
		saveSettings: vi.fn(async () => undefined),
		ribbonIcon: {
			addClass: vi.fn(),
			removeClass: vi.fn(),
		},
		drive: {
			getConfigFilesToSync: vi.fn(async () => []),
			getChangesStartToken: vi.fn(async () => 'new-token'),
		},
		app: {
			vault: {
				adapter: {
					readBinary: vi.fn(),
					writeBinary: vi.fn(),
				},
			},
		},
		syncing: true,
		downloadedPaths: new Set<string>(),
	}) as ObsidianGoogleDrive;

describe('ObsidianGoogleDrive operation tracking', () => {
	it('turns recreation of a deleted file into a modification', () => {
		const plugin = createPlugin();
		plugin.settings.operations['note.md'] = 'delete';
		const file = new TFile();
		Object.assign(file, { path: 'note.md' });

		plugin.handleCreate(file);

		expect(plugin.settings.operations['note.md']).toBe('modify');
	});

	it('debounces automatic push scheduling after local changes', () => {
		const setTimeout = vi
			.spyOn(window, 'setTimeout')
			.mockReturnValue(1 as never);
		const clearTimeout = vi.spyOn(window, 'clearTimeout');
		const plugin = createPlugin();
		plugin.syncing = false;
		plugin.settings.autoPush = true;
		const file = new TFile();
		Object.assign(file, { path: 'note.md' });

		plugin.handleModify(file);
		plugin.handleModify(file);

		expect(setTimeout).toHaveBeenCalledTimes(2);
		expect(setTimeout).toHaveBeenLastCalledWith(
			expect.any(Function),
			60_000,
		);
		expect(clearTimeout).toHaveBeenCalledWith(1);
		plugin.clearAutoPushTimer();
		expect(clearTimeout).toHaveBeenCalledTimes(2);
	});

	it('does not schedule automatic pushes while syncing or disabled', () => {
		const setTimeout = vi.spyOn(window, 'setTimeout');
		const plugin = createPlugin();
		plugin.settings.operations['note.md'] = 'modify';

		plugin.scheduleAutoPush();
		expect(setTimeout).not.toHaveBeenCalled();

		plugin.settings.autoPush = true;
		plugin.scheduleAutoPush();
		expect(setTimeout).not.toHaveBeenCalled();
	});

	it('cancels a pending create when the file is deleted', () => {
		const plugin = createPlugin();
		plugin.settings.operations['note.md'] = 'create';
		const file = new TFile();
		Object.assign(file, { path: 'note.md' });

		plugin.handleDelete(file);

		expect(plugin.settings.operations).not.toHaveProperty('note.md');
	});
});

describe('ObsidianGoogleDrive sync lifecycle', () => {
	it('stores a new checkpoint only after it is available', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(1234);
		const plugin = createPlugin();

		await expect(plugin.endSync(undefined, false)).resolves.toBe(true);

		expect(plugin.settings.lastSyncedAt).toBe(1234);
		expect(plugin.settings.changesToken).toBe('new-token');
		expect(plugin.saveSettings).toHaveBeenCalledOnce();
		expect(plugin.syncing).toBe(false);
	});

	it('keeps local config edits pending but not files just downloaded by the pull', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(5000);
		const plugin = createPlugin();
		plugin.drive.getConfigFilesToSync = vi.fn(async () => [
			'cfg/app.json',
			'cfg/plugins/x/main.js',
		]);
		plugin.downloadedPaths.add('cfg/plugins/x/main.js');
		const { adapter } = plugin.app.vault;
		adapter.readBinary = vi.fn(async () => new ArrayBuffer(0));

		await expect(plugin.endSync()).resolves.toBe(true);

		expect(adapter.writeBinary).toHaveBeenCalledTimes(1);
		expect(adapter.writeBinary).toHaveBeenCalledWith(
			'cfg/app.json',
			expect.anything(),
			{ mtime: 5000 },
		);
		expect(plugin.downloadedPaths.size).toBe(0);
	});

	it('leaves the previous checkpoint intact when fetching one fails', async () => {
		const plugin = createPlugin();
		plugin.drive.getChangesStartToken = vi.fn(async () => {
			throw new DriveError('Failed to get changes token', 'getChangesStartToken');
		});

		await expect(plugin.endSync(undefined, false)).resolves.toBe(false);

		expect(plugin.settings.lastSyncedAt).toBe(0);
		expect(plugin.settings.changesToken).toBe('old-token');
		expect(plugin.saveSettings).not.toHaveBeenCalled();
		expect(plugin.syncing).toBe(false);
	});
});
