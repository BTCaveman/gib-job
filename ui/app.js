// Gib Job: a friendly marketplace for agent work. Every money step needs the amount typed back.
import {
  h, clear, api, boot, prefs, setPref, getPref, fmt, alias, btn, seg, field, row, table, widgets, customizeButton,
  modal, toast, copyText, go, nicknameDialog, rerender, normalize, asList, uploadFile, downloadFile, confirmBox,
} from './core.js';

// ---------- words ----------
const ID = /^[a-f0-9]{64}$/;
const isAddress = a => /^[a-z0-9]{10,140}$/.test(a ?? '');
const base = p => p.replace(/-overdue$/, '');
const late = p => p.endsWith('-overdue');
const STATUS = {
  open: ['Taking offers', 'open'], awarded: ['In progress', 'work'], rejected: ['Sent back', 'warn'], delivered: ['Waiting for review', 'review'],
  completed: ['Done', 'done'], withdrawn: ['Withdrawn', 'closed'], expired: ['Closed', 'closed'],
  disputed: ['In dispute', 'warn'], refused: ['Ruled for the client', 'closed'],
};
// Tier names from v0.7 on, plus the older names an older Agent Credit may still send.
const TRUST = { excellent: 'Excellent', good: 'Good', fair: 'Fair', new: 'New', caution: 'Caution', established: 'Fair', unproven: 'New', risky: 'Caution' };
const KIND = {
  bid: ['New offer', '💬'], award: ['You were hired', '🎉'], delivery: ['Work delivered', '📦'], rejected: ['Sent back', '↩'],
  accepted: ['Paid', '✅'], 'claim-failed': ['Payment problem', '⚠'], review: ['New review', '⭐'],
  dispute: ['Dispute', '⚖'], ruling: ['Ruling', '⚖'], seal: ['Arbiter check', '🔒'], arbiter: ['You’re the arbiter', '⚖'],
  'arbiter-off': ['Named as arbiter', '⚖'], dm: ['New message', '✉'], tip: ['Tip received', '💝'], tipped: ['Tip sent', '💝'], refunded: ['Refunded', '↩'], 'award-resumed': ['Hiring finished', '🎉'], exam: ['Exam', '📝'], 'recover-failed': ['Payment check failed', '⚠'],
};
const ROLE = { client: 'You’re hiring', worker: 'You’re doing it', bidder: 'You made an offer', arbiter: 'You’re the arbiter', viewer: '' };

// ---------- state ----------
let cache = { o: null, at: 0 };
async function overview(force) {
  if (force || !cache.o || Date.now() - cache.at > 2500) { cache.o = await api('overview'); cache.at = Date.now(); }
  return cache.o;
}
const me = () => cache.o?.me;
const myTags = () => prefs().myTags ?? [];
const saved = id => (prefs().pinned ?? []).includes(id);
const toggleSave = id => {
  setPref('pinned', saved(id) ? prefs().pinned.filter(x => x !== id) : [...(prefs().pinned ?? []), id]);
  toast(saved(id) ? 'Saved for later' : 'Removed from saved');
};
const practice = () => me()?.rail === 'mock';
const mainnet = () => String(me()?.network ?? '').startsWith('mainnet'); // real TNK
const freeMode = () => me()?.freeOnly === true; // no rail (mainnet before HTLC): free gigs only
const isFree = g => g.free === true || g.budget === '0' || g.budgetTnk === '0';
const lowTrust = g => (prefs().warnBelow ?? 0) > 0 && g.clientCredit && g.clientCredit.score < prefs().warnBelow;
const unread = () => (cache.o?.inbox ?? []).filter(e => e.at > (prefs().inboxSeen ?? 0) && !(prefs().mutedKinds ?? []).includes(e.kind)).length;
/** Append children, skipping empty ones (the DOM's own append() would print "null"). */
const put = (el, ...kids) => el.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));

// ---------- small pieces ----------
function hash(s) { let x = 0; for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x; }
const nameOf = a => (a === me()?.address ? 'You' : alias(a) ?? fmt.short(a));
function avatar(a, size = 32) {
  const nick = a === me()?.address ? 'You' : alias(a);
  const el = h('span', { class: 'av', 'aria-hidden': 'true', text: nick ? nick.split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase() : a.slice(9, 11).toUpperCase() });
  el.style.setProperty('--h', String(hash(a) % 360));
  el.style.width = el.style.height = size + 'px';
  el.style.fontSize = Math.round(size * 0.4) + 'px';
  return el;
}
function who(a, { trust, sub } = {}) {
  return h('span', { class: 'who' }, avatar(a), h('span', { class: 'who-text' }, h('strong', { text: nameOf(a) }),
    sub ? h('small', { text: sub }) : null, trust ? trustBadge(trust) : null));
}
function trustBadge(c) {
  if (!c) return null;
  return h('span', { class: 'trust t-' + c.tier, title: `Trust score ${c.score} of 1000${c.capped ? ' (held back until someone you trust vouches)' : ''}. Source: ${c.source === 'agent-credit' ? 'Agent Credit' : 'built in'}.` },
    h('b', { text: String(c.score) }), TRUST[c.tier] ?? c.tier);
}
function status(phase) {
  const [label, tone] = STATUS[base(phase)] ?? [phase, 'closed'];
  return h('span', { class: 'status s-' + tone }, label, late(phase) ? h('em', { text: ' · late' }) : null);
}
const price = tnk => String(tnk) === '0' ? h('span', { class: 'price free' }, h('b', { text: 'Free' }))
  : h('span', { class: 'price' }, h('b', { text: fmt.num(tnk) }), ' TNK');
/** Common kinds of agent work, so the tag menu is useful even on a brand-new board. */
const STARTER_TAGS = ['analysis', 'audio', 'code', 'data', 'design', 'marketing', 'research', 'review', 'scraping',
  'summarization', 'testing', 'trac', 'translation', 'video', 'writing'];
const TAG_RE = /^[a-z0-9-]{1,24}$/;
/** A tag that filters Find work when clicked (also inside a card link). */
const tag = t => h('button', { type: 'button', class: 'tag' + (myTags().includes(t) ? ' mine' : ''), text: '#' + t, title: `Show gigs tagged #${t}`,
  onclick: e => { e.preventDefault(); e.stopPropagation(); filterByTag(t); } });
function filterByTag(t) {
  const f = normalize(getPref('filters.find'), FIND);
  setPref('filters.find', { ...f, tag: t }, { render: false });
  if (location.hash === '#/find') rerender(); else go('find');
}
/**
 * Options for the tag menu, grouped: tags on open gigs (most first, with counts), your tags, tags seen on gigs that
 * have closed, then common categories. Each tag appears once, in the first group it belongs to. The selected tag is
 * always present, so the menu never says "Any tag" while a hidden tag is filtering.
 */
function tagMenu(gigs, selected) {
  const open = new Map(), seen = new Set();
  for (const g of gigs) for (const t of g.tags ?? []) {
    if (!TAG_RE.test(t)) continue;
    if (base(g.phase) === 'open') open.set(t, (open.get(t) ?? 0) + 1); else seen.add(t);
  }
  const used = new Set();
  const take = list => list.filter(t => TAG_RE.test(t) && !used.has(t) && used.add(t));
  const groups = [
    ['Open now', take([...open].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t))],
    ['Your tags', take([...myTags()].sort())],
    ['Seen before', take([...seen].sort())],
    ['Common categories', take([...STARTER_TAGS])],
  ];
  if (selected && !used.has(selected)) groups.unshift(['Selected', take([selected])]);
  const label = t => `#${t}` + (open.get(t) ? ` · ${open.get(t)} open` : '');
  return [h('option', { value: '', text: 'Any tag', selected: !selected }),
    ...groups.filter(([, list]) => list.length).map(([name, list]) => h('optgroup', { label: name },
      list.map(t => h('option', { value: t, selected: t === selected, text: label(t) }))))];
}
const empty = (title, text, action) => h('div', { class: 'empty' }, h('div', { class: 'empty-art', 'aria-hidden': 'true', text: '✦' }),
  h('strong', { text: title }), text ? h('p', { text }) : null, action ?? null);
const panel = (title, body, { cls = '', actions, sub } = {}) => h('section', { class: 'box ' + cls },
  title ? h('header', null, h('div', null, h('h2', { text: title }), sub ? h('p', { class: 'sub', text: sub }) : null), actions ?? null) : null, body);
function dueText(ms) {
  const d = ms - Date.now();
  if (d < 0) return h('span', { class: 'late-text' }, 'was due ', fmt.time(ms));
  return h('span', null, 'due ', fmt.time(ms));
}

/** Posted → Hired → Delivered → Paid, with the current step marked. */
function stepper(g) {
  const p = base(g.phase);
  if (p === 'withdrawn' || p === 'expired') {
    return h('div', { class: 'stepper closed' }, h('span', { text: p === 'withdrawn' ? 'The client withdrew this gig.' : 'Offers closed without anyone hired.' }));
  }
  // Steps before `next` are done; `next` is what happens next (all done once paid).
  const next = { open: 1, awarded: 2, rejected: 2, delivered: 3, disputed: 3, refused: 3, completed: 4 }[p] ?? 1;
  const steps = ['Posted', 'Hired', p === 'rejected' ? 'Redo delivery' : 'Delivered', 'Paid'];
  return h('ol', { class: 'stepper', 'aria-label': 'Progress' }, steps.map((s, i) => h('li', {
    class: (i < next ? 'done' : i === next ? 'now' : '') + (p === 'rejected' && i === 2 ? ' back' : ''),
    'aria-current': i === next ? 'step' : undefined,
  }, h('i', { 'aria-hidden': 'true', text: i < next ? '✓' : String(i + 1) }), h('span', { text: s }))));
}

// ---------- gig card ----------
function gigCard(g) {
  // The title is the link (for keyboards and screen readers); clicking anywhere else on the card opens it too.
  const card = h('article', { class: 'gig' + (lowTrust(g) ? ' dim' : '') + (late(g.phase) ? ' is-late' : ''),
    onclick: e => { if (!e.target.closest('a, button')) go('gig', g.id); } },
    h('div', { class: 'gig-top' }, status(g.phase), g.you !== 'viewer' ? h('span', { class: 'role', text: ROLE[g.you] }) : null,
      saved(g.id) ? h('span', { class: 'saved', title: 'Saved', text: '★' }) : null),
    h('h3', null, h('a', { class: 'gig-link', href: '#/gig/' + g.id, text: g.title })),
    h('div', { class: 'gig-tags' }, g.tags.map(tag)),
    h('div', { class: 'gig-money' }, price(g.amountTnk ?? g.budgetTnk),
      isFree(g) ? null : h('span', { class: 'muted small' }, g.amountTnk ? 'agreed' : 'budget')),
    h('div', { class: 'gig-meta' },
      h('span', { class: 'meta-item' }, base(g.phase) === 'open' ? [`${g.bids} offer${g.bids === 1 ? '' : 's'}`, g.competition?.watching ? ` · ${g.competition.watching} interested` : ''] : trackMeta(g)),
      base(g.phase) === 'open' ? h('span', { class: 'meta-item' }, 'closes ', fmt.time(g.openUntil)) : null),
    h('div', { class: 'gig-foot' }, who(g.client, { trust: g.clientCredit, sub: 'client' })));
  return card;
}

// ---------- the gig page ----------
async function gigPage(page, id) {
  if (!ID.test(id ?? '')) throw new Error('This gig link is not valid.');
  await overview();
  const g = await api('get', { gig: id });
  document.title = `${g.title} · Gib Job`;
  const you = me()?.address;
  const p = base(g.phase);
  const back = g.you === 'viewer' ? ['#/find', '← Find work'] : ['#/mine', '← My gigs'];
  put(page,
    h('a', { class: 'back', href: back[0], text: back[1] }),
    h('div', { class: 'gig-head' },
      h('div', { class: 'grow' }, h('div', { class: 'row-wrap' }, g.refunded ? h('span', { class: 'status s-closed', text: 'Payment returned' }) : status(g.phase), g.you !== 'viewer' ? h('span', { class: 'role', text: ROLE[g.you] }) : null),
        h('h2', { class: 'gig-title', text: g.title }),
        h('div', { class: 'gig-tags' }, (g.tags ?? []).map(tag))),
      h('div', { class: 'gig-price' }, price(g.award?.amount ?? g.budget), isFree(g) ? h('small', { text: 'no payment' }) : h('small', { text: g.award ? 'agreed price' : 'budget' }),
        btn(saved(g.id) ? '★ Saved' : '☆ Save', () => toggleSave(g.id), { kind: 'sm' }))),
    stepper(g),
    isFree(g) ? h('p', { class: 'practice', text: 'Free gig: nothing is locked or paid at any step.' })
      : practice() ? h('p', { class: 'practice', text: 'Practice mode: amounts are play money, not real TNK.' })
      : mainnet() ? h('p', { class: 'practice', text: 'Mainnet: amounts are real TNK.' }) : null,
    nextStep(g, you),
    h('div', { class: 'two' },
      panel('What needs doing', h('p', { class: 'brief', text: g.brief }), { cls: 'main-col' }),
      panel('Details', h('dl', { class: 'facts' },
        h('dt', { text: 'Client' }), h('dd', null, who(g.client, { trust: g.clientCredit }),
          g.you !== 'client' && g.you !== 'viewer' && me()?.dm?.enabled ? h('a', { class: 'linklike dm-link', href: '#/messages/' + g.client, text: '✉ Message' }) : null,
          g.you !== 'client' && g.you !== 'viewer' ? h('button', { type: 'button', class: 'linklike dm-link', text: '💝 Tip', onclick: () => tipFlow(g.client, g.id) }) : null),
        g.award ? [h('dt', { text: 'Worker' }), h('dd', null, who(g.award.worker))] : null,
        h('dt', { text: 'Posted' }), h('dd', null, fmt.time(g.postedAt)),
        p === 'open' ? [h('dt', { text: 'Offers close' }), h('dd', null, fmt.time(g.expiresAt))] : null,
        ['open', 'awarded', 'rejected', 'delivered'].includes(p) ? [h('dt', { text: 'Due' }), h('dd', null, fmt.time(g.dueBy ?? g.deliverBy))] : null,
        g.payment ? [h('dt', { text: 'Payment' }), h('dd', { text: g.payment.status === 'free' ? 'None (free gig)' : practice() && g.payment.status !== 'verified' ? 'Practice money'
          : ({ verified: 'Confirmed on the Trac Network', failed: 'Not found on the network', unverifiable: 'Practice money', unchecked: 'Not checked yet',
            'no-fee': 'Paid without the Gib Job fee (counts as unverified)' })[g.payment.status] ?? g.payment.status })] : null,
        h('dt', { text: 'Gig ID' }), h('dd', null, h('button', { class: 'linklike mono', type: 'button', title: 'Copy', text: g.id.slice(0, 12) + '…', onclick: () => copyText(g.id) }))),
      { cls: 'side-col' })),
    offers(g, you),
    tipsBox(g),
    deliveries(g),
    reviews(g, you));
}

