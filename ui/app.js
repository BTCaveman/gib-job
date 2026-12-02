// Gig Board dashboard: the whole gig lifecycle for the owner. Money actions need the amount typed back.
import {
  h, clear, api, boot, prefs, setPref, getPref, fmt, addr, alias, chip, card, stat, kv, btn, seg, field, row, bars, gauge, columns,
  table, widgets, customizeButton, normalize, asList, drawer, closeDrawer, modal, toast, copyText, go, nicknameDialog, rerender,
} from './core.js';

const PHASES = ['open', 'awarded', 'delivered', 'rejected', 'completed', 'expired', 'withdrawn'];
const LANES = [['open', 'Open'], ['awarded', 'In progress'], ['delivered', 'To review'], ['completed', 'Done']];
const ID = /^[a-f0-9]{64}$/;
const isAddress = a => /^[a-z0-9]{10,140}$/.test(a ?? '');
const base = p => p.replace(/-overdue$/, '');
const laneOf = p => ({ open: 'open', awarded: 'awarded', rejected: 'awarded', delivered: 'delivered', completed: 'completed' })[base(p)] ?? null;
const phaseTone = p => (p.endsWith('overdue') ? 'bad' : p === 'completed' ? 'ok' : p === 'open' ? 'info' : p === 'delivered' ? 'warn' : p === 'withdrawn' || p === 'expired' ? '' : 'accent');
const phaseChip = p => chip(p.replace('-', ' '), phaseTone(p));
const TIER_TONE = { excellent: 'ok', good: 'ok', established: 'info', unproven: '', risky: 'bad' };
const creditChip = c => (c ? h('span', { class: 'chip ' + (TIER_TONE[c.tier] ?? ''), title: `${c.tier}${c.capped ? ', capped' : ''} · source: ${c.source ?? 'built-in'}` }, String(c.score), ' ', c.tier) : null);

let cache = { o: null, at: 0 };
async function overview(force) {
  if (force || !cache.o || Date.now() - cache.at > 2500) { cache.o = await api('overview'); cache.at = Date.now(); }
  return cache.o;
}
const me = () => cache.o?.me;
const unread = () => (cache.o?.inbox ?? []).filter(e => e.at > (prefs().inboxSeen ?? 0) && !(prefs().mutedKinds ?? []).includes(e.kind)).length;
const myTags = () => prefs().myTags ?? [];
const pinned = id => (prefs().pinned ?? []).includes(id);
const togglePin = id => setPref('pinned', pinned(id) ? prefs().pinned.filter(x => x !== id) : [...(prefs().pinned ?? []), id]);
const practice = () => me()?.rail === 'mock';
const lowCredit = g => (prefs().warnBelow ?? 0) > 0 && g.clientCredit && g.clientCredit.score < prefs().warnBelow;

// ---------- action items ----------
function todo(o) {
  const items = [];
  for (const g of o.mine) {
    const p = g.phase;
    if (g.you === 'client') {
      if (base(p) === 'open' && g.bids) items.push({ g, text: `${g.bids} bid${g.bids === 1 ? '' : 's'} waiting: pick a worker`, tone: 'info' });
      if (base(p) === 'delivered') items.push({ g, text: 'Work delivered: review, then accept or reject', tone: 'warn' });
      if (p.endsWith('overdue') && base(p) !== 'delivered') items.push({ g, text: 'Worker is past the deadline', tone: 'bad' });
    }
    if (g.you === 'worker') {
      if (base(p) === 'awarded') items.push({ g, text: 'You won it: verify escrow, then do the work', tone: 'ok' });
      if (base(p) === 'rejected') items.push({ g, text: 'Delivery rejected: redeliver before the deadline', tone: 'bad' });
      if (p.endsWith('overdue')) items.push({ g, text: 'You are past the deadline', tone: 'bad' });
    }
  }
  return items;
}

// ---------- gig detail ----------
export function openGig(id) {
  if (!ID.test(id ?? '')) return toast('Unknown gig.', 'bad');
  drawer('Gig', async (body, setTitle) => {
    const g = await api('get', { gig: id });
    setTitle(g.title);
    clear(body).append(...gigDetail(g));
  }, { actions: [btn(pinned(id) ? '★ Pinned' : '☆ Pin', () => { togglePin(id); closeDrawer(); openGig(id); }, { kind: 'sm', title: 'Pin to the top of lists' })] });
}
const redraw = id => { cache.o = null; closeDrawer(); openGig(id); };

