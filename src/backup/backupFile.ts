import { db as defaultDb, type MapAsset, type MindMapDB, type SyncBackup } from '../db/db';
import { createId, setTitle } from '../model/tree';
import type { MindMapDoc, MindNode } from '../model/types';

export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_APP_ID = 'mindmap-app';
export const IMPORTED_COPY_SUFFIX = '（コピー）';

function isBackupReason(value: unknown): value is SyncBackup['reason'] {
  return value === 'initial-download' || value === 'remote-update' || value === 'sync-conflict';
}

export class BackupFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupFileError';
  }
}

export interface BackupAsset {
  id: string;
  mapId: string;
  type: string;
  createdAt: number;
  dataBase64: string;
}

/** Recovery snapshot kept beside the live maps. Asset bytes stay inside this record. */
export interface BackupSyncBackup {
  id: string;
  createdAt: number;
  mapId: string | null;
  reason: SyncBackup['reason'];
  docs: MindMapDoc[];
  assets: BackupAsset[];
}

/**
 * Current maps, their images, and optional recovery backups.
 * `syncBackups` is omitted by files written before it existed. formatVersion stays 1
 * so those files still load, and a reader that ignores unknown fields can still load the maps.
 */
export interface BackupFile {
  formatVersion: typeof BACKUP_FORMAT_VERSION;
  app: typeof BACKUP_APP_ID;
  exportedAt: string;
  maps: MindMapDoc[];
  assets: BackupAsset[];
  syncBackups?: BackupSyncBackup[];
}

export interface ImportResult {
  addedCount: number;
  addedMapIds: string[];
}

/** Serialized backup plus how many referenced images were absent from IndexedDB. */
export interface ExportBackupResult {
  file: BackupFile;
  missingAssetCount: number;
}

const BAD_FILE = 'バックアップの形式が正しくありません。';
const BAD_JSON = 'ファイルを読み取れませんでした。JSON形式のバックアップを選んでください。';
const MISSING_IMAGE = 'バックアップの画像が不足しているため、読み込みを中止しました。データは変更していません。';
const UNCHANGED = 'データは変更していません。';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function blobFromBytes(bytes: Uint8Array, type: string): Blob {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Blob([copy], { type });
}

