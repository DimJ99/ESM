// Sentence builder: an English sentence in, the whole sentence out in Serbian or Macedonian.
//
// A scene (template, see sentences.js) is filled per card — who, where, what, when — and
// rendered into chunks: the subject, the verb (with its auxiliary and any short pronoun),
// each preposition + noun, fixed words. Every chunk is built with the other modules'
// grammar (verb forms, noun cases, adjective endings, articles, possessives) and checked
// on its own, in any order. A wrong chunk only fails the skill it points at: "sa Dimitrij"
// fails the instrumental after sa, not the verb.
//
// Serbian clitics (sam, je, ću, mi, se…) float: they're matched anywhere, then checked for
// second position and their order inside the cluster.
//
// A sentence item: { mod: 'sent', lang, tid, tense, person, neg, g, fill }
//   g = gender behind the pronoun (he / she, and the default past ending)
//   fill = the chosen words, one per slot (S = the subject when it isn't a pronoun)
import { VERB_BY_ID, LANGS, TENSES, formsFor, hintFor, hasLang, normalize, loose, skeleton, editDistance, check as checkVerb } from './engine.js';
import { NOUN_BY_ID, srSlot, agreeSR, mkPoss, CASES, CASE_NAMES } from './nounEngine.js';
import { ADJ_BY_ID } from './adjectives.js';
import { NAMES, FAMILY, PEOPLE_PL, OWNER_IDS, ONE_OWNER, EN_FAMILY, CITIES, VENUES, EXTRA_NOUNS, EN_NOUNS, WHEN, ADVERBS, HOURS,
  NUMBERS, WORDS, EXTRA_VERBS, EN_PAST, EN_ING, TEMPLATES } from './sentences.js';

export { TEMPLATES };

// The extra verbs join the verb table, so their forms, hints and skills work everywhere.
for (const v of EXTRA_VERBS) if (!VERB_BY_ID[v.id]) VERB_BY_ID[v.id] = v;

const byId = list => Object.fromEntries(list.map(x => [x.id, x]));
export const TEMPLATE_BY_ID = byId(TEMPLATES);
const NAME_BY_ID = byId(NAMES), CITY_BY_ID = byId(CITIES), VENUE_BY_ID = byId(VENUES), WHEN_BY_ID = byId(WHEN);
const ADV_BY_ID = byId(ADVERBS), HOUR_BY_ID = byId(HOURS), NUM_BY_ID = byId(NUMBERS), EXTRA_BY_ID = byId(EXTRA_NOUNS);
const NOUN = id => NOUN_BY_ID[id] || EXTRA_BY_ID[id];

const words = s => s.split(' ');
const sp = s => s.replace(/_/g, ' ');
const alts = s => s.split('/').map(sp);
const pick = list => list[Math.floor(Math.random() * list.length)];
const uniq = list => [...new Set(list)];
const cartesian = lists => lists.reduce((acc, l) => acc.flatMap(a => l.map(b => a ? `${a} ${b}` : b)), ['']);
const OTHER = { sr: 'mk', mk: 'sr' };
const CASE_IDX = { nom: 0, gen: 1, dat: 2, acc: 3, voc: 4, ins: 5, loc: 6 };

// ---------- pronouns & clitics ----------

const SR_PRON = [['ja'], ['ti'], ['on', 'ona', 'ono'], ['mi'], ['vi'], ['oni', 'one']];
const MK_PRON = [['јас'], ['ти'], ['тој', 'таа', 'тоа'], ['ние'], ['вие'], ['тие']];
const pronounsOf = (lang, p, g) => {
  const list = (lang === 'sr' ? SR_PRON : MK_PRON)[p];
  if (p === 2) return [list[{ m: 0, f: 1, n: 2 }[g || 'm']]];
  return list;
};
// short pronouns: [person][m/f] for the third singular
const CLITIC = {
  sr: { dat: ['mi', 'ti', ['mu', 'joj'], 'nam', 'vam', 'im'], acc: ['me', 'te', ['ga', 'je'], 'nas', 'vas', 'ih'] },
  mk: { dat: ['ми', 'ти', ['му', 'ѝ'], 'ни', 'ви', 'им'], acc: ['ме', 'те', ['го', 'ја'], 'нè', 'ве', 'ги'] },
};
const cliticFor = (lang, cas, p, g) => {
  const c = CLITIC[lang][cas][p];
  return Array.isArray(c) ? c[g === 'f' ? 1 : 0] : c;
};
// a noun's doubling clitic (Macedonian): him / her / them
const nounClitic = (cas, g, pl) => pl ? (cas === 'acc' ? 'ги' : 'им') : cliticFor('mk', cas, 2, g);

// Serbian clitics and their order in the cluster: li · aux · dative · accusative · se · je
const SR_CL_RANK = { li: 0, sam: 1, si: 1, smo: 1, ste: 1, su: 1, 'ću': 1, 'ćeš': 1, 'će': 1, 'ćemo': 1, 'ćete': 1,
  mi: 2, ti: 2, mu: 2, joj: 2, nam: 2, vam: 2, im: 2, me: 3, te: 3, ga: 3, ih: 3, se: 4, je: 5 };
const isSrClitic = t => t in SR_CL_RANK;
const MK_KIN_CL = ['ми', 'ти', 'му', 'ѝ', 'ни', 'ви', 'им'];
const SR_POSS_BASE = { 0: 'moj', 1: 'tvoj', 4: 'naš', 5: 'vaš' };
const MK_POSS_BASE = { 0: 'мој', 1: 'твој', 4: 'наш', 5: 'ваш' };
const EN_OWNER = { 0: 'my', 1: 'your', 4: 'our', 5: 'your' };
// "your" said to "you all" is vaš / ваш
const ownerOf = (val, item) => val.o === 1 && item && item.person === 4 ? 5 : val.o;

// Serbian possessive (moj / tvoj / naš) in any gender, number and case.
function srPossForm(owner, gk, c, anim) {
  const st = SR_POSS_BASE[owner];
  const contracted = owner === 0 || owner === 1;      // mog / mom, tvog / tvom; naš → našeg / našem
  const gen = contracted ? `${st.slice(0, -1)}g/${st}eg` : `${st}eg`;
  const dat = contracted ? `${st.slice(0, -1)}m/${st}em` : `${st}em`;
  const T = {
    m: [st, gen, dat, anim ? gen : st, st, `${st}im`, dat],
    f: [`${st}a`, `${st}e`, `${st}oj`, `${st}u`, `${st}a`, `${st}om`, `${st}oj`],
    n: [`${st}e`, gen, dat, `${st}e`, `${st}e`, `${st}im`, dat],
    plM: [`${st}i`, `${st}ih`, `${st}im`, `${st}e`, `${st}i`, `${st}im`, `${st}im`],
    plF: [`${st}e`, `${st}ih`, `${st}im`, `${st}e`, `${st}e`, `${st}im`, `${st}im`],
    plN: [`${st}a`, `${st}ih`, `${st}im`, `${st}a`, `${st}a`, `${st}im`, `${st}im`],
  };
  return T[gk][c].split('/');
}
const gKey = (g, num) => num === 'sg' ? g : 'pl' + g.toUpperCase();
const mkIdx = (g, pl) => pl || g === 'pl' ? 3 : { m: 0, f: 1, n: 2 }[g];

// ---------- English ----------

const EN_SUBJ = ['I', 'you', 'he', 'we', 'you all', 'they'];
const EN_OBJ = ['me', 'you', 'him', 'us', 'you all', 'them'];
const enSubjPron = (p, g) => p === 2 ? (g === 'f' ? 'she' : g === 'n' ? 'it' : 'he') : EN_SUBJ[p];
const enObjPron = (p, g) => p === 2 ? (g === 'f' ? 'her' : 'him') : EN_OBJ[p];
const anA = w => (/^[aeiou]/i.test(w) ? 'an ' : 'a ') + w;
const enPast = w => EN_PAST[w] || (w.endsWith('e') ? w + 'd' : /[^aeiou]y$/.test(w) ? w.slice(0, -1) + 'ied'
  : /^(stop|plan|shop)$/.test(w) ? w + w.slice(-1) + 'ed' : w + 'ed');
const enIng = w => EN_ING[w] || (w.endsWith('ie') ? w.slice(0, -2) + 'ying' : /[^e]e$/.test(w) ? w.slice(0, -1) + 'ing' : w + 'ing');
const en3 = w => ({ have: 'has', do: 'does', go: 'goes' })[w] || (/(s|sh|ch|x|o)$/.test(w) ? w + 'es'
  : /[^aeiou]y$/.test(w) ? w.slice(0, -1) + 'ies' : w + 's');

