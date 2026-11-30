import { Platform } from 'obsidian';

export interface PluginSettings {
	refreshToken: string;
	clientId: string;
	clientSecret: string;
	autoPush: boolean;
	operations: Record<string, 'create' | 'delete' | 'modify'>;
	driveIdToPath: Record<string, string>;
	rootFolderId: string;
	lastSyncedAt: number;
	changesToken: string;
	/** Comma-separated vault-relative dot-folders (e.g. ".claude") that Obsidian doesn't index. */
	syncedHiddenFolders: string;
	/** Local mtime of each hidden-folder file at its last upload/download, used to detect local edits. */
	hiddenFileMtimes: Record<string, number>;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	refreshToken: '',
	clientId: '',
	clientSecret: '',
	autoPush: false,
	operations: {},
	driveIdToPath: {},
	rootFolderId: '',
	lastSyncedAt: 0,
	changesToken: '',
	syncedHiddenFolders: '',
	hiddenFileMtimes: {},
};