function base64ToBytes(value: string): Uint8Array {
  if (value.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new BackupFileError(`画像データが壊れているため、読み込みを中止しました。${UNCHANGED}`);
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new BackupFileError(`画像データが壊れているため、読み込みを中止しました。${UNCHANGED}`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function blobToBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

function referencedAssetIds(map: MindMapDoc): string[] {
  const ids: string[] = [];
  for (const node of Object.values(map.nodes)) {
    if (node.images) ids.push(...node.images);
    if (node.image?.assetId) ids.push(node.image.assetId);
  }
  return ids;
}

/** Drop image references that cannot be written, so the exported file stays importable. */
function omitUnavailableImages(map: MindMapDoc, available: Set<string>): MindMapDoc {
  let changed = false;
  const nodes: Record<string, MindNode> = {};
  for (const [id, node] of Object.entries(map.nodes)) {
    let next = node;
    if (node.images?.some((assetId) => !available.has(assetId))) {
      changed = true;
      const images = node.images.filter((assetId) => available.has(assetId));
      if (images.length) next = { ...next, images };
      else {
        next = { ...next };
        delete next.images;
      }
    }
    if (next.image && !available.has(next.image.assetId)) {
      changed = true;
      next = { ...next };
      delete next.image;
    }
    nodes[id] = next;
  }
  return changed ? { ...map, nodes } : map;
}

/** Title used for an imported copy. Title and root text stay identical via setTitle. */
export function importedCopyTitle(title: string): string {
  if (!title.trim()) return `無題${IMPORTED_COPY_SUFFIX}`;
  if (title.endsWith(IMPORTED_COPY_SUFFIX)) return title;
  return `${title}${IMPORTED_COPY_SUFFIX}`;
}

function sameRecoveryContent(
  existing: { createdAt: number; reason: SyncBackup['reason']; docs: MindMapDoc[] },
  incoming: { createdAt: number; reason: SyncBackup['reason']; docs: MindMapDoc[] },
): boolean {
  return existing.createdAt === incoming.createdAt
    && existing.reason === incoming.reason
    && JSON.stringify(existing.docs) === JSON.stringify(incoming.docs);
}

function assertMap(value: unknown): MindMapDoc {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BackupFileError(BAD_FILE);
  const record = value as Partial<MindMapDoc>;
  if (typeof record.schemaVersion === 'number' && record.schemaVersion > 1) {
    throw new BackupFileError(`マップの形式が新しいバージョン（${record.schemaVersion}）です。このアプリでは読み込めません。`);
  }
  if (
    record.schemaVersion !== 1
    || typeof record.id !== 'string' || !record.id
    || typeof record.title !== 'string'
    || typeof record.rootId !== 'string' || !record.rootId
    || typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)
    || typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)
    || !record.nodes || typeof record.nodes !== 'object' || Array.isArray(record.nodes)
  ) throw new BackupFileError(BAD_FILE);

  const nodes = record.nodes as Record<string, Partial<MindNode>>;
  const root = nodes[record.rootId];
  if (!root || root.id !== record.rootId || root.parentId !== null) throw new BackupFileError(BAD_FILE);
  for (const [id, node] of Object.entries(nodes)) {
    if (!node || typeof node !== 'object' || node.id !== id || !Array.isArray(node.children)) throw new BackupFileError(BAD_FILE);
    if (node.parentId !== null && (typeof node.parentId !== 'string' || !nodes[node.parentId])) throw new BackupFileError(BAD_FILE);
    for (const childId of node.children) {
      if (typeof childId !== 'string' || !nodes[childId]) throw new BackupFileError(BAD_FILE);
    }
    if (node.images != null && (!Array.isArray(node.images) || node.images.some((assetId) => typeof assetId !== 'string'))) {
      throw new BackupFileError(BAD_FILE);
    }
    if (node.image != null && (typeof node.image !== 'object' || typeof node.image.assetId !== 'string')) throw new BackupFileError(BAD_FILE);
  }
  return record as MindMapDoc;
}

function assertAsset(value: unknown): BackupAsset {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BackupFileError(BAD_FILE);
  const asset = value as Partial<BackupAsset>;
  if (typeof asset.id !== 'string' || !asset.id || typeof asset.mapId !== 'string' || !asset.mapId || typeof asset.dataBase64 !== 'string') {
    throw new BackupFileError(BAD_FILE);
  }
  if (asset.type != null && typeof asset.type !== 'string') throw new BackupFileError(BAD_FILE);
  if (asset.createdAt != null && (typeof asset.createdAt !== 'number' || !Number.isFinite(asset.createdAt))) throw new BackupFileError(BAD_FILE);
  base64ToBytes(asset.dataBase64);
  return {
    id: asset.id,
    mapId: asset.mapId,
    type: asset.type || 'application/octet-stream',
    createdAt: asset.createdAt ?? 0,
    dataBase64: asset.dataBase64,
  };
}

export function parseBackupFile(input: unknown): BackupFile {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new BackupFileError(BAD_JSON);
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BackupFileError(BAD_FILE);
  const file = value as Partial<BackupFile>;
  if (typeof file.formatVersion !== 'number' || !Number.isFinite(file.formatVersion)) {
    throw new BackupFileError('バックアップの形式が正しくありません。バージョンがありません。');
  }
  if (file.formatVersion > BACKUP_FORMAT_VERSION) {
    throw new BackupFileError(`このバックアップは新しいバージョン（${file.formatVersion}）です。このアプリでは読み込めません。`);
  }
  if (file.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupFileError(`このバックアップのバージョン（${file.formatVersion}）には対応していません。`);
  }
  if (file.app != null && file.app !== BACKUP_APP_ID) throw new BackupFileError('このアプリのバックアップファイルではありません。');
  if (!Array.isArray(file.maps) || !Array.isArray(file.assets)) throw new BackupFileError(BAD_FILE);

  const maps: MindMapDoc[] = [];
  const seenMaps = new Set<string>();
  for (const map of file.maps) {
    const doc = assertMap(map);
    if (seenMaps.has(doc.id)) throw new BackupFileError('バックアップに同じマップIDが重複しています。');
    seenMaps.add(doc.id);
    maps.push(doc);
  }
  const assets: BackupAsset[] = [];
  const seenAssets = new Set<string>();
  for (const asset of file.assets) {
    const row = assertAsset(asset);
    if (seenAssets.has(row.id)) throw new BackupFileError('バックアップに同じ画像IDが重複しています。');
    seenAssets.add(row.id);
    assets.push(row);
  }
  for (const map of maps) {
    for (const assetId of referencedAssetIds(map)) {
      if (!seenAssets.has(assetId)) throw new BackupFileError(MISSING_IMAGE);
    }
  }
  for (const asset of assets) {
    const referenced = maps.some((map) => referencedAssetIds(map).includes(asset.id));
    if (!seenMaps.has(asset.mapId) && !referenced) {
      throw new BackupFileError(`画像の所属マップがバックアップにないため、読み込みを中止しました。${UNCHANGED}`);
    }
  }
  const syncBackups = file.syncBackups == null ? [] : assertSyncBackups(file.syncBackups);
  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    app: BACKUP_APP_ID,
    exportedAt: typeof file.exportedAt === 'string' ? file.exportedAt : new Date(0).toISOString(),
    maps,
    assets,
    syncBackups,
  };
}

