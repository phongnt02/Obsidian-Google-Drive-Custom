import type ObsidianGoogleDrive from '../../main';
import { getDriveAgent } from './requests';
import { requestUrl, TAbstractFile, TFolder } from 'obsidian';
import { DriveError, type Change, type FileMetadata, type QueryMatch } from './types';
import { escapeQueryValue, buildQuery } from './query';
import { splitPath, unSplitPath, fileNameFromPath, parseFolderList } from './utils';

export { type FileMetadata, type QueryMatch, type Change, DriveError } from './types';
export { folderMimeType } from './types';
export { splitPath, unSplitPath, fileNameFromPath, foldersToBatches, batchAsync, isHiddenPath, parseFolderList } from './utils';
export { escapeQueryValue, buildQuery } from './query';

export const getSyncMessage = (
	min: number,
	max: number,
	completed: number,
	total: number,
) => `Syncing (${Math.floor(min + (max - min) * (completed / total))}%)`;

const BLACKLISTED_CONFIG_FILES = [
	'graph.json',
	'workspace.json',
	'workspace-mobile.json',
];

const WHITELISTED_PLUGIN_FILES = [
	'manifest.json',
	'styles.css',
	'main.js',
	'data.json',
];

export const getDriveClient = (t: ObsidianGoogleDrive) => {
	const drive = getDriveAgent(t);

	const paginateFiles = async ({
		matches,
		pageToken,
		order = 'descending',
		pageSize = 30,
		include = [
			'id',
			'name',
			'mimeType',
			'starred',
			'description',
			'properties',
		],
	}: {
		matches?: QueryMatch[];
		order?: 'ascending' | 'descending';
		pageToken?: string;
		pageSize?: number;
		include?: (keyof FileMetadata)[];
	}) => {
		try {
			const files = await drive
				.get(
					`drive/v3/files?fields=nextPageToken,files(${include.join(
						',',
					)})&pageSize=${pageSize}&q=${
						matches
							? buildQuery(matches, t.app.vault.getName())
							: encodeURIComponent(
									"trashed=false and properties has { key='vault' and value='" +
										escapeQueryValue(t.app.vault.getName()) +
										"'}",
								)
					}${
						matches?.find(({ query }) => query)
							? ''
							: '&orderBy=name' +
								(order === 'ascending' ? '' : ' desc')
					}${pageToken ? '&pageToken=' + pageToken : ''}`,
				)
				.json();
			if (!files)
				throw new DriveError(
					'Failed to fetch files from Google Drive',
					'searchFiles',
				);
			return files as {
				nextPageToken?: string;
				files: FileMetadata[];
			};
		} catch (error) {
			if (error instanceof DriveError) throw error;
			throw new DriveError(
				'Network error while fetching files from Google Drive',
				'searchFiles',
				{ cause: error },
			);
		}
	};

	const searchFiles = async (
		data: {
			matches?: QueryMatch[];
			order?: 'ascending' | 'descending';
			include?: (keyof FileMetadata)[];
		},
		includeObsidian = false,
	) => {
		const files = await paginateFiles({ ...data, pageSize: 1000 });

		while (files.nextPageToken) {
			const nextPage = await paginateFiles({
				...data,
				pageToken: files.nextPageToken,
				pageSize: 1000,
			});
			files.files.push(...nextPage.files);
			files.nextPageToken = nextPage.nextPageToken;
		}

		if (includeObsidian) return files.files;

		return files.files.filter(
			({ properties }) => properties?.obsidian !== 'vault',
		);
	};

	const persistRootFolderId = async (id: string) => {
		if (t.settings.rootFolderId === id) return;
		t.settings.rootFolderId = id;
		await t.saveSettings();
	};

	const getRootFolderId = async (verify = false) => {
		if (!verify && t.settings.rootFolderId) {
			return t.settings.rootFolderId;
		}

		const files = await searchFiles(
			{
				matches: [{ properties: { obsidian: 'vault' } }],
			},
			true,
		);
		if (!files.length) {
			const rootFolder = await drive
				.post(`drive/v3/files`, {
					json: {
						name: t.app.vault.getName(),
						mimeType: 'application/vnd.google-apps.folder',
						description: 'Obsidian Vault: ' + t.app.vault.getName(),
						properties: {
							obsidian: 'vault',
							vault: t.app.vault.getName(),
						},
					},
				})
				.json<{ id: string }>();
			if (!rootFolder)
				throw new DriveError(
					'Failed to create root vault folder on Google Drive',
					'getRootFolderId',
				);
			await persistRootFolderId(rootFolder.id);
			return rootFolder.id;
		}
		const id = files[0]?.id;
		if (!id)
			throw new DriveError(
				'Root vault folder exists but has no ID',
				'getRootFolderId',
			);
		await persistRootFolderId(id);
		return id;
	};

	const createFolder = async ({
		name,
		parent,
		description,
		properties,
		modifiedTime,
	}: {
		name: string;
		description?: string;
		parent?: string;
		properties?: Record<string, string>;
		modifiedTime?: string;
	}) => {
		if (!parent) {
			parent = await getRootFolderId();
		}

		if (!properties) properties = {};
		if (!properties.vault) properties.vault = t.app.vault.getName();

		const folder = await drive
			.post(`drive/v3/files`, {
				json: {
					name,
					mimeType: 'application/vnd.google-apps.folder',
					description,
					parents: [parent],
					properties,
					modifiedTime,
				},
			})
			.json<{ id: string }>();
		if (!folder)
			throw new DriveError(
				`Failed to create folder "${name}" on Google Drive`,
				'createFolder',
			);
		return folder.id;
	};

	const uploadFile = async (
		file: Blob,
		name: string,
		parent?: string,
		metadata?: Partial<Omit<FileMetadata, 'id'>>,
	) => {
		if (!parent) {
			parent = await getRootFolderId();
		}

		if (!metadata) metadata = {};
		if (!metadata.properties) metadata.properties = {};
		if (!metadata.properties.vault) {
			metadata.properties.vault = t.app.vault.getName();
		}

		const form = new FormData();
		form.append(
			'metadata',
			new Blob(
				[
					JSON.stringify({
						name,
						mimeType: file.type,
						parents: [parent],
						...metadata,
					}),
				],
				{ type: 'application/json' },
			),
		);
		form.append('file', file);

		const result = await drive
			.post(`upload/drive/v3/files?uploadType=multipart&fields=id`, {
				body: form,
			})
			.json<{ id: string }>();
		if (!result)
			throw new DriveError(
				`Failed to upload file "${name}" to Google Drive`,
				'uploadFile',
				{ path: metadata.properties?.path as string },
			);

		return result.id;
	};

	const updateFile = async (
		id: string,
		newContent: Blob,
		newMetadata: Partial<Omit<FileMetadata, 'id'>> = {},
	) => {
		const form = new FormData();
		form.append(
			'metadata',
			new Blob([JSON.stringify(newMetadata)], {
				type: 'application/json',
			}),
		);
		form.append('file', newContent);

		const result = await drive
			.patch(
				`upload/drive/v3/files/${id}?uploadType=multipart&fields=id`,
				{
					body: form,
				},
			)
			.json<{ id: string }>();
		if (!result)
			throw new DriveError(
				`Failed to update file on Google Drive`,
				'updateFile',
				{ driveId: id },
			);

		return result.id;
	};

	const updateFileMetadata = async (
		id: string,
		metadata: Partial<Omit<FileMetadata, 'id'>>,
	) => {
		const result = await drive
			.patch(`drive/v3/files/${id}`, {
				json: metadata,
			})
			.json<{ id: string }>();
		if (!result)
			throw new DriveError(
				`Failed to update file metadata on Google Drive`,
				'updateFileMetadata',
				{ driveId: id },
			);
		return result.id;
	};

	const deleteFile = async (id: string) => {
		const result = await drive.delete(`drive/v3/files/${id}`);
		if (!result.ok)
			throw new DriveError(
				`Failed to delete file on Google Drive`,
				'deleteFile',
				{ driveId: id },
			);
		return true;
	};

	const getFile = (id: string) =>
		drive.get(`drive/v3/files/${id}?alt=media&acknowledgeAbuse=true`);

	const getFileMetadata = (id: string) =>
		drive.get(`drive/v3/files/${id}`).json<FileMetadata>();

	const idFromPath = async (path: string) => {
		const files = await searchFiles({
			matches: [{ properties: splitPath(path) }],
		});
		if (!files?.length) return;
		return files[0]?.id as string;
	};

	const idsFromPaths = async (paths: string[]) => {
		const files = await searchFiles({
			matches: paths.map((path) => ({ properties: splitPath(path) })),
		});
		if (!files) return;
		return files.map((file) => ({
			id: file.id,
			path: unSplitPath(file.properties),
		}));
	};

	const batchDelete = async (ids: string[]) => {
		if (!ids.length) return true;

		for (let offset = 0; offset < ids.length; offset += 100) {
			const batch = ids.slice(offset, offset + 100);
			const boundary = `batch_${crypto.randomUUID()}`;
			const body =
				batch
					.map((fileId, index) =>
						[
							`--${boundary}`,
							'Content-Type: application/http',
							`Content-ID: <request_${offset + index + 1}>`,
							'',
							`DELETE /drive/v3/files/${fileId} HTTP/1.1`,
							'',
						].join('\r\n'),
					)
					.concat(`--${boundary}--`)
					.join('\r\n') + '\r\n';

			const response = await drive.post(`batch/drive/v3`, {
				headers: {
					'Content-Type': `multipart/mixed; boundary=${boundary}`,
				},
				body,
			});
			if (!response.ok)
				throw new DriveError(
					`Failed to batch delete files on Google Drive`,
					'batchDelete',
				);

			const result = await response.text();
			const statuses = Array.from(
				result.matchAll(/HTTP\/1\.1 (\d{3})/g),
				(match) => Number(match[1]),
			);
			if (
				statuses.length !== batch.length ||
				statuses.some((status) => status < 200 || status >= 300)
			) {
				throw new DriveError(
					`Batch delete partially failed on Google Drive`,
					'batchDelete',
				);
			}
		}
		return true;
	};

	const getChangesStartToken = async () => {
		try {
			const result = await drive
				.get(`drive/v3/changes/startPageToken`)
				.json<{ startPageToken: string }>();
			if (!result)
				throw new DriveError(
					'Failed to get changes start token from Google Drive',
					'getChangesStartToken',
				);
			return result.startPageToken;
		} catch (error) {
			if (error instanceof DriveError) throw error;
			throw new DriveError(
				'Network error while getting changes token',
				'getChangesStartToken',
				{ cause: error },
			);
		}
	};

	const getChanges = async (startToken: string) => {
		if (!startToken) return [];

		const request = (token: string) =>
			drive
				.get(
					`drive/v3/changes?${new URLSearchParams({
						pageToken: token,
						pageSize: '1000',
						includeRemoved: 'true',
					}).toString()}`,
				)
				.json<{
					changes: Change[];
					nextPageToken?: string;
					newStartPageToken?: string;
				}>();

		try {
			const result = await request(startToken);
			if (!result)
				throw new DriveError(
					'Failed to get changes from Google Drive',
					'getChanges',
				);
			while (result.nextPageToken) {
				const nextPage = await request(result.nextPageToken);
				if (!nextPage)
					throw new DriveError(
						'Failed to get next page of changes from Google Drive',
						'getChanges',
					);
				result.changes.push(...nextPage.changes);
				result.newStartPageToken = nextPage.newStartPageToken;
				result.nextPageToken = nextPage.nextPageToken;
			}

			return result.changes;
		} catch (error) {
			if (error instanceof DriveError) throw error;
			throw new DriveError(
				'Network error while fetching changes from Google Drive',
				'getChanges',
				{ cause: error },
			);
		}
	};

	const deleteFilesMinimumOperations = async (files: TAbstractFile[]) => {
		const folders = files.filter((file) => file instanceof TFolder);

		if (folders.length) {
			const maxDepth = Math.max(
				...folders.map(({ path }) => path.split('/').length),
			);

			for (let depth = 1; depth <= maxDepth; depth++) {
				const foldersToDelete = files.filter(
					(file) =>
						file instanceof TFolder &&
						file.path.split('/').length === depth,
				);
				await Promise.all(
					foldersToDelete.map((folder) => t.deleteFile(folder)),
				);
				foldersToDelete.forEach(
					(folder) =>
						(files = files.filter(
							({ path }) =>
								!path.startsWith(folder.path + '/') &&
								path !== folder.path,
						)),
				);
			}
		}

		await Promise.all(files.map((file) => t.deleteFile(file)));
	};

	/**
	 * @param includeHidden false for endSync: hidden-folder files track their own
	 * per-file mtimes, so they must not be re-stamped there.
	 */
	const getConfigFilesToSync = async (includeHidden = true) => {
		const configFilesToSync: string[] = [];
		const { vault } = t.app;
		const { adapter } = vault;

		const [configFiles, plugins] = await Promise.all([
			adapter.list(vault.configDir),
			adapter.list(vault.configDir + '/plugins'),
		]);

		await Promise.all(
			configFiles.files
				.filter(
					(path) =>
						!BLACKLISTED_CONFIG_FILES.includes(
							fileNameFromPath(path),
						),
				)
				.map(async (path) => {
					const file = await adapter.stat(path);
					if ((file?.mtime || 0) > t.settings.lastSyncedAt) {
						configFilesToSync.push(path);
					}
				})
				.concat(
					plugins.folders.map(async (plugin) => {
						const files = await adapter.list(plugin);
						await Promise.all(
							files.files
								.filter((path) =>
									WHITELISTED_PLUGIN_FILES.includes(
										fileNameFromPath(path),
									),
								)
								.map(async (path) => {
									const file = await adapter.stat(path);
									if (
										(file?.mtime || 0) >
										t.settings.lastSyncedAt
									) {
										configFilesToSync.push(path);
									}
								}),
						);
					}),
				),
		);

		if (includeHidden) {
			configFilesToSync.push(...(await getHiddenFilesToSync()));
		}

		return configFilesToSync;
	};

	const listFilesRecursively = async (folder: string): Promise<string[]> => {
		const { adapter } = t.app.vault;
		const { files, folders } = await adapter.list(folder);
		const nested = await Promise.all(folders.map(listFilesRecursively));
		return [...files, ...nested.flat()];
	};

	const getHiddenFilesToSync = async () => {
		const { vault } = t.app;
		const { adapter } = vault;
		const syncedMtimes = t.settings.hiddenFileMtimes;

		const folders = parseFolderList(t.settings.syncedHiddenFolders).filter(
			// The config dir already has its own whitelist/blacklist rules above.
			(folder) =>
				folder !== vault.configDir &&
				!folder.startsWith(vault.configDir + '/'),
		);

		// A Set because overlapping entries (".claude, .claude/agents") list the same files.
		const result = new Set<string>();
		for (const folder of folders) {
			if (!(await adapter.exists(folder))) continue;

			const files = await listFilesRecursively(folder);
			await Promise.all(
				files.map(async (path) => {
					const syncedMtime = syncedMtimes[path];
					if (syncedMtime === undefined) {
						result.add(path);
						return;
					}
					const stat = await adapter.stat(path);
					if ((stat?.mtime || 0) > syncedMtime) result.add(path);
				}),
			);
		}
		return [...result];
	};

	return {
		paginateFiles,
		searchFiles,
		getRootFolderId,
		createFolder,
		uploadFile,
		updateFile,
		updateFileMetadata,
		deleteFile,
		getFile,
		getFileMetadata,
		idFromPath,
		idsFromPaths,
		getChangesStartToken,
		getChanges,
		batchDelete,
		deleteFilesMinimumOperations,
		getConfigFilesToSync,
	};
};

export const checkConnection = async () => {
	try {
		const result = await requestUrl({
			url: 'https://www.google.com/generate_204',
			throw: false,
		});
		return result.status >= 200 && result.status < 300;
	} catch {
		return false;
	}
};
