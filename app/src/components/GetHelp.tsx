import { useState } from 'react';
import { api } from '../api';
import { useT } from '../i18n';
import { errorText } from '../reasons';
import Modal from './Modal';

/**
 * "Get help": says what the support bundle holds (folder and file names, never file contents),
 * then asks Rust to write it and show it in the file manager (or says where it is when it can't be shown).
 * Nothing is sent anywhere.
 */
export default function GetHelp() {
  const { t, tx, lang } = useT();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  const make = async () => {
    setAsking(false);
    setBusy(true);
    try {
      const { opened, folder } = await api.helpBundle();
      // Made but not shown: say where it is (relative to the data folder; its full path holds the OS user name).
      setOutcome({ ok: true, text: opened ? t('help.done') : t('help.notOpened', { folder }) });
    } catch (e) {
      setOutcome({ ok: false, text: t('help.failed', { error: errorText(tx, lang, e) }) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button onClick={() => setAsking(true)} disabled={busy}>{t('help.button')}</button>
      {asking && (
        <Modal
          title={t('help.title')}
          onClose={() => setAsking(false)}
          actions={<>
            <button onClick={() => setAsking(false)}>{t('common.cancel')}</button>
            <button className="primary" onClick={() => void make()}>{t('help.continue')}</button>
          </>}
        >
          <p>{t('help.intro')}</p>
          <ul>
            <li>{t('help.itemLogs')}</li>
            <li>{t('help.itemPairs')}</li>
            <li>{t('help.itemPlan')}</li>
            <li>{t('help.itemAbout')}</li>
          </ul>
          <p>{t('help.privacy')}</p>
        </Modal>
      )}
      {outcome && (
        <Modal
          title={t(outcome.ok ? 'help.doneTitle' : 'help.title')}
          onClose={() => setOutcome(null)}
          actions={<button className="primary" onClick={() => setOutcome(null)}>{t('common.close')}</button>}
        >
          <p role={outcome.ok ? 'status' : 'alert'} className={outcome.ok ? undefined : 'error'}>{outcome.text}</p>
        </Modal>
      )}
    </>
  );
}