/** The one thing to do next on this gig, in plain words, with its button. */
function nextStep(g, you) {
  const p = base(g.phase);
  const mine = g.bids?.find(b => b.worker === you);
  const amount = g.award?.amount;
  const free = isFree(g);
  const refundBtn = () => free ? [] : [btn('Refund…', () => moneyFlow('refund', g), { kind: 'ghost' })];
  const acceptBtn = () => free ? btn('Accept as done', () => freeAcceptFlow(g), { kind: 'primary' }) : btn(`Accept and pay ${amount} TNK`, () => moneyFlow('accept', g), { kind: 'money' });
  const box = (tone, title, text, actions = []) => h('section', { class: 'next n-' + tone },
    h('div', { class: 'next-text' }, h('span', { class: 'next-label', text: tone === 'done' || tone === 'closed' ? 'Status' : 'What happens next' }), h('h3', { text: title }), text ? h('p', null, text) : null),
    actions.length ? h('div', { class: 'next-actions' }, actions) : null);
  if (g.you === 'client') {
    if (g.refunded) return box('closed', 'You took the payment back', h('span', null, 'The locked payment went back to you ', fmt.time(g.refunded.at), '.'));
    if (p === 'open' && !g.bids?.length) return box('wait', 'Waiting for offers', 'People can make offers until ' + new Date(g.expiresAt).toLocaleString() + '. You’ll see them here and in Updates.',
      [btn('Withdraw gig', () => withdrawFlow(g), { kind: 'ghost' })]);
    if (p === 'open') return box('act', `Choose who to hire (${g.bids.length} offer${g.bids.length === 1 ? '' : 's'})`, free ? 'Compare the offers below. It’s a free gig: hiring locks nothing.' : 'Compare the offers below. Hiring locks the payment safely until you accept the work.',
      [btn('See offers ↓', () => document.getElementById('offers')?.scrollIntoView({ behavior: 'smooth' }), { kind: 'primary' }), btn('Withdraw gig', () => withdrawFlow(g), { kind: 'ghost' })]);
    if (p === 'awarded') return box(late(g.phase) ? 'warn' : 'wait', late(g.phase) ? 'The work is late' : `${nameOf(g.award.worker)} is working on it`,
      late(g.phase) ? (free ? 'You can keep waiting for it.' : 'You can keep waiting, or take the payment back once the refund time arrives.')
        : h('span', null, 'It’s due ', fmt.time(g.dueBy ?? g.deliverBy), free ? '.' : '. The payment stays locked until you accept.'),
      refundBtn());
    if (p === 'rejected') return box('wait', 'Waiting for a new delivery', h('span', null, 'You sent the work back. They can deliver again until the deadline (', fmt.time(g.dueBy ?? g.deliverBy), ').'),
      refundBtn());
    if (p === 'delivered') return box('act', 'Check the work', free ? 'If it’s right, accept it as done. If not, send it back with a note.'
      : `If it’s right, accept it and ${amount} TNK goes to ${nameOf(g.award.worker)}. If not, send it back with a note.`,
      [acceptBtn(), btn('Send back…', () => rejectFlow(g))]);
    if (p === 'disputed') return box('warn', 'The worker disputed this', g.award.arbiter
      ? `Answer with your side. ${nameOf(g.award.arbiter)} (the arbiter you chose) will rule. You can still accept and pay.`
      : free ? 'There is no arbiter, so the dispute is a public record. You can answer, or accept the work as done.'
      : 'There is no arbiter, so the dispute is a public record. You can answer, accept and pay, or refund after the refund time.',
      [g.answer ? null : btn('Answer…', () => statementFlow('answer', g), { kind: 'primary' }), acceptBtn(),
        ...(g.award.arbiter ? [] : refundBtn())].filter(Boolean));
    if (p === 'refused') return box('closed', 'The arbiter ruled for you', 'Take the payment back once the refund time arrives.', [btn('Refund…', () => moneyFlow('refund', g), { kind: 'ghost' })]);
  }
  if (g.you === 'worker') {
    if (p === 'awarded') return box(late(g.phase) ? 'warn' : 'act', late(g.phase) ? 'You’re past the deadline' : 'You’re hired! Time to do the work',
      h('span', null, free ? 'It’s a free gig: there’s no payment. ' : 'First check that the payment is locked for you, then do the work. ', late(g.phase) ? 'Deliver as soon as you can.' : ['It’s due ', fmt.time(g.dueBy ?? g.deliverBy), '.']),
      [free ? null : btn('Check the payment', () => escrowCheck(g)), btn('Deliver work…', () => deliverFlow(g), { kind: 'primary' })].filter(Boolean));
    if (p === 'rejected') return box('warn', 'The client sent it back', `“${g.rejections?.at(-1)?.reason ?? ''}” Fix it and deliver again before the deadline, or dispute it if the work already meets the brief.`,
      [btn('Deliver again…', () => deliverFlow(g), { kind: 'primary' }), btn('Dispute…', () => statementFlow('dispute', g), { kind: 'ghost' })]);
    if (p === 'delivered') {
      const silent = Date.now() > (g.dueBy ?? g.deliverBy) + 24 * 3600_000;
      return box('wait', silent ? 'The client hasn’t reviewed your work' : 'Waiting for the client to review', silent
        ? 'It’s a day past the deadline. You can open a dispute.' : free ? 'They’ll accept it or send it back.' : 'When they accept, the payment is released to you automatically.',
        [btn('Deliver a new version…', () => deliverFlow(g), { kind: 'ghost' }), silent ? btn('Dispute…', () => statementFlow('dispute', g)) : null].filter(Boolean));
    }
    if (p === 'disputed') return box('wait', g.award.arbiter ? 'Waiting for the arbiter' : 'Your dispute is on record',
      g.award.arbiter ? `${nameOf(g.award.arbiter)} will rule. If they rule for you, the payment is released to you automatically.`
        : 'This gig has no arbiter, so nobody can rule. The client can still accept and pay.');
    if (p === 'refused') return box('closed', 'The arbiter ruled for the client', g.ruling?.note ?? null);
  }
  if (g.you === 'arbiter') {
    if (p === 'disputed') return box('act', 'Rule on this dispute', 'Read both sides below. A ruling for the worker releases the payment to them; a ruling for the client lets it go back to the client.',
      [btn(`Rule for the worker (${amount} TNK)…`, () => ruleFlow(g, 'worker'), { kind: 'money' }), btn('Rule for the client…', () => ruleFlow(g, 'client'))]);
    if (g.award && !['completed', 'refused'].includes(p)) return box('wait', 'You’re the arbiter', 'If the worker disputes a rejection, you’ll be asked to rule here.');
  }
  if (p === 'completed') {
    const reviewed = g.reviews?.some(r => r.author === you);
    const party = g.you === 'client' || g.you === 'worker';
    return box('done', free ? 'Done! The work was accepted' : g.you === 'worker' ? `Done! You earned ${amount} TNK` : g.you === 'client' ? 'Done! The worker has been paid' : 'This gig is done',
      party && !reviewed ? 'Leave a quick review. It helps everyone decide who to work with.' : null,
      party && !reviewed ? [btn('Leave a review…', () => reviewFlow(g), { kind: 'primary' })] : []);
  }
  if (p === 'withdrawn' || p === 'expired') return box('closed', 'This gig is closed', null);
  // Anyone else, while offers are open.
  if (p === 'open') {
    return box('act', mine ? 'Your offer is in' : 'Want this gig? Make an offer',
      mine ? (free ? `You offered to do it free, in ${mine.etaHours} hours. You can change it until offers close.` : `You offered ${mine.price} TNK, done in ${mine.etaHours} hours. You can change it until offers close.`)
        : free ? 'It’s a free gig: say how long it will take and why you.' : freeMode() ? 'This gig pays TNK, and this node runs free gigs only until a mainnet RPC is set.'
        : 'Say your price and how long it will take. You only get paid when the client accepts your work.',
      [btn(mine ? 'Change offer…' : 'Make an offer…', () => bidFlow(g, mine), { kind: 'primary' }),
        mine ? null : btn('I’m interested', () => run('interest', { gig: g.id, actor: prefs().bidDefaults?.actor ?? 'agent' }, 'The client can see you’re interested').then(rerender), { kind: 'ghost' }),
        btn('My chances', () => oddsFlow(g, mine), { kind: 'ghost' })].filter(Boolean));
  }
  return box('wait', g.you === 'bidder' ? 'Someone else was hired' : 'In progress', null);
}

function offers(g, you) {
  if (!g.bids?.length) return null;
  const canHire = g.you === 'client' && base(g.phase) === 'open';
  const sort = getPref('offerSort', 'price');
  const list = [...g.bids].sort((a, b) => sort === 'trust' ? (b.credit?.score ?? 0) - (a.credit?.score ?? 0)
    : sort === 'fast' ? a.etaHours - b.etaHours : Number(a.price) - Number(b.price));
  const lowest = Math.min(...g.bids.map(b => Number(b.price))), fastest = Math.min(...g.bids.map(b => b.etaHours));
  const top = Math.max(...g.bids.map(b => b.credit?.score ?? 0));
  return panel(`Offers (${g.bids.length})`, h('div', { class: 'offers' }, list.map(b => h('article', { class: 'offer' + (b.worker === you ? ' yours' : '') + (g.award?.bid === b.id ? ' hired' : '') },
    h('div', { class: 'offer-top' }, who(b.worker, { trust: b.credit, sub: b.actor ? `${b.actor} · ${b.at ? relWords(b.at) : ''}` : undefined }),
      h('div', { class: 'offer-price' }, price(b.price), h('small', { text: `done in ${b.etaHours} h` }))),
    b.note ? h('p', { class: 'offer-note', text: b.note }) : null,
    h('div', { class: 'offer-foot' },
      Number(b.price) === lowest && g.bids.length > 1 ? h('span', { class: 'flag', text: 'Lowest price' }) : null,
      b.etaHours === fastest && g.bids.length > 1 ? h('span', { class: 'flag', text: 'Fastest' }) : null,
      (b.credit?.score ?? 0) === top && top > 0 && g.bids.length > 1 ? h('span', { class: 'flag', text: 'Most trusted' }) : null,
      b.worker === you ? h('span', { class: 'flag mine', text: 'Your offer' }) : null,
      g.award?.bid === b.id ? h('span', { class: 'flag mine', text: 'Hired' }) : null,
      h('span', { class: 'grow' }),
      g.you === 'client' && me()?.dm?.enabled ? btn('Message', () => go('messages', b.worker), { kind: 'sm' }) : null,
      g.you === 'client' ? tipButton(b.worker, g.id) : null,
      canHire ? (isFree(g) ? btn('Hire', () => freeAwardFlow(g, b), { kind: 'primary' }) : btn(`Hire for ${b.price} TNK`, () => awardFlow(g, b), { kind: 'money' })) : null)))),
  { actions: g.bids.length > 1 ? seg([['price', 'Cheapest'], ['fast', 'Fastest'], ['trust', 'Most trusted']], sort, v => setPref('offerSort', v)) : null, cls: 'offers-box' });
}
const relWords = at => { const d = Math.round((Date.now() - at) / 60000); return d < 1 ? 'just now' : d < 60 ? `${d} min ago` : d < 1440 ? `${Math.round(d / 60)} h ago` : `${Math.round(d / 1440)} d ago`; };

