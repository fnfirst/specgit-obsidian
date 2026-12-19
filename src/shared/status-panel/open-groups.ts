import { useCallback, useMemo, useState } from "react";

export interface OpenGroups {
  opened: ReadonlySet<string>;
  setGroupOpen: (id: string, open: boolean) => void;
}

export function useOpenGroups(start: readonly string[] | undefined): OpenGroups {
  const [opened] = useState(() => new Set(start ?? []));
  const setGroupOpen = useCallback(
    (id: string, open: boolean) => {
      if (open) opened.add(id);
      else opened.delete(id);
    },
    [opened],
  );
  return useMemo(() => ({ opened, setGroupOpen }), [opened, setGroupOpen]);
}
