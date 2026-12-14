import type ObsidianGoogleDrive from '../../main';
import {
	batchAsync,
	folderMimeType,
	foldersToBatches,
	getSyncMessage,
	splitPath,
	unSplitPath,
} from '../drive/client';
import { DriveError } from '../drive/types';
import { Notice, TAbstractFile, TFile, Modal, Setting } from 'obsidian';
import { pull } from './pull';

export class ConfirmResetModal extends Modal {
	proceed: (res: boolean) => void;
	constructor(t: ObsidianGoogleDrive, proceed: (res: boolean) => void) {
		super(t.app);
		this.proceed = proceed;

		this.setTitle(
			'Are you sure you want to reset the data from Google Drive?',
		);
		this.setContent(
			"You'll loose all the local changes to your notes and load only the information on your google drive. Settings, plugins and hidden folders are not reset. This step is irreversible.",
		);
		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Reset!')
					.setDestructive()
					.setCta()
					.onClick(() => {
						proceed(true);
						this.close();
					}),
			);
	}
	onClose() {
		this.proceed(false);
	}
}

export const reset = async (t: ObsidianGoogleDrive): Promise<boolean> => {
	if (t.syncing) return false;

	const proceed = await new Promise<boolean>((resolve) => {
		new ConfirmResetModal(t, resolve).open();
	});
	if (!proceed) return false;

	const syncNotice = await t.startSync();
	try {
		if (!(await pull(t, true))) return false;

		const { vault } = t.app;

		const operations = Object.entries(t.settings.operations);
		const deletes = operations.filter(([_, op]) => op === 'delete');
		const creates = operations.filter(([_, op]) => op === 'create');
		const modifies = operations.filter(([_, op]) => op === 'modify');

		const filePathToId = Object.fromEntries(
			Object.entries(t.settings.driveIdToPath).map(([id, path]) => [
				path,
				id,
			]),
		);

		if (creates.length) {
			await t.drive.deleteFilesMinimumOperations(
				creates
					.map(([path]) => vault.getAbstractFileByPath(path))
					.filter((file) => file instanceof TAbstractFile),
			);
		}

		syncNotice.setMessage('Syncing (33%)');

		if (modifies.length) {
			let completed = 0;
			const files = modifies.map(([path]) =>
				vault.getFileByPath(path),
			) as TFile[];
			await batchAsync(
				files.map((file) => async () => {
					const [onlineFile, metadata] = await Promise.all([
						t.drive
							.getFile(filePathToId[file.path] as string)
							.arrayBuffer(),
						t.drive.getFileMetadata(
							filePathToId[file.path] as string,
						),
					]);

					completed++;
					syncNotice.setMessage(
						getSyncMessage(33, 66, completed, files.length),
					);
					return t.modifyFile(
						file,
						onlineFile,
						metadata.modifiedTime,
					);
				}),
			);
		}

		if (deletes.length) {
			const files = await t.drive.searchFiles({
				include: ['id', 'mimeType', 'properties', 'modifiedTime'],
				matches: deletes.map(([path]) => ({
					properties: splitPath(path),
				})),
			});

			const pathToFile = Object.fromEntries(
				files.map((file) => [unSplitPath(file.properties), file]),
			);

			const deletedFolders = deletes.filter(
				([path]) => pathToFile[path]?.mimeType === folderMimeType,
			);

			if (deletedFolders.length) {
				const batches = foldersToBatches(
					deletedFolders.map(([path]) => path),
				);

				for (const batch of batches) {
					await Promise.all(
						batch.map((folder) => t.createFolder(folder)),
					);
				}
			}

			let completed = 0;

			const deletedFiles = deletes.filter(
				([path]) => pathToFile[path]?.mimeType !== folderMimeType,
			);

			await batchAsync(
				deletedFiles.map(([path]) => async () => {
					const onlineFile = await t.drive
						.getFile(filePathToId[path] as string)
						.arrayBuffer();

					completed++;
					syncNotice.setMessage(
						getSyncMessage(66, 99, completed, deletedFiles.length),
					);
					return t.createFile(
						path,
						onlineFile,
						pathToFile[path]?.modifiedTime,
					);
				}),
			);
		}

		t.settings.operations = {};

		if (!(await t.endSync(syncNotice))) return false;

		new Notice('Reset complete.');
		return true;
	} catch (error) {
		t.abortSync(syncNotice);
		if (error instanceof DriveError) {
			new Notice(error.userMessage, 8000);
		} else {
			const msg =
				error instanceof Error ? error.message : String(error);
			new Notice(`Reset failed: ${msg}`, 8000);
		}
		console.error('Google Drive reset failed', error);
		return false;
	} finally {
		if (t.syncing) t.abortSync(syncNotice);
	}
};