function assertSyncBackups(value: unknown): BackupSyncBackup[] {
  if (!Array.isArray(value)) throw new BackupFileError(BAD_FILE);
  const rows: BackupSyncBackup[] = [];
  const seenIds = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new BackupFileError(BAD_FILE);
    const row = entry as Partial<BackupSyncBackup>;
    if (typeof row.id !== 'string' || !row.id || typeof row.createdAt !== 'number' || !Number.isFinite(row.createdAt)) throw new BackupFileError(BAD_FILE);
    if (row.mapId !== null && typeof row.mapId !== 'string') throw new BackupFileError(BAD_FILE);
    if (!isBackupReason(row.reason)) throw new BackupFileError(BAD_FILE);
    if (!Array.isArray(row.docs) || !Array.isArray(row.assets)) throw new BackupFileError(BAD_FILE);
    if (seenIds.has(row.id)) throw new BackupFileError('バックアップに同じ復旧データのIDが重複しています。');
    seenIds.add(row.id);
    const docs = row.docs.map((doc) => assertMap(doc));
    const assets: BackupAsset[] = [];
    const seenAssets = new Set<string>();
    for (const asset of row.assets) {
      const parsed = assertAsset(asset);
      if (seenAssets.has(parsed.id)) throw new BackupFileError('バックアップに同じ画像IDが重複しています。');
      seenAssets.add(parsed.id);
      assets.push(parsed);
    }
    for (const doc of docs) {
      for (const assetId of referencedAssetIds(doc)) {
        if (!seenAssets.has(assetId)) throw new BackupFileError(MISSING_IMAGE);
      }
    }
    rows.push({ id: row.id, createdAt: row.createdAt, mapId: row.mapId ?? null, reason: row.reason, docs, assets });
  }
  return rows;
}

export async function exportBackup(local: MindMapDB = defaultDb, now = new Date()): Promise<ExportBackupResult> {
  const maps = (await local.maps.toArray()).map((map) => structuredClone(map));
  const mapIds = new Set(maps.map((map) => map.id));
  const referenced = new Set(maps.flatMap((map) => referencedAssetIds(map)));
  const stored = await local.assets.toArray();
  const storedIds = new Set(stored.map((asset) => asset.id));
  const missingIds = new Set([...referenced].filter((id) => !storedIds.has(id)));
  const exportedMaps = maps.map((map) => omitUnavailableImages(map, storedIds));
  const exportedReferenced = new Set(exportedMaps.flatMap((map) => referencedAssetIds(map)));
  const assets = stored.filter((asset) => mapIds.has(asset.mapId) || exportedReferenced.has(asset.id));
  const storedById = new Map(stored.map((asset) => [asset.id, asset]));
  const syncBackups = await local.syncBackups.toArray();
  const file: BackupFile = {
    formatVersion: BACKUP_FORMAT_VERSION,
    app: BACKUP_APP_ID,
    exportedAt: now.toISOString(),
    maps: exportedMaps,
    assets: await Promise.all(assets.map((asset) => encodeAsset(asset))),
    syncBackups: await Promise.all(syncBackups.map(async (row) => {
      const embedded = new Map(row.assets.map((asset) => [asset.id, asset]));
      const available = new Set([...embedded.keys(), ...storedIds]);
      for (const id of row.docs.flatMap((doc) => referencedAssetIds(doc))) {
        if (!available.has(id)) missingIds.add(id);
      }
      const docs = structuredClone(row.docs).map((doc) => omitUnavailableImages(doc, available));
      const rowAssets = [...embedded.values()];
      const included = new Set(embedded.keys());
      for (const id of docs.flatMap((doc) => referencedAssetIds(doc))) {
        if (included.has(id)) continue;
        included.add(id);
        const storedAsset = storedById.get(id);
        if (storedAsset) rowAssets.push(storedAsset);
      }
      return {
        id: row.id,
        createdAt: row.createdAt,
        mapId: row.mapId,
        reason: row.reason,
        docs,
        assets: await Promise.all(rowAssets.map((asset) => encodeAsset(asset))),
      };
    })),
  };
  return { file, missingAssetCount: missingIds.size };
}

async function encodeAsset(asset: MapAsset): Promise<BackupAsset> {
  return { id: asset.id, mapId: asset.mapId, type: asset.type, createdAt: asset.createdAt, dataBase64: await blobToBase64(asset.blob) };
}

