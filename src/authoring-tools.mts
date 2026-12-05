import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createPostClient, type PostClientOptions, type PostEditorTarget, type PostInput } from 'tsdm-sdk';
import { z } from 'zod';
import { forumClient } from './discovery-tools.mjs';
import { sendReply } from './reply-tools.mjs';
import { sendAnnotations, sendToolResult, withVerifiedSend, type SendEvidence, type VerifiedAccountAccess } from './send-evidence.mjs';

const id = z.string().regex(/^[1-9]\d*$/);

async function publishPost(options: PostClientOptions, target: PostEditorTarget, { subject, message, categoryId }: PostInput): Promise<SendEvidence> {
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

type ExactPost = { boardId: string; threadId: string; postId: string };

async function editOwnPost(options: PostClientOptions, uid: string, target: ExactPost,
  input: PostInput & { kind: 'edit-first' | 'edit-reply' }): Promise<SendEvidence> {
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

export function registerAuthoringTools(server: McpServer, accountAccess: VerifiedAccountAccess) {
  const commonInput = {
    account: z.string().optional().describe('Account alias returned by list_approved_accounts. Select one explicitly.'),
    boardId: id, message: z.string(),
  };
  server.registerTool('start_forum_thread', {
    description: 'Deliberately start an ordinary thread on the selected board.',
    annotations: sendAnnotations,
    inputSchema: { ...commonInput, subject: z.string(), categoryId: id.optional() },
  }, async ({ account, boardId, message, subject, categoryId }, { signal }) => {
    return sendToolResult(await withVerifiedSend(accountAccess, { account, target: { boardId }, signal },
      (options) => publishPost(options, { kind: 'new-thread', boardId }, { message, subject, categoryId })));
  });
  server.registerTool('quote_forum_post', {
    description: 'Deliberately send one reply quoting the exact selected post.',
    annotations: sendAnnotations,
    inputSchema: { ...commonInput, threadId: id, quotedPostId: id, quotedAuthorId: id.optional() },
  }, async ({ account, boardId, threadId, quotedPostId, quotedAuthorId, message }, { signal }) => {
    const target = { boardId, threadId, quotedPostId };
    return sendToolResult(await withVerifiedSend(accountAccess, { account, target, signal }, (options) => {
      const destination = new URL(`/forum.php?mod=post&action=reply&fid=${boardId}&tid=${threadId}&reppost=${quotedPostId}`, options.origin);
      if (quotedAuthorId) destination.searchParams.set('replyuid', quotedAuthorId);
      return sendReply(options, destination.href, message);
    }));
  });
  server.registerTool('edit_own_forum_post', {
    description: 'Deliberately edit one exact post authored by the selected account.',
    annotations: { ...sendAnnotations, destructiveHint: true },
    inputSchema: { ...commonInput, threadId: id, postId: id, kind: z.enum(['edit-first', 'edit-reply']), subject: z.string().optional() },
  }, async ({ account, boardId, threadId, postId, kind, message, subject }, { signal }) => {
    const target = { boardId, threadId, postId };
    return sendToolResult(await withVerifiedSend(accountAccess, { account, target, signal },
      (options, uid) => editOwnPost(options, uid, target, { kind, message, subject })));
  });
}