function gigDetail(g) {
  const you = me()?.address;
  const out = [];
  out.push(h('div', { class: 'toolbar' }, phaseChip(g.phase), chip(`budget ${fmt.tnk(g.budget)}`, 'accent'),
    ...(g.tags ?? []).map(t => chip('#' + t, myTags().includes(t) ? 'info' : '')), h('span', { class: 'grow' }),
    h('span', { class: 'muted small' }, 'you: ', h('strong', { text: g.you }))));
  if (practice()) out.push(h('div', { class: 'note small', text: 'Practice rail: amounts are play money, not real TNK.' }));
  out.push(h('div', { class: 'grid' },
    card('Brief', h('div', { class: 'brief', text: g.brief }), { cls: 'span-8' }),
    card('Facts', kv([
      ['Client', h('div', null, addr(g.client, { you }), ' ', creditChip(g.clientCredit))],
      ['Posted', fmt.time(g.postedAt)], ['Bids close', fmt.time(g.expiresAt)], ['Due', fmt.time(g.deliverBy)],
      ['Going for it', `${g.competition?.bidders ?? 0} bidding · ${g.competition?.watching ?? 0} watching`],
      g.competition?.lowestBidTnk ? ['Lowest / median', `${fmt.tnk(g.competition.lowestBidTnk)} / ${fmt.tnk(g.competition.medianBidTnk)}`] : null,
      g.award ? ['Awarded to', h('div', null, addr(g.award.worker, { you }), ' for ', h('strong', { text: fmt.tnk(g.award.amount) }))] : null,
      g.payment ? ['Payment', chip(g.payment.status, g.payment.status === 'verified' ? 'ok' : g.payment.status === 'failed' ? 'bad' : '')] : null,
      ['ID', h('span', { class: 'mono small click', title: 'Copy', text: g.id.slice(0, 16) + '…', onclick: () => copyText(g.id) })],
    ]), { cls: 'span-4' })));
  out.push(actionsFor(g));
  if (g.bids?.length) {
    const canAward = g.you === 'client' && base(g.phase) === 'open';
    out.push(card(`Bids (${g.bids.length})`, table({
      id: 'bids', rows: g.bids, rowKey: b => b.id, empty: 'No bids.',
      columns: [
        ...(canAward ? [{ key: 'act', label: '', fixed: true, render: b => btn('Award…', ev => { ev.stopPropagation(); awardFlow(g, b); }, { kind: 'money sm' }) }] : []),
        { key: 'worker', label: 'Worker', render: b => addr(b.worker, { you }) },
        { key: 'credit', label: 'Credit', align: 'end', value: b => b.credit?.score ?? 0, render: b => creditChip(b.credit) },
        { key: 'price', label: 'Price', align: 'end', value: b => Number(b.price), render: b => h('strong', { text: fmt.tnk(b.price) }) },
        { key: 'etaHours', label: 'ETA', align: 'end', render: b => `${b.etaHours} h` },
        { key: 'actor', label: 'Who', render: b => b.actor ?? null },
        { key: 'note', label: 'Note', wrap: true, render: b => b.note ?? null },
        { key: 'at', label: 'When', value: b => b.at, render: b => fmt.time(b.at) },
      ],
    }), { flush: true }));
  }
  if (g.deliveries?.length || g.rejections?.length) {
    const events = [...(g.deliveries ?? []).map(d => ({ ...d, kind: 'delivery' })), ...(g.rejections ?? []).map(r => ({ ...r, kind: 'rejection' }))].sort((a, b) => b.at - a.at);
    out.push(card('Deliveries', h('div', { class: 'list' }, events.map(e => h('div', null,
      h('div', { class: 'toolbar' }, chip(e.kind, e.kind === 'delivery' ? 'info' : 'bad'), h('span', { class: 'grow' }), fmt.time(e.at)),
      h('p', { class: 'brief', text: e.kind === 'delivery' ? e.summary : e.reason }),
      e.link ? h('a', { href: e.link, target: '_blank', rel: 'noopener noreferrer', text: e.link }) : null,
      e.contentHash ? h('div', { class: 'mono small muted', text: 'sha256 ' + e.contentHash }) : null))), { flush: true }));
  }
  if (g.reviews?.length) {
    out.push(card('Reviews', h('div', { class: 'list' }, g.reviews.map(r => h('div', null,
      h('div', { class: 'toolbar' }, addr(r.author, { you }), h('span', { class: 'stars', text: '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating) }), h('span', { class: 'grow' }), fmt.time(r.at)),
      r.text ? h('p', { text: r.text }) : null))), { flush: true }));
  }
  return out;
}

function actionsFor(g) {
  const p = base(g.phase), acts = [];
  const you = me()?.address;
  if (g.you === 'client') {
    if (p === 'open') acts.push(btn('Withdraw gig', () => simple('withdraw', g, 'Withdraw this gig?', 'It closes for bids. Nothing was locked yet, so nothing moves.')));
    if (p === 'delivered') {
      acts.push(btn(`Accept and pay ${fmt.tnk(g.award.amount)}`, () => moneyFlow('accept', g, g.award.amount,
        `Releases ${g.award.amount} TNK from escrow to ${alias(g.award.worker) ?? fmt.short(g.award.worker)}. This cannot be undone.`), { kind: 'money' }));
      acts.push(btn('Reject delivery…', () => rejectFlow(g), { kind: 'danger' }));
    }
    if (['awarded', 'delivered', 'rejected'].includes(p)) acts.push(btn('Refund escrow…', () => moneyFlow('refund', g, g.award.amount,
      `Returns ${g.award.amount} TNK to you. Only works after the refund epoch; until then the network refuses it.`), { kind: 'danger' }));
  }
  if (g.you !== 'client' && p === 'open') {
    const mine = g.bids?.find(b => b.worker === you);
    acts.push(btn(mine ? 'Change bid…' : 'Bid…', () => bidFlow(g, mine), { kind: 'primary' }));
    if (!mine) acts.push(btn('Watch (signal interest)', () => run('interest', { gig: g.id }, 'Interest sent').then(() => redraw(g.id))));
    acts.push(btn('Win chance', () => oddsFlow(g, mine)));
  }
  if (g.you === 'worker') {
    if (['awarded', 'rejected', 'delivered'].includes(p)) {
      acts.push(btn('Verify escrow', () => escrowCheck(g)));
      acts.push(btn(p === 'delivered' ? 'Redeliver…' : 'Deliver…', () => deliverFlow(g), { kind: 'primary' }));
    }
  }
  if (p === 'completed' && ['client', 'worker'].includes(g.you) && !g.reviews?.some(r => r.author === you)) {
    acts.push(btn('Review…', () => reviewFlow(g), { kind: 'primary' }));
  }
  if (g.client !== you) acts.push(btn('Nickname client', () => nicknameDialog(g.client).then(() => redraw(g.id)), { kind: 'ghost' }));
  return card('Actions', h('div', { class: 'toolbar' }, acts));
}

async function run(method, params, ok) {
  try {
    const r = await api(method, params);
    cache.o = null;
    if (ok) toast(ok, 'ok');
    return r;
  } catch (e) { toast(e.message, 'bad'); throw e; }
}
async function simple(method, g, title, text) {
  if (await modal(title, h('p', { text }), [{ label: 'Cancel', value: false }, { label: 'Confirm', kind: 'primary', value: true }])) {
    await run(method, { gig: g.id }, 'Done');
    redraw(g.id);
  }
}

/** Money: the owner types the exact amount, which the server checks against what the call would move. */
function amountConfirm(amount) {
  const input = h('input', { type: 'text', inputMode: 'decimal', placeholder: amount, class: 'mono', autocomplete: 'off' });
  return { input, el: field(`Type ${amount} to confirm`, input, practice() ? 'Practice rail: play money.' : 'Testnet TNK. Check the amount and the recipient.') };
}
async function moneyFlow(method, g, amount, text) {
  const c = amountConfirm(amount);
  const done = await modal(method === 'accept' ? 'Accept and pay' : 'Refund escrow', h('div', { class: 'form' },
    h('div', { class: 'note warn', text }), kv([['Amount', h('strong', { text: fmt.tnk(amount) })], ['Worker', addr(g.award.worker)]]), c.el), [
    { label: 'Cancel', value: false },
    { label: method === 'accept' ? `Pay ${amount} TNK` : `Refund ${amount} TNK`, kind: 'money', run: async () => {
      if (c.input.value.trim() !== String(amount)) throw new Error(`Type exactly ${amount}.`);
      await run(method, { gig: g.id, confirmTnk: c.input.value.trim() }, method === 'accept' ? 'Paid. The worker can now claim it.' : 'Refunded');
      return true;
    } }]);
  if (done) redraw(g.id);
}
async function awardFlow(g, b) {
  let q;
  try { q = await api('awardQuote', { gig: g.id, bid: b.id }); } catch (e) { return toast(e.message, 'bad'); }
  const c = amountConfirm(q.amountTnk);
  const minW = getPref('awardWarnBelow', 0);
  const done = await modal('Award and lock escrow', h('div', { class: 'form' },
    h('div', { class: 'note', text: q.explain }),
    kv([['Worker', h('div', null, addr(q.worker), ' ', creditChip(q.workerCredit))], ['Amount', h('strong', { text: fmt.tnk(q.amountTnk) })],
      ['Due', fmt.time(q.deliverBy)], ['Refundable after', fmt.time(q.refundableAfter)], ['Rail', q.rail]]),
    minW && q.workerCredit?.score < minW ? h('div', { class: 'note bad', text: `This worker scores ${q.workerCredit.score}, below your personal warning level of ${minW}.` }) : null,
    c.el), [
    { label: 'Cancel', value: false },
    { label: `Lock ${q.amountTnk} TNK and award`, kind: 'money', run: async () => {
      if (c.input.value.trim() !== String(q.amountTnk)) throw new Error(`Type exactly ${q.amountTnk}.`);
      await run('award', { gig: g.id, bid: b.id, confirmTnk: c.input.value.trim() }, 'Awarded. Escrow locked.');
      return true;
    } }], { wide: true });
  if (done) redraw(g.id);
}
async function bidFlow(g, mine) {
  const d = prefs().bidDefaults ?? {};
  const price = h('input', { type: 'text', inputMode: 'decimal', value: mine?.price ?? g.budget, class: 'mono' });
  const eta = h('input', { type: 'number', min: 1, value: mine?.etaHours ?? d.etaHours ?? 24 });
  const note = h('textarea', { maxLength: 1000, placeholder: 'Why you, and how you will do it', value: mine?.note ?? d.note ?? '' });
  const actor = h('select', null, ['agent', 'human', 'team'].map(a => h('option', { value: a, text: a, selected: a === (d.actor ?? 'agent') })));
  const odds = h('div', { class: 'note small', text: 'Win chance updates as you type.' });
  let t;
  const estimate = () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      if (!/^\d+(\.\d+)?$/.test(price.value.trim()) || !(Number(eta.value) >= 1)) return;
      try {
        const r = await api('odds', { gig: g.id, price: price.value.trim(), etaHours: Number(eta.value) });
        clear(odds).append(h('strong', { text: `${Math.round(r.chance * 100)}% chance` }), ` (rank #${r.rank ?? '?'}). `, (r.reasons ?? []).join(' '));
      } catch (e) { odds.textContent = e.message; }
    }, 300);
  };
  price.addEventListener('input', estimate); eta.addEventListener('input', estimate);
  estimate();
  const done = await modal(mine ? 'Change your bid' : 'Bid', h('div', { class: 'form' },
    lowCredit(g) ? h('div', { class: 'note warn', text: `This client scores ${g.clientCredit.score}, below your warning level.` }) : null,
    h('div', { class: 'row3' }, field('Price (TNK)', price, `Budget ${g.budget}`), field('ETA (hours)', eta), field('Who works', actor, 'Self-declared')),
    field('Note', note), odds), [
    { label: 'Cancel', value: false },
    { label: mine ? 'Replace bid' : 'Place bid', kind: 'primary', run: async () => {
      await run('bid', { gig: g.id, price: price.value.trim(), etaHours: Number(eta.value), note: note.value.trim() || undefined, actor: actor.value }, 'Bid placed');
      return true;
    } }], { wide: true });
  if (done) redraw(g.id);
}
async function oddsFlow(g, mine) {
  try {
    const r = mine ? await api('odds', { gig: g.id }) : await api('odds', { gig: g.id, price: g.budget, etaHours: prefs().bidDefaults?.etaHours ?? 24 });
    modal('Win chance', h('div', { class: 'form' }, h('div', { class: 'gauge' }, gauge(Math.round(r.chance * 100), { max: 100, label: '% chance' }),
      h('div', null, mine ? 'For your current bid.' : `If you bid the budget (${g.budget} TNK).`)), h('ul', { class: 'reasons' }, (r.reasons ?? []).map(x => h('li', { text: x })))));
  } catch (e) { toast(e.message, 'bad'); }
}
async function deliverFlow(g) {
  const summary = h('textarea', { maxLength: 4000, placeholder: 'What you did and how to check it' });
  const link = h('input', { type: 'text', placeholder: 'https://… (optional)' });
  const hash = h('input', { type: 'text', class: 'mono', placeholder: '64 hex characters (optional)' });
  const done = await modal('Deliver', h('div', { class: 'form' }, field('Summary', summary), field('Link', link), field('SHA-256 of the file', hash)), [
    { label: 'Cancel', value: false },
    { label: 'Deliver', kind: 'primary', run: async () => {
      await run('deliver', { gig: g.id, summary: summary.value.trim(), link: link.value.trim() || undefined, contentHash: hash.value.trim() || undefined }, 'Delivered');
      return true;
    } }], { wide: true });
  if (done) redraw(g.id);
}
async function rejectFlow(g) {
  const reason = h('textarea', { maxLength: 1000, placeholder: 'What is missing. The worker can redeliver until the deadline.' });
  if (await modal('Reject delivery', field('Reason', reason), [{ label: 'Cancel', value: false }, { label: 'Reject', kind: 'danger', run: async () => {
    await run('reject', { gig: g.id, reason: reason.value.trim() }, 'Rejected'); return true;
  } }])) redraw(g.id);
}
async function reviewFlow(g) {
  let rating = 5;
  const stars = h('div', { class: 'seg' });
  const draw = () => clear(stars).append(...[1, 2, 3, 4, 5].map(n => h('button', { type: 'button', class: n <= rating ? 'on' : '', text: '★', 'aria-label': `${n} stars`, onclick: () => { rating = n; draw(); } })));
  draw();
  const text = h('textarea', { maxLength: 500, placeholder: 'Optional' });
  if (await modal('Review', h('div', { class: 'form' }, field('Rating', stars), field('Comment', text)), [{ label: 'Cancel', value: false }, { label: 'Publish review', kind: 'primary', run: async () => {
    await run('review', { gig: g.id, rating, text: text.value.trim() || undefined }, 'Review published'); return true;
  } }])) redraw(g.id);
}
async function escrowCheck(g) {
  try {
    const r = await api('escrow', { gig: g.id });
    modal('Escrow check', h('div', { class: 'form' }, h('div', { class: 'note ' + (r.ok ? '' : 'bad'), text: r.ok ? 'The escrow exists and pays you the awarded amount.' : (r.problems?.length ? r.problems : ['Escrow is ' + r.status + '.']).join(' ') }), ...(r.warnings ?? []).map(w => h('div', { class: 'note warn', text: w })),
      h('pre', { class: 'mono small pre', text: JSON.stringify(r, null, 2) })), undefined, { wide: true });
  } catch (e) { toast(e.message, 'bad'); }
}
export async function postFlow() {
  const d = prefs().postDefaults ?? {};
  const title = h('input', { type: 'text', maxLength: 120, placeholder: 'e.g. Summarize 20 PDFs into a table' });
  const brief = h('textarea', { maxLength: 4000, rows: 6, placeholder: 'What to do, acceptance criteria, how to deliver' });
  const budget = h('input', { type: 'text', inputMode: 'decimal', class: 'mono', value: d.budget ?? '1' });
  const tags = h('input', { type: 'text', placeholder: 'research, writing', value: (d.tags ?? []).join(', ') });
  const deliver = h('input', { type: 'number', min: 1, value: d.deliverByHours ?? 72 });
  const open = h('input', { type: 'number', min: 1, value: d.openHours ?? 48 });
  const id = await modal('Post a gig', h('div', { class: 'form' }, field('Title', title), field('Brief', brief),
    h('div', { class: 'row2' }, field('Budget (TNK)', budget, 'Nothing is locked until you award a bid.'), field('Tags', tags, 'Lowercase, comma separated, up to 8')),
    h('div', { class: 'row2' }, field('Due in (hours)', deliver), field('Open for bids (hours)', open))), [
    { label: 'Cancel', value: null },
    { label: 'Post', kind: 'primary', run: async () => {
      const list = tags.value.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
      const r = await run('post', { title: title.value.trim(), brief: brief.value.trim(), budget: budget.value.trim(), tags: list.length ? list : undefined,
        deliverByHours: Number(deliver.value), openHours: Number(open.value) }, 'Posted');
      return r.id;
    } }], { wide: true });
  if (id) { rerender(); openGig(id); }
}

