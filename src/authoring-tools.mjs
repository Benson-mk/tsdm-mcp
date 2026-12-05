import { createPostClient } from 'tsdm-sdk';
import { z } from 'zod';
import { forumClient } from './discovery-tools.mjs';
import { sendReply } from './reply-tools.mjs';
import { sendAnnotations, sendToolResult, withVerifiedSend } from './send-evidence.mjs';

const id = z.string().regex(/^[1-9]\d*$/);

async function publishPost(options, target, { subject, message, categoryId }) {
  const writer = createPostClient(options);
  const prepared = await writer.openPost(target);
  if (prepared.kind !== 'post-form') return { reason: prepared.kind };
  const result = await writer.submitPost(prepared.form, { subject, message, categoryId });
  if (result.kind === 'published' || result.kind === 'edited') {
    const { threadId, postId, url: postURL } = result.post;
    return { receipt: { status: result.kind, threadId, postId, postURL } };
  }
  if (result.kind === 'moderation' || result.kind === 'refused') return { receipt: { status: result.kind } };
  if (result.kind === 'challenge-refused') return { receipt: { status: 'refused', reason: result.kind } };
  return { reason: result.kind };
}

async function editOwnPost(options, uid, target, input) {
  const { boardId, threadId, postId } = target;
  const permalink = new URL(`/forum.php?mod=redirect&goto=findpost&ptid=${threadId}&pid=${postId}`, options.origin);
  const current = await forumClient(options).readThread(permalink.href);
  if (current.kind !== 'thread') return { reason: current.kind };
  if (current.account.kind !== 'member' || current.account.id !== uid) return { reason: 'identity_unverified' };
  const board = current.thread.parent && new URL(current.thread.parent.url).searchParams.get('fid');
  if (current.thread.id !== threadId || current.thread.target !== postId || (board && board !== boardId)) {
    return { reason: 'invalid_target' };
  }
  const posts = current.thread.posts.filter(({ id }) => id === postId);
  if (!posts.length || posts.some(({ authorId }) => authorId !== uid)) return { reason: 'not_post_author' };
  return publishPost(options, { kind: input.kind, ...target }, input);
}

export function registerAuthoringTools(server, accountAccess) {
  function register(name, description, inputSchema, select, send, annotations = sendAnnotations) {
    server.registerTool(name, { description, annotations, inputSchema: {
      account: z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.'),
      boardId: id, message: z.string(), ...inputSchema,
    } }, async (input, { signal }) => {
      const target = select(input);
      const result = await withVerifiedSend(accountAccess, { account: input.account, target, signal },
        (options, uid) => send(options, uid, target, input));
      return sendToolResult(result);
    });
  }

  register('start_forum_thread', 'Deliberately start an ordinary thread on the selected board.',
    { subject: z.string(), categoryId: id.optional() }, ({ boardId }) => ({ boardId }),
    (options, _uid, target, input) => publishPost(options, { kind: 'new-thread', ...target }, input));
  register('quote_forum_post', 'Deliberately send one reply quoting the exact selected post.',
    { threadId: id, quotedPostId: id, quotedAuthorId: id.optional() },
    ({ boardId, threadId, quotedPostId }) => ({ boardId, threadId, quotedPostId }),
    (options, _uid, { boardId, threadId, quotedPostId }, { message, quotedAuthorId }) => {
      const destination = new URL(`/forum.php?mod=post&action=reply&fid=${boardId}&tid=${threadId}&reppost=${quotedPostId}`, options.origin);
      if (quotedAuthorId) destination.searchParams.set('replyuid', quotedAuthorId);
      return sendReply(options, destination.href, message);
    });
  register('edit_own_forum_post', 'Deliberately edit one exact post authored by the selected account.',
    { threadId: id, postId: id, kind: z.enum(['edit-first', 'edit-reply']), subject: z.string().optional() },
    ({ boardId, threadId, postId }) => ({ boardId, threadId, postId }), editOwnPost, { ...sendAnnotations, destructiveHint: true });
}