export function enVerb(base, tense, p, neg, prog = false) {
  const [w, ...rest] = base.split(' ');
  const tail = rest.length ? ' ' + rest.join(' ') : '';
  const s3 = p === 2;
  const be = ['am', 'are', 'is', 'are', 'are', 'are'][p];
  const beNeg = ['am not', "aren't", "isn't", "aren't", "aren't", "aren't"][p];
  if (base === 'be') {
    if (tense === 'pres') return neg ? beNeg : be;
    if (tense === 'past') return (p === 0 || p === 2 ? 'was' : 'were') + (neg ? "n't" : '');
    return neg ? "won't be" : 'will be';
  }
  if (base === 'can') return { pres: neg ? "can't" : 'can', past: neg ? "couldn't" : 'could', fut: neg ? "won't be able to" : 'will be able to' }[tense];
  if (base === 'have to') {
    if (tense === 'pres') return neg ? `${s3 ? "doesn't" : "don't"} have to` : s3 ? 'has to' : 'have to';
    if (tense === 'past') return neg ? "didn't have to" : 'had to';
    return neg ? "won't have to" : 'will have to';
  }
  if (tense === 'pres') {
    if (prog) return `${neg ? beNeg : be} ${enIng(w)}${tail}`;
    return neg ? `${s3 ? "doesn't" : "don't"} ${w}${tail}` : (s3 ? en3(w) : w) + tail;
  }
  if (tense === 'past') return neg ? `didn't ${w}${tail}` : enPast(w) + tail;
  return `${neg ? "won't" : 'will'} ${w}${tail}`;
}

const contract = s => s.replace(/\bI am\b/g, "I'm").replace(/\byou are\b/g, "you're").replace(/\b(he|she|it) is\b/g, "$1's")
  .replace(/\bwe are\b/g, "we're").replace(/\bthey are\b/g, "they're")
  .replace(/\b(I|you|he|she|it|we|they) will\b/g, "$1'll");

// ---------- the lexicon, per slot ----------

const tmplOf = item => TEMPLATE_BY_ID[item.tid];
const spec = s => typeof s === 'string' ? { t: s } : s;

// What a person value is in each language: forms per case, gender, English.
function personInfo(val) {
  if (val.k === 'name') {
    const n = NAME_BY_ID[val.id];
    return { g: { sr: n.g, mk: n.g }, pl: false, en: n.en };
  }
  const noun = NOUN(val.id);
  const pl = val.k === 'ppl';
  const enN = pl ? { parent: 'parents', friend: 'friends' }[val.id] : EN_FAMILY[val.id] || noun.en.split(/[ /]/)[0];
  return { g: { sr: agreeSR(noun, pl ? 'pl' : 'sg')[0], mk: noun.mk.g }, pl, en: `${EN_OWNER[val.o]} ${enN}` };
}

// Accepted genders for the subject, per language: pronouns for "I / you / we" may be either.
function subjectOf(item) {
  const t = tmplOf(item);
  const S = item.fill?.S;
  if (S) {
    const info = personInfo(S);
    return { np: S, person: info.pl ? 5 : 2, genders: { sr: [info.g.sr], mk: [info.g.mk] }, pl: info.pl, en: info.en,
      enPron: info.pl ? 'they' : enSubjPron(2, info.g.sr) };
  }
  const p = item.person;
  const g = item.g || 'm';
  const genders = p === 2 ? [g] : uniq([g, g === 'm' ? 'f' : 'm']);
  return { np: null, person: p, genders: { sr: genders, mk: genders }, pl: p >= 3, en: enSubjPron(p, g), enPron: enSubjPron(p, g) };
}

// ---------- verbs ----------

// 'go' / 'goto:pf' / ['a', 'b'] / { pres: …, past: … } → [{ id, aspect }]
function verbSpecs(v, tense) {
  let s = v;
  if (s && !Array.isArray(s) && typeof s === 'object') s = s[tense] ?? s._;
  return [].concat(s).map(x => {
    const [id, a] = x.split(':');
    return { id, aspect: a === 'pf' ? 'pf' : 'impf' };
  });
}

// Macedonian: the short pronoun goes after не / ќе / нема да and before се (ќе ми даде, не ти донесов).
function mkInsertClitic(form, cl) {
  const m = form.match(/^((?:нема да|не|ќе) )?(се )?(.*)$/);
  return `${m[1] || ''}${cl} ${m[2] || ''}${m[3]}`;
}

// The verb chunk: every accepted form, split into core words and clitics (Serbian).
function verbChunk(item, lang, which, subj, clause) {
  const t = tmplOf(item);
  const v = which === 'V2' ? t.v2 : t.v;
  const da = which === 'V2' && v.mode === 'da';
  const tense = da ? 'pres' : item.tense;
  const neg = da ? false : neg2(item, which);
  const specs = verbSpecs(v[lang], tense).filter(s => VERB_BY_ID[s.id] && hasLang(VERB_BY_ID[s.id], lang, s.aspect));
  if (!specs.length) throw new Error(`no ${lang} verb for ${item.tid} ${tense}`);
  const genders = subj.genders[lang];
  const oc = t.oc && which === 'V' && (!t.oc.langs || t.oc.langs.includes(lang)) ? t.oc : null;
  let cl = null;
  if (oc) {
    const val = item.fill[oc.slot];
    if (val?.k === 'rec') cl = cliticFor(lang, oc.case, val.p, val.g);
    else if (val) {
      const g = val.k === 'obj' ? NOUN(val.id).mk.g : personInfo(val).g.mk;
      cl = nounClitic(oc.case, g === 'pl' ? 'm' : g, isObjPl(val) || g === 'pl' || val.k === 'ppl');
    }
  }
  const out = [], seen = new Set(), verbItems = [];
  for (const s of specs) {
    const verb = VERB_BY_ID[s.id];
    for (const g of genders) {
      const gender = lang === 'sr' && tense === 'past' ? g : null;
      verbItems.push({ lang, verbId: s.id, tense, person: subj.person, gender, neg, aspect: s.aspect });
      let forms = formsFor(verb, lang, tense, subj.person, gender, neg, s.aspect);
      if (da) {
        const pres = forms.map(f => (lang === 'sr' ? 'da ' : 'да ') + f.replace(/^(.*) se$/, 'se $1'));
        forms = lang === 'sr' ? [...pres, hintFor(verb, 'sr', s.aspect)] : pres;
      }
      for (let f of forms) {
        if (cl && lang === 'mk') f = mkInsertClitic(f, cl);
        const toks = words(f);
        let alt;
        if (lang === 'sr' && !da) {
          alt = { core: toks.filter(x => !isSrClitic(x)), cl: toks.filter(isSrClitic) };
          if (cl) alt.cl.push(cl);
        } else alt = { core: toks, cl: [] };
        const key = alt.core.join(' ') + '|' + [...alt.cl].sort().join(' ');
        if (!seen.has(key)) { seen.add(key); out.push(alt); }
      }
    }
  }
  const canon = verbItems[0];
  const verb = VERB_BY_ID[canon.verbId];
  const hint = da ? [lang === 'sr' ? 'da' : 'да', hintFor(verb, lang, canon.aspect)]
    : [`${hintFor(verb, lang, canon.aspect)} (${TENSES[tense].en})`];
  // one gender accepted = the ending is tracked (agreement); several = only the verb itself
  const skillItem = { ...canon, gender: genders.length === 1 ? canon.gender : null };
  const extra = [];
  if (cl) {
    const val = item.fill[oc.slot];
    extra.push(val.k === 'rec' ? `sfr|${lang}|rec-${oc.case}` : `sfr|mk|dbl`);
    if (lang === 'mk') extra.push('sclit|mk|oc');
  }
  return { k: 'verb', which, clause, alts: out, hint, verbItems, skillItem, extra, rec: cl, da };
}
const neg2 = (item, which) => which === 'V' ? !!item.neg : false;

// ---------- slots ----------

const isObjPl = val => val?.k === 'obj' && (val.n || val.pl);
const DEF_PL = new Set(['key']);
// adjectives that only fit some things: hot coffee, not hot beer
const ADJ_ONLY = { hot: ['coffee', 'tea', 'soup', 'milk', 'water', 'pizza', 'burek', 'sandwich'],
  cold: ['coffee', 'tea', 'juice', 'beer', 'water', 'milk', 'wine', 'pizza', 'soup'] };     // "the keys" — kept plural

