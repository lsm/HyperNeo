import { createHash, randomBytes } from 'node:crypto';

export const LATER_LINK_TTL_MS = 60_000;

export interface LaterLinkFacts {
  readonly firstDeviceOpen: boolean;
  readonly terminalMayApprove: boolean;
  readonly generation: string;
}

export const laterLinkGeneration = (facts: LaterLinkFacts): string | null =>
  !facts.firstDeviceOpen && facts.terminalMayApprove ? facts.generation : null;

export interface LaterLinks {
  mint(generation: string, now: number): string;
  take(token: string, now: number): string | null;
}

type Held = { readonly hash: string; readonly generation: string; readonly expiresAt: number };

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function createLaterLinks(): LaterLinks {
  let held: Held[] = [];
  return {
    mint(generation, now) {
      const token = randomBytes(32).toString('base64url');
      held = [
        ...held.filter((link) => link.expiresAt > now),
        { hash: digest(token), generation, expiresAt: now + LATER_LINK_TTL_MS },
      ];
      return token;
    },
    take(token, now) {
      const hash = digest(token);
      const link = held.find((candidate) => candidate.hash === hash && candidate.expiresAt > now);
      held = held.filter((candidate) => candidate !== link && candidate.expiresAt > now);
      return link?.generation ?? null;
    },
  };
}
