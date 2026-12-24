import { useRef, useState } from 'react';
import { downloadBackupFile, exportBackup, importBackupAsCopies, parseBackupFile } from '../../backup/backupFile';

export const BACKUP_PANEL_DESCRIPTION =
  'すべてのマップと画像を1つのJSONファイルに書き出します。同期のときに残した復旧用バックアップも含みます。読み込むと、名前の末尾に「（コピー）」を付けた新しいマップとして追加され、ピン留めは外れます。復旧用バックアップも追加されます。今あるデータは上書きされません。';

export function backupImportConfirmMessage(fileName: string, mapCount: number): string {
  return `「${fileName}」から${mapCount}件のマップを、新しいコピーとして追加します。タイトルの末尾に「（コピー）」が付き、ピン留めは外れます。復旧用バックアップも追加されます。今あるマップは上書きしません。同期を使っている場合、追加したマップは次の同期でクラウドと別のPCにも送られます。続行しますか？`;
}

export function backupExportMessage(mapCount: number, missingAssetCount: number): string {
  const base = mapCount
    ? `${mapCount}件のマップを書き出しました。`
    : '書き出すマップはありませんでした。空のバックアップを保存しました。';
  if (!missingAssetCount) return base;
  return `${base}書き出しは完了しましたが、一部画像（${missingAssetCount}件）が見つからず除外しました。`;
}

export function BackupControls() {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const exportAll = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const exported = await exportBackup();
      downloadBackupFile(exported.file);
      setMessage(backupExportMessage(exported.file.maps.length, exported.missingAssetCount));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '書き出しに失敗しました。');
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    setMessage('');
    try {
      const parsed = parseBackupFile(await file.text());
      const confirmed = window.confirm(backupImportConfirmMessage(file.name, parsed.maps.length));
      if (!confirmed) return;
      setBusy(true);
      const result = await importBackupAsCopies(parsed);
      setMessage(result.addedCount
        ? `${result.addedCount}件のマップを新しいコピーとして追加しました。既存のデータは変更していません。`
        : 'ファイルにマップがありませんでした。データは変更していません。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '読み込みに失敗しました。データは変更していません。');
    } finally {
      setBusy(false);
    }
  };

  return <>
    <button className="btn" type="button" onClick={() => { setOpen(true); setError(''); setMessage(''); }}>バックアップ</button>
    {open && <div className="sync-backdrop" onClick={() => !busy && setOpen(false)}>
      <section className="sync-panel" role="dialog" aria-modal="true" aria-label="バックアップ" onClick={(event) => event.stopPropagation()}>
        <button className="lightbox-close" type="button" aria-label="閉じる" onClick={() => setOpen(false)}>×</button>
        <h2>バックアップ</h2>
        <p>{BACKUP_PANEL_DESCRIPTION}</p>
        {message && <p className="sync-message sync-synced" role="status">{message}</p>}
        {error && <p className="sync-message sync-error" role="alert">{error}</p>}
        <div className="sync-bootstrap">
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void exportAll()}>すべてのマップを書き出す</button>
          <button className="btn" type="button" disabled={busy} onClick={() => inputRef.current?.click()}>バックアップを読み込む</button>
          <input
            ref={inputRef}
            hidden
            type="file"
            accept="application/json,.json"
            aria-label="バックアップファイル"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              void onFile(file);
            }}
          />
          <small>壊れたファイルや、このアプリより新しい形式のファイルは読み込みません。</small>
        </div>
        <button className="btn-link sync-close" type="button" onClick={() => setOpen(false)}>閉じる</button>
      </section>
    </div>}
  </>;
}