// Forms of a slot value in a language and case / place mode. Returns null for an empty slot.
function slotForms(val, lang, mod, item) {
  const c = CASE_IDX[mod] ?? 0;
  switch (val.k) {
    case 'name': {
      const n = NAME_BY_ID[val.id];
      return { alts: lang === 'sr' ? [words(n.sr)[c]] : [n.mk], hint: [lang === 'sr' ? words(n.sr)[0] : n.mk],
        vocab: `svoc|${lang}|name:${val.id}`, head: lang === 'sr' ? words(n.sr) : [n.mk], note: n.note };
    }
    case 'fam': case 'ppl': {
      const noun = NOUN(val.id);
      const num = val.k === 'ppl' ? 'pl' : 'sg';
      const extra = [];
      const o = ownerOf(val, item);
      if (lang === 'sr') {
        const [g, n] = agreeSR(noun, num);
        const poss = srPossForm(o, gKey(g, n), c, noun.sr.anim);
        const nf = srSlot(noun, num, c);
        return { alts: cartesian([poss, nf]), hint: [`${srPossForm(o, gKey(g, n), 0)[0]} ${srSlot(noun, num, 0)[0]}`],
          vocab: `nstem|sr|${val.id}`, poss: `sfr|sr|poss`, head: allSr(noun), possForms: allSrPoss(o) };
      }
      const mk = noun.mk;
      const w = num === 'pl' ? mk.pl : mk.sg;
      const possStyle = `${mkPoss(o, mk.g, num)} ${w}`;
      // a subject with a dative clitic after it: Нашиот братучед ви раскажа (not Братучед ни ви)
      const t = item && TEMPLATE_BY_ID[item.tid];
      const pile = mod === 'nom' && t && t.oc && t.oc.case === 'dat' && (!t.oc.langs || t.oc.langs.includes('mk'));
      const kin = `${w} ${MK_KIN_CL[o]}`;
      const forms = num === 'sg' && mk.kin ? (pile ? [possStyle, kin] : [kin, possStyle]) : [possStyle];
      return { alts: forms, hint: [MK_POSS_BASE[o], w], vocab: `nstem|mk|${val.id}`, poss: 'sfr|mk|own',
        head: [mk.sg, mk.pl, mk.def, mk.plDef].filter(Boolean), extra };
    }
    case 'city': {
      const city = CITY_BY_ID[val.id];
      const base = { vocab: `svoc|${lang}|city:${val.id}` };
      if (lang === 'sr') {
        const f = words(city.sr).map(sp);
        const nom = f[0], gen = f[1], acc = f[2], loc = f[3];
        const by = { nom, gen, acc, loc };
        if (mod === 'to') return { ...base, alts: [`u ${acc}`], hint: ['u', nom], prep: ['u'], main: 'sfr|sr|to', head: f };
        if (mod === 'at') return { ...base, alts: [`u ${loc}`], hint: ['u', nom], prep: ['u'], main: 'sfr|sr|at', head: f };
        if (mod === 'from') return { ...base, alts: [`iz ${gen}`], hint: ['iz', nom], prep: ['iz'], main: 'sfr|sr|from', head: f };
        return { ...base, alts: [by[mod] || nom], hint: [nom], head: f };
      }
      const m = sp(city.mk);
      if (mod === 'to' || mod === 'at') return { ...base, alts: [`во ${m}`], hint: ['во', m], prep: ['во'], main: `sfr|mk|${mod}`, head: [m] };
      if (mod === 'from') return { ...base, alts: [`од ${m}`], hint: ['од', m], prep: ['од'], main: 'sfr|mk|from', head: [m] };
      return { ...base, alts: [m], hint: [m], head: [m] };
    }
    case 'venue': {
      const v = VENUE_BY_ID[val.id];
      const vocab = `svoc|${lang}|venue:${val.id}`;
      if (v.fixed) {
        const m = mod === 'to' || mod === 'at' || mod === 'from' ? mod : 'at';
        return { alts: alts(v[lang][m]), hint: v[lang].hint.split(' · '), vocab, main: `sfr|${lang}|${m}`, fixed: true };
      }
      const noun = NOUN(val.id);
      if (lang === 'sr') {
        const nom = srSlot(noun, 'sg', 0)[0];
        const head = allSr(noun);
        if (mod === 'to') return { alts: srSlot(noun, 'sg', 3).map(f => `${v.sr} ${f}`), hint: [v.sr, nom], prep: [v.sr], main: 'sfr|sr|to', vocab, head };
        if (mod === 'at') return { alts: srSlot(noun, 'sg', 6).map(f => `${v.sr} ${f}`), hint: [v.sr, nom], prep: [v.sr], main: 'sfr|sr|at', vocab, head };
        if (mod === 'from') {
          const p = v.sr === 'u' ? ['iz'] : ['sa', 's'];
          return { alts: cartesian([p, srSlot(noun, 'sg', 1)]), hint: [p[0], nom], prep: p, main: 'sfr|sr|from', vocab, head };
        }
        return { alts: srSlot(noun, 'sg', c), hint: [nom], vocab, head };
      }
      const mk = noun.mk;
      const head = [mk.sg, mk.def, mk.pl, mk.plDef].filter(Boolean);
      if (mod === 'def') return { alts: [mk.def], hint: [mk.sg], vocab, head, main: 'sfr|mk|def' };
      const forms = mod === 'to' || spec(item ? slotSpecOf(item, val) : {}).ind ? [mk.sg, mk.def] : [mk.def, mk.sg];
      if (mod === 'to' || mod === 'at') return { alts: forms.map(f => `${v.mk} ${f}`), hint: [v.mk, mk.sg], prep: [v.mk], main: `sfr|mk|${mod}`, vocab, head };
      if (mod === 'from') return { alts: [mk.def, mk.sg].map(f => `од ${f}`), hint: ['од', mk.sg], prep: ['од'], main: 'sfr|mk|from', vocab, head };
      return { alts: [mk.sg, mk.def], hint: [mk.sg], vocab, head };
    }
    case 'obj': return objForms(val, lang, c, mod);
    case 'when': case 'adv': {
      const w = (val.k === 'when' ? WHEN_BY_ID : ADV_BY_ID)[val.id];
      const h = w[lang + 'H'];
      return { alts: alts(w[lang]), hint: h ? h.split(' · ') : [alts(w[lang])[0]], word: `sword|${lang}|${val.k === 'when' ? 'w' : 'a'}:${val.id}`, fixed: true };
    }
    case 'hour': {
      const h = HOUR_BY_ID[val.id];
      return { alts: [h[lang]], hint: [h[lang]], fixed: true };
    }
    case 'padj': {
      const adj = ADJ_BY_ID[val.id];
      const subj = subjectOf(item);
      const gs = subj.genders[lang];
      let forms;
      if (lang === 'sr') forms = uniq(gs.flatMap(g => words(adj.sr[gKey(g, subj.pl ? 'pl' : 'sg')])[0].split('/')));
      else forms = uniq(gs.map(g => words(adj.mk.forms)[mkIdx(g, subj.pl)]));
      const gk = lang === 'sr' ? gKey(gs[0], subj.pl ? 'pl' : 'sg') : ['m', 'f', 'n', 'pl'][mkIdx(gs[0], subj.pl)];
      return { alts: forms, hint: [lang === 'sr' ? words(adj.sr.m)[0].split('/')[0] : words(adj.mk.forms)[0]],
        vocab: `astem|${lang}|${val.id}`, adjSkill: gs.length === 1 ? `aagr|${lang}|${gk}` : null,
        head: lang === 'sr' ? ['m', 'f', 'n', 'plM', 'plF', 'plN'].flatMap(k => words(adj.sr[k])[0].split('/')) : words(adj.mk.forms), isAdj: true };
    }
  }
  return null;
}

function slotSpecOf(item, val) {
  const t = tmplOf(item);
  for (const [name, s] of Object.entries(t.s || {})) if (item.fill[name] === val) return spec(s);
  return {};
}

const allSr = noun => ['sg', 'pl'].flatMap(n => noun.sr[n] ? words(noun.sr[n]).flatMap(x => x.split('/')) : []);
const allSrPoss = o => ['m', 'f', 'n', 'plM', 'plF', 'plN'].flatMap(gk => [0, 1, 2, 3, 5, 6].flatMap(c => srPossForm(o, gk, c, true).concat(srPossForm(o, gk, c, false))));

