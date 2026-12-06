import { useCallback, useEffect, useState } from 'react';

const changed = 'coreader-offline-models-changed';

export function notifyOfflineModelsChanged() {
  window.dispatchEvent(new Event(changed));
}

export function useOfflineModels(service) {
  const [data, setData] = useState(null);
  const [problem, setProblem] = useState('');
  const [progress, setProgress] = useState(null);
  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setData(await service.list());
      setProblem('');
    } catch (error) { setProblem(error?.message || String(error)); }
  }, [service]);
  useEffect(() => {
    if (!service) return;
    const stop = service.subscribe?.((event) => {
      if (event.done) { setProgress(null); void refresh(); }
      else setProgress(event);
    });
    window.addEventListener(changed, refresh);
    void refresh();
    return () => { stop?.(); window.removeEventListener(changed, refresh); };
  }, [service, refresh]);
  return { data, problem, progress, refresh };
}
