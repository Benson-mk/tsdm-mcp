import type { CreditAccountAccess } from './credit-effects.mjs';
import { createReviewedAttempts, type EffectConfiguration, type ReviewRequest } from './reviewed-attempts.mjs';
import type { AccountBlock } from './send-evidence.mjs';

export function createFriendshipAttempts(access: CreditAccountAccess, config: EffectConfiguration) {
  const withAttempt = createReviewedAttempts(access, config, 'friendship');
  return (account: string | undefined, memberId: string, request: ReviewRequest,
    run: (generation: string, dispatch: () => void) => Promise<AccountBlock>) =>
    withAttempt(account, memberId, { memberId }, request, run);
}