// Objects: a number (pet kolača · пет колачи), an adjective (veliku picu · голема пица),
// the definite (Macedonian клучевите), or just the noun.
function objForms(val, lang, c, mod) {
  const noun = NOUN(val.id);
  const vocab = noun === NOUN_BY_ID[val.id] ? `nstem|${lang}|${val.id}` : `svoc|${lang}|obj:${val.id}`;
  const out = { vocab };
  if (lang === 'sr') {
    out.head = allSr(noun);
    const nom = srSlot(noun, noun.sr.sg ? 'sg' : 'pl', 0)[0];
    if (val.n) {
      const num = NUM_BY_ID[val.n];
      const fem = noun.sr.g === 'f';
      const nw = val.n === 2 && fem ? num.srF : num.sr;
      const forms = val.n >= 5 ? srSlot(noun, 'pl', 1) : fem ? srSlot(noun, 'pl', 0) : srSlot(noun, 'sg', 1);
      return { ...out, alts: forms.map(f => `${nw} ${f}`), hint: [num.sr, nom], main: 'sfr|sr|cnt', count: true, numWords: NUMBERS.flatMap(n => [n.sr, n.srF].filter(Boolean)) };
    }
    const num = val.pl ? 'pl' : noun.sr.sg ? 'sg' : 'pl';
    let nf = srSlot(noun, num, c);
    if (mod === 'acc' && (EN_NOUNS[val.id]?.mass || noun.mass) && !val.adj) nf = [...nf, ...srSlot(noun, num, 1)];   // hoću vode: partitive
    if (val.adj) {
      const adj = ADJ_BY_ID[val.adj];
      const [g, n] = agreeSR(noun, num);
      const gk = gKey(g, n);
      const af = words(adj.sr[gk])[c].split('/');
      const soft = words(adj.sr.m)[1].endsWith('eg');
      return { ...out, alts: cartesian([af, nf]), hint: [words(adj.sr.m)[0].split('/')[0], nom],
        adjSkill: `aend|sr|${CASES[c]}|${gk}|${soft ? 's' : 'h'}`, adjStem: `astem|sr|${val.adj}`,
        adjForms: ['m', 'f', 'n', 'plM', 'plF', 'plN'].flatMap(k => words(adj.sr[k]).flatMap(x => x.split('/'))) };
    }
    return { ...out, alts: nf, hint: [num === 'pl' ? srSlot(noun, 'pl', 0)[0] : nom] };
  }
  const mk = noun.mk;
  out.head = [mk.sg, mk.pl, mk.def, mk.plDef, mk.cnt].filter(Boolean);
  const base = mk.sg || mk.pl;
  if (val.n) {
    const num = NUM_BY_ID[val.n];
    const nw = val.n === 2 && mk.g !== 'm' ? num.mkF : num.mk;
    const forms = uniq([mk.cnt, mk.pl].filter(Boolean));
    return { ...out, alts: forms.map(f => `${nw} ${f}`), hint: [num.mk, base], main: 'sfr|mk|cnt', count: true, numWords: NUMBERS.flatMap(n => [n.mk, n.mkF].filter(Boolean)) };
  }
  if (val.def) {
    const f = val.pl ? mk.plDef : mk.def;
    return { ...out, alts: [f], hint: [val.pl ? mk.pl : base], main: 'sfr|mk|def' };
  }
  const pl = val.pl || !mk.sg;
  const w = pl ? mk.pl : mk.sg;
  if (val.adj) {
    const adj = ADJ_BY_ID[val.adj];
    const i = mkIdx(mk.g, pl);
    return { ...out, alts: [`${words(adj.mk.forms)[i]} ${w}`], hint: [words(adj.mk.forms)[0], base],
      adjSkill: `aagr|mk|${['m', 'f', 'n', 'pl'][i]}`, adjStem: `astem|mk|${val.adj}`, adjForms: [...words(adj.mk.forms), ...words(adj.mk.def || '')] };
  }
  return { ...out, alts: [w], hint: [w] };
}

// ---------- English rendering ----------

function enSlot(val, mod, item, sp0) {
  if (!val) return null;
  const s = sp0 || {};
  switch (val.k) {
    case 'name': case 'fam': case 'ppl': return personInfo(val).en;
    case 'city': {
      const n = CITY_BY_ID[val.id].en;
      return mod === 'to' ? `to ${n}` : mod === 'at' ? `in ${n}` : mod === 'from' ? `from ${n}` : n;
    }
    case 'venue': {
      const v = VENUE_BY_ID[val.id];
      if (v.fixed) return mod === 'to' ? v.enTo : mod === 'from' ? v.enFrom : mod === 'at' ? v.enAt : v.en;
      return mod === 'to' ? `to ${v.en}` : mod === 'at' ? `at ${s.ind ? v.ind : v.en}` : mod === 'from' ? `from ${v.en}`
        : v.en.startsWith('the ') ? v.en : `the ${v.en}`;
    }
    case 'obj': {
      const noun = NOUN(val.id);
      const info = EN_NOUNS[val.id] || { en: noun.en, pl: noun.enPl, mass: noun.mass };
      if (val.n) return `${NUM_BY_ID[val.n].en} ${info.pl}`;
      if (val.def) return `the ${val.pl ? info.pl : info.en}`;
      const adj = val.adj ? ADJ_BY_ID[val.adj].en.split(/[ /]/)[0] + ' ' : '';
      if (s.generic || info.mass) return adj + info.en;
      return anA(adj + info.en);
    }
    case 'when': return WHEN_BY_ID[val.id].en;
    case 'adv': return ADV_BY_ID[val.id].en;
    case 'hour': return HOUR_BY_ID[val.id].en;
    case 'rec': return enObjPron(val.p, val.g);
    case 'padj': return ADJ_BY_ID[val.id].en.split(/[ /]/)[0];
  }
  return '';
}

const AUX_EN = /^(am|are|is|was|were|will|won't|have|has|had|do|does|did|don't|doesn't|didn't|can|can't|could|couldn't|aren't|isn't|wasn't|weren't)$/;

export function sentEnglish(item) {
  const t = tmplOf(item);
  if (!item.fill) return t.title;
  const subj = subjectOf(item);
  const neverAdv = Object.values(item.fill).some(v => v?.k === 'adv' && ADV_BY_ID[v.id].neg);
  const enNeg = item.neg && !neverAdv;
  const verb = (which, mod) => {
    const v = which === 'V2' ? t.v2 : t.v;
    const base = typeof v.en === 'string' ? v.en : v.en[item.tense];
    if (which === 'V2' && v.mode === 'da') return base;
    const prog = which === 'V2' ? !!t.enProg2 : !!t.enProg;
    let s = enVerb(base, item.tense, subj.person, which === 'V' && enNeg, prog);
    if (mod) {
      const ws = s.split(' ');
      s = ws.length > 1 && AUX_EN.test(ws[0]) ? [ws[0], mod, ...ws.slice(1)].join(' ') : `${mod} ${s}`;
    }
    return s;
  };
  const sub = (m, name, mod) => {
    if (name === 'S') return subj.en;
    if (name === 's') return subj.enPron;
    if (name === 'V' || name === 'V2') return verb(name, mod);
    return enSlot(item.fill[name], mod, item, spec(t.s?.[name] || {}));
  };
  // optional groups: dropped when a slot inside is empty
  let s = t.en.replace(/\[([^\]]*)\]/g, (m, inner) => {
    const names = [...inner.matchAll(/\{(\w+)(?::\w+)?\}/g)].map(x => x[1]);
    return names.some(n => !['S', 's', 'V', 'V2'].includes(n) && !item.fill[n]) ? '' : inner;
  });
  s = s.replace(/\{(\w+)(?::([\w ]+))?\}/g, (m, name, mod) => sub(m, name, mod) ?? '');
  s = contract(s.replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim());
  return s.charAt(0).toUpperCase() + s.slice(1) + '.';
}

// ---------- building the sentence ----------

// "{S} {V} [sa/s {who:ins}] | pa {V2} kući" → clauses of elements
function parsePattern(p) {
  return p.split('|').map(cl => {
    const out = [];
    const re = /\[([^\]]+)\]|(\S+)/g;
    let m;
    while ((m = re.exec(cl))) {
      if (m[1]) out.push({ type: 'group', items: m[1].trim().split(/\s+/).map(parseTok) });
      else out.push(parseTok(m[2]));
    }
    return out;
  });
}
function parseTok(tok) {
  const m = tok.match(/^\{(\w+)(?::(\w+))?\}$/);
  return m ? { type: 'ph', name: m[1], mod: m[2] } : { type: 'lit', raw: tok, alts: alts(tok) };
}

const cache = new WeakMap();

// Everything needed to show and check one item: chunks in pattern order, the canonical sentence.
export function buildSentence(item) {
  if (cache.has(item)) return cache.get(item);
  const t = tmplOf(item);
  const lang = item.lang;
  const subj = subjectOf(item);
  const clauses = parsePattern(t[lang]);
  const chunks = [];
  clauses.forEach((elems, ci) => elems.forEach((el, ei) => {
    const ch = el.type === 'group' ? groupChunk(el, item, lang, subj, ci) : elemChunk(el, item, lang, subj, ci);
    if (!ch) return;
    ch.clause = ci;
    ch.conj = ei === 0 && el.type === 'lit';
    chunks.push(ch);
  }));
  for (const ch of chunks) ch.alts = ch.alts.map(a => typeof a === 'string' ? { core: words(a), cl: [] } : a);
  // Serbian future after something else: "Moji roditelji će kupiti", not "kupiće"
  if (lang === 'sr' && item.tense === 'fut') chunks.forEach((ch, i) => {
    if (ch.k !== 'verb' || ch.da || !chunks.slice(0, i).some(c => c.clause === ch.clause && !c.opt && !c.conj)) return;
    const j = ch.alts.findIndex(a => a.cl.some(c => c.startsWith('ć')) && a.core[0] !== 'da');
    if (j > 0) ch.alts.unshift(...ch.alts.splice(j, 1));
  });
  for (const ch of chunks) {
    ch.norm = ch.alts.map(a => ({ core: a.core.map(normalize).join(' ').split(' ').filter(Boolean), cl: a.cl.map(normalize) }));
    ch.display = displayOf(ch.alts[0]);
    ch.skills = chunkSkills(ch, lang);
  }
  const canonical = assemble(chunks, lang, clauses.length);
  const res = { chunks, canonical, en: sentEnglish(item) };
  cache.set(item, res);
  return res;
}

const displayOf = a => a.cl.length ? [...a.core, ...a.cl].join(' ') : a.core.join(' ');

