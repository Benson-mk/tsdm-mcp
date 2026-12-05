import { randomBytes } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

export type ReplyOutcome =
  | { outcome: 'refused'; postId?: never }
  | { outcome: 'published' | 'moderation' | 'accepted-response-dropped' | 'accepted-response-held'; postId: string };
type ReplyPlan = ReplyOutcome & { message: string };
type StoredReply = { threadId: string; postId: string; authorId: string; message: string; visible: boolean };

export const initialThreads = {
  90: { title: 'Evening observations', firstPostId: '9001', acceptsRepliesFrom: ['A', 'B'] },
  91: { title: 'Restricted observers', firstPostId: '9101', acceptsRepliesFrom: ['B'] },
  92: { title: 'Fictional weather log', firstPostId: '9201', acceptsRepliesFrom: ['A', 'B'] },
};
const openingMessage = 'A fictional opening post.';

export function createReplyFixture() {
  const forms = new Map<string, string>();
  const stored: StoredReply[] = [];
  let next: (ReplyPlan & { accepted: PromiseWithResolvers<void> }) | undefined;

  return {
    expectReply(plan: ReplyPlan) {
      const accepted = Promise.withResolvers<void>();
      next = { ...plan, accepted };
      return accepted.promise;
    },
    hidePost(postId: string) {
      const post = stored.find((entry) => entry.postId === postId);
      if (post) post.visible = false;
    },
    snapshot: () => stored.map(({ threadId, postId, authorId, visible }) => ({ threadId, postId, authorId, visible })),
    async handleRoute({ request, url, actor, session, uid: memberUid, record, answer, response }: ForumRoute) {
      const query = url.searchParams;
      const threadId = query.get('tid');
      if (url.pathname !== '/forum.php' || (threadId !== '90' && threadId !== '91' && threadId !== '92') || actor === 'guest') return false;
      const thread = initialThreads[threadId];
      const uid = Number(memberUid);
      if (request.method === 'GET' && query.get('mod') === 'viewthread') {
        const posts: { pid: string; authorid: number | string; message: string }[] = [
          { pid: thread.firstPostId, authorid: 303, message: openingMessage },
        ];
        for (const post of stored.filter((entry) => entry.threadId === threadId && entry.visible)) {
          posts.push({ pid: post.postId, authorid: post.authorId, message: post.message });
        }
        record('thread-read', { threadId, postIds: posts.map(({ pid }) => pid) });
        answer({ ok: 1, uid, type: 'thread', schema: 15, page: 1, pages: 1,
          thread: { tid: threadId, fid: 2, subject: thread.title }, posts });
        return true;
      }
      if (query.get('mod') !== 'post' || query.get('action') !== 'reply' || query.get('fid') !== '2') return false;
      const canReply = thread.acceptsRepliesFrom.includes(actor);
      const formKey = `${session}/${threadId}`;
      if (request.method === 'GET' && !query.has('replysubmit')) {
        record('reply-form', { boardId: '2', threadId, allowed: canReply });
        if (!canReply) {
          answer({ ok: 0, uid }, 403);
          return true;
        }
        const formhash = randomBytes(12).toString('hex');
        forms.set(formKey, formhash);
        answer({ ok: 1, uid, type: 'post', schema: 16, action: 'reply', fid: 2, tid: Number(threadId), pid: 0,
          thread: { tid: Number(threadId), special: 0 }, submit: { method: 'POST',
            url: `/forum.php?mod=post&action=reply&fid=2&tid=${threadId}&replysubmit=yes`,
            fields: { formhash, posttime: '1700000000', wysiwyg: '1', noticeauthor: '', noticetrimstr: '',
              noticeauthormsg: '', replysubmit: 'true', save: '' },
          }, subject: { shown: 1, value: '' }, message: { value: '', json: 0 }, options: [], seccheck: null,
          unsupported: [], hook_fields: [] });
        return true;
      }
      if (request.method !== 'POST' || query.get('replysubmit') !== 'yes') return false;
      const body = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const expected = next;
      next = undefined;
      const formhash = forms.get(formKey);
      forms.delete(formKey);
      const messageMatches = Boolean(expected && body.get('message') === expected.message);
      const valid = canReply && formhash && formhash === body.get('formhash') && body.get('replysubmit') === 'true' &&
        request.headers['x-requested-with'] === 'XMLHttpRequest' && messageMatches;
      const trace = (effect: ReplyPlan['outcome'] | 'invalid-request', postId?: string) => record('reply-submit', { boardId: '2', threadId, messageMatches, effect, ...(postId && { postId }) });
      const receipt = { uid, type: 'result', schema: 13, kind: 'handle', login: 0 };
      if (!valid || !expected || expected.outcome === 'refused') {
        trace(valid ? 'refused' : 'invalid-request');
        answer({ ...receipt, ok: 0, message_key: 'post_flood_ctrl' });
        return true;
      }
      const { outcome, postId, accepted } = expected;
      const visible = outcome !== 'moderation';
      stored.push({ threadId, postId, authorId: memberUid, message: expected.message, visible });
      trace(outcome, postId);
      if (outcome === 'accepted-response-held') {
        // Keep the receipt behind the fault until the original MCP process dies.
        accepted.resolve();
      } else if (outcome === 'accepted-response-dropped') {
        response.destroy();
      } else if (outcome === 'moderation') {
        answer({ ...receipt, ok: 1, message_key: 'post_reply_mod_succeed', values: { reply_mod: '1' } });
      } else {
        answer({ ...receipt, ok: 1, message_key: 'post_reply_succeed',
          url: `/forum.php?mod=viewthread&tid=${threadId}&pid=${postId}#pid${postId}`, values: { fid: '2', tid: threadId, pid: postId } });
      }
      return true;
    },
  };
}