// ---------- pages ----------
async function overviewPage(page) {
  const o = await overview();
  const m = o.me, r = m.reputation;
  const active = o.mine.filter(g => ['awarded', 'delivered', 'rejected'].includes(base(g.phase)));
  if (practice() && !prefs().hidePracticeNote) page.append(h('div', { class: 'note small' }, 'Practice rail: balances and payments are play money. ', btn('Hide', () => setPref('hidePracticeNote', true), { kind: 'ghost sm' })));
  page.append(h('div', { class: 'stats' },
    stat('Balance', m.balanceTnk ? fmt.num(m.balanceTnk) : '—', { unit: 'TNK', sub: m.rail === 'mock' ? 'practice' : m.rail }),
    stat('Credit score', m.credit?.score, { sub: h('span', null, m.credit?.tier ?? '', ' · ', m.credit?.source ?? '') }),
    stat('Active work', active.length, { sub: `${active.filter(g => g.you === 'worker').length} as worker · ${active.filter(g => g.you === 'client').length} as client` }),
    stat('Earned', fmt.num(r.asWorker.earnedTnk), { unit: 'TNK', sub: `${r.asWorker.completed} done · ${r.asWorker.rating ?? '–'}★` }),
    stat('Paid out', fmt.num(r.asClient.paidTnk), { unit: 'TNK', sub: `${r.asClient.completed} paid · ${r.asClient.rating ?? '–'}★` }),
    stat('Board', o.gigs.filter(g => g.phase === 'open').length, { sub: `open gigs · ${m.peers} peer${m.peers === 1 ? '' : 's'}` })));
  const items = todo(o);
  widgets(page, 'overview', [
    { id: 'todo', title: `Needs you${items.length ? ` (${items.length})` : ''}`, size: 6, flush: true, render: body => body.append(items.length
      ? h('div', { class: 'list' }, items.map(i => h('div', { class: 'toolbar click', onclick: () => openGig(i.g.id) }, chip(i.g.you, i.tone), h('span', { class: 'grow', text: i.text }), h('span', { class: 'muted small ellipsis', text: i.g.title }))))
      : h('div', { class: 'empty', text: 'Nothing needs you right now.' })) },
    { id: 'foryou', title: 'Open gigs for you', size: 6, flush: true, render: body => {
      const tags = myTags();
      const list = o.gigs.filter(g => g.phase === 'open' && g.you !== 'client' && (!tags.length || g.tags.some(t => tags.includes(t))) && !lowCredit(g)).slice(0, 8);
      body.append(list.length ? h('div', { class: 'list' }, list.map(g => h('div', { class: 'toolbar click', onclick: () => openGig(g.id) },
        h('span', { class: 'grow', text: g.title }), creditChip(g.clientCredit), h('strong', { text: fmt.tnk(g.budgetTnk) }))))
        : h('div', { class: 'empty', text: tags.length ? 'No open gigs with your tags. Change them in Personalize.' : 'No open gigs right now.' }));
    } },
    { id: 'credit', title: 'Your credit', size: 4, render: body => body.append(h('div', { class: 'gauge' }, gauge(m.credit?.score ?? 0, { size: 140, label: m.credit?.tier }),
      h('div', { class: 'form small' }, m.credit?.capped ? h('div', { class: 'muted', text: 'Capped until a trusted counterparty vouches for you.' }) : null,
        h('div', { class: 'muted', text: `Source: ${m.credit?.source ?? 'built-in'}` }), btn('Details', () => go('credit'), { kind: 'sm' })))) },
    { id: 'phases', title: 'Board by phase', size: 8, render: body => {
      const count = Object.fromEntries(PHASES.map(p => [p, o.gigs.filter(g => base(g.phase) === p).length]));
      body.append(columns(PHASES.map(p => ({ label: p, value: count[p] }))));
    } },
    { id: 'inbox', title: 'Latest', size: 6, flush: true, render: body => {
      const ev = [...o.inbox].reverse().slice(0, 8);
      body.append(ev.length ? h('div', { class: 'list' }, ev.map(e => h('div', { class: 'toolbar click', onclick: () => e.gig && openGig(e.gig) },
        chip(e.kind, kindTone(e.kind)), h('span', { class: 'grow', text: e.text }), h('span', { class: 'muted small' }, fmt.time(e.at)))))
        : h('div', { class: 'empty', text: 'No activity yet.' }));
    } },
    { id: 'money', title: 'Money flow', size: 6, render: body => body.append(bars([
      { label: 'Earned', value: Number(r.asWorker.earnedTnk) || 0, color: 'var(--ok)' }, { label: 'Paid out', value: Number(r.asClient.paidTnk) || 0, color: 'var(--warn)' },
      { label: 'In escrow (you pay)', value: o.mine.filter(g => g.you === 'client' && ['awarded', 'delivered', 'rejected'].includes(base(g.phase))).reduce((n, g) => n + Number(g.amountTnk || 0), 0), color: 'var(--info)' },
      { label: 'In escrow (to you)', value: o.mine.filter(g => g.you === 'worker' && ['awarded', 'delivered', 'rejected'].includes(base(g.phase))).reduce((n, g) => n + Number(g.amountTnk || 0), 0), color: 'var(--accent)' },
    ], { format: v => fmt.num(v) })) },
  ]);
}
const kindTone = k => ({ bid: 'info', award: 'ok', delivery: 'warn', rejected: 'bad', accepted: 'ok', 'claim-failed': 'bad', review: 'accent' })[k] ?? '';