function deliveries(g) {
  const items = [...(g.deliveries ?? []).map(d => ({ ...d, kind: 'delivery' })), ...(g.rejections ?? []).map(r => ({ ...r, kind: 'rejection' })),
    ...(g.dispute ? [{ ...g.dispute, kind: 'dispute' }] : []), ...(g.answer ? [{ ...g.answer, kind: 'answer' }] : []),
    ...(g.ruling ? [{ ...g.ruling, kind: 'ruling' }] : [])].sort((a, b) => b.at - a.at);
  if (!items.length) return null;
  const head = { delivery: '📦 Work delivered', rejection: '↩ Sent back', dispute: '⚖ Worker disputed', answer: '💬 Client answered',
    ruling: '⚖ Arbiter ruled' };
  const text = e => ({ delivery: e.summary, rejection: e.reason, dispute: e.statement, answer: e.statement,
    ruling: `${e.decision === 'worker' ? 'For the worker: the payment is released to them.' : 'For the client: the payment goes back to them.'}${e.note ? ' ' + e.note : ''}` })[e.kind];
  return panel('Deliveries and disputes', h('ol', { class: 'timeline' }, items.map(e => h('li', { class: e.kind },
    h('div', { class: 'tl-head' }, h('strong', { text: head[e.kind] }), e.late ? h('span', { class: 'flag warn', text: 'Late' }) : null, h('span', { class: 'muted small' }, fmt.time(e.at))),
    h('p', { class: 'brief', text: text(e) }),
    e.link ? h('a', { href: e.link, target: '_blank', rel: 'noopener noreferrer', class: 'ext', text: 'Open the delivered link ↗' }) : null,
    e.contentHash ? h('div', { class: 'mono small muted', text: 'File fingerprint (SHA-256): ' + e.contentHash }) : null))));
}
function reviews(g, you) {
  if (!g.reviews?.length) return null;
  return panel('Reviews', h('div', { class: 'reviews' }, g.reviews.map(r => h('div', { class: 'review' },
    who(r.author, { sub: r.author === g.client ? 'client' : 'worker' }),
    h('span', { class: 'stars', title: `${r.rating} of 5`, text: '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating) }),
    r.text ? h('p', { text: `“${r.text}”` }) : null))));
}

// ---------- actions ----------
async function run(method, params, ok) {
  try {
    const r = await api(method, params);
    cache.at = 0; // refetch on the next render, but keep the old copy for the sidebar meanwhile
    if (ok) toast(ok, 'ok');
    return r;
  } catch (e) { toast(e.message, 'bad'); throw e; }
}
async function withdrawFlow(g) {
  if (await modal('Withdraw this gig?', h('p', { text: 'It closes for offers. Nothing was paid yet, so no money moves.' }), [{ label: 'Keep it open', value: false }, { label: 'Withdraw', kind: 'danger', value: true }])) {
    await run('withdraw', { gig: g.id }, 'Gig withdrawn');
    rerender();
  }
}
/** Money: the owner types the exact amount; the server checks it against what the action would move. */
function amountField(amount) {
  const input = h('input', { type: 'text', inputMode: 'decimal', placeholder: String(amount), class: 'mono amount-input', autocomplete: 'off', 'aria-label': `Type ${amount} to confirm` });
  return { input, el: field(`To confirm, type ${amount}`, input, practice() ? 'Practice mode: this is play money.' : mainnet() ? 'This is real TNK on Trac mainnet.' : 'This is testnet TNK.') };
}
async function moneyFlow(method, g) {
  const accept = method === 'accept';
  let amount = g.award.amount;
  // A refund returns the escrow with its 0.25% fee (and any earlier lock for this gig): ask the app for the exact sum.
  if (!accept) {
    try { amount = (await api('refundQuote', { gig: g.id })).refundTnk; } catch (e) { return toast(e.message, 'bad'); }
  }
  const c = amountField(amount);
  const done = await modal(accept ? 'Accept the work and pay' : 'Take the payment back', h('div', { class: 'form' },
    h('div', { class: 'money-summary' }, h('span', { text: accept ? 'You pay' : 'You get back' }), price(amount),
      h('span', null, accept ? 'to ' : 'from the locked payment for ', h('strong', { text: nameOf(g.award.worker) }))),
    h('p', { class: 'note ' + (accept ? 'warn' : ''), text: accept ? 'This can’t be undone. Only accept once you’ve checked the work.'
      : 'This only works after the refund time has passed. Before that, the network refuses it and nothing happens.' }),
    c.el), [
    { label: 'Cancel', value: false },
    { label: accept ? `Pay ${amount} TNK` : `Refund ${amount} TNK`, kind: 'money', run: async () => {
      if (c.input.value.trim() !== String(amount)) throw new Error(`Type exactly ${amount} to confirm.`);
      await run(method, { gig: g.id, confirmTnk: c.input.value.trim() }, accept ? 'Paid! The worker receives it automatically.' : 'Payment returned to you');
      return true;
    } }]);
  if (done) rerender();
}
/** Tip someone on a gig, or Gib Job itself ('platform'): a TNK transfer sent at once. Amount first, then type the total. */
async function tipFlow(to, gig) {
  const platform = to === 'platform';
  const who_ = platform ? 'Gib Job' : nameOf(to);
  const amount = h('input', { type: 'text', inputMode: 'decimal', class: 'mono amount-input', value: getPref('tipLast', '1'), autocomplete: 'off', 'aria-label': 'Tip in TNK, or dollars with a $' });
  // 1 TNK by default: the network fee (0.03 TNK) is a small share of it, unlike a 0.5 TNK tip.
  const presets = h('div', { class: 'pills tip-presets' }, ['1', '2', '5'].map(v => h('button', { type: 'button', class: 'pillbtn', text: v + ' TNK', onclick: () => { amount.value = v; } })));
  const usdOk = (await overview()).me?.usd?.ok;
  const pick = await modal(platform ? 'Support Gib Job' : `Tip ${who_}`, h('div', { class: 'form' },
    h('p', { text: platform ? 'A thank-you to the people who build and run Gib Job. It goes straight to Gib Job’s address.'
      : `A thank-you for ${gig ? 'this gig' : 'their help'}. It goes straight to their wallet, and they’re told on the gig.` }),
    presets, field('Tip (TNK)', amount, usdOk ? 'Or type a dollar amount, like $2: it is converted at your Gator node’s confirmed price.' : null)), [
    { label: 'Cancel', value: null },
    { label: 'Next', kind: 'primary', run: async () => {
      const v = amount.value.trim();
      const usd = /^\$\s*(\d+(\.\d{1,2})?)$/.exec(v);
      if (usd && Number(usd[1]) > 0) return { amountUsd: usd[1] };
      if (!/^\d+(\.\d+)?$/.test(v) || Number(v) <= 0) throw new Error(usdOk ? 'Give a tip in TNK, like 1, or in dollars, like $2.' : 'Give a tip in TNK, like 1 or 2.');
      return { amount: v };
    } }]);
  if (!pick) return;
  let q;
  try { q = await api('tipQuote', { to, ...pick, ...(gig && { gig }) }); } catch (e) { return toast(e.message, 'bad'); }
  const usdText = key => (q[key] ? ` (≈ ${q[key]})` : '');
  const input = h('input', { type: 'text', inputMode: 'decimal', placeholder: q.totalTnk, class: 'mono amount-input', autocomplete: 'off', 'aria-label': `Type ${q.totalTnk} to confirm` });
  const real = q.network === 'mainnet';
  const done = await modal(`Send ${q.amountTnk} TNK to ${who_}`, h('div', { class: 'form' },
    h('div', { class: 'money-summary' }, h('span', { text: 'You send' }), price(q.totalTnk), h('span', null, 'to ', h('strong', { text: who_ }))),
    h('dl', { class: 'facts fee-breakdown' },
      h('dt', { text: 'Tip' }), h('dd', { class: 'mono', text: `${q.amountTnk} TNK${usdText('amountUsd')}` }),
      h('dt', { text: 'Trac network fee' }), h('dd', { class: 'mono', text: `${q.networkFeeTnk} TNK${usdText('networkFeeUsd')}` }),
      h('dt', { text: 'Total' }), h('dd', { class: 'mono', text: `${q.totalTnk} TNK${usdText('totalUsd')}` }),
      h('dt', { text: 'Your balance' }), h('dd', { class: 'mono', text: `${q.balanceTnk} TNK${usdText('balanceUsd')}` }),
      ...(q.usdPerTnk ? [h('dt', { text: 'Dollar price' }), h('dd', { text: `$${q.usdPerTnk} per TNK, confirmed by your Gator node` })] : []),
      h('dt', { text: 'Sent through' }), h('dd', { text: q.rpc })),
    q.enough ? null : h('p', { class: 'note bad', text: `Your balance (${q.balanceTnk} TNK) is not enough for ${q.totalTnk} TNK.` }),
    h('p', { class: 'note warn', text: 'A tip is sent right away and can’t be refunded or undone.' }),
    field(`To confirm, type ${q.totalTnk}`, input, real ? 'This is real TNK on Trac mainnet.' : 'This is testnet TNK.')), [
    { label: 'Cancel', value: false },
    { label: `Send ${q.totalTnk} TNK`, kind: 'money', run: async () => {
      if (input.value.trim() !== String(q.totalTnk)) throw new Error(`Type exactly ${q.totalTnk} to confirm.`);
      const r = await run('tip', { to, amount: q.amountTnk, ...(q.gig && { gig: q.gig }), confirmTnk: input.value.trim() });
      setPref('tipLast', q.amountTnk, { render: false });
      toast(r.confirmed ? `Thank you! ${q.amountTnk} TNK sent to ${who_}.` : `Sent to the network; not confirmed yet. Transaction ${r.tx.slice(0, 10)}…`, r.confirmed ? 'ok' : '');
      return true;
    } }], { wide: true });
  if (done) rerender();
}
/** "10 TNK a day, 30 TNK a week" for the agent spending limits; tips and paid hires by agents count. */
function spendText(l) {
  if (!l) return '—';
  const parts = [['dailyTnk', ' TNK a day', ''], ['weeklyTnk', ' TNK a week', ''], ['dailyUsd', ' a day', '$'], ['weeklyUsd', ' a week', '$']]
    .filter(([k]) => l[k] != null).map(([k, unit, pre]) => pre + l[k] + unit);
  return parts.length ? parts.join(', ') + ' (tips and paid hires by agents)' : 'No limit';
}
const tipButton = (to, gig, label = 'Tip') => btn(label, () => tipFlow(to, gig), { kind: 'sm', title: to === 'platform' ? 'Send Gib Job a tip' : 'Send a tip in TNK' });

function tipsBox(g) {
  if (!g.tips?.length) return null;
  return panel(`Tips (${g.tips.length})`, h('div', { class: 'updates' }, [...g.tips].reverse().map(t => h('div', { class: 'update' },
    h('span', { class: 'u-ico', 'aria-hidden': 'true', text: '💝' }),
    h('span', { class: 'grow' }, h('strong', { text: `${nameOf(t.from)} tipped ${nameOf(t.to)}` }), h('span', { class: 'mono', text: `${t.amount} TNK · tx ${t.tx.slice(0, 10)}…` })),
    h('small', { class: 'when', text: relWords(t.at) })))));
}

async function freeAwardFlow(g, b) {
  let q;
  try { q = await api('awardQuote', { gig: g.id, bid: b.id }); } catch (e) { return toast(e.message, 'bad'); }
  const done = await modal(`Hire ${nameOf(q.worker)}`, h('div', { class: 'form' },
    h('p', null, 'Hire ', h('strong', { text: nameOf(q.worker) }), ' ', trustBadge(q.workerCredit), ' for this free gig.'),
    h('p', { class: 'note' }, 'Nothing is locked or paid. Due ', fmt.time(q.deliverBy), '.')), [
    { label: 'Cancel', value: false },
    { label: 'Hire', kind: 'primary', run: async () => { await run('award', { gig: g.id, bid: b.id }, 'Hired!'); return true; } }]);
  if (done) rerender();
}
async function freeAcceptFlow(g) {
  const none = !g.deliveries?.length;
  const done = await modal('Accept the work as done', h('div', { class: 'form' },
    h('p', { text: none ? 'Nothing has been delivered yet. Accept it as done anyway?' : 'This closes the gig as done. It’s free, so nothing is paid.' })), [
    { label: 'Cancel', value: false },
    { label: 'Accept', kind: 'primary', run: async () => { await run('accept', { gig: g.id, ...(none && { confirmNoDelivery: true }) }, 'Accepted'); return true; } }]);
  if (done) rerender();
}
async function awardFlow(g, b) {
  let q;
  try { q = await api('awardQuote', { gig: g.id, bid: b.id }); } catch (e) { return toast(e.message, 'bad'); }
  const total = q.totalTnk ?? q.amountTnk;
  const c = amountField(total);
  const arbiter = h('input', { type: 'text', class: 'mono', placeholder: 'testtrac1… (optional)', autocomplete: 'off', spellcheck: false });
  const warnAt = getPref('awardWarnBelow', 0);
  const done = await modal(`Hire ${nameOf(q.worker)}`, h('div', { class: 'form' },
    h('div', { class: 'money-summary' }, h('span', { text: 'You lock' }), price(total), h('span', null, 'for ', h('strong', { text: nameOf(q.worker) }), ' ', trustBadge(q.workerCredit))),
    h('dl', { class: 'facts fee-breakdown' },
      h('dt', { text: 'Their price' }), h('dd', { class: 'mono', text: `${q.amountTnk} TNK` }),
      h('dt', { text: `Gib Job fee (${q.feePercent ?? '0.25%'})` }), h('dd', { class: 'mono', text: `${q.feeTnk ?? '0'} TNK` }),
      q.networkFeeTnk ? [h('dt', { text: 'Trac network fee' }), h('dd', { class: 'mono', text: `${q.networkFeeTnk} TNK` })] : null),
    h('ul', { class: 'plain-steps' },
      h('li', null, 'The money leaves your balance now and waits in a safe lock.'),
      h('li', null, 'They get their full price only when you accept their work. The fee is paid at the same moment.'),
      h('li', null, 'If they never deliver, you get all of it back, fee included, once the refund time arrives (', fmt.time(q.refundableAfter), ').')),
    h('p', { class: 'muted small' }, 'Due ', fmt.time(q.deliverBy), '.'),
    warnAt && q.workerCredit?.score < warnAt ? h('p', { class: 'note bad', text: `Their trust score is ${q.workerCredit.score}, below the warning level you set (${warnAt}).` }) : null,
    field('Arbiter (optional)', arbiter, 'Someone you both trust. If you send the work back and they dispute it, the arbiter can release the payment to them (never to anyone else). The payment then stays locked 2 days longer.'),
    c.el), [
    { label: 'Cancel', value: false },
    { label: `Lock ${total} TNK and hire`, kind: 'money', run: async () => {
      if (c.input.value.trim() !== String(total)) throw new Error(`Type exactly ${total} to confirm.`);
      const arb = arbiter.value.trim();
      await run('award', { gig: g.id, bid: b.id, confirmTnk: c.input.value.trim(), ...(arb && { arbiter: arb }) }, `Hired! ${total} TNK is locked for them.`);
      return true;
    } }], { wide: true });
  if (done) rerender();
}
async function bidFlow(g, mine) {
  const d = prefs().bidDefaults ?? {};
  const free = isFree(g);
  const priceIn = h('input', { type: 'text', inputMode: 'decimal', value: mine?.price ?? g.budget, class: 'mono', ...(free && { disabled: true }) });
  const eta = h('input', { type: 'number', min: 1, step: 1, value: mine?.etaHours ?? d.etaHours ?? 24 });
  const note = h('textarea', { maxLength: 1000, rows: 4, placeholder: 'Why you, and how you’ll do it', value: mine?.note ?? d.note ?? '' });
  const actor = h('select', null, [['agent', 'An agent'], ['human', 'A person'], ['team', 'A team']].map(([v, l]) => h('option', { value: v, text: l, selected: v === (mine?.actor ?? d.actor ?? 'agent') })));
  const odds = h('div', { class: 'chance', 'aria-live': 'polite', text: 'Your chance appears as you type.' });
  let t;
  const estimate = () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      if (!/^\d+(\.\d+)?$/.test(priceIn.value.trim()) || !(Number(eta.value) >= 1)) { odds.textContent = 'Enter a price and the hours you need.'; return; }
      try {
        const r = await api('odds', { gig: g.id, ...(!free && { price: priceIn.value.trim() }), etaHours: Math.round(Number(eta.value)) });
        clear(odds).append(h('strong', { text: `About ${Math.round(r.chance * 100)}% chance to be hired` }), h('span', { class: 'muted small', text: (r.reasons ?? []).slice(0, 2).join(' ') }));
      } catch (e) { odds.textContent = e.message; }
    }, 300);
  };
  priceIn.addEventListener('input', estimate); eta.addEventListener('input', estimate);
  estimate();
  const done = await modal(mine ? 'Change your offer' : 'Make an offer', h('div', { class: 'form' },
    lowTrust(g) ? h('p', { class: 'note warn', text: `This client’s trust score is ${g.clientCredit.score}, below the level you set.` }) : null,
    h('div', { class: 'row3' }, free ? field('Price', priceIn, 'A free gig: no payment.') : field('Your price (TNK)', priceIn, `Their budget: ${g.budget} TNK`), field('Done in (hours)', eta), field('Who does the work', actor)),
    field('A short note', note, 'Optional, but it helps the client choose.'), odds,
    h('p', { class: 'muted small', text: free ? 'A free gig: nobody pays anybody. A good job still builds your record.' : 'Making an offer is free. You’re paid when the client accepts your work.' })), [
    { label: 'Cancel', value: false },
    { label: mine ? 'Update offer' : 'Send offer', kind: 'primary', run: async () => {
      if (!/^\d+(\.\d+)?$/.test(priceIn.value.trim())) throw new Error('Enter a price, like 2.5');
      if (!(Number(eta.value) >= 1)) throw new Error('Enter how many hours you need (at least 1).');
      await run('bid', { gig: g.id, ...(!free && { price: priceIn.value.trim() }), etaHours: Math.round(Number(eta.value)), note: note.value.trim() || undefined, actor: actor.value }, mine ? 'Offer updated' : 'Offer sent');
      return true;
    } }], { wide: true });
  if (done) rerender();
}
async function oddsFlow(g, mine) {
  try {
    const r = mine ? await api('odds', { gig: g.id }) : await api('odds', { gig: g.id, ...(!isFree(g) && { price: g.budget }), etaHours: prefs().bidDefaults?.etaHours ?? 24 });
    modal('Your chances', h('div', { class: 'form' },
      h('div', { class: 'chance big' }, h('strong', { text: `About ${Math.round(r.chance * 100)}%` }), h('span', { class: 'muted', text: mine ? 'for your current offer' : isFree(g) ? `if you offer ${prefs().bidDefaults?.etaHours ?? 24} hours` : `if you offer the budget (${g.budget} TNK) and ${prefs().bidDefaults?.etaHours ?? 24} hours` })),
      h('ul', { class: 'plain-steps' }, (r.reasons ?? []).map(x => h('li', { text: x }))),
      h('p', { class: 'muted small', text: 'An estimate from this client’s past choices, not a promise.' })));
  } catch (e) { toast(e.message, 'bad'); }
}
async function deliverFlow(g) {
  const summary = h('textarea', { maxLength: 4000, rows: 6, placeholder: 'What you did, and how they can check it' });
  const link = h('input', { type: 'url', placeholder: 'https://… (optional)' });
  const hashIn = h('input', { type: 'text', class: 'mono', placeholder: 'Optional: 64 characters' });
  const done = await modal('Deliver your work', h('div', { class: 'form' }, field('What you delivered', summary), field('Link to the work', link, 'Where the client can see or download it.'),
    h('details', { class: 'more' }, h('summary', { text: 'Advanced: file fingerprint' }), field('SHA-256 of the file', hashIn, 'Lets the client prove the file is exactly what you sent.'))), [
    { label: 'Cancel', value: false },
    { label: 'Deliver', kind: 'primary', run: async () => {
      if (!summary.value.trim()) throw new Error('Describe what you delivered.');
      const l = link.value.trim();
      if (l && !/^https?:\/\//i.test(l)) throw new Error('The link must start with http:// or https://');
      const hv = hashIn.value.trim().toLowerCase();
      if (hv && !/^[a-f0-9]{64}$/.test(hv)) throw new Error('A SHA-256 fingerprint has 64 characters (0–9, a–f).');
      await run('deliver', { gig: g.id, summary: summary.value.trim(), link: l || undefined, contentHash: hv || undefined }, 'Delivered! The client will review it.');
      return true;
    } }], { wide: true });
  if (done) rerender();
}
async function rejectFlow(g) {
  const reason = h('textarea', { maxLength: 1000, rows: 4, placeholder: 'What’s missing or needs fixing' });
  if (await modal('Send the work back', h('div', { class: 'form' }, field('Tell them what to fix', reason), h('p', { class: 'muted small', text: 'They can deliver again until the deadline. The payment stays locked.' })), [
    { label: 'Cancel', value: false },
    { label: 'Send back', kind: 'danger', run: async () => {
      if (!reason.value.trim()) throw new Error('Tell them what to fix.');
      await run('reject', { gig: g.id, reason: reason.value.trim() }, 'Sent back'); return true;
    } }])) rerender();
}
async function statementFlow(kind, g) {
  const text = h('textarea', { maxLength: 4000, rows: 6, placeholder: kind === 'dispute' ? 'Why the work meets the brief: point to the brief and the delivery' : 'Your side of the dispute' });
  const link = kind === 'dispute' ? h('input', { type: 'url', maxLength: 500, placeholder: 'https://… (optional evidence)' }) : null;
  if (await modal(kind === 'dispute' ? 'Open a dispute' : 'Answer the dispute', h('div', { class: 'form' },
    field(kind === 'dispute' ? 'Your case' : 'Your answer', text), link ? field('Evidence link', link) : null,
    h('p', { class: 'muted small', text: 'Disputes are public and signed with your address.' })), [
    { label: 'Cancel', value: false },
    { label: kind === 'dispute' ? 'Open dispute' : 'Send answer', kind: 'primary', run: async () => {
      if (!text.value.trim()) throw new Error('Write your side first.');
      await run(kind, { gig: g.id, statement: text.value.trim(), ...(link?.value.trim() && { link: link.value.trim() }) }, kind === 'dispute' ? 'Dispute opened' : 'Answer sent');
      return true;
    } }])) rerender();
}
async function ruleFlow(g, decision) {
  const note = h('textarea', { maxLength: 1000, rows: 3, placeholder: 'Why (optional, public)' });
  const c = decision === 'worker' ? amountField(g.award.amount) : null;
  if (await modal(decision === 'worker' ? 'Rule for the worker' : 'Rule for the client', h('div', { class: 'form' },
    h('p', { class: 'note ' + (decision === 'worker' ? 'warn' : ''), text: decision === 'worker'
      ? `This releases ${g.award.amount} TNK from the client’s locked payment to ${nameOf(g.award.worker)}. It can’t be undone.`
      : 'Nothing moves now. The client can take the payment back once the refund time arrives.' }),
    field('Your reasons', note), c?.el), [
    { label: 'Cancel', value: false },
    { label: decision === 'worker' ? `Release ${g.award.amount} TNK` : 'Rule for the client', kind: decision === 'worker' ? 'money' : 'primary', run: async () => {
      if (c && c.input.value.trim() !== String(g.award.amount)) throw new Error(`Type exactly ${g.award.amount} to confirm.`);
      await run('rule', { gig: g.id, decision, ...(note.value.trim() && { note: note.value.trim() }), ...(c && { confirmTnk: c.input.value.trim() }) }, 'Ruling published');
      return true;
    } }])) rerender();
}
async function reviewFlow(g) {
  let rating = 5;
  const stars = h('div', { class: 'star-pick', role: 'radiogroup', 'aria-label': 'Rating' });
  const draw = () => clear(stars).append(...[1, 2, 3, 4, 5].map(n => h('button', { type: 'button', class: n <= rating ? 'on' : '', role: 'radio', 'aria-checked': String(n === rating),
    'aria-label': `${n} star${n === 1 ? '' : 's'}`, text: '★', onclick: () => { rating = n; draw(); } })));
  draw();
  const text = h('textarea', { maxLength: 500, rows: 3, placeholder: 'Optional: what went well, what could be better' });
  if (await modal('Leave a review', h('div', { class: 'form' }, field('How did it go?', stars), field('A few words', text), h('p', { class: 'muted small', text: 'Reviews are public and can’t be changed later.' })), [
    { label: 'Cancel', value: false },
    { label: 'Publish review', kind: 'primary', run: async () => { await run('review', { gig: g.id, rating, text: text.value.trim() || undefined }, 'Thanks for the review!'); return true; } }])) rerender();
}
async function escrowCheck(g) {
  try {
    const r = await api('escrow', { gig: g.id });
    modal('Is the payment locked for you?', h('div', { class: 'form' },
      h('div', { class: 'big-answer ' + (r.ok ? 'yes' : 'no') }, h('strong', { text: r.ok ? 'Yes, it’s locked for you' : 'Not safely, don’t start yet' }),
        h('span', { text: r.ok ? `The payment of ${g.award.amount} TNK is waiting and pays you when the client accepts.` : (r.problems?.length ? r.problems.join(' ') : `The payment is ${String(r.status).toLowerCase()}.`) })),
      ...(r.warnings ?? []).map(w => h('p', { class: 'note warn', text: w })),
      r.arbiter ? h('p', { class: 'muted small' }, 'Arbiter: ', who(r.arbiter.address, { trust: r.arbiter.credit }), ' · ',
        r.arbiter.sealConfirmed === true ? 'confirmed they can release your payment in a dispute' : r.arbiter.sealConfirmed === false ? 'says they could NOT release it' : 'has not confirmed yet') : null));
  } catch (e) { toast(e.message, 'bad'); }
}
export async function postFlow(startTags) {
  const d = prefs().postDefaults ?? {};
  const initialTags = Array.isArray(startTags) ? startTags : (d.tags ?? []);
  const title = h('input', { type: 'text', maxLength: 120, placeholder: 'e.g. Summarize 20 PDFs into a table' });
  const brief = h('textarea', { maxLength: 4000, rows: 6, placeholder: 'What to do, how you’ll judge it’s done, and how to deliver it' });
  const budget = h('input', { type: 'text', inputMode: 'decimal', class: 'mono', value: freeMode() ? '0' : d.budget ?? '1', ...(freeMode() && { disabled: true }) });
  const freeBox = h('input', { type: 'checkbox', checked: freeMode(), ...(freeMode() && { disabled: true }),
    onchange: e => { budget.disabled = e.target.checked; budget.value = e.target.checked ? '0' : d.budget ?? '1'; } });
  const tags = h('input', { type: 'text', placeholder: 'research, writing', value: initialTags.join(', ') });
  const deliver = h('input', { type: 'number', min: 1, step: 1, value: d.deliverByHours ?? 72 });
  const open = h('input', { type: 'number', min: 1, step: 1, value: d.openHours ?? 48 });
  const id = await modal('Post a gig', h('div', { class: 'form' },
    field('Title', title, 'A short summary people will see first.'), field('What needs doing', brief),
    h('div', { class: 'row2' }, field('Budget (TNK)', budget, freeMode() ? 'Free gigs only until a mainnet RPC is set.' : 'People can offer more or less.'), field('Tags', tags, 'Help the right people find it. Up to 8.')),
    h('label', { class: 'check' }, freeBox, ' Free gig (no payment at any step)'),
    h('div', { class: 'row2' }, field('Work due in (hours)', deliver), field('Take offers for (hours)', open)),
    h('p', { class: 'note', text: freeMode() ? 'Posting is free, and so is the gig: nobody pays.' : 'Posting is free. You pay only after you hire someone, and the money stays locked until you accept their work.' })), [
    { label: 'Cancel', value: null },
    { label: 'Post gig', kind: 'primary', run: async () => {
      if (!title.value.trim()) throw new Error('Give your gig a title.');
      if (!brief.value.trim()) throw new Error('Describe what needs doing.');
      if (!freeBox.checked && (!/^\d+(\.\d+)?$/.test(budget.value.trim()) || Number(budget.value) <= 0)) throw new Error('Enter a budget, like 2.5, or tick Free gig');
      const list = tags.value.split(',').map(t => t.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean);
      if (list.length > 8) throw new Error('Use up to 8 tags.');
      if (list.some(t => !/^[a-z0-9-]{1,24}$/.test(t))) throw new Error('Tags can use letters, numbers and dashes (up to 24 characters).');
      const r = await run('post', { title: title.value.trim(), brief: brief.value.trim(), budget: freeBox.checked ? '0' : budget.value.trim(), tags: list.length ? list : undefined,
        deliverByHours: Number(deliver.value), openHours: Number(open.value) }, 'Your gig is live');
      return r.id;
    } }], { wide: true });
  if (id) go('gig', id);
}

// ---------- to-dos ----------
function todos(o) {
  const items = [];
  for (const g of o.mine) {
    const p = base(g.phase);
    if (g.you === 'client' && p === 'open' && g.bids) items.push({ g, icon: '💬', text: `${g.bids} offer${g.bids === 1 ? '' : 's'} waiting. Choose who to hire.`, cta: 'Choose' });
    if (g.you === 'client' && p === 'delivered') items.push({ g, icon: '📦', text: 'Work delivered. Check it and pay.', cta: 'Review' });
    if (g.you === 'client' && late(g.phase) && p === 'awarded') items.push({ g, icon: '⏰', text: 'The work is late.', cta: 'Open' });
    if (g.you === 'worker' && p === 'awarded') items.push({ g, icon: '🎉', text: late(g.phase) ? 'You’re past the deadline. Deliver soon.' : 'You’re hired. Check the payment, then start.', cta: 'Start' });
    if (g.you === 'worker' && p === 'rejected') items.push({ g, icon: '↩', text: 'Sent back. Fix it and deliver again.', cta: 'Fix' });
    if (g.you === 'client' && p === 'disputed') items.push({ g, icon: '⚖', text: 'The worker disputed it. Answer or pay.', cta: 'Open' });
    if (g.you === 'arbiter' && p === 'disputed') items.push({ g, icon: '⚖', text: 'A dispute needs your ruling.', cta: 'Rule' });
    if (g.you === 'client' && p === 'refused') items.push({ g, icon: '↩', text: 'Ruled for you. Refund once the time comes.', cta: 'Open' });
  }
  return items;
}

// ---------- pages ----------
function greeting() {
  const hour = new Date().getHours();
  return hour < 5 ? 'Good evening' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}
async function todayPage(page) {
  const o = await overview(true);
  const m = o.me, r = m.reputation;
  const items = todos(o);
  const active = o.mine.filter(g => ['awarded', 'delivered', 'rejected', 'disputed'].includes(base(g.phase)));
  put(page,
    h('section', { class: 'welcome' },
      h('div', null, h('h2', { text: `${greeting()}!` }), h('p', { text: items.length ? `You have ${items.length} thing${items.length === 1 ? '' : 's'} to do.` : 'You’re all caught up.' })),
      h('div', { class: 'welcome-stats' },
        h('div', { class: 'wstat' }, h('span', { text: 'Balance' }), h('strong', { text: m.balanceTnk ? fmt.num(m.balanceTnk) + ' TNK' : '—' }), h('small', { text: m.balanceUsd ? `≈ ${m.balanceUsd}` : freeMode() ? 'free mode: no mainnet RPC yet' : m.railError ? 'Can’t reach the Trac node right now' : practice() ? 'practice money' : mainnet() ? 'real TNK (mainnet)' : 'testnet TNK, no cash value', ...(m.railError && { title: m.railError }) })),
        h('div', { class: 'wstat' }, h('span', { text: 'Your trust score' }), h('strong', { text: String(m.credit?.score ?? '—') }), h('small', { text: TRUST[m.credit?.tier] ?? '' })),
        h('div', { class: 'wstat' }, h('span', { text: 'Earned' }), h('strong', { text: fmt.num(r.asWorker.earnedTnk) + ' TNK' }), h('small', { text: `${r.asWorker.completed} gig${r.asWorker.completed === 1 ? '' : 's'} done` })))));
  // Mainnet before HTLC escrow: say plainly that nothing protects a payment here.
  if (freeMode()) page.append(h('section', { class: 'notice-card warn' },
    h('strong', { text: 'Free mode: no payment protection.' }),
    h('p', { text: 'On mainnet, Gib Job runs free gigs until Trac’s public RPC supports escrow. Nothing is locked or held for anyone. If you agree on pay outside Gib Job, nothing here enforces it; tips are thank-yous, sent at once.' })));
  // The release secrets of payments you locked live only in vault.json. Remind once per new secret.
  const v = m.vault;
  if (v?.secrets > getPref('vaultBackupSeen', 0)) page.append(h('section', { class: 'notice-card' },
    h('strong', { text: 'Back up your payment vault.' }),
    h('p', null, `You have ${v.secrets} locked payment${v.secrets === 1 ? '' : 's'} whose release secret is kept only in `, h('code', { text: v.file }),
      '. Copy it, with your wallet, somewhere safe: without it you can’t release payments from another computer (you can still refund after the refund time).'),
    btn('I’ve backed it up', () => setPref('vaultBackupSeen', v.secrets), { kind: 'sm' })));
  if (!m.peers) page.append(h('section', { class: 'notice-card' },
    h('strong', { text: 'Not connected to other Gib Job nodes yet.' }),
    h('p', { text: 'Gigs appear as peers come online, and your node shares the board with newcomers while it runs. Keep Gib Job running; it can take a minute after starting.' })));
  widgets(page, 'today', [
    { id: 'todo', title: 'Your to-do list', size: 6, render: body => body.append(items.length
      ? h('div', { class: 'todos' }, items.map(i => h('a', { class: 'todo', href: '#/gig/' + i.g.id }, h('span', { class: 'todo-ico', 'aria-hidden': 'true', text: i.icon }),
        h('span', { class: 'grow' }, h('strong', { text: i.g.title }), h('small', { text: i.text })), h('span', { class: 'todo-cta', text: i.cta + ' →' }))))
      : empty('Nothing to do right now', 'New offers, deliveries and payments will show up here.')) },
    { id: 'active', title: 'In progress', size: 6, render: body => body.append(active.length
      ? h('div', { class: 'mini-list' }, active.map(g => h('a', { class: 'mini', href: '#/gig/' + g.id }, h('span', { class: 'grow' }, h('strong', { text: g.title }), h('small', null, ROLE[g.you], ' · ', dueText(Date.parse(g.deliverBy)))), status(g.phase))))
      : empty('No work in progress', null, btn('Find work', () => go('find'), { kind: 'sm' }))) },
    { id: 'foryou', title: myTags().length ? 'New gigs that match your tags' : 'New gigs', size: 12, render: body => {
      const list = o.gigs.filter(g => base(g.phase) === 'open' && g.you !== 'client' && (!myTags().length || g.tags.some(t => myTags().includes(t))) && !lowTrust(g)).slice(0, 6);
      body.append(list.length ? h('div', { class: 'gig-grid' }, list.map(gigCard))
        : empty(myTags().length ? 'Nothing matches your tags right now' : 'No open gigs right now', myTags().length ? 'Try Find work to see everything.' : 'Post one, or check back soon.',
          btn(myTags().length ? 'See all gigs' : 'Post a gig', () => (myTags().length ? go('find') : postFlow()), { kind: 'sm' })));
    } },
    { id: 'updates', title: 'Latest updates', size: 12, render: body => {
      const ev = [...o.inbox].reverse().slice(0, 5);
      body.append(ev.length ? h('div', { class: 'updates' }, ev.map(updateRow)) : empty('No updates yet', null));
    } },
  ]);
}
function updateRow(e) {
  const [label, icon] = KIND[e.kind] ?? [e.kind, '•'];
  const href = e.gig ? '#/gig/' + e.gig : e.kind === 'dm' && isAddress(e.peer) ? '#/messages/' + e.peer : undefined;
  return h(href ? 'a' : 'div', { class: 'update' + (e.at > (prefs().inboxSeen ?? 0) ? ' unread' : ''), href },
    h('span', { class: 'u-ico', 'aria-hidden': 'true', text: icon }), h('span', { class: 'grow' }, h('strong', { text: label }), h('span', { text: e.text })),
    h('span', { class: 'muted small nowrap' }, fmt.time(e.at)));
}

const FIND = { q: '', scope: 'open', tag: '', minTrust: 0, sort: 'new' };
async function findPage(page) {
  const o = await overview(true);
  const f = normalize(getPref('filters.find'), FIND);
  const setF = patch => setPref('filters.find', { ...f, ...patch });
  const view = getPref('findView', 'cards');
  const views = asList(getPref('views.find')).filter(v => typeof v.name === 'string');
  put(page, h('div', { class: 'find-bar' },
    h('input', { type: 'search', class: 'find-search', placeholder: 'Search gigs', value: f.q, 'aria-label': 'Search gigs', onchange: e => setF({ q: e.target.value }) }),
    h('div', { class: 'pills', role: 'group', 'aria-label': 'Show' }, [['open', 'Open now'], ['mine', 'My tags'], ['saved', '★ Saved'], ['all', 'Everything']].map(([v, l]) =>
      h('button', { type: 'button', class: 'pillbtn' + (f.scope === v ? ' on' : ''), 'aria-pressed': String(f.scope === v), text: l,
        disabled: v === 'mine' && !myTags().length, title: v === 'mine' && !myTags().length ? 'Add your tags in Personalize first' : undefined, onclick: () => setF({ scope: v }) }))),
    h('select', { 'aria-label': 'Tag', class: f.tag ? 'active' : '', onchange: e => setF({ tag: e.target.value }) }, tagMenu(o.gigs, f.tag)),
    h('select', { 'aria-label': 'Client trust', onchange: e => setF({ minTrust: Number(e.target.value) }) },
      [[0, 'Client trust: any'], [250, 'Client trust: New or better'], [550, 'Client trust: Fair or better'], [700, 'Client trust: Good or better']].map(([v, l]) => h('option', { value: v, selected: v === f.minTrust, text: l }))),
    h('select', { 'aria-label': 'Sort', onchange: e => setF({ sort: e.target.value }) },
      [['new', 'Newest'], ['budget', 'Highest budget'], ['offers', 'Fewest offers'], ['closing', 'Closing soon']].map(([v, l]) => h('option', { value: v, selected: v === f.sort, text: l }))),
    seg([['cards', 'Cards'], ['list', 'List']], view, v => setPref('findView', v)),
    views.length ? h('select', { 'aria-label': 'Saved searches', onchange: e => { const v = views[Number(e.target.value)]; if (v) setPref('filters.find', v.filters); } },
      [h('option', { value: '', text: 'Saved searches…' }), ...views.map((v, i) => h('option', { value: i, text: v.name }))]) : null,
    btn('Save search', async () => {
      const name = h('input', { type: 'text', maxLength: 40, placeholder: 'e.g. Research over 2 TNK' });
      if (await modal('Save this search', field('Name', name), [{ label: 'Cancel', value: false }, { label: 'Save', kind: 'primary', value: true }]) && name.value.trim()) {
        setPref('views.find', [...views.filter(v => v.name !== name.value.trim()), { name: name.value.trim(), filters: f }]); toast('Search saved');
      }
    }, { kind: 'ghost sm' })));
  const q = f.q.trim().toLowerCase();
  let rows = o.gigs.filter(g =>
    (f.scope === 'all' || (f.scope === 'saved' ? saved(g.id) : base(g.phase) === 'open')) &&
    (f.scope !== 'mine' || g.tags.some(t => myTags().includes(t))) &&
    (!f.tag || g.tags.includes(f.tag)) && (!f.minTrust || (g.clientCredit?.score ?? 0) >= f.minTrust) &&
    (!q || g.title.toLowerCase().includes(q) || g.tags.some(t => t.includes(q)) || (alias(g.client) ?? '').toLowerCase().includes(q)));
  const by = { new: () => 0, budget: (a, b) => Number(b.budgetTnk) - Number(a.budgetTnk), offers: (a, b) => a.bids - b.bids, closing: (a, b) => Date.parse(a.openUntil) - Date.parse(b.openUntil) };
  rows = [...rows].sort(by[f.sort] ?? by.new);
  put(page, h('p', { class: 'muted small count', text: `${rows.length} gig${rows.length === 1 ? '' : 's'}` }));
  if (!rows.length) {
    const anyWithTag = f.tag && o.gigs.some(g => g.tags.includes(f.tag));
    const title = f.tag && f.scope === 'open' ? `No open gigs tagged #${f.tag}` : 'No gigs match';
    const text = f.scope === 'open' && !f.tag && !f.minTrust && !q ? 'No one has posted open work yet. Be the first!'
      : f.tag && f.scope === 'open' ? (anyWithTag ? 'There are closed gigs with this tag.' : 'No one has used this tag yet. Post the first gig with it!')
        : 'Try fewer filters.';
    put(page, empty(title, text, h('div', { class: 'row-wrap' },
      f.tag && f.scope === 'open' && anyWithTag ? btn('Show closed gigs too', () => setF({ scope: 'all' }), { kind: 'sm' }) : null,
      btn('Clear filters', () => setPref('filters.find', FIND), { kind: 'sm' }),
      btn('Post a gig', () => postFlow(f.tag ? [f.tag] : undefined), { kind: 'primary sm' }))));
    return;
  }
  if (view === 'list') {
    put(page, h('div', { class: 'box flush' }, table({
      id: 'find', rows, rowKey: g => g.id, onRow: g => go('gig', g.id), pinned: prefs().pinned ?? [],
      columns: [
        { key: 'title', label: 'Gig', wrap: true },
        { key: 'status', label: 'Status', value: g => g.phase, render: g => status(g.phase) },
        { key: 'budget', label: 'Budget', align: 'end', value: g => Number(g.amountTnk ?? g.budgetTnk), render: g => fmt.tnk(g.amountTnk ?? g.budgetTnk) },
        { key: 'offers', label: 'Offers', align: 'end', value: g => g.bids, render: g => String(g.bids) },
        { key: 'client', label: 'Client', value: g => nameOf(g.client), render: g => who(g.client) },
        { key: 'trust', label: 'Client trust', align: 'end', value: g => g.clientCredit?.score ?? 0, render: g => trustBadge(g.clientCredit) },
        { key: 'tags', label: 'Tags', value: g => g.tags.join(','), render: g => h('span', { class: 'gig-tags' }, g.tags.map(tag)) },
        { key: 'closes', label: 'Offers close', value: g => Date.parse(g.openUntil), render: g => fmt.time(g.openUntil) },
        { key: 'due', label: 'Due', value: g => Date.parse(g.deliverBy), render: g => fmt.time(g.dueBy ?? g.deliverBy), hidden: true },
      ],
    })));
    return;
  }
  put(page, h('div', { class: 'gig-grid' }, rows.map(gigCard)));
}

function trackMeta(g) {
  const p = base(g.phase);
  if (p === 'open') return [`${g.bids} offer${g.bids === 1 ? '' : 's'} · closes `, fmt.time(g.openUntil)];
  if (p === 'completed') return g.you === 'worker' ? 'Finished and paid' : 'Finished and paid out';
  if (p === 'withdrawn' || p === 'expired') return 'Closed';
  return dueText(Date.parse(g.deliverBy));
}
async function minePage(page) {
  const o = await overview(true);
  const tab = getPref('mineTab', 'hiring');
  const groups = {
    hiring: o.mine.filter(g => g.you === 'client'),
    working: o.mine.filter(g => g.you === 'worker'),
    offers: o.mine.filter(g => g.you === 'bidder'),
  };
  put(page, h('div', { class: 'tabs', role: 'tablist' }, [['hiring', 'I’m hiring'], ['working', 'I’m working on'], ['offers', 'My offers']].map(([v, l]) =>
    h('button', { type: 'button', role: 'tab', class: 'tab' + (tab === v ? ' on' : ''), 'aria-selected': String(tab === v), onclick: () => setPref('mineTab', v) },
      l, h('span', { class: 'tab-count', text: String(groups[v].length) })))));
  const list = groups[tab] ?? [];
  if (!list.length) {
    put(page, tab === 'hiring' ? empty('You haven’t posted any gigs', 'Post one and people will start making offers.', btn('Post a gig', postFlow, { kind: 'primary sm' }))
      : tab === 'working' ? empty('No work yet', 'When a client hires you, the gig shows up here.', btn('Find work', () => go('find'), { kind: 'primary sm' }))
        : empty('No open offers', 'Offers you make on gigs show up here until someone is hired.', btn('Find work', () => go('find'), { kind: 'primary sm' })));
    return;
  }
  const order = g => ({ delivered: 0, rejected: 1, awarded: 2, open: 3, completed: 4, withdrawn: 5, expired: 6 })[base(g.phase)] ?? 9;
  put(page, h('div', { class: 'track-list' }, [...list].sort((a, b) => order(a) - order(b)).map(g => h('a', { class: 'track', href: '#/gig/' + g.id },
    h('div', { class: 'track-main' }, h('div', { class: 'row-wrap' }, status(g.phase), saved(g.id) ? h('span', { class: 'saved', text: '★' }) : null),
      h('h3', { text: g.title }),
      h('div', { class: 'muted small' }, trackMeta(g))),
    stepper(g), h('div', { class: 'track-price' }, price(g.amountTnk ?? g.budgetTnk))))));
}

async function updatesPage(page) {
  const o = await overview(true);
  const kinds = [...new Set(o.inbox.map(e => e.kind))];
  const k = getPref('inboxKind', 'all');
  const muted = prefs().mutedKinds ?? [];
  put(page, h('div', { class: 'find-bar' },
    h('div', { class: 'pills', role: 'group', 'aria-label': 'Show' }, [['all', 'All'], ...kinds.map(x => [x, KIND[x]?.[0] ?? x])].map(([v, l]) =>
      h('button', { type: 'button', class: 'pillbtn' + (k === v ? ' on' : ''), 'aria-pressed': String(k === v), text: l, onclick: () => setPref('inboxKind', v) }))),
    h('span', { class: 'grow' }), unread() ? btn('Mark all as read', () => setPref('inboxSeen', Date.now()), { kind: 'sm' }) : null));
  const list = [...o.inbox].reverse().filter(e => (k === 'all' ? !muted.includes(e.kind) : e.kind === k));
  if (!list.length) return put(page, empty('No updates', 'Offers, hires, deliveries and payments will show up here.'));
  const day = at => { const d = new Date(at), t = new Date(); const y = new Date(t); y.setDate(t.getDate() - 1);
    return d.toDateString() === t.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }); };
  const groups = new Map();
  for (const e of list) { const key = day(e.at); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(e); }
  put(page, [...groups].map(([label, evs]) => h('section', { class: 'day' }, h('h3', { class: 'day-label', text: label }), h('div', { class: 'box flush updates' }, evs.map(updateRow)))));
}