function elemChunk(el, item, lang, subj, clause) {
  if (el.type === 'lit') return { k: 'fixed', alts: el.alts, hint: [el.alts[0]], word: `sword|${lang}|${el.raw.split('/')[0]}` };
  if (el.name === 'S') {
    if (subj.np) {
      const f = slotForms(subj.np, lang, 'nom', item);
      return { k: 'subj', ...f, alts: f.alts };
    }
    const forms = uniq(subj.genders[lang].flatMap(g => pronounsOf(lang, subj.person, subj.person === 5 || subj.person === 2 ? g : g)));
    return { k: 'subj', opt: true, alts: subj.person === 2 ? pronounsOf(lang, 2, item.g) : forms, hint: [pronounsOf(lang, subj.person, item.g)[0]] };
  }
  if (el.name === 'V' || el.name === 'V2') return verbChunk(item, lang, el.name, subj, clause);
  const val = item.fill[el.name];
  if (!val) return null;
  if (val.k === 'rec') return null;        // the short pronoun lives in the verb chunk
  const f = slotForms(val, lang, el.mod, item);
  if (!f) return null;
  let main = f.main;
  if (!main && lang === 'sr' && ['acc', 'dat', 'gen'].includes(el.mod) && !f.fixed) main = `sfr|sr|${el.mod}`;
  return { k: f.fixed ? 'fixed' : f.isAdj ? 'pa' : 'np', ...f, main };
}

// "[sa/s {who:ins}]" — the preposition and its noun as one chunk; the preposition's case is the skill.
function groupChunk(el, item, lang, subj, clause) {
  const parts = [];
  let slot = null, prep = null, mod = null;
  for (const it of el.items) {
    if (it.type === 'lit') { parts.push({ alts: it.alts, hint: [it.alts[0]] }); if (!slot) prep = it; continue; }
    let f;
    if (it.name === 'S') {
      if (!subj.np) return null;
      f = slotForms(subj.np, lang, 'nom', item);
    } else {
      const val = item.fill[it.name];
      if (!val) return null;
      f = slotForms(val, lang, it.mod, item);
    }
    slot = f; mod = it.mod;
    parts.push(f);
  }
  const prepWord = prep ? prep.raw.split('/')[0].replace(/_/g, ' ') : null;
  let main = slot.main;
  if (prep && el.items.some(i => i.name === 'S')) main = `sword|${lang}|${prep.raw.split('/')[0]}`;
  else if (prep) main = lang === 'sr' && CASE_IDX[mod] != null ? `sfr|sr|${prepWord}+${mod}` : `sfr|${lang}|${prepWord}`;
  return { k: 'np', ...slot, alts: cartesian(parts.map(p => p.alts)), hint: parts.flatMap(p => p.hint),
    prep: prep ? prep.alts.map(normalize) : slot.prep, main, subjGroup: el.items.some(i => i.name === 'S') };
}

function chunkSkills(ch, lang) {
  const out = [];
  if (ch.k === 'verb') return ch.extra.slice();     // verb skills come from srs (endings, tense, stem…)
  for (const k of [ch.main, ch.poss && ch.alts.length && ch.poss, ch.adjSkill, ch.adjStem, ch.vocab, ch.word]) if (k && !out.includes(k)) out.push(k);
  return out;
}

// The canonical sentence: Serbian clitics gathered into one cluster in second position.
function assemble(chunks, lang, nClauses) {
  const parts = [];
  for (let ci = 0; ci < nClauses; ci++) {
    const cs = chunks.filter(c => c.clause === ci && !c.opt);
    const cluster = cs.flatMap(c => c.alts[0].cl).sort((a, b) => SR_CL_RANK[a] - SR_CL_RANK[b]);
    const toks = [];
    let at = -1;
    cs.forEach((c, i) => {
      const core = c.alts[0].core;
      if (at < 0 && cluster.length && core.length) {
        if (c.conj) at = core.length;
        else if (c.k === 'verb') at = core[0] === 'ne' ? 2 : 1;
        else at = core.length;
        at += toks.length;
      }
      toks.push(...core);
    });
    if (cluster.length) toks.splice(at < 0 ? toks.length : at, 0, ...cluster);
    // Macedonian сум / си / е / сме / сте / се leans on the word before it: Уморен сум, Во Скопје сме
    if (lang === 'mk' && cs.length > 1) {
      const i = cs.findIndex(c => c.k === 'verb' && c.alts[0].core.length === 1 && MK_COP.has(c.alts[0].core[0]));
      if (i === 0 && cs[1]) {
        const at2 = cs.slice(0, i).reduce((n, c) => n + c.alts[0].core.length, 0);
        const cop = toks.splice(at2, 1)[0];
        toks.splice(at2 + cs[i + 1].alts[0].core.length, 0, cop);
      }
    }
    parts.push(toks.join(' '));
  }
  // no comma before jer / zato što / затоа што / бидејќи
  const s = parts.reduce((acc, p) => !acc ? p : acc + (NO_COMMA.test(p) ? ' ' : ', ') + p, '');
  return s.charAt(0).toUpperCase() + s.slice(1) + '.';
}

const MK_COP = new Set(['сум', 'си', 'е', 'сме', 'сте', 'се']);
const NO_COMMA = /^(jer|zato što|da|затоа што|бидејќи|да) /i;

// ---------- hints ----------

// The words to build with, in the target language's order (shown only when asked for).
export function sentHint(item) {
  const { chunks } = buildSentence(item);
  const out = [];
  for (const ch of chunks) {
    out.push(...ch.hint);
    if (ch.k === 'verb' && ch.rec) {
      const val = Object.values(item.fill).find(v => v?.k === 'rec');
      if (val) out.push(pronounsOf(item.lang, val.p, val.g)[0]);
    }
  }
  return out;
}

// ---------- checking ----------

const SR_PREPS = new Set(['u', 'na', 'iz', 'sa', 's', 'od', 'do', 'o', 'za', 'kod', 'bez', 'blizu', 'oko', 'po', 'pred', 'k', 'ka']);
const MK_PREPS = new Set(['во', 'на', 'од', 'со', 'за', 'кај', 'без', 'до', 'околу', 'по', 'пред', 'кон']);
const VERB_BLAME = { gender: 'agr', person: 'end', auxiliary: 'end', tense: 'tns', ke: 'tns', negation: 'neg', aspect: 'asp',
  verb: 'stem', diacritics: 'stem', bleed: 'stem', script: 'stem', other: 'stem' };

// Every place a chunk could sit in the answer: each accepted form, each starting point.
function candidatesFor(ch, toks, eq) {
  const out = [];
  ch.norm.forEach((alt, a) => {
    if (!alt.core.length) {
      if (alt.cl.length) out.push({ alt: a, span: [], cl: alt.cl });
      return;
    }
    for (let i = 0; i < toks.length; i++) {
      const none = Array(toks.length).fill(null);
      const span = findCoreAt(alt.core, toks, none, eq, i);
      if (span) out.push({ alt: a, span, cl: alt.cl });
    }
  });
  return out;
}

function findCoreAt(core, toks, used, eq, i) {
  if (used[i] || !eq(toks[i], core[0])) return null;
  const span = [i];
  let j = i + 1, k = 1;
  while (k < core.length) {
    while (j < toks.length && isSrClitic(toks[j]) && !eq(toks[j], core[k])) j++;
    if (j < toks.length && eq(toks[j], core[k])) { span.push(j); k++; j++; } else return null;
  }
  return span;
}

// Place as many chunks as possible (exact beats loose), each word used once.
function bestMatch(chunks, toks, used) {
  const exact = (a, b) => a === b, near = (a, b) => a === b || loose(a) === loose(b);
  // an optional chunk (the subject pronoun) never wins a word over a required one (баба ти ≠ ти)
  const cands = chunks.map(ch => [
    ...candidatesFor(ch, toks, exact).map(c => ({ ...c, status: 'ok', w: ch.opt ? 1 : 3 })),
    ...candidatesFor(ch, toks, near).map(c => ({ ...c, status: 'close', w: ch.opt ? 0.5 : 2 })),
  ]);
  const order = chunks.map((c, i) => i).sort((a, b) => (chunks[a].opt - chunks[b].opt) || cands[a].length - cands[b].length);
  const taken = Array(toks.length).fill(-1);
  let best = { score: -1, pick: [] }, steps = 0;
  const cur = [];
  const maxLeft = k => order.slice(k).reduce((s, i) => s + (cands[i].length ? 3 : 0), 0);
  (function dfs(k, score) {
    if (++steps > 20000) return;
    if (k === order.length) {
      if (score > best.score) best = { score, pick: cur.map(x => x && { ...x }) };
      return;
    }
    if (score + maxLeft(k) <= best.score) return;
    const i = order[k];
    for (const c of cands[i]) {
      if (c.span.some(x => taken[x] >= 0)) continue;
      const cls = [];
      let ok = true;
      for (const cl of c.cl) {
        const eq = c.status === 'ok' ? exact : near;
        const x = toks.findIndex((t, idx) => taken[idx] < 0 && !c.span.includes(idx) && !cls.includes(idx) && eq(t, cl));
        if (x < 0) { ok = false; break; }
        cls.push(x);
      }
      if (!ok) continue;
      c.span.forEach(x => { taken[x] = i; });
      cls.forEach(x => { taken[x] = i; });
      cur[i] = { status: c.status, alt: c.alt, span: c.span, cls };
      dfs(k + 1, score + c.w);
      c.span.forEach(x => { taken[x] = -1; });
      cls.forEach(x => { taken[x] = -1; });
      cur[i] = null;
    }
    dfs(k + 1, score);
  })(0, 0);
  return chunks.map((ch, i) => {
    const m = best.pick[i];
    if (!m) return { status: null };
    for (const x of m.span) used[x] = { ch: i, cl: false };
    for (const x of m.cls) used[x] = { ch: i, cl: true };
    return m;
  });
}

