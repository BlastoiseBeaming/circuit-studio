// The browser side of the board states an assistant saves: a small database of their own, and
// which project they belong to. Call once the vault and the conversations have started.
import { doc } from '../core/store';
import { vault } from '../core/browserVault';
import { isBlank } from '../core/vault';
import { indexedDbRecords } from '../core/browserRecords';
import { boardStates } from './boardStates';

export function startStates(): void {
  boardStates.use(indexedDbRecords('circuit-studio-board-states', 'states'));
  // As with the conversations: a project that holds something gets its record with its next save, under the id it has already.
  boardStates.home = () => (vault.stored || !isBlank(doc.get()) ? vault.currentId : null);
  // The conversations listen for deleted projects too: both are told.
  const told = vault.onRemoved;
  vault.onRemoved = (id) => {
    told?.(id);
    boardStates.forget(id);
  };
}
