import '../lib/desktop-titlebar.ts';
import '../styles.css';
import '../lib/theme.ts';
import { render } from 'preact';
import { ConnectionOverlay } from '../components/ConnectionOverlay.tsx';
import { BrowserJoinPage } from '../components/pairing/BrowserJoinPage.tsx';
import { JoinRequestsCard } from '../components/pairing/JoinRequestsCard.tsx';
import { NeoLive } from './NeoLive.tsx';
import { NeoExamples } from './NeoExamples.tsx';
import { ArtifactPreview } from '../components/artifacts/ArtifactPreview.tsx';
import { useViewportSafety } from '../hooks/useViewportSafety.ts';
import { useNeoLanguageSetting } from './useNeoLanguageSetting.ts';
import { installDesktopExternalLinks } from '../lib/external-links.ts';
import { useWorkerActivity } from './worker-activity.ts';

installDesktopExternalLinks();
function NeoPage() {
  useViewportSafety();
  useNeoLanguageSetting();
  const params = new URLSearchParams(location.search);
  const examples = params.has('examples');
  const artifactId = params.get('artifact');
  const workerActivity = useWorkerActivity(!examples && !artifactId);
  if (examples) return <NeoExamples />;
  if (artifactId)
    return (
      <div class="neo-shell h-dvh">
        <ArtifactPreview artifactId={artifactId} onBack={() => location.assign('/neo')} />
      </div>
    );
  return (
    <>
      <ConnectionOverlay />
      <NeoLive workerActivity={workerActivity} />
      <JoinRequestsCard />
    </>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');
if (new URLSearchParams(location.search).has('examples')) render(<NeoPage />, root);
else
  void fetch('/ws', { credentials: 'same-origin', cache: 'no-store' })
    .then((response) => render(response.status === 401 ? <BrowserJoinPage /> : <NeoPage />, root))
    .catch(() => render(<NeoPage />, root));
