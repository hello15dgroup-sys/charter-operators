import {useEffect, useState} from 'react';
import {Download, X} from 'lucide-react';

type InstallPromptEvent = Event & {prompt: () => Promise<void>; userChoice: Promise<{outcome: 'accepted' | 'dismissed'}>};

export default function InstallAppPrompt() {
  const [installEvent, setInstallEvent] = useState<InstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const onBeforeInstall = (event: Event) => {
      event.preventDefault();
      setInstallEvent(event as InstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setInstallEvent(null);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    if (window.matchMedia('(display-mode: standalone)').matches) setInstalled(true);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  if (!installEvent || installed || dismissed) return null;

  const install = async () => {
    await installEvent.prompt();
    const choice = await installEvent.userChoice;
    if (choice.outcome === 'accepted') setInstallEvent(null);
  };

  return (
    <aside className="fixed bottom-4 right-4 z-[100] flex max-w-[calc(100vw-2rem)] items-center gap-3 rounded-xl border border-[#C7A76C]/40 bg-[#111116] p-3 text-white shadow-2xl">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#C7A76C]/15 text-[#D7BD8B]"><Download size={19}/></div>
      <div className="min-w-0"><p className="text-sm font-medium">Install 15D OCC</p><p className="text-xs text-white/60">Add the command center to your desktop.</p></div>
      <button onClick={install} className="rounded-lg bg-[#C7A76C] px-3 py-2 text-xs font-semibold text-[#09090D] hover:bg-[#D8BD8B]">Install</button>
      <button onClick={() => setDismissed(true)} aria-label="Dismiss install prompt" className="p-1 text-white/50 hover:text-white"><X size={16}/></button>
    </aside>
  );
}