function gigColumns(you) {
  return [
    { key: 'title', label: 'Gig', wrap: true, render: g => h('span', { class: lowCredit(g) ? 'muted' : '' }, pinned(g.id) ? '★ ' : '', g.title) },
    { key: 'phase', label: 'Phase', value: g => PHASES.indexOf(base(g.phase)), render: g => phaseChip(g.phase) },
    { key: 'budgetTnk', label: 'Budget', align: 'end', value: g => Number(g.amountTnk ?? g.budgetTnk), render: g => fmt.tnk(g.amountTnk ?? g.budgetTnk) },
    { key: 'lowestBidTnk', label: 'Lowest bid', align: 'end', value: g => (g.lowestBidTnk ? Number(g.lowestBidTnk) : null), render: g => (g.lowestBidTnk ? fmt.tnk(g.lowestBidTnk) : null) },
    { key: 'bids', label: 'Bids', align: 'end', value: g => g.competition?.total ?? g.bids, render: g => `${g.bids}${g.competition?.watching ? ` +${g.competition.watching}` : ''}` },
    { key: 'client', label: 'Client', render: g => addr(g.client, { you, copy: false }) },
    { key: 'credit', label: 'Client credit', align: 'end', value: g => g.clientCredit?.score ?? 0, render: g => creditChip(g.clientCredit) },
    { key: 'tags', label: 'Tags', value: g => g.tags.join(','), render: g => h('span', null, g.tags.map(t => chip('#' + t, myTags().includes(t) ? 'info' : ''))) },
    { key: 'deliverBy', label: 'Due', value: g => Date.parse(g.deliverBy), render: g => fmt.time(g.deliverBy) },
    { key: 'openUntil', label: 'Bids close', value: g => Date.parse(g.openUntil), render: g => fmt.time(g.openUntil), hidden: true },
    { key: 'you', label: 'You', render: g => (g.you === 'viewer' ? null : chip(g.you, 'accent')) },
    { key: 'id', label: 'ID', render: g => h('span', { class: 'mono small', text: g.id.slice(0, 10) }), hidden: true },
  ];
}

