import type { Tone } from '../format';
import type { Space } from '../types';

/**
 * Only hide the sidebar's workspace list when Settings is actually reachable.
 * Non-admin team members who cannot open Settings keep direct sidebar access to their spaces.
 */
export function shouldHideSidebarSpaces(hideSpaces: boolean | undefined, showSettings: boolean): boolean {
  return Boolean(hideSpaces && showSettings);
}

/** Count spaces whose connector health needs attention (bad or warn). */
export function countSpaceProblems<T extends Pick<Space, 'id' | 'connectors'>>(
  spaces: readonly T[],
  healthOf: (space: T) => Tone,
): number {
  let count = 0;
  for (const s of spaces) {
    if (!s.connectors.length) continue;
    const tone = healthOf(s);
    if (tone === 'bad' || tone === 'warn') count++;
  }
  return count;
}

export function isGuestSpace(space: Pick<Space, 'id' | 'kind'>): boolean {
  return space.id === 'guest' || space.kind === 'guest';
}
