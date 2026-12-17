import { error, json, type RequestHandler } from '@sveltejs/kit';

import { kdriveAccess } from '$lib/server/persistence';
import { parseFolderId, scanSourceFolder } from '$lib/server/kdriveImport';
import { saveToSource, sourcePlace } from '$lib/server/sourceArchive';
import { mutateData, readData, readStoredFile } from '$lib/server/storage';
import type { KdriveImport } from '$lib/types';

// Le kDrive fait foi. GET : les fichiers importés qui ne sont plus dans le dossier source (et
// s'ils sont dans la corbeille), et les documents de l'app sans original dans kDrive.
// POST { restore: [fileId] } : remet des fichiers de la corbeille à leur place.
// POST { upload: [documentId] } : recrée l'original d'un document à partir de la copie de l'app.
// POST { moves: [{ fileId, to, name }] } : déplace et renomme des fichiers du dossier source.
// POST { folders: [{ path, name?, to? }] } : renomme un dossier (name) ou le déplace dans un autre
// dossier (to), chemins depuis la racine du dossier source ; aucun nom déjà pris n'est écrasé.
// POST { removeEmpty: [path] } : met à la corbeille un dossier, seulement s'il est vide.
// GET ?dir=2027/12 : le contenu d'un seul dossier, sans parcourir toute l'arborescence.

/** Le dossier au bout d'un chemin relatif au dossier source, sans rien créer. */
async function findDirectory(
	access: NonNullable<ReturnType<typeof kdriveAccess>>,
	sourceId: number,
	path: string
) {
	let id = sourceId;
	for (const part of path
		.split('/')
		.map((item) => item.trim())
		.filter(Boolean)) {
		const next = (await access.client.list(id)).find(
			(item) => item.type === 'dir' && item.name === part
		);
		if (!next) return undefined;
		id = Number(next.id);
	}
	return id;
}

export const GET: RequestHandler = async ({ url }) => {
	const access = kdriveAccess();
	if (!access) error(404, 'kDrive n’est pas configuré sur ce serveur.');
	const data = await readData();
	const sourceId = parseFolderId(data.settings.kdriveSourceFolder);
	if (!sourceId) error(400, 'Aucun dossier source réglé.');

	const dir = url.searchParams.get('dir');
	if (dir !== null) {
		const id = await findDirectory(access, sourceId, dir);
		if (!id) error(404, `Dossier introuvable : ${dir}`);
		const entries = (await access.client.list(id)).map((item) => ({
			id: item.id,
			name: item.name,
			type: item.type,
			size: item.size
		}));
		return json({ dir, id, entries });
	}

	const present = new Set((await scanSourceFolder(sourceId)).files.map((file) => file.id));
	const missing = [];
	for (const record of data.kdriveImports.filter((item) => !present.has(item.fileId))) {
		let trash: unknown = null;
		try {
			trash = await access.client.trashed(record.fileId);
		} catch (cause) {
			trash = { absent: true, status: (cause as { status?: number }).status ?? 0 };
		}
		const documents = record.documentIds.filter((id) =>
			data.documents.some((document) => document.id === id)
		);
		missing.push({ fileId: record.fileId, path: record.path, documentsInApp: documents, trash });
	}
	const covered = new Set(
		data.kdriveImports
			.filter((item) => present.has(item.fileId))
			.flatMap((item) => item.documentIds)
	);
	const withoutOriginal = data.documents
		.filter((document) => !covered.has(document.id))
		.map((document) => ({
			id: document.id,
			kind: document.kind,
			fileName: document.fileName,
			contract: data.contracts.find((contract) => contract.id === document.contractId)?.title ?? ''
		}));
	return json({ missing, withoutOriginal });
};