function remapNode(node: MindNode, assetIdMap: Map<string, string>): MindNode {
  const next: MindNode = { ...node, children: [...node.children] };
  if (next.images) {
    next.images = next.images.map((assetId) => {
      const mapped = assetIdMap.get(assetId);
      if (!mapped) throw new BackupFileError(MISSING_IMAGE);
      return mapped;
    });
  }
  if (next.image) {
    const mapped = assetIdMap.get(next.image.assetId);
    if (!mapped) throw new BackupFileError(MISSING_IMAGE);
    next.image = { ...next.image, assetId: mapped };
  }
  return next;
}

/**
 * Adds every map in the file as a new copy. Existing maps, images, sync metadata,
 * and the device role are not written.
 */
export async function importBackupAsCopies(
  input: unknown,
  local: MindMapDB = defaultDb,
  createCopyId: () => string = createId,
): Promise<ImportResult> {
  const file = parseBackupFile(input);
  const referencedBy = new Map<string, string>();
  for (const map of file.maps) {
    for (const assetId of referencedAssetIds(map)) referencedBy.set(assetId, map.id);
  }
  const assetIdMap = new Map(file.assets.map((asset) => [asset.id, createCopyId()]));
  const knownMaps = new Set(file.maps.map((map) => map.id));
  const copies = file.maps.map((map) => {
    const id = createCopyId();
    const nodes: Record<string, MindNode> = {};
    for (const [nodeId, node] of Object.entries(map.nodes)) nodes[nodeId] = remapNode(node, assetIdMap);
    const titled = setTitle({ ...map, nodes }, importedCopyTitle(map.title));
    const copy: MindMapDoc = { ...titled, id };
    delete copy.pinned;
    return { sourceId: map.id, copy };
  });
  const newMapId = new Map(copies.map((entry) => [entry.sourceId, entry.copy.id]));
  const assetRows: MapAsset[] = file.assets.map((asset) => {
    const ownerId = knownMaps.has(asset.mapId) ? asset.mapId : referencedBy.get(asset.id);
    const mapId = ownerId ? newMapId.get(ownerId) : undefined;
    if (!mapId) throw new BackupFileError(`画像の所属マップがバックアップにないため、読み込みを中止しました。${UNCHANGED}`);
    return {
      id: assetIdMap.get(asset.id)!,
      mapId,
      blob: blobFromBytes(base64ToBytes(asset.dataBase64), asset.type || 'application/octet-stream'),
      type: asset.type || 'application/octet-stream',
      createdAt: asset.createdAt,
    };
  });

  const recoveryRows: SyncBackup[] = (file.syncBackups ?? []).map((row) => ({
    id: createCopyId(),
    createdAt: row.createdAt,
    mapId: row.mapId,
    reason: row.reason,
    docs: row.docs,
    assets: row.assets.map((asset) => ({
      id: asset.id,
      mapId: asset.mapId,
      blob: blobFromBytes(base64ToBytes(asset.dataBase64), asset.type || 'application/octet-stream'),
      type: asset.type || 'application/octet-stream',
      createdAt: asset.createdAt,
    })),
  }));

  try {
    await local.transaction('rw', [local.maps, local.assets, local.syncBackups], async () => {
      if (copies.length) await local.maps.bulkAdd(copies.map((entry) => entry.copy));
      if (assetRows.length) await local.assets.bulkAdd(assetRows);
      if (recoveryRows.length) {
        const existing = await local.syncBackups.toArray();
        const toAdd: SyncBackup[] = [];
        for (const row of recoveryRows) {
          if (existing.some((stored) => sameRecoveryContent(stored, row))) continue;
          if (toAdd.some((queued) => sameRecoveryContent(queued, row))) continue;
          toAdd.push(row);
        }
        if (toAdd.length) await local.syncBackups.bulkAdd(toAdd);
      }
    });
  } catch (error) {
    if (error instanceof BackupFileError) throw error;
    throw new BackupFileError(`読み込みを完了できなかったため、${UNCHANGED}`);
  }

  if (copies.length && typeof window !== 'undefined') window.dispatchEvent(new Event('mindmap:local-change'));
  return { addedCount: copies.length, addedMapIds: copies.map((entry) => entry.copy.id) };
}

/** How long the blob URL stays alive after the click, so the browser can start the download. */
export const BACKUP_DOWNLOAD_URL_LIFETIME_MS = 10_000;

/** Calendar date in the machine's local zone (JST when the PC is set to Japan). */
export function backupFileDate(now = new Date(), timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

export function downloadBackupFile(file: BackupFile, now = new Date()): void {
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `mindmap-backup-${backupFileDate(now)}.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), BACKUP_DOWNLOAD_URL_LIFETIME_MS);
}