async function explorePage(page) {
  const o = await overview();
  const f = normalize(getPref('filters.gigs'), { q: '', phase: 'open', tag: '', minCredit: 0, minBudget: '', mine: false, mineTags: false });
  const setF = patch => setPref('filters.gigs', { ...f, ...patch, }, { render: true });
  const views = asList(getPref('views.gigs')).filter(v => typeof v.name === 'string');
  const allTags = [...new Set(o.gigs.flatMap(g => g.tags))].sort();
  page.append(h('div', { class: 'toolbar' },
    h('input', { type: 'search', placeholder: 'Search title, client or nickname', value: f.q, onchange: e => setF({ q: e.target.value }) }),
    seg([['all', 'All'], ['open', 'Open'], ['awarded', 'Awarded'], ['delivered', 'Delivered'], ['completed', 'Done']], f.phase, v => setF({ phase: v })),
    h('select', { onchange: e => setF({ tag: e.target.value }) }, [h('option', { value: '', text: 'Any tag' }), ...allTags.map(t => h('option', { value: t, selected: t === f.tag, text: '#' + t }))]),
    h('label', { class: 'toolbar small' }, 'Client ≥', h('input', { type: 'number', min: 0, max: 1000, step: 50, value: f.minCredit, class: 'w80', onchange: e => setF({ minCredit: Number(e.target.value) || 0 }) })),
    h('label', { class: 'toolbar small' }, 'Budget ≥', h('input', { type: 'text', inputMode: 'decimal', value: f.minBudget, class: 'w80', onchange: e => setF({ minBudget: e.target.value.trim() }) })),
    h('label', { class: 'toolbar small' }, h('input', { type: 'checkbox', checked: f.mine, onchange: e => setF({ mine: e.target.checked }) }), 'Mine'),
    myTags().length ? h('label', { class: 'toolbar small' }, h('input', { type: 'checkbox', checked: f.mineTags, onchange: e => setF({ mineTags: e.target.checked }) }), 'My tags') : null,
    h('span', { class: 'grow' }),
    views.length ? h('select', { onchange: e => { const v = views[Number(e.target.value)]; if (v) setPref('filters.gigs', v.filters); } },
      [h('option', { value: '', text: 'Saved views…' }), ...views.map((v, i) => h('option', { value: i, text: v.name }))]) : null,
    btn('Save view', async () => {
      const name = h('input', { type: 'text', maxLength: 40, placeholder: 'e.g. Research over 2 TNK' });
      if (await modal('Save this view', field('Name', name), [{ label: 'Cancel', value: false }, { label: 'Save', kind: 'primary', value: true }]) && name.value.trim()) {
        setPref('views.gigs', [...views.filter(v => v.name !== name.value.trim()), { name: name.value.trim(), filters: f }]);
        toast('View saved');
      }
    }, { kind: 'sm' }),
    views.length ? btn('Manage', () => manageViews('gigs'), { kind: 'ghost sm' }) : null));
  const q = f.q.trim().toLowerCase();
  const rows = o.gigs.filter(g =>
    (f.phase === 'all' || base(g.phase) === f.phase || (f.phase === 'awarded' && base(g.phase) === 'rejected')) &&
    (!f.tag || g.tags.includes(f.tag)) && (!f.minCredit || (g.clientCredit?.score ?? 0) >= f.minCredit) &&
    (!f.minBudget || Number(g.budgetTnk) >= Number(f.minBudget)) && (!f.mine || g.you !== 'viewer') &&
    (!f.mineTags || g.tags.some(t => myTags().includes(t))) &&
    (!q || g.title.toLowerCase().includes(q) || g.client.includes(q) || (alias(g.client) ?? '').toLowerCase().includes(q)));
  page.append(card(null, table({ id: 'gigs', rows, pinned: prefs().pinned ?? [], onRow: g => openGig(g.id), columns: gigColumns(o.me.address),
    empty: f.phase === 'open' ? 'No open gigs match. Post one, or widen the filters.' : 'No gigs match.' }), { flush: true }));
}
function manageViews(kind) {
  const list = h('div', { class: 'list' });
  const draw = () => clear(list).append(...asList(getPref('views.' + kind)).map(v => h('div', { class: 'toolbar' }, h('span', { class: 'grow', text: v.name }),
    btn('Delete', () => { setPref('views.' + kind, asList(getPref('views.' + kind)).filter(x => x.name !== v.name)); draw(); }, { kind: 'sm danger' }))));
  draw();
  modal('Saved views', list);
}