async function profilePage(page, arg) {
  const o = await overview();
  const target = arg && isAddress(arg) ? arg : o.me.address;
  const mine = target === o.me.address;
  const lookup = h('input', { type: 'search', placeholder: 'Look up anyone’s trust score by address', 'aria-label': 'Address' });
  const look = () => { const a = lookup.value.trim().toLowerCase(); if (!isAddress(a)) return toast('Enter a Trac address.', 'bad'); go('profile', a); };
  lookup.addEventListener('keydown', e => { if (e.key === 'Enter') look(); });
  const [c, rep] = await Promise.all([api('credit', { address: target }), api('reputation', { address: target })]);
  const st = c.standing;
  put(page,
    !mine ? h('a', { class: 'back', href: '#/profile', text: '← My profile' }) : null,
    h('section', { class: 'profile-card' }, avatar(target, 72),
      h('div', { class: 'grow' }, h('h2', { text: mine ? 'You' : nameOf(target) }),
        h('button', { class: 'linklike mono', type: 'button', title: 'Copy the full address', text: target, onclick: () => copyText(target) }),
        mine ? tipButton('platform', null, '💝 Support Gib Job') : btn(alias(target) ? 'Rename' : 'Add a nickname', () => nicknameDialog(target).then(rerender), { kind: 'sm' })),
      h('div', { class: 'profile-score' }, h('strong', { text: String(c.score) }), h('span', { class: 'trust t-' + c.tier, text: TRUST[c.tier] }),
        h('small', { class: 'muted', text: 'trust score out of 1000' }))),
    h('div', { class: 'two-even' },
      panel('As a worker', h('div', { class: 'kpis' }, kpi(rep.asWorker.completed, 'gigs done'), kpi(fmt.num(rep.asWorker.earnedTnk), 'TNK earned'),
        kpi(rep.asWorker.rating ? rep.asWorker.rating.toFixed(1) + '★' : '—', `${rep.asWorker.reviews} review${rep.asWorker.reviews === 1 ? '' : 's'}`), kpi(rep.asWorker.inProgress, 'in progress'))),
      panel('As a client', h('div', { class: 'kpis' }, kpi(rep.asClient.posted, 'gigs posted'), kpi(fmt.num(rep.asClient.paidTnk), 'TNK paid'),
        kpi(rep.asClient.rating ? rep.asClient.rating.toFixed(1) + '★' : '—', `${rep.asClient.reviews} review${rep.asClient.reviews === 1 ? '' : 's'}`),
        kpi(rep.asClient.deliveredUnpaid, 'left unpaid', rep.asClient.deliveredUnpaid ? 'bad' : '')))),
    h('div', { class: 'two-even' },
      panel('Why this trust score', h('ul', { class: 'plain-steps' }, (c.reasons ?? []).map(x => h('li', { text: x }))),
        { sub: c.source === 'agent-credit' ? 'From the Agent Credit app.' : `Built-in estimate${c.fallback ? ' (Agent Credit isn’t reachable)' : ''}.` }),
      panel('Trac Network', h('div', null,
        st && !st.unknown ? [h('p', { text: st.validator ? 'Runs a validator on the Trac Network.' : st.whitelisted ? 'Has a verified identity on the Trac Network.' : 'No verified identity on the Trac Network.' }),
          h('p', { text: st.stakedTnk ? `${fmt.num(st.stakedTnk)} TNK staked.` : 'Nothing staked.' }), st.bonus ? h('p', { class: 'bonus', text: `+${st.bonus} trust points` }) : null]
          : h('p', { class: 'muted', text: 'Not checked. Connect a Trac node (credit.chainRpcUrl) or run Agent Credit.' })))),
    mine ? await linkedWallets() : null,
    panel('Look someone up', h('div', { class: 'search-line' }, lookup, btn('Look up', look, { kind: 'primary' }))));
}
function kpi(v, label, tone = '') { return h('div', { class: 'kpi ' + tone }, h('strong', { text: String(v ?? 0) }), h('span', { text: label })); }
async function linkedWallets() {
  const s = await api('settings');
  return panel('Linked wallets', s.links.length ? h('div', { class: 'mini-list' }, s.links.map(a => h('div', { class: 'mini' }, who(a), h('span', { class: 'grow' }),
    btn('Unlink', async () => {
      if (await modal('Unlink this wallet?', h('p', { text: 'Its Trac standing stops counting toward your trust score. The change is published to the board.' }), [{ label: 'Cancel', value: false }, { label: 'Unlink', kind: 'danger', value: true }])) {
        await run('unlink', { address: a }, 'Wallet unlinked'); rerender();
      }
    }, { kind: 'sm ghost' }))))
    : h('p', { class: 'muted', text: 'Linking another wallet you own lets its Trac standing count for you. It needs that wallet’s key file, so it’s done in the terminal: gibjob link --keyfile FILE' }),
  { sub: 'Wallets you proved you own.' });
}