export const POST: RequestHandler = async ({ request }) => {
	const access = kdriveAccess();
	if (!access) error(404, 'kDrive n’est pas configuré sur ce serveur.');
	const body = (await request.json().catch(() => ({}))) as {
		restore?: number[];
		upload?: string[];
		moves?: { fileId: number; to: string; name: string }[];
		folders?: { path: string; name?: string; to?: string }[];
		removeEmpty?: string[];
	};
	const results: unknown[] = [];

	for (const folder of (body.folders ?? []).slice(0, 20)) {
		try {
			const sourceId = parseFolderId((await readData()).settings.kdriveSourceFolder);
			if (!sourceId) throw new Error('Aucun dossier source réglé.');
			const parts = folder.path
				.split('/')
				.map((part) => part.trim())
				.filter(Boolean);
			const id = await findDirectory(access, sourceId, parts.join('/'));
			if (!id || id === sourceId) throw new Error(`Dossier introuvable : ${folder.path}`);
			const name = (folder.name ?? parts.at(-1) ?? '').replace(/[\\/:*?"<>|]+/g, ' ').trim();
			const parentParts =
				folder.to === undefined
					? parts.slice(0, -1)
					: folder.to
							.split('/')
							.map((part) => part.trim())
							.filter(Boolean);
			let parentId: number = sourceId;
			for (const part of parentParts)
				parentId = Number((await access.client.ensureDirectory(parentId, part)).id);
			if (parentId === id) throw new Error('Un dossier ne peut pas aller dans lui-même.');
			const siblings = (await access.client.list(parentId)).filter(
				(item) => Number(item.id) !== id
			);
			if (siblings.some((item) => item.name === name)) {
				throw new Error(
					`Le nom « ${name} » est déjà pris dans ${parentParts.join('/') || 'la racine'}.`
				);
			}
			const info = await access.client.info(id);
			if (Number(info?.parent_id) !== parentId) await access.client.move(id, parentId);
			if (parts.at(-1) !== name) await access.client.rename(id, name);
			const before = parts.join('/');
			const after = [...parentParts, name].join('/');
			results.push({ path: before, moved: true, to: after });
			// Les chemins notés pour les fichiers importés suivent le dossier.
			await mutateData((current) => {
				for (const record of current.kdriveImports) {
					if (record.path.startsWith(`${before}/`))
						record.path = after + record.path.slice(before.length);
				}
			});
		} catch (cause) {
			results.push({
				path: folder.path,
				moved: false,
				message: cause instanceof Error ? cause.message : String(cause)
			});
		}
	}

	for (const path of (body.removeEmpty ?? []).slice(0, 10)) {
		try {
			const sourceId = parseFolderId((await readData()).settings.kdriveSourceFolder);
			if (!sourceId) throw new Error('Aucun dossier source réglé.');
			const id = await findDirectory(access, sourceId, path);
			if (!id || id === sourceId) throw new Error(`Dossier introuvable : ${path}`);
			const entries = await access.client.list(id);
			if (entries.length)
				throw new Error(`Dossier non vide (${entries.length} éléments) : rien n'est supprimé.`);
			await access.client.trash(id);
			results.push({ path, trashed: true });
		} catch (cause) {
			results.push({
				path,
				trashed: false,
				message: cause instanceof Error ? cause.message : String(cause)
			});
		}
	}

	for (const fileId of (body.restore ?? []).slice(0, 20)) {
		try {
			await access.client.restore(fileId);
			results.push({ fileId, restored: true });
		} catch (cause) {
			results.push({
				fileId,
				restored: false,
				message: cause instanceof Error ? cause.message : String(cause)
			});
		}
	}

	// Déplacements et renommages dans le dossier source (« to » : chemin depuis sa racine).
	// Un nom déjà pris dans le dossier d'arrivée reçoit « (2) » : aucun fichier n'est écrasé.
	const moves = (body.moves ?? []).slice(0, 40);
	const movedPaths = new Map<number, string>();
	if (moves.length) {
		const sourceId = parseFolderId((await readData()).settings.kdriveSourceFolder);
		if (!sourceId) error(400, 'Aucun dossier source réglé.');
		for (const move of moves) {
			try {
				const info = await access.client.info(move.fileId);
				if (!info || info.type !== 'file') throw new Error('Fichier introuvable.');
				let parentId: number = sourceId;
				for (const folder of move.to
					.split('/')
					.map((part) => part.trim())
					.filter(Boolean)) {
					parentId = Number((await access.client.ensureDirectory(parentId, folder)).id);
				}
				const siblings = (await access.client.list(parentId)).filter(
					(item) => item.id !== move.fileId
				);
				let name = move.name.replace(/[\\/:*?"<>|]+/g, ' ').trim();
				const dot = name.lastIndexOf('.');
				for (let index = 2; siblings.some((item) => item.name === name); index += 1) {
					name = `${move.name.slice(0, dot)} (${index})${move.name.slice(dot)}`;
				}
				if (Number(info.parent_id) !== parentId) await access.client.move(move.fileId, parentId);
				if (info.name !== name) await access.client.rename(move.fileId, name);
				results.push({ fileId: move.fileId, moved: true, path: `${move.to}/${name}` });
				movedPaths.set(move.fileId, `${move.to}/${name}`);
			} catch (cause) {
				results.push({
					fileId: move.fileId,
					moved: false,
					message: cause instanceof Error ? cause.message : String(cause)
				});
			}
		}
	}

	if (movedPaths.size) {
		await mutateData((current) => {
			for (const record of current.kdriveImports) {
				const path = movedPaths.get(record.fileId);
				if (path) record.path = path;
			}
		});
	}

	const data = await readData();
	const records: KdriveImport[] = [];
	for (const documentId of (body.upload ?? []).slice(0, 10)) {
		const document = data.documents.find((item) => item.id === documentId);
		const contract = data.contracts.find((item) => item.id === document?.contractId);
		if (!document || !contract) {
			results.push({ documentId, uploaded: false, message: 'Document ou contrat introuvable.' });
			continue;
		}
		try {
			const extension = document.fileName.match(/\.[a-z0-9]{2,4}$/i)?.[0]?.toLowerCase() ?? '.pdf';
			const place = sourcePlace(data, contract, [document.kind], extension);
			const bytes = new Uint8Array(await readStoredFile(document.storedName));
			const saved = await saveToSource(
				data.settings.kdriveSourceFolder,
				place.folders,
				place.name,
				bytes
			);
			records.push({
				fileId: saved.id,
				path: saved.path,
				size: bytes.byteLength,
				importedAt: new Date().toISOString(),
				status: 'importé',
				message: 'Original recréé dans kDrive à partir de la copie gardée par l’app.',
				documentIds: [document.id],
				periodIds: []
			});
			results.push({ documentId, uploaded: true, path: saved.path, created: saved.created });
		} catch (cause) {
			results.push({
				documentId,
				uploaded: false,
				message: cause instanceof Error ? cause.message : String(cause)
			});
		}
	}
	if (records.length) {
		await mutateData((current) => {
			const ids = new Set(records.map((record) => record.fileId));
			current.kdriveImports = [
				...current.kdriveImports.filter((item) => !ids.has(item.fileId)),
				...records
			];
		});
	}
	return json({ results });
};