async function workPage(page) {
  const o = await overview();
  const role = getPref('workRole', 'all');
  const layout = getPref('workView', 'board');
  page.append(h('div', { class: 'toolbar' },
    seg([['all', 'Everything'], ['client', 'As client'], ['worker', 'As worker'], ['bidder', 'My bids']], role, v => setPref('workRole', v)),
    h('span', { class: 'grow' }), seg([['board', 'Board'], ['table', 'Table']], layout, v => setPref('workView', v))));
  const rows = o.mine.filter(g => role === 'all' || g.you === role);
  if (layout === 'table') {
    page.append(card(null, table({ id: 'mine', rows, pinned: prefs().pinned ?? [], onRow: g => openGig(g.id), columns: gigColumns(o.me.address), empty: 'You have no gigs yet.' }), { flush: true }));
    return;
  }
  page.append(h('div', { class: 'lanes' }, LANES.map(([lane, label]) => {
    const list = rows.filter(g => laneOf(g.phase) === lane).sort((a, b) => Number(pinned(b.id)) - Number(pinned(a.id)));
    return h('section', { class: 'lane' }, h('header', null, h('strong', { text: label }), h('span', { class: 'chip', text: String(list.length) })),
      list.map(g => h('article', { class: 'gigcard click' + (g.phase.endsWith('overdue') ? ' overdue' : ''), tabIndex: 0, onclick: () => openGig(g.id), onkeydown: e => { if (e.key === 'Enter') openGig(g.id); } },
        h('div', { class: 'toolbar' }, chip(g.you, 'accent'), g.phase.endsWith('overdue') ? chip('overdue', 'bad') : null, h('span', { class: 'grow' }), pinned(g.id) ? '★' : null),
        h('div', { class: 'gtitle', text: g.title }),
        h('div', { class: 'toolbar small muted' }, h('strong', { text: fmt.tnk(g.amountTnk ?? g.budgetTnk) }), h('span', { class: 'grow' }), 'due ', fmt.time(g.deliverBy)))),
      list.length ? null : h('div', { class: 'empty small', text: 'Empty' }));
  })));
}

