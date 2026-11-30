import { TFolder } from 'obsidian';

export const batchAsync = async <T = unknown>(
	requests: (() => Promise<T>)[],
	batchSize = 10,
) => {
	const results = [];
	for (let i = 0; i < requests.length; i += batchSize) {
		const batch = requests.slice(i, i + batchSize);
		results.push(...(await Promise.all(batch.map((request) => request()))));
	}
	return results;
};

export const splitPath = (path: string) => {
	const encoder = new TextEncoder();
	let p = '';
	const output: Record<string, string> = {};
	let i = 1;
	for (const char of path) {
		if (encoder.encode(p + char).length > 100) {
			const key = i === 1 ? 'path' : `path${i}`;
			output[key] = p;
			p = '';
			i++;
		}
		p += char;
	}
	const key = i === 1 ? 'path' : `path${i}`;
	output[key] = p;
	return output;
};

export const unSplitPath = (properties: Record<string, string>) => {
	let path = properties.path || '';
	let i = 2;
	while (properties[`path${i}`]) {
		path += properties[`path${i}`];
		i++;
	}
	return path;
};

/**
 * Obsidian's vault index skips any path containing a dot-segment, so such paths
 * can only be read/written through the adapter and never appear in vault events.
 */
export const isHiddenPath = (path: string) =>
	path.split('/').some((segment) => segment.startsWith('.'));

/** Dot-path that belongs to the user's hidden-folder setting rather than the config dir. */
export const isSyncedHiddenPath = (path: string, configDir: string) =>
	isHiddenPath(path) &&
	path !== configDir &&
	!path.startsWith(configDir + '/');

export const parseFolderList = (value: string) => [
	...new Set(
		value
			.split(',')
			.map((folder) => folder.trim().replace(/^\/+|\/+$/g, ''))
			.filter(Boolean),
	),
];

/** @returns An error message, or undefined when the folder can be synced. */
export const validateHiddenFolder = (folder: string, configDir: string) => {
	if (folder.includes('\\') ||/^[A-Za-z]:/.test(folder)) {
		return `Use a vault-relative path with forward slashes: ${folder}`;
	}
	if (folder.includes('"')) {
		return `Folder contains double quotes: ${folder}`;
	}
	if (folder.split('/').includes('..')) {
		return `Folder must be inside the vault: ${folder}`;
	}
	if (folder === configDir || folder.startsWith(configDir + '/')) {
		return `${configDir} is already synced.`;
	}
	// Regular folders are already synced as notes; listing them here would upload them twice.
	if (!isHiddenPath(folder)) {
		return `Folder must contain a dot-folder (e.g. .claude): ${folder}`;
	}
	return;
};

export const fileNameFromPath = (path: string) =>
	path.split('/').slice(-1)[0] as string;

/**
 * @returns Batches in increasing order of depth
 */
export const foldersToBatches = <T = string | TFolder>(folders: T[]) => {
	if (!folders.length) return [];

	const batches: (typeof folders)[] = new Array(
		Math.max(
			...folders.map(
				(folder) =>
					(
						(folder instanceof TFolder
							? folder.path
							: folder) as string
					).split('/').length,
			),
		),
	)
		.fill(0)
		.map(() => []);

	folders.forEach((folder) => {
		batches[
			(
				(folder instanceof TFolder ? folder.path : folder) as string
			).split('/').length - 1
		]?.push(folder);
	});

	return batches;
};