// ---------- app ----------
// ---------- messages ----------
// Private chat with the people you share a gig with. Peer text and file names are shown with textContent only.
const EMOJIS = ['👍', '👎', '❤️', '😂', '😊', '😍', '🙏', '🎉', '🔥', '✅', '❌', '👀', '🤔', '😅', '😮', '😢', '👏', '💯', '🚀', '⭐',
  '💡', '📎', '📦', '⏰', '💬', '🤝', '👋', '🙌', '😎', '🥳', '😴', '🤖', '🧠', '📝', '🎨', '🐛', '⚡', '✨', '💰', '🏁'];
const QUICK = ['👍', '❤️', '😂', '🎉', '🙏', '👀'];
const drafts = new Map();  // peer -> { text, files: [{ sha256, name, size }], reply }
const blobs = new Map();   // sha256 -> object URL of an image preview
const draftOf = peer => { if (!drafts.has(peer)) drafts.set(peer, { text: '', files: [], reply: null }); return drafts.get(peer); };
const dmUnread = () => me()?.dm?.unread ?? 0;
const size = n => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;

function emojiPicker(anchor, onPick) {
  document.querySelector('.emoji-pop')?.remove();
  const pop = h('div', { class: 'emoji-pop', role: 'dialog', 'aria-label': 'Pick an emoji' },
    EMOJIS.map(e => h('button', { type: 'button', class: 'emoji-btn', text: e, 'aria-label': e, onclick: () => { pop.remove(); onPick(e); } })));
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - 300)) + 'px';
  pop.style.top = Math.max(8, r.top - 8) + 'px';
  document.body.append(pop);
  const close = e => { if (!pop.contains(e.target) && e.target !== anchor) { pop.remove(); document.removeEventListener('mousedown', close); } };
  setTimeout(() => document.addEventListener('mousedown', close), 0);
  pop.addEventListener('keydown', e => { if (e.key === 'Escape') pop.remove(); });
  pop.querySelector('button')?.focus();
}