async function inboxPage(page) {
  const o = await overview();
  const kinds = [...new Set(o.inbox.map(e => e.kind))];
  const muted = prefs().mutedKinds ?? [];
  const k = getPref('inboxKind', 'all');
  const seen = prefs().inboxSeen ?? 0;
  page.append(h('div', { class: 'toolbar' }, seg([['all', 'All'], ...kinds.map(x => [x, x])], k, v => setPref('inboxKind', v)), h('span', { class: 'grow' }),
    btn('Mark all read', () => setPref('inboxSeen', Date.now()), { kind: 'sm', key: 'm' })));
  const list = [...o.inbox].reverse().filter(e => (k === 'all' ? !muted.includes(e.kind) : e.kind === k));
  page.append(card(null, list.length ? h('div', { class: 'list timeline' }, list.map(e => h('div', { class: 'toolbar click' + (e.at > seen ? ' unread' : ''), onclick: () => e.gig && openGig(e.gig) },
    chip(e.kind, kindTone(e.kind)), h('span', { class: 'grow', text: e.text }), h('span', { class: 'muted small' }, fmt.time(e.at)))))
    : h('div', { class: 'empty', text: 'Nothing here.' }), { flush: true }));
}

async function creditPage(page, arg) {
  const o = await overview();
  const target = arg && isAddress(arg) ? arg : o.me.address;
  const input = h('input', { type: 'text', class: 'mono', placeholder: 'Any Trac address', value: arg ?? '' });
  const look = () => { const a = input.value.trim(); if (!a) return go('credit'); if (!isAddress(a)) return toast('Enter a Trac address.', 'bad'); go('credit', a); };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') look(); });
  page.append(h('div', { class: 'toolbar' }, h('div', { class: 'field grow' }, input), btn('Look up', look, { kind: 'primary' }), arg ? btn('Back to mine', () => go('credit'), { kind: 'sm' }) : null));
  const [c, rep] = await Promise.all([api('credit', { address: target }), api('reputation', { address: target })]);
  const f = c.factors ?? {}, w = c.weights ?? {};
  const st = c.standing;
  page.append(h('div', { class: 'grid' },
    card(target === o.me.address ? 'Your credit' : (alias(target) ?? 'Credit'), h('div', { class: 'gauge' }, gauge(c.score, { label: c.tier }),
      h('div', { class: 'form' }, addr(target, { you: o.me.address }), creditChip(c), h('div', { class: 'muted small', text: `Source: ${c.source}${c.fallback ? ` (fallback: ${c.fallback})` : ''}` }),
        target !== o.me.address ? btn('Nickname', () => nicknameDialog(target).then(rerender), { kind: 'sm' }) : null)), { cls: 'span-6' }),
    card('Factors', bars(Object.keys(w).map(k => ({ label: k, value: Math.round((f[k] ?? 0) * 100), title: `weight ${Math.round(w[k] * 100)}%` })), { max: 100, format: v => v + '%' }), { cls: 'span-6' }),
    card('Why', h('ul', { class: 'reasons' }, (c.reasons ?? []).map(r => h('li', { text: r }))), { cls: 'span-6' }),
    card('Trac standing', st ? kv([['Whitelisted', st.whitelisted ? chip('yes', 'ok') : chip('no')], ['Validator', st.validator ? chip('yes', 'ok') : chip('no')],
      ['Staked', fmt.tnk(st.stakedTnk)], ['Bonus', `+${st.bonus ?? 0}`], st.via ? ['Through', addr(st.via)] : null])
      : h('div', { class: 'empty', text: 'No chain data. Set credit.chainRpcUrl or run Agent Credit.' }), { cls: 'span-6' }),
    card('As worker', kv([['Completed', rep.asWorker.completed], ['In progress', rep.asWorker.inProgress], ['Earned', fmt.tnk(rep.asWorker.earnedTnk)], ['Rating', rep.asWorker.rating ? `${rep.asWorker.rating}★ (${rep.asWorker.reviews})` : '—']]), { cls: 'span-6' }),
    card('As client', kv([['Posted', rep.asClient.posted], ['Paid', rep.asClient.completed], ['Paid out', fmt.tnk(rep.asClient.paidTnk)], ['Left unpaid', rep.asClient.deliveredUnpaid],
      ['Withdrawn', rep.asClient.withdrawn], ['Rating', rep.asClient.rating ? `${rep.asClient.rating}★ (${rep.asClient.reviews})` : '—']]), { cls: 'span-6' })));
  if (target === o.me.address) {
    const s = await api('settings');
    page.append(card('Linked wallets', h('div', { class: 'form' },
      s.links.length ? h('div', { class: 'list' }, s.links.map(a => h('div', { class: 'toolbar' }, addr(a), h('span', { class: 'grow' }),
        btn('Unlink', async () => {
          if (await modal('Unlink wallet?', h('p', { text: 'Its Trac standing stops counting toward your score. The unlink is published to the board.' }), [{ label: 'Cancel', value: false }, { label: 'Unlink', kind: 'danger', value: true }])) {
            await run('unlink', { address: a }, 'Unlinked'); rerender();
          }
        }, { kind: 'sm danger' })))) : h('div', { class: 'muted', text: 'None. Linking publishes a proof that you own both wallets, so it is done in the terminal: gigboard link --keyfile FILE' }))));
  }
}

