import { useCallback, useMemo, useState } from "react";
import type { StatusDoc, StatusItem, StatusPanelModel } from "./types";

interface Taken {
  group: string;
  member: string;
}

function withTaken(model: StatusPanelModel, taken: Taken | null): StatusPanelModel {
  if (!taken) return model;
  const group = model.items.find((item) => item.kind === "group" && item.id === taken.group);
  if (group?.kind !== "group") return model;
  const member = group.members.find((one) => one.id === taken.member);
  if (!member) return model;
  const doc: StatusDoc = { kind: "doc", id: member.id, name: member.name, state: "draft", lane: "drafts", people: [] };
  const items: StatusItem[] = model.items
    .filter((item) => item.id !== member.id)
    .flatMap((item) => {
      if (item !== group) return [item];
      const members = group.members.filter((one) => one !== member);
      return members.length > 0 ? [{ ...group, members }, doc] : [doc];
    });
  return { ...model, items };
}

export function useTakenOut(given: StatusPanelModel) {
  const [taken, setTaken] = useState<Taken | null>(null);
  const [under, setUnder] = useState<ReadonlyMap<string, string>>(() => new Map());
  const model = useMemo(() => withTaken(given, taken), [given, taken]);
  const follow = useCallback((group: string, member: string, run: unknown) => {
    const next = { group, member };
    setUnder((before) => new Map([...before, [member, group]]));
    setTaken(next);
    const settled = () => setTaken((now) => (now === next ? null : now));
    void Promise.resolve(run).then(settled, settled);
  }, []);
  return { model, under, follow };
}
