import { EmptyState } from "../brand/parts";
import { ADMIN_BRIEF_LABEL, GIVE_ACCESS_LABEL, notInstalledWords, notSeenWords, ownerAdminWords } from "../changes/words";

export interface ChangesActions {
  openNote(path: string, event?: MouseEvent | KeyboardEvent): void;
  openUrl(url: string): void;
  openInSpecgit(path: string): void;
  isLive(path: string): boolean;
  repo(): string;
  owner(): string;
  folder(): string;
  giveAccess(): void;
  ownAccount(): boolean;
  openAdminBrief(): void;
  copyIn?(): Promise<void>;
  join?(path: string): void;
  addToMyNote?(path: string): void;
  offered?(): readonly string[];
  addOffered?(): void;
}

export function NotInstalled({ actions, unseen = false }: { actions: ChangesActions; unseen?: boolean }) {
  const owner = actions.owner();
  const own = actions.ownAccount();
  return (
    <div class="specgit-welcome" data-testid="not-installed">
      <EmptyState icon="key-round" role="status" hint={own ? undefined : ownerAdminWords(owner)}>
        {unseen ? notSeenWords(actions.repo()) : notInstalledWords(owner)}
      </EmptyState>
      <button type="button" class="specgit-button is-primary" onClick={() => actions.giveAccess()}>
        {GIVE_ACCESS_LABEL}
      </button>
      {!own && (
        <button type="button" class="specgit-button is-link specgit-admin-brief" onClick={() => actions.openAdminBrief()}>
          {ADMIN_BRIEF_LABEL}
        </button>
      )}
    </div>
  );
}