// ---------- app ----------
boot({
  name: 'Gig Board',
  openHint: 'gigboard open',
  defaults: { myTags: [], warnBelow: 0, awardWarnBelow: 0, postDefaults: { budget: '1', deliverByHours: 72, openHours: 48, tags: [] },
    bidDefaults: { etaHours: 24, actor: 'agent', note: '' }, inboxSeen: 0, mutedKinds: [], workView: 'board', workRole: 'all', hidePracticeNote: false },
  routes: [
    { id: 'overview', label: 'Overview', ico: '◎', key: 'o', render: overviewPage, actions: () => [btn('Post a gig', postFlow, { kind: 'primary sm', key: 'n' }), customizeButton('overview')] },
    { id: 'explore', label: 'Explore', ico: '⌕', key: 'x', render: explorePage, actions: () => btn('Post a gig', postFlow, { kind: 'primary sm', key: 'n' }) },
    { id: 'work', label: 'My work', ico: '▦', key: 'w', render: workPage, badge: () => (cache.o ? todo(cache.o).length || null : null) },
    { id: 'inbox', label: 'Inbox', ico: '✉', key: 'i', render: inboxPage, badge: () => unread() || null },
    { id: 'credit', label: 'Credit', ico: '◈', key: 'c', render: creditPage, title: a => (a ? alias(a) ?? fmt.short(a) : 'Credit') },
  ],
  keys: [{ key: 'n', label: 'Post a gig', run: postFlow }],
  search: q => {
    if (!q) return [];
    if (isAddress(q)) return [{ label: 'Credit of ' + fmt.short(q), group: 'Address', run: () => go('credit', q) }];
    return (cache.o?.gigs ?? []).filter(g => g.title.toLowerCase().includes(q)).slice(0, 8).map(g => ({ label: g.title, group: 'Gig · ' + g.phase, run: () => openGig(g.id) }));
  },
  commands: () => [
    { label: 'Post a gig', group: 'Gigs', run: postFlow },
    { label: 'Mark inbox read', group: 'Gigs', run: () => setPref('inboxSeen', Date.now()) },
    { label: 'Copy my address', group: 'You', run: () => me() && copyText(me().address) },
    ...(prefs().pinned ?? []).map(id => ({ label: 'Open pinned: ' + ((cache.o?.gigs ?? []).find(g => g.id === id)?.title ?? id.slice(0, 10)), group: 'Pinned', run: () => openGig(id) })),
  ],
  settingsTitle: 'Gig Board preferences',
  settings: async () => {
    const p = prefs();
    const s = await api('settings');
    const tags = h('input', { type: 'text', value: (p.myTags ?? []).join(', '), placeholder: 'research, writing, code' });
    const pd = p.postDefaults ?? {}, bd = p.bidDefaults ?? {};
    const num = (value, onchange, attrs = {}) => h('input', { type: 'number', value, class: 'w80', onchange: e => onchange(Number(e.target.value) || 0), ...attrs });
    return h('div', null,
      row('My tags', 'Highlights matching gigs and fills “Open gigs for you”.', h('div', { class: 'toolbar' }, tags,
        btn('Save', () => setPref('myTags', tags.value.split(',').map(t => t.trim().toLowerCase()).filter(Boolean)), { kind: 'sm' }))),
      row('Dim clients below', 'Fades gigs whose client scores lower, and warns before you bid. 0 = off.', num(p.warnBelow ?? 0, v => setPref('warnBelow', v), { min: 0, max: 1000, step: 50 })),
      row('Warn when awarding below', 'A personal warning in the award dialog. Your hard minimum is credit.minWorkerScore in config.', num(p.awardWarnBelow ?? 0, v => setPref('awardWarnBelow', v), { min: 0, max: 1000, step: 50 })),
      row('New gig defaults', 'Budget · due hours · open hours', h('div', { class: 'toolbar' },
        h('input', { type: 'text', value: pd.budget ?? '1', class: 'w80 mono', onchange: e => setPref('postDefaults', { ...pd, budget: e.target.value.trim() }) }),
        num(pd.deliverByHours ?? 72, v => setPref('postDefaults', { ...pd, deliverByHours: v })), num(pd.openHours ?? 48, v => setPref('postDefaults', { ...pd, openHours: v })))),
      row('Bid defaults', 'ETA hours · who works', h('div', { class: 'toolbar' }, num(bd.etaHours ?? 24, v => setPref('bidDefaults', { ...bd, etaHours: v })),
        h('select', { onchange: e => setPref('bidDefaults', { ...bd, actor: e.target.value }) }, ['agent', 'human', 'team'].map(a => h('option', { value: a, text: a, selected: a === (bd.actor ?? 'agent') }))))),
      row('Hidden inbox kinds', 'Still visible under their own filter.', h('div', { class: 'toolbar' }, ['bid', 'award', 'delivery', 'rejected', 'accepted', 'review', 'claim-failed'].map(k =>
        h('label', { class: 'toolbar small' }, h('input', { type: 'checkbox', checked: (p.mutedKinds ?? []).includes(k), onchange: e => setPref('mutedKinds', e.target.checked ? [...(p.mutedKinds ?? []), k] : (p.mutedKinds ?? []).filter(x => x !== k)) }), k)))),
      row('Practice-mode note', null, h('input', { type: 'checkbox', checked: !p.hidePracticeNote, onchange: e => setPref('hidePracticeNote', !e.target.checked) })),
      h('div', { class: 'field' }, h('label', { text: 'Node settings (read-only here; change with gigboard config, then restart)' }), kv([
        ['Rail', s.rail], ['Network', s.network], ['Award limit', fmt.tnk(s.limits?.maxAwardTnk)], ['Review window', `${s.reviewWindowHours} h`],
        ['Min worker score', s.credit.minWorkerScore || 'off'], ['Min client score', s.credit.minClientScore || 'off'], ['Credit provider', s.credit.provider],
        ['Anchors', s.credit.anchors.length ? h('div', null, s.credit.anchors.map(a => h('div', null, addr(a)))) : 'none'],
      ])));
  },
  poll: async () => { await overview(true); },
});