export function checkSent(item, rawAnswer, { lenient } = {}) {
  const { chunks, canonical } = buildSentence(item);
  const expected = canonical;
  const toks = normalize(rawAnswer).split(' ').filter(Boolean);
  const base = { expected, accepted: [expected] };
  if (!toks.length) return { ...base, result: 'wrong', error: 'blank', chunks: chunks.map(c => ({ text: c.display, status: 'bad', error: 'blank' })), blame: [], hard: [] };

  // the wrong alphabet altogether: Ići ću… typed in Cyrillic, or Macedonian in Latin
  const cyr = toks.join('').match(/[а-яѓђѕјљњќћџѐѝ]/g)?.length || 0, lat = toks.join('').match(/[a-zčćšžđ]/g)?.length || 0;
  if ((item.lang === 'sr' ? cyr > lat : lat > cyr)) {
    return { ...base, result: 'wrong', error: 'script', blame: [], hard: chunks.flatMap(c => c.skills.filter(k => /^(svoc|nstem)/.test(k))),
      chunks: chunks.map(c => ({ text: c.display, status: 'bad', error: 'script', hint: c.hint.join(' · ') })) };
  }

  const used = Array(toks.length).fill(null);
  const state = bestMatch(chunks, toks, used);
  // what's left: decode each missing chunk from the nearest leftover words
  const blame = [], hard = [];
  // verbs first: they're easiest to recognise (idem for ići ću) and they own the loose clitics
  const todo = chunks.map((c, i) => i).filter(i => !state[i].status && !chunks[i].opt)
    .sort((a, b) => (chunks[b].k === 'verb') - (chunks[a].k === 'verb'));
  for (let i = 0; i < chunks.length; i++)
    if (state[i].status === 'close') hard.push(...chunks[i].skills.filter(k => /^(svoc|nstem|astem|sword)/.test(k)));
  for (const i of todo) {
    const ch = chunks[i];
    const span = ch.k === 'verb' ? verbSpan(ch, toks, used, item) : nearestSpan(ch, toks, used);
    for (const x of span) used[x] = { ch: i, cl: false };
    const given = span.map(x => toks[x]);
    const { error, skills } = classifyChunk(ch, given, toks, used, item);
    if (ch.k === 'verb' && item.lang === 'sr')        // its sam / je / mi go with it
      toks.forEach((t, x) => { if (!used[x] && isSrClitic(t)) used[x] = { ch: i, cl: true }; });
    state[i] = { status: 'bad', error, given: given.join(' ') };
    blame.push(...skills);
  }
  const extra = toks.filter((t, i) => !used[i]);

  // Serbian clitics: one cluster, in second position, in the right order
  let orderErr = null;
  if (item.lang === 'sr' && state.every(s => s.status !== 'bad')) orderErr = clusterCheck(chunks, state, toks, used);
  if (orderErr) blame.push(orderErr === 'order' ? 'sclit|sr|order' : 'sclit|sr|2nd');

  const bad = state.filter(s => s.status === 'bad');
  const close = state.some(s => s.status === 'close');
  let result, error = null;
  if (bad.length) { result = 'wrong'; error = bad[0].error; }
  else if (orderErr) { result = 'wrong'; error = orderErr; }
  else if (extra.length) { result = 'wrong'; error = 'extra'; }
  else if (close) { result = lenient ? 'close' : 'wrong'; error = 'diacritics'; }
  else result = 'correct';
  return {
    ...base, result, error, blame: uniq(blame), hard: uniq(hard), extra,
    chunks: chunks.map((c, i) => ({ text: c.display, status: c.opt && !state[i].status ? 'opt' : state[i].status,
      error: state[i].error, given: state[i].given, hint: c.hint.join(' · ') })),
  };
}

// The leftover words the verb checker recognises as a form of this verb (idem for ići ću).
function verbSpan(ch, toks, used, item) {
  const prons = new Set((item.lang === 'sr' ? SR_PRON : MK_PRON).flat());
  const free = toks.map((t, i) => i).filter(i => !used[i] && !prons.has(toks[i]) && !(item.lang === 'sr' && isSrClitic(toks[i])));
  const clitics = item.lang === 'sr' ? toks.filter((t, i) => !used[i] && isSrClitic(t) && SR_CL_RANK[t] !== 2 && t !== 'se') : [];
  let best = null;
  for (let a = 0; a < free.length; a++) for (let L = 1; L <= 3 && a + L <= free.length; L++) {
    const span = free.slice(a, a + L);
    if (span.at(-1) - span[0] > L + 2) continue;
    let text = span.map(x => toks[x]).filter(t => !ch.rec || t !== normalize(ch.rec));
    if (ch.da) text = text.filter(t => t !== 'da' && t !== 'да');
    const full = [...text, ...clitics].join(' ');
    for (const vi of ch.verbItems) {
      const r = checkVerb(vi, full, { lenient: true });
      const score = r.result !== 'wrong' ? 0 : r.error === 'spelling' ? 2 : r.error && r.error !== 'other' ? 1 : null;
      if (score != null && (!best || score < best.score || (score === best.score && L > best.span.length))) best = { score, span };
    }
  }
  return best ? best.span : nearestSpan(ch, toks, used);
}

// The leftover run of words most like the chunk (by edit distance), for decoding the mistake.
function nearestSpan(ch, toks, used) {
  const target = ch.norm[0].core.join(' ') || ch.norm[0].cl.join(' ');
  const len = Math.max(1, ch.norm[0].core.length);
  let best = null;
  for (let i = 0; i < toks.length; i++) {
    for (let L = Math.max(1, len - 1); L <= len + 1; L++) {
      const span = [];
      for (let j = i; j < toks.length && span.length < L; j++) {
        if (used[j]) break;
        span.push(j);
      }
      if (span.length !== L) continue;
      const text = span.map(x => toks[x]).join(' ');
      let d = Math.min(...ch.norm.map(n => editDistance(loose(n.core.join(' ')), loose(text)))) / Math.max(target.length, 1);
      // starts with the right preposition: it's this chunk, just the wrong word (u prodavnica for u Atinu)
      if (ch.prep?.includes(toks[i]) && L === len) d = Math.min(d, 0.5);
      if (!best || d < best.d) best = { d, span };
    }
  }
  return best && best.d <= 0.75 ? best.span : [];
}

const allPreps = lang => lang === 'sr' ? SR_PREPS : MK_PREPS;