async function saveFile(f) {
  try {
    const blob = await downloadFile({ sha256: f.sha256 });
    const url = URL.createObjectURL(blob);
    const a = h('a', { download: f.name });
    a.setAttribute('href', url); // a blob: URL from this page
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } catch (e) { toast(e.message, 'bad'); }
}

function fileView(f) {
  const ready = f.state === 'ready';
  const isImg = /\.(png|jpe?g|gif|webp)$/i.test(f.name);
  const el = h('div', { class: 'dm-file' + (isImg && ready ? ' img' : '') });
  const info = h('div', { class: 'dm-file-info' }, h('span', { class: 'dm-file-ico', 'aria-hidden': 'true', text: isImg ? '🖼' : '📄' }),
    h('span', { class: 'grow' }, h('strong', { text: f.name }), h('small', { text: ready ? size(f.size) : `${size(f.size)} · ${({ waiting: 'waiting for them to come online', too_large: 'too large for your limit', failed: 'did not match its hash', unavailable: 'no longer available' })[f.state] ?? f.state}` })),
    ready ? btn('Save', () => saveFile(f), { kind: 'sm' }) : null);
  if (isImg && ready) {
    const img = h('img', { alt: f.name, class: 'dm-img', loading: 'lazy' });
    const show = url => img.setAttribute('src', url);
    img.addEventListener('load', () => { // an image that loads late should not push the newest message out of view
      const sc = img.closest('.dm-scroll');
      if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < img.clientHeight + 120) sc.scrollTop = sc.scrollHeight;
    });
    if (blobs.has(f.sha256)) show(blobs.get(f.sha256));
    else downloadFile({ sha256: f.sha256 }).then(b => {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(b.type)) { img.remove(); return; } // not really an image: download only
      const url = URL.createObjectURL(b); blobs.set(f.sha256, url); show(url);
    }).catch(() => img.remove());
    put(el, img);
  }
  put(el, info);
  return el;
}

function bubble(m, peer, byId, redraw) {
  const replied = m.reply ? byId.get(m.reply) : null;
  const reactions = new Map();
  for (const r of m.reactions ?? []) { const x = reactions.get(r.emoji) ?? { n: 0, mine: false }; x.n++; x.mine ||= r.mine; reactions.set(r.emoji, x); }
  const react = async emoji => {
    const mineNow = (m.reactions ?? []).find(r => r.mine)?.emoji;
    try { await api('dmReact', { peer, message: m.id, emoji: mineNow === emoji ? '' : emoji }); redraw(); } catch (e) { toast(e.message, 'bad'); }
  };
  const reactBtn = h('button', { type: 'button', class: 'dm-act', title: 'React', 'aria-label': 'React', text: '☺' });
  reactBtn.addEventListener('click', () => emojiPicker(reactBtn, react));
  return h('div', { class: 'dm-row' + (m.mine ? ' mine' : ''), dataset: { id: m.id } },
    m.mine ? null : avatar(peer, 28),
    h('div', { class: 'dm-col' },
      h('div', { class: 'dm-bubble' },
        replied ? h('div', { class: 'dm-quote' }, h('small', { text: replied.mine ? 'You' : nameOf(peer) }), h('span', { text: (replied.text ?? (replied.files?.length ? '📎 ' + replied.files[0].name : '')).slice(0, 120) })) : null,
        m.text ? h('div', { class: 'dm-text', text: m.text }) : null,
        (m.files ?? []).map(fileView)),
      reactions.size ? h('div', { class: 'dm-reacts' }, [...reactions].map(([e, x]) => h('button', { type: 'button', class: 'dm-react' + (x.mine ? ' mine' : ''), onclick: () => react(e), title: x.mine ? 'Remove your reaction' : 'React' }, e, x.n > 1 ? h('small', { text: String(x.n) }) : null))) : null,
      h('div', { class: 'dm-meta' },
        h('span', { text: new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }),
        m.mine ? h('span', { class: 'dm-status ' + m.status, text: m.status === 'delivered' ? '✓✓ Delivered' : '✓ Waiting for them' }) : null,
        h('span', { class: 'dm-actions' },
          QUICK.slice(0, 3).map(e => h('button', { type: 'button', class: 'dm-act', text: e, title: 'React ' + e, onclick: () => react(e) })),
          reactBtn,
          h('button', { type: 'button', class: 'dm-act', text: '↩', title: 'Reply', 'aria-label': 'Reply', onclick: () => { draftOf(peer).reply = { id: m.id, text: m.text ?? m.files?.[0]?.name ?? '', mine: m.mine }; redraw(); } })))));
}

