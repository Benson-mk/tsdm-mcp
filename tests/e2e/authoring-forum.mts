import { randomBytes } from 'node:crypto';
import type { ForumRoute } from './forum.mjs';

export type AuthoringOutcome =
  | { effect: 'moderation' | 'refused'; threadId?: never; postId?: never }
  | { effect: 'published' | 'edited' | 'accepted-response-held' | 'accepted-response-dropped'; threadId: string; postId: string };
export type Draft = { message: string; subject?: string };
type AuthoringPlan = AuthoringOutcome & Draft;
type Editor = { formhash: string; threadId: string | null; postId: string | null; quotedPostId: string | null };

export const initialPosts = [
  { postId: '101', authorId: '101', message: 'A fictional opening about Orion.' },
  { postId: '102', authorId: '202', message: 'B found a second star near the horizon.' },
  { postId: '103', authorId: '101', message: 'A followed up with another observation.' },
];
const originalSubject = 'Observing Orion';

export function createAuthoringFixture() {
  const threads = new Map([['42', { subject: originalSubject, posts: structuredClone(initialPosts) }]]);
  const forms = new Map<string, Editor>();
  let planned: (AuthoringPlan & { accepted: PromiseWithResolvers<void> }) | undefined;

  function currentPost(threadId: string | null, postId: string | null) {
    return threadId === null ? undefined : threads.get(threadId)?.posts.find((post) => post.postId === postId);
  }

  return {
    plan(operation: AuthoringPlan) {
      const accepted = Promise.withResolvers<void>();
      planned = { ...operation, accepted };
      return accepted.promise;
    },
    snapshot: () => [...threads].map(([threadId, { posts }]) => ({ threadId, posts: posts.map(({ postId, authorId }) => ({ postId, authorId })) })),
    messageEquals(threadId: string, postId: string, message: string) { return currentPost(threadId, postId)?.message === message; },
    async handleRoute({ request, url, actor, session, uid: memberUid, record, answer, response }: ForumRoute) {
      if (url.pathname !== '/forum.php' || actor === 'guest') return false;
      const query = url.searchParams;
      const uid = Number(memberUid);
      const threadId = query.get('tid');
      const mod = query.get('mod');
      const action = query.get('action');
      const formhash = randomBytes(12).toString('hex');
      const formKey = `${session}/${action}`;
      const threadPath = (id: string) => `/forum.php?mod=viewthread&tid=${id}`;
      const receipt = { uid, type: 'result', schema: 13, kind: 'handle', login: 0 };
      if (request.method === 'GET' && mod === 'redirect' && query.get('goto') === 'findpost') {
        const exactThread = query.get('ptid');
        const postId = query.get('pid');
        if (exactThread === null || postId === null || !currentPost(exactThread, postId)) return false;
        record('find-post', { threadId: exactThread, postId });
        response.writeHead(302, { Location: `${threadPath(exactThread)}#pid${postId}` });
        response.end();
        return true;
      }
      const thread = threadId === null ? undefined : threads.get(threadId);
      if (request.method === 'GET' && mod === 'viewthread' && thread) {
        const postIds = thread.posts.map(({ postId }) => postId);
        record('thread-read', { threadId, postIds });
        answer({ ok: 1, uid, type: 'thread', schema: 15, page: 1, pages: 1, forum: { fid: 7, name: 'Sky watch' },
          thread: { fid: 7, tid: threadId, subject: thread.subject, draft: 0, displayorder: 0 },
          posts: thread.posts.map(({ postId, authorId, message }, index) =>
            ({ pid: postId, authorid: Number(authorId), first: Number(index === 0), message, invisible: 0 })) });
        return true;
      }
      if (mod !== 'post' || (action !== 'newthread' && action !== 'reply' && action !== 'edit')) return false;
      if (request.method === 'GET' && query.get('fid') === '7') {
        const postId = query.get('pid');
        const excluded = query.get('reppost');
        const quoted = excluded === null ? undefined : currentPost(threadId, excluded);
        const edit = postId === null ? undefined : currentPost(threadId, postId);
        if ((action === 'reply' && !quoted) || (action === 'edit' && !edit)) return false;
        record('editor', { action, boardId: '7', ...(threadId && { threadId }),
          ...(edit && { postId }), ...(quoted && { quotedPostId: excluded }) });
        forms.set(formKey, { formhash, threadId, postId, quotedPostId: excluded });
        const fields = { formhash, save: '' };
        const form = { ok: 1, uid, type: 'post', schema: 16, action, fid: 7, tid: Number(threadId), pid: Number(postId),
          options: [], seccheck: null, hook_fields: [], unsupported: [] };
        if (quoted) {
          answer({ ...form, pid: 0, thread: { tid: Number(threadId), special: 0 },
            subject: { shown: 1, value: '' }, message: { value: '', json: 0 }, submit: { method: 'POST',
              url: `/forum.php?mod=post&action=reply&fid=7&tid=${threadId}&reppost=${excluded}&replysubmit=yes`,
              fields: { ...fields, replysubmit: 'true', reppid: excluded, reppost: excluded,
                noticeauthor: 'fixture-quote-author', noticeauthormsg: quoted.message, noticetrimstr: `[quote]${quoted.message}[/quote]` },
            } });
        } else {
          const first = !edit || thread?.posts[0]?.postId === postId;
          answer({ ...form, formhash, first: Number(first), ...(edit && { thread: { tid: Number(threadId), draft: 0, special: 0 } }),
            subject: { shown: 1, value: first ? thread?.subject ?? '' : '', min: 1, max: 80, unit: 'dstrlen' },
            message: { value: edit?.message ?? '', min: 1, max: 10000, unit: 'bytes' }, draft: { can_save: 0, publish: 0 },
            submit: { method: 'POST', url: edit ? '/forum.php?mod=post&action=edit&editsubmit=yes' : '/forum.php?mod=post&action=newthread&fid=7&topicsubmit=yes',
              fields: edit ? { ...fields, fid: '7', tid: threadId, pid: postId, page: '1', editsubmit: 'true' }
                : { ...fields, topicsubmit: 'true' } } });
        }
        return true;
      }
      if (request.method !== 'POST') return false;
      const fields = new URLSearchParams((await Array.fromAsync(request)).join(''));
      const form = forms.get(formKey);
      forms.delete(formKey);
      const expected = planned;
      planned = undefined;
      const contentMatches = Boolean(expected && fields.get('message') === expected.message &&
        (expected.subject === undefined || fields.get('subject') === expected.subject));
      const quoted = form && currentPost(form.threadId, form.quotedPostId);
      const quoteMatches = form && quoted && query.get('reppost') === form.quotedPostId && fields.get('reppid') === form.quotedPostId &&
        fields.get('reppost') === form.quotedPostId && fields.get('noticeauthor') === 'fixture-quote-author' &&
        fields.get('noticeauthormsg') === quoted.message && fields.get('noticetrimstr') === `[quote]${quoted.message}[/quote]`;
      const exactEdit = action !== 'edit' || (fields.get('fid') === '7' && fields.get('tid') === form?.threadId && fields.get('pid') === form?.postId);
      const valid = expected && form && form.formhash === fields.get('formhash') && contentMatches && exactEdit && (action !== 'reply' || quoteMatches);
      const effect = valid ? expected.effect : 'invalid-request';
      const postId = expected?.postId;
      const selectedThread = expected?.threadId;
      record('authoring-submit', { action, boardId: '7', contentMatches, effect,
        ...(selectedThread && { threadId: selectedThread }), ...(postId && { postId }),
        ...(form && quoted && { quotedPostId: form.quotedPostId, quoteMatches: Boolean(quoteMatches) }) });
      if (!valid || !expected || expected.effect === 'refused') {
        answer({ ...receipt, ok: 0, alert: 'error' });
      } else if (expected.effect === 'moderation') {
        answer({ ...receipt, ok: 1, message_key: 'post_newthread_mod_succeed' });
      } else {
        const { threadId: selectedThread, postId, subject, message } = expected;
        if (selectedThread === undefined || postId === undefined) throw new Error('Expected exact post identifiers');
        const post = { postId, authorId: memberUid, message };
        if (action === 'newthread') {
          if (subject === undefined) throw new Error('Expected a new thread subject');
          threads.set(selectedThread, { subject, posts: [post] });
        } else {
          const existingThread = threads.get(selectedThread);
          if (!existingThread) throw new Error('Expected an existing thread');
          if (action === 'reply') existingThread.posts.push(post);
          else {
            const existingPost = currentPost(selectedThread, postId);
            if (!existingPost) throw new Error('Expected an existing post');
            existingPost.message = message;
            if (subject !== undefined) existingThread.subject = subject;
          }
        }
        if (effect === 'accepted-response-held') expected.accepted.resolve();
        else if (effect === 'accepted-response-dropped') response.destroy();
        else if (action === 'reply') answer({ ...receipt, ok: 1, message_key: 'post_reply_succeed',
          url: `${threadPath(selectedThread)}#pid${postId}`, values: { fid: '7', tid: selectedThread, pid: postId } });
        else {
          response.writeHead(302, { Location: `${threadPath(selectedThread)}&pid=${postId}#pid${postId}` });
          response.end();
        }
      }
      return true;
    },
  };
}