function classifyChunk(ch, given, toks, used, item) {
  const lang = item.lang;
  const main = ch.main || ch.skills[0];
  if (!given.length) return { error: 'missing', skills: ch.k === 'verb' ? verbSkillPick(ch, 'end') : [main].filter(Boolean) };
  const eq = (a, b) => a === b;
  const leq = (a, b) => a === b || loose(a) === loose(b);
  const has = (list, t) => (list || []).some(f => leq(normalize(f), t));

  if (ch.k === 'verb') {
    // hand the verb part to the verb checker: it knows gender, person, tense, aspect, negation
    // the verb itself is right, only its clitics are missing: dala (je), даде (ми)
    const core = given.filter(t => !(lang === 'sr' && isSrClitic(t)) && t !== normalize(ch.rec || '-'));
    const presentCl = lang === 'sr' ? toks.filter((t, i) => (!used[i] || given.includes(t)) && isSrClitic(t)) : given;
    for (const alt of ch.norm) {
      if (alt.core.join(' ') !== core.join(' ') && loose(alt.core.join(' ')) !== loose(core.join(' '))) continue;
      const missing = alt.cl.filter(c => !presentCl.includes(c));
      if (ch.rec && !presentCl.includes(normalize(ch.rec)) && !given.includes(normalize(ch.rec))) return { error: 'pronoun', skills: ch.extra.filter(k => k.startsWith('sfr')) };
      if (missing.length) return { error: 'auxiliary', skills: verbSkillPick(ch, 'end') };
    }
    let rest = given.slice();
    if (lang === 'sr') rest.push(...toks.filter((t, i) => !used[i] && isSrClitic(t) && SR_CL_RANK[t] !== 2 && t !== 'se'));
    if (ch.rec) rest = rest.filter(t => !leq(t, normalize(ch.rec)));
    if (ch.da) rest = rest.filter(t => t !== 'da' && t !== 'да');
    const text = rest.join(' ');
    let err = null;
    for (const vi of ch.verbItems) {
      const r = checkVerb(vi, text, { lenient: true });
      if (r.result !== 'wrong') { err = ch.rec ? 'pronoun' : 'order'; break; }
      err ??= r.error;
    }
    if (err === 'pronoun') return { error: 'pronoun', skills: ch.extra.filter(k => k.startsWith('sfr')) };
    if (err === 'order') return { error: 'other', skills: verbSkillPick(ch, 'end') };
    if (err === 'spelling') {
      const e = ch.norm[0].core.at(-1) || '', a = given.at(-1) || '';
      let i = 0;
      while (i < a.length && i < e.length && a[i] === e[i]) i++;
      return { error: 'spelling', skills: verbSkillPick(ch, i >= e.length - 3 ? 'end' : 'stem') };
    }
    return { error: err || 'other', skills: verbSkillPick(ch, VERB_BLAME[err] || 'stem') };
  }

  if (ch.k === 'fixed') {
    const d = Math.min(...ch.norm.map(n => editDistance(n.core.join(' '), given.join(' '))));
    return { error: d <= 2 ? 'spelling' : 'vocab', skills: [ch.word || ch.main || ch.vocab].filter(Boolean) };
  }

  const exp = ch.norm[0].core;
  const vocab = ch.vocab ? [ch.vocab] : [];
  // preposition: the first word, when the chunk has one
  if (ch.prep && given.length && allPreps(lang).has(given[0]) && !ch.prep.some(p => p.split(' ')[0] === given[0]))
    return { error: 'prep', skills: [main] };
  const head = given.at(-1), expHead = exp.at(-1);
  const headOk = ch.norm.some(n => eq(n.core.at(-1), head));
  if (ch.k === 'pa') {
    if (has(ch.head, head)) return { error: 'adjagree', skills: [ch.adjSkill || ch.vocab].filter(Boolean) };
    return { error: editDistance(head, expHead) <= 2 ? 'spelling' : 'vocab', skills: vocab };
  }
  if (!headOk) {
    if (has(ch.head, head)) {
      if (ch.count) return { error: 'counting', skills: [main] };
      if (lang === 'mk') return { error: 'article', skills: [main] };
      return { error: 'case', skills: [main] };
    }
    const other = otherForms(ch, item);
    if (other.some(f => skeleton(f) === skeleton(head))) return { error: 'bleed', skills: vocab };
    return { error: editDistance(loose(head), loose(expHead)) <= 2 ? 'spelling' : 'vocab', skills: vocab.length ? vocab : [main] };
  }
  // the noun is right: what's wrong in front of it?
  if (ch.count && given.length >= 2 && !ch.norm.some(n => eq(n.core[n.core.length - 2], given[given.length - 2])))
    return { error: 'counting', skills: [main] };
  if (ch.adjForms && given.length >= 2 && has(ch.adjForms, given[given.length - 2])) return { error: 'adjagree', skills: [ch.adjSkill] };
  if (ch.possForms && given.some(t => has(ch.possForms, t))) return { error: 'agreement', skills: [ch.poss] };
  if (ch.poss && lang === 'mk') return { error: 'ownership', skills: [ch.poss] };
  if (given.length < exp.length) return { error: 'incomplete', skills: [main] };
  return { error: 'other', skills: [main] };
}

function verbSkillPick(ch, kind) {
  return [`@verb:${kind}`];     // resolved against the verb's skills by sentSkills / attribution
}

function otherForms(ch, item) {
  try {
    const other = { ...item, lang: OTHER[item.lang] };
    return buildSentence(other).chunks.flatMap(c => c.norm.flatMap(n => n.core));
  } catch { return []; }
}

function clusterCheck(chunks, state, toks, used) {
  const nClauses = Math.max(...chunks.map(c => c.clause)) + 1;
  for (let ci = 0; ci < nClauses; ci++) {
    const clPos = [], corePos = [];
    toks.forEach((t, i) => {
      const u = used[i];
      if (!u || chunks[u.ch].clause !== ci) return;
      (u.cl ? clPos : corePos).push(i);
    });
    if (!clPos.length) continue;
    clPos.sort((a, b) => a - b);
    for (let k = 1; k < clPos.length; k++) if (clPos[k] !== clPos[k - 1] + 1) return 'clitic';
    for (let k = 1; k < clPos.length; k++) if (SR_CL_RANK[toks[clPos[k]]] < SR_CL_RANK[toks[clPos[k - 1]]]) return 'order';
    const start = clPos[0];
    const first = corePos.filter(i => i < start || true).sort((a, b) => a - b);
    if (!first.length) continue;
    const allowed = new Set();
    let i0 = first[0];
    const c0 = chunks[used[i0].ch];
    if (c0.conj) {
      const conjEnd = first.filter(i => used[i].ch === used[i0].ch).at(-1);
      allowed.add(conjEnd + 1);
      const next = first.find(i => i > conjEnd);
      if (next == null) continue;
      i0 = next;
    }
    const owner = used[i0].ch;
    allowed.add(i0 + 1);
    if (toks[i0] === 'ne') allowed.add(i0 + 2);
    let end = i0;
    while (end + 1 < toks.length && used[end + 1] && used[end + 1].ch === owner && !used[end + 1].cl) end++;
    allowed.add(end + 1);
    if (!allowed.has(start)) return 'clitic';
  }
  return null;
}

// ---------- skills ----------

// All skills of an item. verbSkills(verbItem) comes from srs (endings, tense, negation, stem…).
// Unfilled pool items get the template's skills (verb + constructions), filled ones add the words.
export function sentSkills(item, verbSkills) {
  const it = item.fill ? item : { ...item, fill: dummyFill(item) };
  const { chunks } = buildSentence(it);
  const out = [];
  for (const ch of chunks) {
    if (ch.k === 'verb') out.push(...verbSkills(ch.skillItem));
    out.push(...ch.skills);
    if (ch.k === 'verb' && it.lang === 'sr' && ch.alts[0].cl.length) out.push('sclit|sr|2nd');
  }
  if (it.lang === 'sr' && chunks.filter(c => c.k === 'verb' && c.clause === 0).flatMap(c => c.alts[0].cl).length > 1) out.push('sclit|sr|order');
  const all = uniq(out);
  if (item.fill) return all;
  return all.filter(k => /^(end|tns|neg|asp|stem|agr|sclit)\|/.test(k) || (/^sfr\|/.test(k) && !/\|(poss|own|cnt)$/.test(k)));
}

// Turn a chunk's blame list into real skill keys ("@verb:end" → the verb's ending skill).
export function resolveBlame(item, keys, verbSkills) {
  const { chunks } = buildSentence(item);
  const out = [];
  for (const k of keys) {
    const m = k.match(/^@verb:(\w+)$/);
    if (!m) { out.push(k); continue; }
    for (const ch of chunks.filter(c => c.k === 'verb')) {
      const vs = verbSkills(ch.skillItem);
      const hit = vs.find(s => s.startsWith(m[1] + '|')) || vs[0];
      if (hit) out.push(hit);
      break;
    }
  }
  return uniq(out);
}

export const SENT_SKILL_KINDS = { sfr: 'Cases & prepositions', sword: 'Sentence words', svoc: 'Names & places', sclit: 'Clitic word order' };

const SR_CASE_NAME = Object.fromEntries(Object.entries(CASE_IDX).map(([k, i]) => [k, CASE_NAMES[i]]));
export function sentSkillName(key) {
  const [k, lang, a] = key.split('|');
  const L = lang === 'sr' ? 'SR' : 'MK';
  if (k === 'sfr') {
    const fixed = {
      to: lang === 'sr' ? 'motion: u / na + akuzativ (idem u Beograd)' : 'motion: во / на (одам во Белград)',
      at: lang === 'sr' ? 'location: u / na + lokativ (u Beogradu sam)' : 'location: во / на (во Белград сум)',
      from: lang === 'sr' ? 'from: iz / sa + genitiv (iz Beograda)' : 'from: од (од Белград)',
      acc: 'direct object → akuzativ (vidim Marka, jedem picu)', dat: 'indirect object → dativ (dao sam Marku)',
      gen: 'genitiv (blizu parka, malo vode)', cnt: lang === 'sr' ? 'counting (dva kolača, dve pice, pet kolača)' : 'counting (два колача, пет колачи)',
      poss: 'moj / tvoj / naš in every case (sa mojom sestrom)', own: 'ownership (сестра ми, мојот пријател)',
      dbl: 'doubling (Го чекам Марко, Му пратив порака на Марко)', def: 'definite form (клучевите, паркот)',
      'rec-dat': lang === 'sr' ? 'short pronoun, dativ (mi, ti, mu, joj)' : 'short pronoun, indirect (ми, ти, му, ѝ)',
      'rec-acc': lang === 'sr' ? 'short pronoun, akuzativ (me, te, ga)' : 'short pronoun, direct (ме, те, го)',
    }[a];
    if (fixed) return `${L} · ${fixed}`;
    const [prep, cas] = a.split('+');
    return cas ? `${L} · ${prep} + ${SR_CASE_NAME[cas]}` : `${L} · preposition ${prep}`;
  }
  if (k === 'sclit') return {
    '2nd': 'clitics in second place (Išao sam, Baka mi je dala)', order: 'clitic order (mi je, sam mu, sam se)',
    oc: 'short pronoun before the verb (ми даде, ќе ти донесам)',
  }[a] || key;
  if (k === 'sword') {
    const [t, id] = a.includes(':') ? a.split(':') : ['l', a];
    if (t === 'w') return `${L} · time · ${WHEN_BY_ID[id]?.en} (${sp((WHEN_BY_ID[id]?.[lang] || '').split('/')[0])})`;
    if (t === 'a') return `${L} · how often · ${ADV_BY_ID[id]?.en} (${(ADV_BY_ID[id]?.[lang] || '').split('/')[0]})`;
    return `${L} · word · ${sp(id)}${WORDS[lang]?.[id] ? ` (${WORDS[lang][id]})` : ''}`;
  }
  if (k === 'svoc') {
    const [t, id] = a.split(':');
    if (t === 'name') return `${L} · name · ${lang === 'sr' ? words(NAME_BY_ID[id]?.sr || '')[0] : NAME_BY_ID[id]?.mk}`;
    if (t === 'city') return `${L} · city · ${lang === 'sr' ? sp(words(CITY_BY_ID[id]?.sr || '')[0]) : sp(CITY_BY_ID[id]?.mk || '')} (${CITY_BY_ID[id]?.en})`;
    if (t === 'venue') {
      const v = VENUE_BY_ID[id];
      return `${L} · place · ${v?.fixed ? v[lang].hint : (lang === 'sr' ? srSlot(NOUN(id), 'sg', 0)[0] : NOUN(id)?.mk.sg)} (${v?.en})`;
    }
    const n = NOUN(id);
    return `${L} · word · ${n ? (lang === 'sr' ? srSlot(n, n.sr.sg ? 'sg' : 'pl', 0)[0] : n.mk.sg || n.mk.pl) : id} (${n?.en})`;
  }
  return key;
}

