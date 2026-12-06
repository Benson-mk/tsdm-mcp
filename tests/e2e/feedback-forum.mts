import { randomUUID } from 'node:crypto';
import type { ForumRoute } from './forum.mts';

export const threadTarget = { boardId: '7', threadId: '42' };
export const postTarget = { ...threadTarget, postId: '501', memberId: '303' };
const threadURL = '/forum.php?mod=viewthread&tid=42';
const rateURL = '/forum.php?mod=misc&action=rate&tid=42&pid=501';
const reportURL = '/misc.php?mod=report&rtype=post&rid=501&tid=42&fid=7';
const commentURL = '/forum.php?mod=misc&action=comment&tid=42&pid=501';
const submitRate = '/forum.php?mod=misc&action=rate&ratesubmit=yes&infloat=yes';
const submitReport = '/misc.php?mod=report';
const submitComment = '/forum.php?mod=post&action=reply&comment=yes&commentsubmit=yes&infloat=yes&tid=42&pid=501';
const choiceName = 'commentitem[clarity]';
export const optionLabel = 'Fictional clear';
const text = () => `fictional-private-${randomUUID()}`;

type Action = 'rate' | 'report' | 'comment' | 'add' | 'subtract';
type Mode = 'normal' | 'refused' | 'handoff' | 'redrawn' | 'drop';
export function createFeedbackForum() {
  const formHash = randomUUID();
  const ratingReason = text();
  const reportMessage = text();
  const commentMessage = text();
  const rateChoice = { action: 'rate', scores: { score2: 2 }, reason: ratingReason, notify: true };
  const reportChoice = { action: 'report', message: reportMessage };
  const commentChoice = { action: 'comment', message: commentMessage, items: { [choiceName]: 'clear' } };
  let board = 7;
  let member = 303;
  let remaining = 5;
  let selfDeduct = 1;
  let commentLabel = optionLabel;
  let canRecommend = 1;
  let rateReferer = threadURL;
  let mode: Mode = 'normal';
  let hideRatings = false;
  let nativeThread = false;
  let index = 0;
  let deducted = 0;
  let reports = 0;
  const ratings: { uid: number; score: number; reason: string }[] = [];
  const comments: { uid: number; comment: string }[] = [];
  const effects: { actor: string; method: string | undefined; action: Action; boardId: string; threadId: string;
    postId?: string; memberId?: string; valid: boolean; mode: Mode }[] = [];
  let gate: { entered: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> } | undefined;
  const credit = { id: 2, title: '天使幣', unit: 'tsb' };

  function form(route: ForumRoute, action: 'rate' | 'report' | 'comment') {
    const basic = { formhash: formHash, handlekey: action === 'report' ? 'miscreport501' : action };
    const [url, fields] = action === 'rate' ? [submitRate, { ...basic, tid: '42', pid: '501', referer: rateReferer, ratesubmit: 'true' }]
      : action === 'report' ? [submitReport, { ...basic, referer: threadURL, reportsubmit: 'true', rtype: 'post', rid: '501',
        fid: String(board), url: `${threadURL}#pid501`, inajax: '1' }]
      : [submitComment, { ...basic, commentsubmit: 'true' }];
    const message = { name: 'message', type: 'textarea', max: 100, unit: 'dstrlen' };
    route.record(`feedback-form-${action}`);
    route.answer({ ok: 1, type: 'form', schema: 17, form: action, uid: Number(route.uid), formhash: formHash,
      ...(action === 'report' ? { rtype: 'post', rid: 501, fid: board } : { tid: 42, pid: 501 }), hook_fields: [], unsupported: [],
      submit: { url, fields, method: 'POST', enctype: 'application/x-www-form-urlencoded' },
      ...(action === 'rate' ? { self_deduct: selfDeduct, credits: [{ ...credit, min: -2, max: 3, today_left: remaining,
        input: { name: 'score2', type: 'text', value: '0' }, choices: [-2, 0, 2, 3] }], reasons: ['Fictional helpful'],
        reason: { name: 'reason', type: 'text' }, notify: { name: 'sendreasonpm', type: 'checkbox', disabled: 0, checked: 1, value: '1' } }
        : action === 'report' ? { message, reasons: ['Fictional misuse'] }
        : { message, items: [{ name: choiceName, type: 'hidden', label: 'Fictional clarity', value: '',
          choices: [{ value: 'clear', label: commentLabel }] }] }) });
  }

  async function handleRoute(route: ForumRoute) {
    const { url, uid, request, answer, record, actor } = route;
    const q = url.searchParams;
    const action = q.get('action');
    if (url.pathname === '/forum.php' && q.get('mod') === 'viewthread' && q.get('tid') === '42') {
      record('feedback-thread');
      if (nativeThread) {
        if (q.has('tsdmapp')) { answer({ ok: 1, uid: Number(uid) }); return true; }
        answer(`<!doctype html><html><head><link rel="canonical" href="/forum.php?mod=viewthread&amp;tid=42"></head>
          <body><div id="um"><strong><a href="/home.php?mod=space&amp;uid=${uid}">Fictional viewer</a></strong></div>
          <div id="pt"><a href="/forum.php?mod=forumdisplay&amp;fid=${board}">Fictional board</a></div>
          <div id="postlist"><h1 id="thread_subject">Fictional thread</h1><div id="post_501">
          <div class="authi"><a href="/home.php?mod=space&amp;uid=${member}">Fictional author</a></div>
          <div id="postmessage_501">Fictional post.</div></div></div>
          <div id="p_btn"><a id="recommend_add" href="/forum.php?mod=misc&amp;action=recommend&amp;do=add&amp;tid=42&amp;hash=${formHash}">Fictional native recommend</a></div></body></html>`);
        return true;
      }
      answer({ ok: 1, type: 'thread', schema: 15, uid: Number(uid), formhash: formHash, thread: { tid: 42, fid: board },
        posts: [{ pid: 501, authorid: member, can: { rate: 1, report: 1, comment: 1 }, urls: { rate: rateURL, report: reportURL, comment: commentURL } }, { pid: 502, authorid: 0 }],
        recommend: { shown: 1, can: canRecommend, add: { label: 'Fictional recommend', count: 5 }, subtract: { label: 'Fictional subtract', count: 2 } } });
      return true;
    }
    if (request.method === 'GET' && url.pathname === '/forum.php' && q.get('mod') === 'misc' && q.get('tid') === '42' && q.get('pid') === '501') {
      if (action === 'rate' || action === 'comment') { form(route, action); return true; }
      if (action === 'viewratings') {
        record('feedback-read-ratings');
        if (hideRatings) { answer({ ok: 0 }, 503); return true; }
        answer({ ok: 1, type: 'ratings', schema: 48, uid: Number(uid), tid: 42, pid: 501, count: ratings.length,
          logs: ratings.map(row => ({ ...row, username: 'Fictional reviewer', credit, dateline: 1700000000, digest: 0 })),
          totals: [{ credit, score: ratings.reduce((sum, row) => sum + row.score, 0) }] });
        return true;
      }
      if (action === 'commentmore') {
        record('feedback-read-comments');
        answer({ ok: 1, type: 'comments', schema: 22, uid: Number(uid), tid: 42, pid: 501, count: comments.length, page: 1,
          pages: 1, perpage: 10, comments: comments.map((row, i) => ({ id: i + 1, authorid: row.uid, author: 'Fictional commenter',
            comment: row.comment, dateline: 1700000000, can_delete: 0 })) });
        return true;
      }
    }
    if (url.pathname === '/misc.php' && q.get('mod') === 'report' && request.method === 'GET' && q.get('rid') === '501') {
      form(route, 'report'); return true;
    }
    const operation = request.method === 'POST' && url.pathname === '/misc.php' && q.get('mod') === 'report' ? 'report'
      : request.method === 'POST' && url.pathname === '/forum.php' && q.get('ratesubmit') === 'yes' && action === 'rate' ? 'rate'
      : request.method === 'POST' && url.pathname === '/forum.php' && q.get('commentsubmit') === 'yes' && action === 'reply' ? 'comment'
      : url.pathname === '/forum.php' && action === 'recommend' && q.get('tid') === '42' ? q.get('do') : undefined;
    if (operation !== 'rate' && operation !== 'report' && operation !== 'comment' && operation !== 'add' && operation !== 'subtract') return false;
    const evaluation = operation === 'add' || operation === 'subtract';
    const body = request.method === 'POST' ? new URLSearchParams((await Array.fromAsync(request)).join('')) : new URLSearchParams();
    const valid = actor === 'A' && (evaluation ? request.method === 'GET' && q.get('hash') === formHash && q.get('tid') === '42'
      : body.get('formhash') === formHash && (operation === 'rate' ? body.get('tid') === '42' && body.get('pid') === '501' &&
          body.get('score2') === '2' && body.get('reason') === ratingReason && body.get('sendreasonpm') === '1'
        : operation === 'report' ? body.get('fid') === '7' && body.get('rid') === '501' && body.get('url') === `${threadURL}#pid501` &&
          body.get('message') === reportMessage
        : q.get('tid') === '42' && q.get('pid') === '501' && body.get('message') === commentMessage && body.get(choiceName) === 'clear'));
    effects.push({ ...(evaluation ? threadTarget : postTarget), actor, method: request.method, action: operation, valid, mode });
    record('feedback-effect');
    const hold = gate;
    gate = undefined;
    hold?.entered.resolve();
    await hold?.released.promise;
    const result = { uid: Number(uid), type: 'result', schema: 13, message: formHash, login: 0 };
    if (!valid || mode === 'refused') {
      answer({ ...result, ok: 0, kind: 'message', message_key: 'fictional_refusal', alert: 'error' });
      return true;
    }
    if (mode === 'redrawn') {
      answer({ ...result, ok: 1, kind: 'form', document: '<form id="commentform"></form>' });
      return true;
    }
    const delta = operation === 'add' ? 1 : -1;
    if (evaluation) index += delta;
    if (operation === 'rate') {
      ratings.push({ uid: Number(uid), score: 2, reason: ratingReason });
      if (selfDeduct === 1) deducted += 2;
    }
    if (operation === 'report') reports += 1;
    if (operation === 'comment') comments.push({ uid: Number(uid), comment: commentMessage });
    if (mode === 'drop') request.socket.destroy();
    else if (mode === 'handoff') answer({ ...result, ok: 1, kind: 'redirect', url: `${threadURL}#pid501` });
    else answer({ ...result, ok: 1, kind: 'message', alert: 'right', message_key: evaluation ? 'recommend_succeed' :
      { rate: 'thread_rate_succeed', report: 'report_succeed', comment: 'comment_add_succeed' }[operation],
      values: evaluation ? { tid: 42, recommendv: delta, recommendc: index } : { tid: 42, pid: 501 } });
    return true;
  }
  return { handleRoute, effects, rateChoice, reportChoice, commentChoice, fixtureSecrets: [formHash, ratingReason, reportMessage, commentMessage],
    ratingReason, commentMessage, snapshot: () => ({ index, reports, deducted, ratings: ratings.length, comments: comments.length }),
    setup(faults: Partial<{ board: number; member: number; remaining: number; selfDeduct: number; commentLabel: string;
      canRecommend: number; rateReferer: string; mode: Mode; hideRatings: boolean; nativeThread: boolean }>) {
      board = faults.board ?? board;
      member = faults.member ?? member;
      remaining = faults.remaining ?? remaining;
      selfDeduct = faults.selfDeduct ?? selfDeduct;
      commentLabel = faults.commentLabel ?? commentLabel;
      canRecommend = faults.canRecommend ?? canRecommend;
      rateReferer = faults.rateReferer ?? rateReferer;
      mode = faults.mode ?? mode;
      hideRatings = faults.hideRatings ?? hideRatings;
      nativeThread = faults.nativeThread ?? nativeThread;
    },
    holdEffect() {
      const current = { entered: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() };
      gate = current;
      return { entered: current.entered.promise, release: () => current.released.resolve() };
    },
  };
}