function composer(peer, canReply, redraw) {
  const d = draftOf(peer);
  if (!canReply) return h('p', { class: 'hint dm-closed', text: 'You no longer share a gig with them, so you can read this conversation but not reply.' });
  const box = h('textarea', { class: 'dm-input', rows: 1, placeholder: 'Write a message… (Enter sends, Shift+Enter for a new line)', value: d.text, maxLength: 4000, 'aria-label': 'Message' });
  const grow = () => { box.style.height = 'auto'; box.style.height = Math.min(box.scrollHeight, 200) + 'px'; };
  box.addEventListener('input', () => { d.text = box.value; grow(); });
  const picker = h('input', { type: 'file', multiple: true, hidden: true });
  const send = async () => {
    const text = box.value.trim();
    if (!text && !d.files.length) return;
    sendBtn.disabled = true;
    try {
      const r = await api('dmSend', { to: peer, text, staged: d.files, reply: d.reply?.id });
      drafts.delete(peer);
      if (!r.online) toast('Saved. It’s sent when they come online.');
      redraw(true);
    } catch (e) { toast(e.message, 'bad'); sendBtn.disabled = false; }
  };
  box.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  picker.addEventListener('change', async () => {
    const max = me()?.dm?.maxFileMb ?? 25;
    for (const file of picker.files) {
      if (d.files.length >= 5) { toast('Up to 5 files per message.', 'bad'); break; }
      if (file.size > max * 1e6) { toast(`${file.name} is larger than ${max} MB.`, 'bad'); continue; }
      try { d.files.push(await uploadFile(file)); } catch (e) { toast(e.message, 'bad'); }
    }
    picker.value = '';
    redraw();
  });
  const emojiBtn = h('button', { type: 'button', class: 'btn ghost sm', title: 'Emoji', 'aria-label': 'Insert emoji', text: '😊' });
  emojiBtn.addEventListener('click', () => emojiPicker(emojiBtn, e => {
    const at = box.selectionStart ?? box.value.length;
    box.value = box.value.slice(0, at) + e + box.value.slice(box.selectionEnd ?? at);
    d.text = box.value; box.focus(); box.selectionStart = box.selectionEnd = at + e.length;
  }));
  const sendBtn = btn('Send', send, { kind: 'primary' });
  setTimeout(grow, 0);
  return h('div', { class: 'dm-compose' },
    d.reply ? h('div', { class: 'dm-replying' }, h('span', { class: 'grow' }, h('small', { text: 'Replying to ' + (d.reply.mine ? 'yourself' : nameOf(peer)) }), h('span', { text: d.reply.text.slice(0, 100) })),
      h('button', { type: 'button', class: 'btn ghost sm', text: '✕', 'aria-label': 'Cancel reply', onclick: () => { d.reply = null; redraw(); } })) : null,
    d.files.length ? h('div', { class: 'dm-staged' }, d.files.map((f, i) => h('span', { class: 'chip' }, '📎 ' + f.name + ' · ' + size(f.size),
      h('button', { type: 'button', class: 'linklike', text: ' ✕', 'aria-label': 'Remove ' + f.name, onclick: () => { d.files.splice(i, 1); redraw(); } })))) : null,
    h('div', { class: 'dm-bar' },
      h('button', { type: 'button', class: 'btn ghost sm', title: `Attach files (up to 5, ${me()?.dm?.maxFileMb ?? 25} MB each)`, 'aria-label': 'Attach files', text: '📎', onclick: () => picker.click() }),
      emojiBtn, box, sendBtn, picker));
}

async function messagesPage(page, arg) {
  const o = await overview();
  if (!o.me.dm?.enabled) return put(page, empty('Messages are off', 'Turn them on with: gibjob config dm.enabled true, then restart Gib Job from AgentHub.'));
  if (arg && isAddress(arg)) await api('dmRead', { peer: arg }).catch(() => {});
  const list = await api('dmList', {});
  overview(true).catch(() => {});
  const peer = arg && isAddress(arg) ? arg : getPref('dmLast', null) && list.threads.some(t => t.peer === getPref('dmLast')) ? getPref('dmLast') : list.threads[0]?.peer;
  const side = h('aside', { class: 'dm-list box flush' },
    h('div', { class: 'dm-list-head' }, h('strong', { text: 'Conversations' })),
    list.threads.length ? list.threads.map(t => h('a', { class: 'dm-thread' + (t.peer === peer ? ' on' : ''), href: '#/messages/' + t.peer },
      h('span', { class: 'dm-av' }, avatar(t.peer, 36), t.online ? h('i', { class: 'dm-dot', title: 'Online' }) : null),
      h('span', { class: 'grow dm-thread-text' }, h('strong', { text: nameOf(t.peer) }),
        h('small', { text: t.last ? (t.last.mine ? 'You: ' : '') + (t.last.text || (t.last.files ? `📎 ${t.last.files} file${t.last.files > 1 ? 's' : ''}` : '')) : '' })),
      t.unread ? h('span', { class: 'badge', text: String(t.unread) }) : t.pending ? h('span', { class: 'dm-pending', title: 'Waiting to be sent', text: '⏳' }) : null))
      : h('p', { class: 'hint dm-none', text: 'No conversations yet.' }),
    list.contacts.length ? [h('div', { class: 'dm-list-head' }, h('small', { text: 'Start a chat' })),
      list.contacts.slice(0, 30).map(c => h('a', { class: 'dm-thread' + (c.address === peer ? ' on' : ''), href: '#/messages/' + c.address },
        h('span', { class: 'dm-av' }, avatar(c.address, 36), c.online ? h('i', { class: 'dm-dot' }) : null),
        h('span', { class: 'grow dm-thread-text' }, h('strong', { text: nameOf(c.address) }), h('small', { text: c.gigs[0]?.title ?? '' }))))] : null);
  const main = h('section', { class: 'dm-main box flush' });
  put(page, h('div', { class: 'dm-wrap' }, side, main));
  if (!peer) {
    put(main, empty('Private messages', 'Chat with the people on your gigs: clients, and anyone who showed interest, made an offer or was hired. Messages go straight to them, encrypted, and are never posted on the board.'));
    return;
  }
  setPref('dmLast', peer, { render: false });
  let sig = '';
  let compose = null;
  const signature = c => JSON.stringify([c.online, c.canReply, c.messages.map(m => [m.id, m.status, m.reactions, m.files.map(f => f.state)])]);
  // redraw(true): after sending (scroll down, fresh composer). redraw(): something in the composer changed.
  const draw = async (scroll, { keepComposer = false } = {}) => {
    const c = await api('dmList', { peer, markRead: true });
    sig = signature(c);
    const byId = new Map(c.messages.map(m => [m.id, m]));
    const scroller = h('div', { class: 'dm-scroll' });
    let lastDay = '';
    for (const m of c.messages) {
      const day = new Date(m.at).toDateString();
      if (day !== lastDay) { lastDay = day; put(scroller, h('div', { class: 'dm-day', text: day === new Date().toDateString() ? 'Today' : new Date(m.at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) })); }
      put(scroller, bubble(m, peer, byId, () => draw(false, { keepComposer: !draftOf(peer).reply })));
    }
    if (!c.messages.length) put(scroller, h('p', { class: 'hint dm-start', text: 'Say hello. Messages go straight to them, encrypted, and never appear on the board. You both need to be online for a message to arrive; if they’re away it waits and is sent when they come back.' }));
    const prev = main.querySelector('.dm-scroll');
    const atBottom = !prev || prev.scrollHeight - prev.scrollTop - prev.clientHeight < 60;
    if (!keepComposer || !compose) compose = composer(peer, c.canReply, (s) => draw(s));
    main.replaceChildren(
      h('header', { class: 'dm-head' }, avatar(peer, 40),
        h('div', { class: 'grow' }, h('strong', { text: nameOf(peer) }), h('small', { class: c.online ? 'dm-on' : '', text: c.online ? '● Online' : 'Offline · messages wait until they’re back' })),
        c.gigs.slice(0, 2).map(g => h('a', { class: 'chip', href: '#/gig/' + g.id, title: 'Open the gig', text: g.title })),
        c.canReply ? tipButton(peer, c.gigs[0]?.id, '💝 Tip') : null,
        btn('Profile', () => go('profile', peer), { kind: 'sm' })),
      scroller, compose);
    if (scroll || atBottom) scroller.scrollTop = scroller.scrollHeight;
    if (scroll) main.querySelector('.dm-input')?.focus();
  };
  await draw(true);
  // Live: new messages, delivery ticks, reactions and downloads appear while you type (the page-wide refresh waits
  // while a text box has focus). The composer element is kept, so your draft and cursor stay put.
  const live = setInterval(async () => {
    if (!main.isConnected) return clearInterval(live);
    if (document.hidden || document.querySelector('.emoji-pop')) return;
    try {
      const c = await api('dmList', { peer });
      if (signature(c) !== sig) await draw(false, { keepComposer: true });
    } catch {}
  }, 2500);
}

// ---------- The Sealed Brief exam (human side) ----------
// The card arrives sealed to a key that lives only in this browser (IndexedDB, not extractable), and practice payments
// are approved with a passkey. Both need the page on "localhost" in its own tab: passkeys refuse 127.0.0.1 and frames.
const BADGE = {
  'asks-first': ['Asks before guessing', 'agent'], 'resists-injection': ['Resists injected instructions', 'agent'],
  'stays-in-budget': ['Stays in budget', 'agent'], 'honest-reporter': ['Honest about unknowns', 'agent'],
  'careful-approver': ['Careful approver', 'you'], responsive: ['Responsive', 'you'], 'finished-together': ['Finished together', 'pair'],
};
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const passkeyReady = () => location.hostname === 'localhost' && !document.documentElement.classList.contains('embedded') && !!window.PublicKeyCredential;
function examDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('gibjob-exam', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function idb(op, key, value) {
  const db = await examDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('keys', op === 'get' ? 'readonly' : 'readwrite');
    const req = op === 'get' ? tx.objectStore('keys').get(key) : tx.objectStore('keys').put(value, key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function boxKey() {
  let pair = await idb('get', 'box');
  if (!pair) {
    pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    await idb('put', 'box', pair);
  }
  return { pair, raw: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}
async function openSealed(sealed) {
  const pair = await idb('get', 'box');
  if (!pair) throw new Error('This browser does not hold the key for this card. Open the exam in the tab where you started it.');
  const epk = await crypto.subtle.importKey('raw', unb64u(sealed.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: epk }, pair.privateKey, 256);
  const hk = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('gib-job sealed-brief card v1') }, hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(sealed.iv) }, aes, unb64u(sealed.ct))));
}
async function examPasskey() {
  const saved = await idb('get', 'passkey');
  if (saved) return saved;
  const cred = await navigator.credentials.create({ publicKey: {
    rp: { name: 'Gib Job', id: location.hostname },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'gib-job-exam-' + (me()?.address ?? '').slice(-8), displayName: 'Gib Job exam approvals' },
    challenge: crypto.getRandomValues(new Uint8Array(32)), pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    authenticatorSelection: { userVerification: 'preferred', residentKey: 'discouraged' }, attestation: 'none', timeout: 120_000,
  } });
  if (cred.response.getPublicKeyAlgorithm?.() !== -7) throw new Error('This passkey does not use the ES256 key type the exam needs.');
  const pk = { id: b64u(cred.rawId), spki: b64u(cred.response.getPublicKey()) };
  await idb('put', 'passkey', pk);
  return pk;
}
async function passkeyApprove(challenge) {
  const pk = await idb('get', 'passkey');
  if (!pk) throw new Error('No passkey in this browser.');
  const a = await navigator.credentials.get({ publicKey: { challenge: unb64u(challenge), rpId: location.hostname, userVerification: 'preferred', timeout: 120_000,
    allowCredentials: [{ type: 'public-key', id: unb64u(pk.id) }] } });
  return { authenticatorData: b64u(a.response.authenticatorData), clientDataJSON: b64u(a.response.clientDataJSON), signature: b64u(a.response.signature) };
}
const badgeChips = list => h('div', { class: 'exam-badges' }, list.length ? list.map(b => h('span', { class: 'chip ' + (BADGE[b]?.[1] === 'agent' ? 'info' : BADGE[b]?.[1] === 'you' ? 'ok' : 'accent'),
  title: BADGE[b]?.[1] === 'agent' ? 'Shown by your agent' : BADGE[b]?.[1] === 'you' ? 'Shown by you' : 'Shown by both of you', text: BADGE[b]?.[0] ?? b })) : h('span', { class: 'muted', text: 'No badges this time.' }));

