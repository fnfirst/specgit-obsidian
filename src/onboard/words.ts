import { type PauseCause, slowedBy } from "../shared/review-flow";

const fmt = (n: number): string => n.toLocaleString("en-US");

export const size = (bytes: number): string => {
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
  return `${(bytes / 1e9).toFixed(1)} GB`;
};

const EMPTY_VAULT = "Nothing in this vault yet";
const EMPTY_FOLDER = "Nothing in this folder yet";

export const filesLine = (notes: number, others: number, bytes: number, folder = ""): string => {
  const note = notes === 1 ? "note" : "notes";
  const file = others === 1 ? "file" : "files";
  if (notes > 0 && others > 0) return `${fmt(notes)} ${note} and ${fmt(others)} other ${file} (${size(bytes)})`;
  if (others === 0 && notes > 0) return `${fmt(notes)} ${note} (${size(bytes)})`;
  if (notes === 0 && others > 0) return `${fmt(others)} ${file} (${size(bytes)})`;
  return folder !== "" ? EMPTY_FOLDER : EMPTY_VAULT;
};

export const ONBOARD = "Put this vault on GitHub";
export const FREE = "Free";
export const ONBOARD_TIP = "Makes a private GitHub repository for this vault or one folder and uploads it. Free.";
export const PICKER_META = "New private repository · Free";
export const TITLE = "Put this vault on GitHub";
export const FOLDER_TITLE = "Put a folder on GitHub";
export const LEAD = "specgit uploads this vault to a new repository on your GitHub account. It's free.";
export const FOLDER_LEAD = "specgit uploads one folder to a new repository on your GitHub account. It's free.";
export const SCOPE = "What to upload";
export const SCOPE_VAULT = "Whole vault";
export const SCOPE_VAULT_SUB = "Notes, attachments, and settings";
export const SCOPE_FOLDER = "One folder";
export const SCOPE_FOLDER_SUB = "Keep personal notes and settings local";
export const FOLDER = "Folder";
export const CHOOSE_FOLDER = "Choose folder";
export const CHANGE_FOLDER = "Change";
export const NO_FOLDER_CHOSEN = "Choose a folder from this vault.";
export const NO_FOLDERS = "This vault has no folders yet.";
export const LOOKING = "Looking at your vault…";
export const LOOKING_FOLDER = "Looking at this folder…";
export const NAME = "Name";
export const onGitHub = (name: string): string => `On GitHub: ${name}`;
export const PRIVATE = "Private";
export const PRIVATE_TIP = "Only you, and people you invite on GitHub, can see it.";
export const SETTINGS_LINE = "Your Obsidian settings go too. Plugins and the trash stay here.";
export const FOLDER_EMPTY_REASSURANCE = "Choose a folder to upload. Everything outside it stays on this device.";
export const folderOnlyLine = (folder: string): string => `Only '${folder}' uploads. The rest of your vault and your Obsidian settings stay on this device.`;
export const ignoredLine = (n: number): string => `Your .gitignore keeps ${fmt(n)} ${n === 1 ? "file" : "files"} out of GitHub.`;
export const tooLargeLine = (n: number): string => (n === 1 ? "1 file over 100 MB stays in this vault only." : `${fmt(n)} files over 100 MB stay in this vault only.`);
export const moreSkippedFiles = (n: number): string => `and ${fmt(n)} more`;
export const FREE_IN_USE = "Editing it in specgit needs Pro: your Free repository is in use.";
export const BAD_NAME = "Use letters, numbers, dashes, dots or underscores.";
export const nameTaken = (name: string): string => `You already have a repository named ${name}. Choose another name.`;
export const tooBig = (bytes: number, folder = ""): string =>
  folder !== "" ? `This folder holds ${size(bytes)}. specgit puts up to 5 GB on GitHub.` : `This vault holds ${size(bytes)}. specgit puts vaults up to 5 GB on GitHub.`;
export const tooMany = (n: number, folder = ""): string =>
  folder !== "" ? `This folder holds ${fmt(n)} files. specgit puts up to 100,000 files on GitHub.` : `This vault holds ${fmt(n)} files. specgit puts vaults of up to 100,000 files on GitHub.`;
