import { createReviewedAttempts } from './reviewed-attempts.mjs';
export function createFriendshipAttempts(access, config) {
    const withAttempt = createReviewedAttempts(access, config, 'friendship');
    return (account, memberId, request, run) => withAttempt(account, memberId, { memberId }, request, run);
}