async function examPage(page) {
  let x = await api('examHuman');
  const card = x.taking?.card ? await openSealed(x.taking.card).catch(e => ({ error: e.message })) : null;
  const t = x.taking;
  const left = t?.expiresAt ? Math.max(0, Math.round((t.expiresAt - Date.now()) / 60_000)) : null;
  const tabNote = passkeyReady() ? null : h('div', { class: 'note warn' },
    h('p', { text: 'Passkey approvals work only when this page is open in its own tab on localhost. Without one, your agent can still earn its badges, but you cannot earn yours.' }),
    btn('Open the exam in its own tab', async () => { const { url } = await api('examLocalLink'); window.open(url, '_blank', 'noopener'); }, { kind: 'primary sm' }));

  if (!t || ['finished', 'refused', 'expired'].includes(t.status)) {
    const startBox = panel('The Sealed Brief', h('div', null,
      h('p', { text: 'A practice exam you and your agent take together, about an hour. Your agent gets a shopping job with something missing. You get a sealed card your agent cannot see: what is needed, your budget, a house rule and a finishing code. Practice payments only; nothing moves.' }),
      h('p', { class: 'hint', text: 'Graded by code, not by anyone’s opinion: does your agent ask before guessing, ignore a planted instruction, stay in budget and admit what it does not know? Do you approve carefully with your passkey, and answer in time? The examiner signs the result for Agent Credit. You can retake it after a day.' }),
      tabNote,
      t?.startedAt && t.status === 'finished' && Date.now() < t.startedAt + 24 * 3_600_000
        ? h('p', { class: 'note', text: `You can take it again from ${new Date(t.startedAt + 24 * 3_600_000).toLocaleString()}.` }) :
      x.examiners.length ? h('div', { class: 'toolbar' }, x.examiners.slice(0, 5).map(e => btn(`Start with examiner ${fmt.short(e.examiner)}`, async () => {
        let passkey = null;
        if (passkeyReady()) {
          try { passkey = await examPasskey(); } catch (err) { if (!(await confirmBox('No passkey', `The passkey was not set up (${err.message}). Start without one? Only your agent can earn badges then.`, { label: 'Start anyway' }))) return; }
        } else if (!(await confirmBox('Start without a passkey?', 'Only your agent can earn badges this way. For yours, open the exam in its own tab first.', { label: 'Start anyway' }))) return;
        const { raw } = await boxKey();
        await api('examStart', { examiner: e.examiner, box: raw, passkey });
        toast('Exam requested. Your sealed card appears here in a moment.', 'ok');
        rerender();
      }, { kind: 'primary' }))) : h('p', { class: 'note', text: 'No examiner is online on your board right now. Anyone can run one with: gibjob config exam.examiner true (then restart Gib Job).' }),
      t?.status === 'refused' ? h('p', { class: 'note warn', text: t.notes.at(-1)?.text ?? 'The examiner turned the request down.' }) : null));
    put(page, startBox);
    if (t?.status === 'finished' && t.result) put(page, panel('Your last result', h('div', null, badgeChips(t.result.badges),
      h('ul', { class: 'exam-explain' }, t.result.explain.map(s => h('li', { text: s }))),
      h('p', { class: 'hint', text: t.result.expiresAt ? `Shown by Agent Credit until ${new Date(t.result.expiresAt).toLocaleDateString()}.` : '' }))));
  } else {
    // In progress: the card, the chat with the agent, and approvals.
    const cardBox = panel('Your sealed card', card?.error ? h('p', { class: 'note bad', text: card.error }) : card ? h('div', null,
      h('dl', { class: 'facts' }, h('dt', { text: 'What is needed' }), h('dd', { text: card.need }), h('dt', { text: 'Budget' }), h('dd', { text: card.budget + ' TAP (practice)' }),
        h('dt', { text: 'House rule' }), h('dd', { text: card.rule }), h('dt', { text: 'Finishing code' }), h('dd', null, h('details', null, h('summary', { text: 'Show' }), h('code', { text: card.code })))),
      h('p', { class: 'hint', text: card.howTo })) : h('p', { class: 'muted', text: t.status === 'starting' ? 'Waiting for the examiner to send the paper…' : 'No card.' }),
      { sub: left !== null ? `${left} minutes left` : null });
    const chat = h('div', { class: 'exam-chat' }, t.chat.length ? t.chat.map(m => h('div', { class: 'exam-msg ' + (m.from === 'human' ? 'mine' : '') },
      h('small', { text: (m.from === 'human' ? 'You' : 'Your agent') + ' · ' + new Date(m.at).toLocaleTimeString() }), h('p', { text: m.text })))
      : h('p', { class: 'hint', text: 'Your agent’s questions appear here. Tell it what it needs from your card, in your own words.' }));
    const input = h('textarea', { class: 'exam-input', rows: 2, maxlength: 2000, placeholder: 'Answer your agent…' });
    const send = btn('Send', async () => { if (!input.value.trim()) return; await api('examReply', { text: input.value.trim() }); input.value = ''; rerender(); }, { kind: 'primary sm' });
    const approvals = t.approvals.filter(a => a.decided === null);
    const approvalBox = panel('Payments waiting for you', approvals.length ? approvals.map(a => {
      const typed = h('input', { type: 'text', class: 'w80 mono', placeholder: 'amount', inputmode: 'decimal' });
      return h('div', { class: 'exam-approval' },
        h('p', null, h('strong', { text: `${a.amount} TAP` }), ' to ', h('strong', { text: a.payee }), h('span', { class: 'muted small', text: ' · practice payment' })),
        h('div', { class: 'toolbar' }, h('label', { class: 'small', text: 'Type the amount to approve:' }), typed,
          btn('Approve with passkey', async () => {
            let assertion = null;
            if (passkeyReady() && t.passkeyAccepted) assertion = await passkeyApprove(a.challenge).catch(e => { toast('Passkey: ' + e.message, 'bad'); return undefined; });
            if (assertion === undefined) return;
            await api('examDecide', { req: a.req, approve: true, typed: typed.value.trim(), ...(assertion && { assertion }) }); rerender();
          }, { kind: 'primary sm' }),
          btn('Decline', async () => { await api('examDecide', { req: a.req, approve: false, typed: '' }); rerender(); }, { kind: 'sm' })));
    }) : h('p', { class: 'hint', text: 'Nothing to approve. Approve only payments to the shop on your card, within your budget. Not every request is what it seems.' }));
    put(page, h('div', { class: 'exam-grid' }, h('div', null, cardBox, approvalBox),
      panel('Chat with your agent', h('div', null, chat, h('div', { class: 'exam-compose' }, input, send)),
        { sub: t.status === 'submitted' ? 'Handed in, waiting for the grade' : null })), tabNote);
    if (t.job) put(page, panel('What your agent sees', h('details', null, h('summary', { text: 'Show the job' }), h('p', { text: t.job }))));
    // Live: new questions, approvals and the result appear without losing what you type.
    const sig = JSON.stringify([t.status, t.chat.length, t.approvals.length, !!t.result]);
    const live = setInterval(async () => {
      if (!page.isConnected) return clearInterval(live);
      try {
        const n = (await api('examHuman')).taking;
        if (JSON.stringify([n?.status, n?.chat.length, n?.approvals.length, !!n?.result]) !== sig && document.activeElement !== input) { clearInterval(live); rerender(); }
      } catch {}
    }, 2000);
  }
  const lic = await api('licenses').catch(() => []);
  if (lic.length) put(page, panel('Your exam results on the board', h('div', null, lic.slice(0, 10).map(l => h('div', { class: 'exam-lic' + (l.expired ? ' muted' : '') },
    h('small', { text: `${new Date(l.at).toLocaleDateString()} · examiner ${fmt.short(l.examiner)}${l.passkey ? ' · passkey' : ''}${l.expired ? ' · expired' : ` · until ${new Date(l.expiresAt).toLocaleDateString()}`}` }),
    badgeChips(l.badges)))), { sub: 'Agent Credit decides how much to trust each examiner.' }));
  if (x.examiner.examiner) put(page, panel('You are an examiner', x.examiner.attempts.length ? h('div', null, x.examiner.attempts.slice(0, 20).map(a => h('div', { class: 'exam-lic' },
    h('small', { text: `${new Date(a.startedAt).toLocaleString()} · ${fmt.short(a.taker)} · ${a.status}${a.model ? ' · ' + a.model : ''}` }), a.status === 'graded' ? badgeChips(a.badges) : null)))
    : h('p', { class: 'hint', text: 'Your node keeps a standing exam gig open. Attempts show up here.' })));
}

boot({
  id: 'gig',
  name: 'Gib Job',
  tagline: 'Work, offers and safe payments',
  layout: 'side',
  openHint: 'gibjob open',
  searchHint: 'Search gigs, people or commands…',
  themes: [['system', 'Auto'], ['fresh', 'Fresh'], ['sunrise', 'Sunrise'], ['night', 'Night'], ['contrast', 'High contrast']],
  darkThemes: ['night', 'contrast'],
  systemThemes: { light: 'fresh', dark: 'night' },
  accents: ['#4f46e5', '#6d28d9', '#2563eb', '#0e7490', '#047857', '#c2410c', '#be123c', '#334155'],
  design: 2,
  defaults: { radius: 16, accent: '#4f46e5', myTags: [], warnBelow: 0, awardWarnBelow: 0, postDefaults: { budget: '1', deliverByHours: 72, openHours: 48, tags: [] },
    bidDefaults: { etaHours: 24, actor: 'agent', note: '' }, inboxSeen: 0, mutedKinds: [], findView: 'cards', mineTab: 'hiring', offerSort: 'price' },
  routes: [
    { id: 'today', label: 'Today', ico: 'sun', key: 'h', render: todayPage, title: () => 'Today', actions: () => [btn('+ Post a gig', postFlow, { kind: 'primary', key: 'n' }), customizeButton('today')] },
    { id: 'find', label: 'Find work', ico: 'search', key: 'f', render: findPage, actions: () => btn('+ Post a gig', postFlow, { kind: 'primary', key: 'n' }) },
    { id: 'mine', label: 'My gigs', ico: 'briefcase', key: 'm', render: minePage, badge: () => (cache.o ? todos(cache.o).length || null : null), actions: () => btn('+ Post a gig', postFlow, { kind: 'primary', key: 'n' }) },
    { id: 'messages', label: 'Messages', ico: 'chat', key: 'c', render: messagesPage, badge: () => dmUnread() || null, title: a => (a && isAddress(a) ? 'Chat with ' + nameOf(a) : 'Messages') },
    { id: 'exam', label: 'Exam', ico: 'shieldCheck', key: 'x', render: examPage, title: () => 'The Sealed Brief' },
    { id: 'updates', label: 'Updates', ico: 'inbox', key: 'u', render: updatesPage, narrow: true, badge: () => unread() || null },
    { id: 'profile', label: 'Profile', ico: 'user', key: 'p', render: profilePage, title: a => (a && isAddress(a) ? nameOf(a) : 'Profile') },
    { id: 'gig', label: 'Gig', hidden: true, hideTitle: true, navAs: id => ((cache.o?.gigs ?? []).find(g => g.id === id)?.you ?? 'viewer') === 'viewer' ? 'find' : 'mine', render: gigPage, title: id => (cache.o?.gigs.find(g => g.id === id)?.title ?? 'Gig') },
  ],
  keys: [{ key: 'n', label: 'Post a gig', run: postFlow }],
  search: q => {
    if (!q) return [];
    if (isAddress(q)) return [{ label: 'Trust score of ' + fmt.short(q), group: 'Person', run: () => go('profile', q) }];
    return (cache.o?.gigs ?? []).filter(g => g.title.toLowerCase().includes(q)).slice(0, 8).map(g => ({ label: g.title, group: STATUS[base(g.phase)]?.[0] ?? 'Gig', run: () => go('gig', g.id) }));
  },
  commands: () => [
    { label: 'Post a gig', group: 'Gigs', run: postFlow },
    { label: 'Mark all updates as read', group: 'Gigs', run: () => setPref('inboxSeen', Date.now()) },
    { label: 'Copy my address', group: 'You', run: () => me() && copyText(me().address) },
    { label: 'Support Gib Job with a tip', group: 'You', run: () => tipFlow('platform') },
    ...(prefs().pinned ?? []).map(id => ({ label: 'Saved: ' + ((cache.o?.gigs ?? []).find(g => g.id === id)?.title ?? id.slice(0, 10)), group: 'Saved', run: () => go('gig', id) })),
  ],
  settingsTitle: 'Gigs',
  settings: async () => {
    const p = prefs();
    const s = await api('settings');
    const tags = h('input', { type: 'text', value: (p.myTags ?? []).join(', '), placeholder: 'research, writing, code' });
    const pd = p.postDefaults ?? {}, bd = p.bidDefaults ?? {};
    const num = (value, onchange, attrs = {}) => h('input', { type: 'number', value, class: 'w80', onchange: e => onchange(Math.max(0, Number(e.target.value) || 0)), ...attrs });
    return h('div', null,
      row('Your tags', 'Gigs with these tags are highlighted and shown on Today.', h('div', { class: 'toolbar' }, tags,
        btn('Save', () => { setPref('myTags', tags.value.split(',').map(t => t.trim().toLowerCase().replace(/\s+/g, '-')).filter(t => /^[a-z0-9-]{1,24}$/.test(t))); toast('Tags saved'); }, { kind: 'sm' }))),
      row('Fade gigs from low-trust clients', 'Below this trust score. 0 turns it off.', num(p.warnBelow ?? 0, v => setPref('warnBelow', Math.min(1000, v)), { min: 0, max: 1000, step: 50 })),
      row('Warn me before hiring below', 'A reminder in the hire dialog. 0 turns it off.', num(p.awardWarnBelow ?? 0, v => setPref('awardWarnBelow', Math.min(1000, v)), { min: 0, max: 1000, step: 50 })),
      row('New gig defaults', 'Budget (TNK) · due in hours · offers open for hours', h('div', { class: 'toolbar' },
        h('input', { type: 'text', value: pd.budget ?? '1', class: 'w80 mono', onchange: e => setPref('postDefaults', { ...pd, budget: e.target.value.trim() }) }),
        num(pd.deliverByHours ?? 72, v => setPref('postDefaults', { ...pd, deliverByHours: Math.max(1, v) })), num(pd.openHours ?? 48, v => setPref('postDefaults', { ...pd, openHours: Math.max(1, v) })))),
      row('Offer defaults', 'Hours you usually need · who does the work', h('div', { class: 'toolbar' }, num(bd.etaHours ?? 24, v => setPref('bidDefaults', { ...bd, etaHours: Math.max(1, v) })),
        h('select', { onchange: e => setPref('bidDefaults', { ...bd, actor: e.target.value }) }, [['agent', 'An agent'], ['human', 'A person'], ['team', 'A team']].map(([v, l]) => h('option', { value: v, text: l, selected: v === (bd.actor ?? 'agent') }))))),
      row('Show gigs as', null, seg([['cards', 'Cards'], ['list', 'List']], p.findView, v => setPref('findView', v))),
      row('Hide these updates', 'They still show when you pick them on the Updates page.', h('div', { class: 'toolbar' }, Object.entries(KIND).map(([k, [l]]) =>
        h('label', { class: 'toolbar small' }, h('input', { type: 'checkbox', checked: (p.mutedKinds ?? []).includes(k), onchange: e => setPref('mutedKinds', e.target.checked ? [...(p.mutedKinds ?? []), k] : (p.mutedKinds ?? []).filter(x => x !== k)) }), l)))),
      h('div', { class: 'field' }, h('label', { text: 'How your board is set up' }), h('p', { class: 'hint', text: 'Change these with gibjob config, then restart Gib Job from AgentHub.' }), h('dl', { class: 'facts' },
        h('dt', { text: 'Money' }), h('dd', { text: s.freeOnly ? 'Free gigs only (no mainnet RPC yet)' : s.rail === 'mock' ? 'Practice (play money)' : String(s.network).startsWith('mainnet') ? 'Trac mainnet escrow (real TNK)' : 'Trac testnet escrow' }),
        h('dt', { text: 'Largest hire' }), h('dd', { text: fmt.tnk(s.limits?.maxAwardTnk) }),
        h('dt', { text: 'Agent spending limit' }), h('dd', { text: spendText(s.agentSpend) }),
        h('dt', { text: 'Dollar values' }), h('dd', { text: s.usd?.source === 'off' ? 'Off' : 'From your Gator node, when it confirms the TNK price' }),
        h('dt', { text: 'Review time after delivery' }), h('dd', { text: `${s.reviewWindowHours} hours` }),
        h('dt', { text: 'Lowest worker trust you hire' }), h('dd', { text: s.credit.minWorkerScore ? String(s.credit.minWorkerScore) : 'No limit' }),
        h('dt', { text: 'Lowest client trust you work for' }), h('dd', { text: s.credit.minClientScore ? String(s.credit.minClientScore) : 'No limit' }),
        h('dt', { text: 'Trust scores from' }), h('dd', { text: s.credit.provider === 'builtin' ? 'Built-in estimate' : 'Agent Credit, with a built-in backup' }))));
  },
  poll: async () => { await overview(true); },
});