export const CONNECT_GITHUB = "Connect GitHub";
export const CREATE = "Create repository";
export const CONTINUE_ON_GITHUB = "Continue on GitHub";
export const CANCEL = "Cancel";
export const SIGN_IN_UNFINISHED = "Connecting GitHub didn't finish. Try again.";
export const WAIT_INSTALL = "Install specgit on your GitHub account in your browser.";
export const WAIT_ACCEPT = "Accept specgit's request on GitHub so it can make the repository.";
export const OPEN_AGAIN = "Open GitHub again";
export const FORM_LEAD = "Two steps on GitHub, then specgit uploads your vault.";
export const FORM_FOLDER_LEAD = "Two steps on GitHub, then specgit uploads your folder.";
export const FORM_CREATE = "Create the repository. Its name is filled in.";
export const FORM_ACCESS = "Give specgit access to it.";
export const OPEN_GITHUB = "Open GitHub";
export const GIVE_ACCESS = "Give access";
export const waitingFor = (name: string): string => `Waiting for ${name} on GitHub…`;
export const notSeen = (name: string): string => `specgit can't see ${name} yet.`;
export const WAITING_GITHUB = "Waiting for GitHub…";
export const NOT_HEARD = "specgit hasn't heard back from GitHub yet.";
export const LOOK_AGAIN = "Look again";
export const creating = (name: string): string => `Creating ${name} on GitHub…`;
export const notEmpty = (name: string): string => `${name} already has files. Use Choose repository for it instead.`;
export const isPublic = (name: string): string => `${name} is public on GitHub, so specgit didn't upload to it.`;
export const UPLOADING_TITLE = "Uploading your vault";
export const UPLOADING_FOLDER_TITLE = "Uploading your folder";
export const reading = (done: number, total: number, folder = ""): string =>
  folder !== "" ? `Reading your folder… ${fmt(done)} of ${fmt(total)}` : `Reading your vault… ${fmt(done)} of ${fmt(total)}`;
export const uploading = (done: number, total: number, folder = ""): string =>
  folder !== "" ? `Uploading your folder… ${fmt(done)} of ${fmt(total)}` : `Uploading your vault… ${fmt(done)} of ${fmt(total)}`;
export const underWay = (phase: "reading" | "uploading", done: number, total: number, folder = ""): string =>
  phase === "reading" ? reading(done, total, folder) : uploading(done, total, folder);
export const progressLine = (done: number, total: number): string => `${fmt(done)} of ${fmt(total)} files`;
export const KEEP_OPEN = "Keep Obsidian open until it's done. You can close this window.";
export const slowDown = (by: PauseCause): string => `${slowedBy(by)}. It goes on by itself.`;
export const OFFLINE = "specgit can't reach GitHub right now. It tries again by itself.";
export const HIDE = "Hide";
export const STOP = "Stop";
export const SHOW = "Show";
export const DONE_TITLE = "Your vault is on GitHub.";
export const DONE_FOLDER_TITLE = "Your folder is on GitHub.";
export const doneFolderScope = (folder: string): string => `Only '${folder}' is linked to GitHub. The rest of your vault stays local.`;
export const DONE_DRAFT_LINE = "Edits save to a GitHub draft. Nothing publishes until you click Publish.";
export const OPEN_ON_GITHUB = "Open on GitHub";
export const DONE = "Done";
export const STOPPED = "Your vault's upload to GitHub didn't finish.";
export const STOPPED_FOLDER = "Your folder's upload to GitHub didn't finish.";
export const CONTINUE = "Continue";
export const changed = (name: string): string => `${name} changed on GitHub during the upload, so specgit stopped. Nothing was lost.`;
export const gone = (name: string): string => `${name} isn't on GitHub anymore.`;
export const START_AGAIN = "Start again";
export const FAILED = "specgit couldn't finish the upload. Try again in a moment.";
export const VAULT_UNREAD = "specgit couldn't read this vault just now. Try again.";
export const ACCOUNT_UNREAD = "specgit couldn't reach your GitHub account just now. Try again.";
export const CREATE_FAILED = "specgit couldn't make the repository just now. Try again.";
export const LINK_FAILED = "Your vault is on GitHub, but specgit couldn't link this vault to it. Try again.";
export const LINK_FOLDER_FAILED = "Your folder is on GitHub, but specgit couldn't link it to this vault. Try again.";
export const TRY_AGAIN = "Try again";