// ---------- pool, fill, twin ----------

export function buildSentPool({ langs, tenses = ['pres', 'past', 'fut'], polarity = ['pos', 'neg'] }) {
  const pool = [];
  for (const lang of langs) for (const t of TEMPLATES) {
    if (!t[lang]) continue;
    for (const tense of t.tenses) {
      if (!tenses.includes(tense)) continue;
      const pols = t.neg === 'only' ? [true] : t.neg ? polarity.map(p => p === 'neg') : [false];
      const persons = t.subj === 'np' ? [2] : t.persons || [0, 1, 2, 3, 4, 5];
      for (const neg of pols) for (const person of persons)
        pool.push({ mod: 'sent', lang, tid: t.id, tense, person, neg });
    }
  }
  return pool;
}

const FAM_OK = id => NOUN_BY_ID[id]?.sr?.sg && NOUN_BY_ID[id]?.mk?.sg;

function personCandidates(sp0, subjVal) {
  const out = NAMES.map(n => ({ k: 'name', id: n.id }));
  for (const id of FAMILY) if (FAM_OK(id)) for (const o of OWNER_IDS) if (o !== 4 || !ONE_OWNER.has(id)) out.push({ k: 'fam', id, o });
  return out.filter(v => !subjVal || v.id !== subjVal.id);
}
function peopleCandidates(subjVal) {
  return PEOPLE_PL.flatMap(id => OWNER_IDS.map(o => ({ k: 'ppl', id, o }))).filter(v => !subjVal || v.id !== subjVal.id);
}

function candidates(name, s, item, fill) {
  const t = tmplOf(item);
  const only = s.only ? new Set(s.only) : null;
  const ok = id => !only || only.has(id);
  switch (s.t) {
    case 'city': return CITIES.filter(c => ok(c.id)).map(c => ({ k: 'city', id: c.id }));
    case 'venue': return VENUES.filter(v => ok(v.id)).map(v => ({ k: 'venue', id: v.id }));
    case 'place': return [...CITIES.filter(c => ok(c.id)).map(c => ({ k: 'city', id: c.id })), ...VENUES.filter(v => ok(v.id)).map(v => ({ k: 'venue', id: v.id }))];
    case 'name': return NAMES.filter(n => ok(n.id) && n.id !== fill.S?.id).map(n => ({ k: 'name', id: n.id }));
    case 'fam': return personCandidates(s, fill.S).filter(v => v.k === 'fam');
    case 'people': return peopleCandidates(fill.S);
    case 'person': {
      const names = personCandidates(s, fill.S).filter(v => v.k === 'name');
      const fam = personCandidates(s, fill.S).filter(v => v.k === 'fam');
      const r = Math.random();
      if (s.pl && r < 0.25) return peopleCandidates(fill.S);
      return r < 0.6 ? names : fam;
    }
    case 'obj': return (s.only || []).filter(id => NOUN(id)?.sr && NOUN(id)?.mk).map(id => ({ k: 'obj', id }));
    case 'when': return WHEN.filter(w => w.t.split(' ').includes(item.tense) && ok(w.id)).map(w => ({ k: 'when', id: w.id }));
    case 'adv': return ADVERBS.filter(a => !!a.neg === !!item.neg).map(a => ({ k: 'adv', id: a.id }));
    case 'hour': return HOURS.map(h => ({ k: 'hour', id: h.id }));
    case 'rec': {
      const subjP = fill.S ? null : item.person;
      return [0, 1, 2, 3, 4, 5].filter(p => p !== subjP && !(subjP === 3 && p === 0) && !(subjP === 0 && p === 3) && !(subjP === 4 && p === 1) && !(subjP === 1 && p === 4))
        .map(p => ({ k: 'rec', p, g: Math.random() < 0.5 ? 'm' : 'f' }));
    }
    case 'padj': return (s.only || []).map(id => ({ k: 'padj', id }));
  }
  return [];
}

// Count and adjective extras for an object, valid in both languages (so twin mode works).
function decorateObj(val, s) {
  const noun = NOUN(val.id);
  const out = { ...val };
  if (s.def) { out.def = true; if (DEF_PL.has(val.id)) out.pl = true; }
  const countable = !(EN_NOUNS[val.id]?.mass || noun.mass) && noun.sr.pl && noun.mk.pl;
  if (s.count && countable && Math.random() < s.count) out.n = pick(s.nums || [2, 3, 4, 5]);
  else if (s.adj && Math.random() < (s.adjP ?? 0.3)) {
    const fits = s.adj.filter(a => ADJ_BY_ID[a]?.sr && ADJ_BY_ID[a]?.mk && (!ADJ_ONLY[a] || ADJ_ONLY[a].includes(val.id)));
    if (fits.length) out.adj = pick(fits);
  }
  return out;
}

// Pick the words for one card. Deterministic variant for pool skills: dummyFill.
export function withFill(item) {
  if (item.fill) return item;
  const t = tmplOf(item);
  const fill = {};
  const it = { ...item, g: item.g || (Math.random() < 0.5 ? 'm' : 'f') };
  if (t.subj === 'np' || (t.subj === 'any' && item.person === 2 && Math.random() < 0.5)) fill.S = pick(personCandidates({}, null));
  else if (t.subj === 'any' && item.person === 5 && Math.random() < 0.35) fill.S = pick(peopleCandidates());
  for (const [name, raw] of Object.entries(t.s || {})) {
    const s = spec(raw);
    if (s.opt && Math.random() < s.opt) { fill[name] = null; continue; }
    const c = candidates(name, s, it, fill);
    fill[name] = c.length ? (s.t === 'obj' ? decorateObj(pick(c), s) : pick(c)) : null;
  }
  return { ...it, fill };
}

function dummyFill(item) {
  const t = tmplOf(item);
  const fill = {};
  if (t.subj === 'np') fill.S = { k: 'name', id: NAMES[0].id };
  for (const [name, raw] of Object.entries(t.s || {})) {
    const s = spec(raw);
    if (s.opt) { fill[name] = null; continue; }
    const save = Math.random;
    Math.random = () => 0.7;        // names over family, no count / adjective
    try {
      const c = candidates(name, s, { ...item, g: 'm' }, fill);
      fill[name] = c.length ? (s.t === 'obj' ? { ...c[0], ...(s.def && { def: true, pl: DEF_PL.has(c[0].id) }) } : c[0]) : null;
    } finally { Math.random = save; }
  }
  return fill;
}

export function sentTwin(item) {
  const other = OTHER[item.lang];
  const t = tmplOf(item);
  if (!t[other] || !item.fill) return null;
  const twin = { ...item, lang: other, target: undefined };
  try { buildSentence(twin); } catch { return null; }
  return twin;
}

export const sentExists = item => !!tmplOf(item) && !!tmplOf(item)[item.lang];
export const sentLabel = item => item.fill ? sentEnglish(item) : tmplOf(item)?.title || item.tid;
export const sentTheme = item => tmplOf(item)?.theme || 'other';
export const SENT_THEMES = { travel: 'going places', people: 'people', food: 'food & drink', feelings: 'how you feel',
  plans: 'plans', daily: 'daily life', other: 'other' };

// The note to show after answering (a word's quirk), if any.
export function sentNote(item) {
  const notes = [];
  for (const v of Object.values(item.fill || {})) {
    if (!v) continue;
    if (v.k === 'name' && NAME_BY_ID[v.id].note && item.lang === 'sr') notes.push(NAME_BY_ID[v.id].note);
    if (v.k === 'city' && CITY_BY_ID[v.id].note && item.lang === 'sr') notes.push(CITY_BY_ID[v.id].note);
  }
  return notes.join(' · ');
}
