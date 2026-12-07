import { useEffect, useMemo, useState } from 'react';
import { api, type PairView, type PreviewSummary, type RunView } from './api';
import { I18nProvider, type Lang } from './i18n';
import Applying from './screens/Applying';
import Broken from './screens/Broken';
import CloseGuard from './screens/CloseGuard';
import Pairs, { type NudgeState, type UpdateState } from './screens/Pairs';
import PairEditor from './screens/PairEditor';
import Preview from './screens/Preview';
import Result from './screens/Result';
import Scanning from './screens/Scanning';
import Settings from './screens/Settings';
import Trash from './screens/Trash';
import { checkForUpdate, type UpdateOffer } from './updater';

export type Screen =
  | { name: 'pairs' }
  | { name: 'editor'; pair: PairView | null }
  /** `replica`: the backup disk to scan against; omitted, the due one. */
  | { name: 'scanning'; pairId: string; pairName: string; replica?: number }
  | { name: 'preview'; summary: PreviewSummary }
  | { name: 'applying'; mode: 'apply' | 'retry'; pairName: string }
  | { name: 'result'; run: RunView; pairName: string }
  /** `replica`: whose trash; `diskName` is shown in the title when the pair has two disks. */
  | { name: 'trash'; pairId: string; pairName: string; replica?: number; diskName?: string; back?: Screen }
  | { name: 'settings' };
export type Navigate = (s: Screen) => void;

export default function App() {
  const [lang, setLang] = useState<Lang>('en');
  const [screen, setScreen] = useState<Screen>({ name: 'pairs' });
  // Wrapped so any rejection, even `null`, counts as broken.
  const [broken, setBroken] = useState<{ error: unknown } | null>(null);
  const [ready, setReady] = useState(false);
  // The launch banner on Pairs shows at most once per launch; Pairs remounts on every return.
  const [nudgeShown, setNudgeShown] = useState(false);
  const nudge = useMemo<NudgeState>(() => ({ shown: nudgeShown, markShown: () => setNudgeShown(true) }), [nudgeShown]);
  // Checked once per launch; "Not now" hides it until the next launch.
  const [offer, setOffer] = useState<UpdateOffer | null>(null);
  const update = useMemo<UpdateState>(() => ({ offer, later: () => setOffer(null) }), [offer]);

  useEffect(() => {
    void checkForUpdate().then(setOffer);
  }, []);

  useEffect(() => {
    // Unreadable settings keep the built-in language; worth a log line, not a screen.
    api.getSettings().then((s) => setLang(s.resolvedLanguage)).catch((e) => console.error('settings', e));
    api
      .startupStatus()
      .catch((e: unknown) => setBroken({ error: e }))
      .finally(() => setReady(true));
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  if (!ready) return null;
  return (
    <I18nProvider lang={lang}>
      {broken ? <Broken error={broken.error} /> : <Current screen={screen} navigate={setScreen} onLanguage={setLang} nudge={nudge} update={update} />}
      <CloseGuard />
    </I18nProvider>
  );
}

function Current({ screen, navigate, onLanguage, nudge, update }: {
  screen: Screen; navigate: Navigate; onLanguage: (l: Lang) => void; nudge: NudgeState; update: UpdateState;
}) {
  switch (screen.name) {
    case 'pairs':
      return <Pairs navigate={navigate} nudge={nudge} update={update} />;
    case 'editor':
      return <PairEditor pair={screen.pair} navigate={navigate} />;
    case 'settings':
      return <Settings navigate={navigate} onLanguage={onLanguage} />;
    case 'scanning':
      return <Scanning pairId={screen.pairId} pairName={screen.pairName} replica={screen.replica} navigate={navigate} />;
    case 'preview':
      return <Preview summary={screen.summary} navigate={navigate} />;
    case 'applying':
      return <Applying mode={screen.mode} pairName={screen.pairName} navigate={navigate} />;
    case 'result':
      return <Result run={screen.run} pairName={screen.pairName} navigate={navigate} />;
    case 'trash':
      return <Trash pairId={screen.pairId} pairName={screen.pairName} replica={screen.replica} diskName={screen.diskName} back={screen.back} navigate={navigate} />;
  }
}
