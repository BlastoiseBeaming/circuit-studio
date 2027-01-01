// The browser side of the assistant's conversations: a small database of their
// own beside the projects' one (which is left exactly as it was), and the page
// events on which the last words must not be lost.
import { doc } from '../core/store';
import { vault } from '../core/browserVault';
import { toast } from '../ui/dialogs';
import { indexedDbRecords } from '../core/browserRecords';
import { chats } from './conversations';

const DB = 'circuit-studio-chat';
const TALKS = 'talks';

/** Bring back the conversation of the project on screen and keep every conversation from now on. Call once the vault has started. */
export function startChats(): void {
  chats.use(indexedDbRecords(DB, TALKS));
  chats.onLeft = () => toast('The assistant stopped, because another project was opened. What it had done is kept in the project it was working on.', 'info');
  chats.follow(vault, doc);
  // A write may be cut off while the page goes away, so it starts as soon as the page is hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void chats.flush();
  });
  window.addEventListener('pagehide', () => void chats.flush());
}
