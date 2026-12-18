import { type Dispatch, type SetStateAction, useCallback, useEffect, useState } from 'react';
import type { Navigate, Screen } from '../App';
import { api, type TrashRunContents, type TrashRunInfo } from '../api';
import Modal from '../components/Modal';
import { formatBytes, formatRunId } from '../format';
import { useT } from '../i18n';
import { errorText, isAppError } from '../reasons';

/** `back` is where Back goes (the Preview when opened from it); the pairs list by default. */
export default function Trash({ pairId, pairName, replica, diskName, back, navigate }: {
  pairId: string; pairName: string; replica?: number; diskName?: string; back?: Screen; navigate: Navigate;
}) {
  const { t, tx, lang } = useT();
  const [runs, setRuns] = useState<TrashRunInfo[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [contents, setContents] = useState<TrashRunContents | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [conflict, setConflict] = useState<{ run: string; paths: string[]; path: string } | null>(null);
  const [emptying, setEmptying] = useState<TrashRunInfo | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = useCallback((e: unknown) => setMessage(errorText(tx, lang, e)), [tx, lang]);
  const loadRuns = useCallback(() => {
    api.trashRuns(pairId, replica).then(setRuns).catch(fail);
  }, [pairId, replica, fail]);
  useEffect(loadRuns, [loadRuns]);

  const expand = async (run: string) => {
    setMessage(null);
    if (open === run) {
      setOpen(null);
      return;
    }
    setBusy(true);
    try {
      setContents(await api.trashContents(pairId, replica, run));
      setOpen(run);
      setPicked(new Set());
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const restore = async (run: string, paths: string[], replace: boolean) => {
    setConflict(null);
    setMessage(null);
    setBusy(true);
    try {
      const n = await api.restore(pairId, replica, run, paths, replace);
      setMessage(t('trash.restored', { count: n }));
      setOpen(null);
      loadRuns();
    } catch (e) {
      if (isAppError(e) && e.code === 'trash.conflict') setConflict({ run, paths, path: e.params.path ?? '' });
      else fail(e);
    } finally {
      setBusy(false);
    }
  };

  const restoreAll = async (run: string) => {
    setMessage(null);
    setBusy(true); // `restore` keeps it set until it is done: no flicker in between
    try {
      const c = await api.trashContents(pairId, replica, run);
      if (c.items.length === 0) {
        setMessage(t('trash.nothingRecorded'));
        setBusy(false);
        return;
      }
      await restore(run, c.items.map((i) => i.path), false);
    } catch (e) {
      setBusy(false);
      fail(e);
    }
  };

  const empty = async (run: TrashRunInfo) => {
    setEmptying(null);
    setMessage(null);
    setBusy(true);
    try {
      await api.emptyRun(pairId, replica, run.id);
      if (open === run.id) setOpen(null);
      loadRuns();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="screen">
      <h1>{t('trash.title', { name: pairName })}{diskName && <span className="muted"> · {diskName}</span>}</h1>
      {message && <p role="status">{message}</p>}
      {runs === null ? (
        <p className="muted">{t('common.loading')}</p>
      ) : runs.length === 0 ? (
        <p className="panel">{t('trash.empty')}</p>
      ) : (
        runs.map((r) => r.refused !== null ? (
          <section className="panel" key={r.id}>
            <p className="muted">{formatRunId(lang, r.id)} · {t('trash.refused', { reason: r.refused })}</p>
          </section>
        ) : (
          <section className="panel" key={r.id}>
            <div className="row spread">
              <button className="link" disabled={busy} onClick={() => void expand(r.id)}>
                {open === r.id ? '▾' : '▸'} {t('trash.run', { date: formatRunId(lang, r.id), files: r.files, bytes: formatBytes(lang, r.bytes) })}
              </button>
              <div className="row">
                <button disabled={busy} onClick={() => void restoreAll(r.id)}>
                  {t('trash.restoreRun')}
                </button>
                <button disabled={busy} onClick={() => setEmptying(r)}>{t('trash.emptyRun')}</button>
              </div>
            </div>
            {open === r.id && contents && (
              <RunContents contents={contents} picked={picked} setPicked={setPicked} busy={busy}
                onOpenFolder={() => { setMessage(null); api.openTrashRun(pairId, replica, r.id).catch(fail); }}
                onRestore={(paths) => void restore(r.id, paths, false)} />
            )}
          </section>
        ))
      )}
      <div className="bar">
        <button onClick={() => navigate(back ?? { name: 'pairs' })}>{t('common.back')}</button>
      </div>
      {conflict && (
        <Modal
          onClose={() => setConflict(null)}
          title={t('trash.replaceTitle')}
          actions={<>
            <button onClick={() => setConflict(null)}>{t('common.cancel')}</button>
            <button className="primary" disabled={busy} onClick={() => void restore(conflict.run, conflict.paths, true)}>{t('trash.replace')}</button>
          </>}
        >
          {t('trash.replaceBody', { path: conflict.path })}
        </Modal>
      )}
      {emptying && (
        <Modal
          onClose={() => setEmptying(null)}
          title={t('trash.emptyRun')}
          actions={<>
            <button onClick={() => setEmptying(null)}>{t('common.cancel')}</button>
            <button className="primary" disabled={busy} onClick={() => void empty(emptying)}>{t('trash.emptyRun')}</button>
          </>}
        >
          {t('trash.emptyConfirm', { files: emptying.files })}
        </Modal>
      )}
    </main>
  );
}

/** The open run's recorded files with checkboxes, the unrecorded ones, and Restore selected. */
function RunContents({ contents, picked, setPicked, busy, onOpenFolder, onRestore }: {
  contents: TrashRunContents;
  picked: Set<string>;
  setPicked: Dispatch<SetStateAction<Set<string>>>;
  busy: boolean;
  onOpenFolder: () => void;
  onRestore: (paths: string[]) => void;
}) {
  const { t, lang } = useT();
  const toggle = (path: string, checked: boolean) => setPicked((prev) => {
    const next = new Set(prev);
    if (checked) next.add(path); else next.delete(path);
    return next;
  });
  return (
    <div>
      <ul>
        {contents.items.map((i) => (
          <li key={i.path}>
            <label className="row" style={{ flexDirection: 'row' }}>
              <input type="checkbox" aria-label={i.path} checked={picked.has(i.path)}
                onChange={(e) => toggle(i.path, e.target.checked)} />
              {i.path} <span className="muted">· {t(i.reason === 'deleted' ? 'trash.reason.deleted' : 'trash.reason.replaced')} · {formatBytes(lang, i.size)}</span>
            </label>
          </li>
        ))}
      </ul>
      {contents.unrecorded.length > 0 && (
        <p className="muted">
          {t('trash.unrecorded')}: {contents.unrecorded.join(', ')}{' '}
          <button className="link" onClick={onOpenFolder}>{t('trash.openFolder')}</button>
        </p>
      )}
      <button disabled={busy || picked.size === 0} onClick={() => onRestore([...picked])}>
        {t('trash.restoreSelected')}
      </button>
    </div>
  );
}
