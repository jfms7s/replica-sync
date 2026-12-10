import { useEffect, useState, type ReactNode } from 'react';
import type { Navigate } from '../App';
import { api, pickFolder, type Pair, type PairView } from '../api';
import { diskName } from '../disks';
import { useT } from '../i18n';
import Modal from '../components/Modal';
import { errorText, isAppError } from '../reasons';
import { MAX_TRASH_DAYS, parseTrashDays } from '../trashDays';

/** What the text fields start as: the saved pair's, or the defaults for a new one. */
function initialFields(pair: Pair | null) {
  return {
    name: pair?.name ?? '',
    rules: (pair?.user_rules ?? []).join('\n'),
    trashDays: String(pair?.trash_days ?? 30),
  };
}

export default function PairEditor({ pair, navigate }: { pair: PairView | null; navigate: Navigate }) {
  const { t, tx, lang } = useT();
  // The saved pair: given, or the one this editor has saved (the save below is
  // several steps, so a later one that fails leaves the earlier ones done).
  const [existing, setExisting] = useState<Pair | null>(pair?.pair ?? null);
  const [initial] = useState(() => initialFields(existing));
  const [name, setName] = useState(initial.name);
  const [source, setSource] = useState<string | null>(null);
  const [replica, setReplica] = useState<string | null>(null);
  // The second backup disk: its folder when one was chosen, and whether its field is open.
  const [second, setSecond] = useState<string | null>(null);
  const [addingSecond, setAddingSecond] = useState(false);
  const [removing, setRemoving] = useState<number | null>(null);
  const [rules, setRules] = useState(initial.rules);
  const [trashDays, setTrashDays] = useState(initial.trashDays);
  const [sameVolumeOk, setSameVolumeOk] = useState(false);
  const [askSameVolume, setAskSameVolume] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const { builtins, noDefaults } = useEditorDefaults(existing === null, setTrashDays);

  // Empty, fractional, below 1 (0 would offer to empty the run just made) or
  // above the maximum is never sent.
  const days = parseTrashDays(trashDays);
  const daysValid = days !== null;

  // A same-drive answer is for the folders it was given for.
  const pickedFolder = (set: (v: string) => void) => (f: string) => {
    set(f);
    setSameVolumeOk(false);
    setAskSameVolume(false);
  };

  const save = async () => {
    if (days === null) return;
    setError(null);
    try {
      const saved = await api.savePair({
        id: existing?.id ?? null,
        name,
        source,
        replica,
        userRules: rules.split('\n').map((r) => r.trim()).filter(Boolean),
        trashDays: days,
        allowSameVolume: sameVolumeOk,
      });
      // Done: a retry after a failure below must not send these folders again.
      setExisting(saved);
      setSource(null);
      setReplica(null);
      if (second) {
        const withSecond = saved.replicas.length > 1
          ? await api.relinkReplica(saved.id, 1, second, sameVolumeOk)
          : await api.addReplica(saved.id, second, sameVolumeOk);
        setExisting(withSecond);
        setSecond(null);
      }
      navigate({ name: 'pairs' });
    } catch (e) {
      if (isAppError(e) && e.code === 'pair.sameVolume') setAskSameVolume(true);
      setError(errorText(tx, lang, e));
    }
  };

  const remove = async () => {
    if (!existing) return;
    try {
      await api.deletePair(existing.id);
      navigate({ name: 'pairs' });
    } catch (e) {
      setError(errorText(tx, lang, e));
    }
  };

  const removeDisk = async (index: number) => {
    if (!existing) return;
    setRemoving(null);
    try {
      setExisting(await api.removeReplica(existing.id, index));
      // The slots shift: a folder picked for one now belongs to another disk.
      setReplica(null);
      setSecond(null);
      setAddingSecond(false);
      setSameVolumeOk(false);
      setAskSameVolume(false);
      setError(null);
    } catch (e) {
      setError(errorText(tx, lang, e));
    }
  };

  const folderField = (label: string, value: string | null, set: (v: string) => void, current: string | null, extra?: ReactNode) => (
    <FolderField key={label} label={label} value={value} current={current} onPick={set} onError={setError} extra={extra} />
  );

  // Two backup disks (named Disk A and Disk B), or one that may get a second.
  const rotating = (existing?.replicas.length ?? 1) > 1 || addingSecond;
  const disks = rotating ? [0, 1] : [0];
  const currentOf = (slot: number) => {
    const side = existing?.replicas[slot]?.side;
    return side ? t('editor.current', { label: side.label, path: side.rel_path || '/' }) : null;
  };

  return (
    <main className="screen">
      <h1>{existing ? t('editor.editTitle') : t('editor.newTitle')}</h1>
      <label>
        {t('editor.name')}
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {folderField(t('editor.source'), source, pickedFolder(setSource),
        existing ? t('editor.current', { label: existing.source.label, path: existing.source.rel_path || '/' }) : null)}
      {disks.map((slot) => folderField(
        rotating ? t('editor.diskFolder', { disk: diskName(t, slot) }) : t('editor.replica'),
        slot === 0 ? replica : second,
        pickedFolder(slot === 0 ? setReplica : setSecond),
        currentOf(slot),
        <DiskButtons
          slot={slot}
          replicaCount={existing?.replicas.length ?? null}
          addingSecond={addingSecond}
          onRemove={() => setRemoving(slot)}
          onCancelSecond={() => { setAddingSecond(false); setSecond(null); }}
        />,
      ))}
      {!rotating && <button onClick={() => setAddingSecond(true)}>{t('editor.addDisk')}</button>}
      <p className="muted">{t('editor.advice')}</p>
      <label>
        {t('editor.rules')}
        <textarea rows={4} value={rules} onChange={(e) => setRules(e.target.value)} />
        <span className="muted">{t('editor.rulesHelp')}</span>
      </label>
      <p className="muted">{t('editor.builtins')}: {builtins.join(', ')}</p>
      <label>
        {t('editor.trashDays')}
        <input type="number" min={1} max={MAX_TRASH_DAYS} step={1} value={trashDays} aria-invalid={!daysValid}
          onChange={(e) => setTrashDays(e.target.value)} />
        {noDefaults && <span className="muted">{t('editor.noDefaults')}</span>}
      </label>
      {askSameVolume && (
        <label className="row" style={{ flexDirection: 'row' }}>
          <input type="checkbox" checked={sameVolumeOk} onChange={(e) => setSameVolumeOk(e.target.checked)} />
          {t('editor.sameVolume')}
        </label>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="bar">
        <div>{existing && <button onClick={() => setConfirmDelete(true)}>{t('editor.delete')}</button>}</div>
        <div className="row">
          <button onClick={() => navigate({ name: 'pairs' })}>{t('common.cancel')}</button>
          <button className="primary" disabled={!daysValid} onClick={() => void save()}>{t('common.save')}</button>
        </div>
      </div>
      {removing !== null && existing?.replicas[removing] && (
        <RemoveDiskModal
          slot={removing}
          label={existing.replicas[removing].side.label}
          onClose={() => setRemoving(null)}
          onConfirm={() => void removeDisk(removing)}
        />
      )}
      {confirmDelete && existing && (
        <DeleteModal name={existing.name} onClose={() => setConfirmDelete(false)} onConfirm={() => void remove()} />
      )}
    </main>
  );
}

/** The buttons beside a disk's folder: remove it (when there are two) or cancel the second one being added. */
function DiskButtons({ slot, replicaCount, addingSecond, onRemove, onCancelSecond }: {
  slot: number;
  /** How many backup disks the saved pair has; null while it is not saved yet. */
  replicaCount: number | null;
  addingSecond: boolean;
  onRemove: () => void;
  onCancelSecond: () => void;
}) {
  const { t } = useT();
  return (
    <>
      {replicaCount !== null && replicaCount > 1 && (
        <button onClick={onRemove}>{t('editor.removeDisk', { disk: diskName(t, slot) })}</button>
      )}
      {slot === 1 && addingSecond && replicaCount === 1 && <button onClick={onCancelSecond}>{t('common.cancel')}</button>}
    </>
  );
}

function RemoveDiskModal({ slot, label, onClose, onConfirm }: {
  slot: number;
  label: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useT();
  return (
    <Modal
      onClose={onClose}
      title={t('editor.removeDisk', { disk: diskName(t, slot) })}
      actions={<>
        <button onClick={onClose}>{t('common.cancel')}</button>
        <button className="primary" onClick={onConfirm}>{t('editor.removeDiskConfirm')}</button>
      </>}
    >
      {t('editor.removeDiskBody', { disk: diskName(t, slot), label })}
    </Modal>
  );
}

function DeleteModal({ name, onClose, onConfirm }: { name: string; onClose: () => void; onConfirm: () => void }) {
  const { t } = useT();
  return (
    <Modal
      onClose={onClose}
      title={t('editor.delete')}
      actions={<>
        <button onClick={onClose}>{t('common.cancel')}</button>
        <button className="primary" onClick={onConfirm}>{t('editor.delete')}</button>
      </>}
    >
      {t('editor.deleteConfirm', { name })}
    </Modal>
  );
}

/** The built-in ignore rules, and for a new pair the default trash days; `noDefaults` when those could not be read. */
function useEditorDefaults(isNew: boolean, setTrashDays: (days: string) => void) {
  const [builtins, setBuiltins] = useState<string[]>([]);
  const [noDefaults, setNoDefaults] = useState(false);
  useEffect(() => {
    api.builtinRules().then(setBuiltins).catch((e) => console.error('builtin rules', e));
    if (isNew) {
      api.getSettings().then((s) => setTrashDays(String(s.settings.defaultTrashDays))).catch((e) => {
        console.error('settings', e);
        setNoDefaults(true);
      });
    }
  }, [isNew, setTrashDays]);
  return { builtins, noDefaults };
}

/** One folder to choose: the pick not saved yet, else the saved one, with a Browse/Change button. */
function FolderField({ label, value, current, onPick, onError, extra }: {
  label: string;
  value: string | null;
  current: string | null;
  onPick: (folder: string) => void;
  onError: (message: string) => void;
  extra?: ReactNode;
}) {
  const { t, tx, lang } = useT();
  const browse = async () => {
    try {
      const f = await pickFolder(label);
      if (f) onPick(f);
    } catch (e) {
      onError(errorText(tx, lang, e));
    }
  };
  return (
    <div className="panel">
      <span>{label}</span>
      <div className="row">
        <span className="muted">{value ?? current ?? t('editor.notChosen')}</span>
        {extra}
        <button onClick={() => void browse()}>{current ? t('editor.change') : t('common.browse')}</button>
      </div>
    </div>
  );
}
